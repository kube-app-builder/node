/**
 * One whole pod for a test (SPEC §3.3, §7.5).
 *
 * The hub, the realm, and the broker client are the pieces every pod runs. A
 * test that wants "three pods in a project" must not rebuild them by hand: the
 * wiring is the contract, and a test that wires it differently proves a product
 * nobody ships.
 *
 * This helper builds a pod with a **fake realm** unless a bridge is supplied, so
 * a messaging test does not need a harness: the turn is recorded, produces one
 * assistant event, and settles, which is exactly the shape the hub consumes.
 * @module tests/fixtures/pod
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig, type NodeConfig } from '../../src/config.ts'
import { NatsBroker } from '../../src/broker/nats.ts'
import { createTranscriptStore, type TranscriptStore } from '../../src/transcripts/index.ts'
import { createHub, type Hub } from '../../src/hub/index.ts'
import { createRealm, type BridgePort, type Realm } from '../../src/realm/index.ts'
import type { SinkLogger } from '../../src/log.ts'

/** The secrets every fixture uses; long enough for the startup check. */
export const TEST_BROKER_TOKEN = 'test-broker-token-0123456789'
export const TEST_HARNESS_TOKEN = 'test-harness-token-0123456789'

/** What one fixture pod exposes. */
export interface TestPod {
  node: string
  role: 'manager' | 'agent'
  config: NodeConfig
  broker: NatsBroker
  store: TranscriptStore
  hub: Hub
  realm: Realm
  dir: string
  /** Stop everything, newest last. */
  stop(): Promise<void>
}

/** Options for {@link createPod}. */
export interface PodOptions {
  brokerUrl: string
  app: string
  node: string
  role: 'manager' | 'agent'
  agents: readonly string[]
  logger: SinkLogger
  /** Override the bridge; the default is a fake that answers one assistant event. */
  bridge?: BridgePort
  /** Extra environment. */
  env?: Record<string, string>
  /** A directory to reuse (a restart), rather than a fresh one. */
  dir?: string
}

/** The summary one fake turn records. */
export interface TurnRecord {
  taskId: string
  text: string
}

/**
 * Build one pod.
 * @param options - broker, identity, and the optional bridge.
 * @returns the pod, started.
 */
export async function createPod(options: PodOptions): Promise<TestPod> {
  const { brokerUrl, app, node, role, agents, logger } = options
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), `kab-${node}-`))
  const config = loadConfig({
    KAB_ROLE: role,
    KAB_APP: app,
    ...(role === 'agent' ? { KAB_AGENT_NAME: node } : {}),
    KAB_AGENTS: agents.join(','),
    KAB_BROKER_URL: brokerUrl,
    KAB_BROKER_TOKEN: TEST_BROKER_TOKEN,
    KAB_HARNESS_TOKEN: TEST_HARNESS_TOKEN,
    KAB_DATA_DIR: dir,
    KAB_WORKSPACE_DIR: join(dir, 'workspace'),
    KAB_PROFILE_DIR: join(dir, 'profile'),
    KAB_LOG_LEVEL: 'error',
    KAB_HISTORY_RETENTION_DAYS: '1',
    ...options.env,
  } as NodeJS.ProcessEnv)

  const broker = new NatsBroker({ url: config.broker.url, token: config.broker.token, tls: false, reconnectMs: 300, logger, retryMs: 100 })
  await broker.ready(10_000)
  const store = await createTranscriptStore({ dir: config.transcriptsDir, logger })

  /** The turns this pod ran, for assertions. */
  const turns: TurnRecord[] = []
  const emitted = new Set<string>()
  let seq = 0
  const fakeBridge: BridgePort = {
    async send(taskId, text) {
      turns.push({ taskId, text })
      return { accepted: true }
    },
    async cancel() {},
    async poll() {
      // One assistant event per accepted task, then nothing: the same shape a
      // real harness produces for a one-line answer.
      const pending = turns.find(turn => !emitted.has(turn.taskId))
      if (pending === undefined) return []
      emitted.add(pending.taskId)
      seq += 1
      return [{ seq, taskId: pending.taskId, kind: 'assistant', text: `reply to: ${pending.text}`, at: new Date().toISOString() }]
    },
    async taskState(taskId) {
      return { taskId, state: emitted.has(taskId) ? 'done' : 'running', events: [] }
    },
    sessionId: () => 'fake-session',
  }
  const bridge = options.bridge ?? fakeBridge

  let realm: Realm | undefined
  const state = { status: 'idle' as 'starting' | 'idle' | 'working', currentTask: undefined as string | undefined }
  const hub = createHub({
    config,
    broker,
    store,
    logger,
    version: 'test',
    heartbeatMs: 150,
    rollCallMs: 400,
    presence: () => ({
      status: state.status,
      harness: 'stub',
      queueDepth: state.status === 'working' ? 1 : 0,
      ...(state.currentTask === undefined ? {} : { currentTask: state.currentTask }),
    }),
    pool: () => ({ manager: true, agents: [...agents] }),
    urlFor: candidate => `https://${candidate}.example/`,
  })
  realm = createRealm({
    config,
    broker,
    store,
    hub,
    logger,
    bridge: () => bridge,
    presence: () => ({ state: 'idle', harness: 'stub', queueDepth: 0 }),
  })
  hub.useDelivery({
    run: async (taskId) => {
      state.status = 'working'
      state.currentTask = taskId
      try {
        await realm!.run(taskId)
      } finally {
        state.status = 'idle'
        state.currentTask = undefined
      }
    },
    cancel: async (taskId) => { await realm!.cancel(taskId) },
    free: () => !realm!.busy(),
  })
  await hub.start().catch(() => undefined)
  return {
    node,
    role,
    config,
    broker,
    store,
    hub,
    realm,
    dir,
    turns,
    async stop() {
      await hub.stop().catch(() => undefined)
      await broker.close().catch(() => undefined)
    },
  } as TestPod & { turns: TurnRecord[] }
}

/** Wait until a predicate holds, or fail with the last observed value. */
export async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  options: { timeoutMs?: number; everyMs?: number; what?: string } = {},
): Promise<T> {
  const timeout = options.timeoutMs ?? 8_000
  const deadline = Date.now() + timeout
  let last = await read()
  while (!done(last)) {
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeout} ms waiting for ${options.what ?? 'a condition'}: ${JSON.stringify(last)}`)
    }
    await new Promise(resolve => setTimeout(resolve, options.everyMs ?? 50))
    last = await read()
  }
  return last
}
