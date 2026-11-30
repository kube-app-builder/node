#!/usr/bin/env node
/**
 * The node entrypoint (SPEC §3.3, §7.5): one image, one role, every time.
 *
 * Boot order, each step logging one line:
 *
 * 1. load and validate configuration (`KAB_*`, §14.2), aborting on the first bad value;
 * 2. write the git credential helper and start the repository sync, so `/workspace`
 *    exists before anything that reads it;
 * 3. build the event log, the selected driver, and the local bridge;
 * 4. start the preview devserver (both roles; it is the app origin) and the harness;
 * 5. connect to the broker, start the hub, and register the realm as its turn runner;
 * 6. bind `127.0.0.1:8081` (the bridge) and `0.0.0.0:8080` (the gateway);
 * 7. apply the managed `AGENTS.md` block (§6.2, §6.6), best-effort;
 * 8. on `SIGTERM`, stop the devserver, the driver, the hub, and both listeners.
 *
 * The role changes which components run — the manager's preview is optional, and
 * only the manager may serve the app origin publicly — never the protocol. A pod
 * that cannot start its configured driver refuses before any listener binds
 * (SPEC §7.1).
 * @module @kab/node/bin/node
 */

import { execFile } from 'node:child_process'
import { mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig, formatConfigError, gitCredentials, workspaceUrl, type NodeConfig } from '../config.ts'
import { Logger, type SinkLogger } from '../log.ts'
import { EventLog } from '../bridge/events.ts'
import { Bridge } from '../bridge/server.ts'
import { createDriver, DriverUnavailableError, type HarnessDriver } from '../harness/driver.ts'
import { applyHarnessProfile, readChartProfile } from '../harness/profile.ts'
import { DevserverSupervisor, pathExists, planDevserver } from '../devserver/supervisor.ts'
import { EditorSupervisor } from '../devserver/editor.ts'
import { createGateway, createHarnessUi } from '../gateway/index.ts'
import { primaryRepository, repositoryPath } from '../workspace/index.ts'
import { createSyncService, type SyncService } from '../workspace/service.ts'
import { adoptWorkspaceAgentsMd } from '../workspace/agents-md.ts'
import { writeGitCredentials } from '../workspace/credentials.ts'
import { NatsBroker } from '../broker/nats.ts'
import { createTranscriptStore } from '../transcripts/index.ts'
import { createHub, type DeliverySeam, type Hub } from '../hub/index.ts'
import { createRealm, type Realm } from '../realm/index.ts'
import type { NodeStatus } from '../broker/wire.ts'

const PUBLIC_DIR = new URL('../../public/', import.meta.url).pathname

/** The version this build reports, and stores on its presence record. */
export const NODE_VERSION = '2.1.0-phase7'

/** The path of this file's own directory, for the `.mjs` shim's fallback. */
const HERE = dirname(fileURLToPath(import.meta.url))

/**
 * Run one pod until a signal arrives.
 * @param env - environment (injectable for tests).
 * @returns the process exit code.
 */
export async function main(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let config: NodeConfig
  try {
    config = loadConfig(env)
  } catch (error) {
    process.stderr.write(`${formatConfigError(error)}\n`)
    return 2
  }

  const logger = new Logger({
    level: config.logLevel,
    secrets: [config.harnessToken, config.broker.token],
    sink: line => { process.stdout.write(`${line}\n`) },
  })
  logger.info({
    event: 'node.starting',
    message: `kab-node starting: role=${config.role} node=${config.nodeId} driver=${config.harnessKind}`,
    detail: {
      app: config.app,
      role: config.role,
      node: config.nodeId,
      driver: config.harnessKind,
      broker: config.broker.url,
      permission: config.permission.source,
      dataDir: config.dataDir,
      workspaceDir: config.workspaceDir,
    },
  })

  await mkdir(config.stateDir, { recursive: true }).catch(() => undefined)

  // ---- workspace: the index and the clones, before anything that reads them
  const credentials = gitCredentials(env)
  let askpass: string | undefined
  try {
    const written = await writeGitCredentials(config.workspaceDir, credentials)
    askpass = written.askpass
    logger.info({
      event: 'git.credentials',
      message: written.tokenEnv === undefined
        ? 'no git token in the environment; clones are anonymous'
        : `git credentials written from ${written.tokenEnv}`,
      detail: { files: written.files },
    })
  } catch (error) {
    logger.warn({ event: 'git.credentials', message: 'git credential material could not be written; private remotes will fail', error })
  }
  const sync: SyncService = createSyncService({
    workspaceDir: config.workspaceDir,
    stateDir: config.stateDir,
    intervalSeconds: config.repoSyncIntervalSeconds,
    credentials,
    logger,
    app: config.app,
    ...(config.repositories === undefined ? {} : { bootstrap: config.repositories }),
    ...(askpass === undefined ? {} : { gitEnv: { GIT_ASKPASS: askpass } }),
  } as Parameters<typeof createSyncService>[0])
  await sync.start().catch((error: unknown) => {
    logger.warn({ event: 'repositories.sync_failed', message: `workspace: the repository sync failed: ${(error as Error).message}` })
  })

  // ---- harness: the event log, the driver, the bridge
  const events = new EventLog({ retention: config.eventRetention })
  let driver: HarnessDriver
  try {
    driver = createDriver(config.harnessKind, {
      events,
      logger,
      port: config.harnessPort,
      cwd: config.workspaceDir,
      bin: env.DSH_BIN ?? 'dsh',
      home: config.dshHome,
      statePath: join(config.stateDir, 'harness.json'),
      permission: config.permission,
    })
  } catch (error) {
    if (error instanceof DriverUnavailableError) {
      process.stderr.write(`kab-node: ${error.message}\n`)
      return 3
    }
    throw error
  }
  if (config.harnessKind === 'dsh') {
    try {
      const chartProfile = await readChartProfile(config.profileDir, logger)
      await applyHarnessProfile({ dshHome: config.dshHome, profile: 'web', chartProfile, logger })
    } catch (error) {
      logger.warn({
        event: 'profile.failed',
        message: `harness profile: the project's providers could not be applied to ${config.dshHome}; the harness keeps its own`,
        error,
      })
    }
  }
  await driver.start()
  const bridge = new Bridge({
    events,
    driver,
    token: config.harnessToken,
    agent: config.nodeId,
    cwd: config.workspaceDir,
    devserverPort: config.devserverPort,
    logger,
    maxWaitMs: config.maxPollWaitMs,
  })

  // ---- preview: the primary repository's devserver, in every pod
  const primary = primaryRepository(sync.snapshot().loaded.index)
  const devserverCwd = env.KAB_DEVSERVER_CWD !== undefined && env.KAB_DEVSERVER_CWD !== ''
    ? env.KAB_DEVSERVER_CWD
    : primary === undefined
      ? config.workspaceDir
      : repositoryPath(config.workspaceDir, primary)
  await provisionToolchain(devserverCwd, logger)
  const devserver = new DevserverSupervisor({ logger })
  const plan = await planDevserver({
    command: config.devserverCommand,
    port: config.devserverPort,
    cwd: devserverCwd,
    exists: pathExists,
  })
  if (plan.config === undefined) {
    logger.info({ event: 'devserver.unconfigured', message: `devserver: nothing started — ${plan.reason}` })
  } else {
    await devserver.apply(plan.config)
    logger.info({
      event: 'devserver.planned',
      message: `devserver: ${plan.reason}; command=${JSON.stringify(plan.config.command)} port=${plan.config.port}`,
      detail: { command: plan.config.command, port: plan.config.port, cwd: plan.config.cwd },
    })
  }

  // ---- the editor: code-server in every pod, started by the first open
  const editor = new EditorSupervisor({
    command: config.editorCommand,
    port: config.editorPort,
    dataDir: config.dataDir,
    workspaceDir: config.workspaceDir,
    logger,
    env,
  })

  // ---- the broker, the hub, and the realm
  const broker = new NatsBroker({
    url: config.broker.url,
    token: config.broker.token,
    tls: config.broker.tls,
    reconnectMs: config.broker.reconnectMs,
    logger,
  })
  await broker.ready(20_000).catch((error: unknown) => {
    // The pod keeps serving its local history and its own panel; the hub
    // retries the connection in the background, and the status page says the
    // bus is down rather than pretending the project has one pod.
    logger.error({
      event: 'broker.unavailable',
      message: `the broker at ${config.broker.url} is not reachable yet: ${(error as Error).message}; retrying`,
    })
  })

  const store = await createTranscriptStore({
    dir: config.transcriptsDir,
    logger,
    retentionDays: config.historyRetentionDays,
  })

  let realm: Realm | undefined
  const model = config.defaultModel
  const hub: Hub = createHub({
    config,
    broker,
    store,
    logger,
    version: NODE_VERSION,
    presence: () => {
      const derived = driver.status()
      const state: NodeStatus = !derived.ready
        ? 'starting'
        : realm !== undefined && realm.busy()
          ? 'working'
          : 'idle'
      return {
        status: state,
        harness: driver.kind,
        ...(derived.sessionId === undefined ? {} : { sessionId: derived.sessionId }),
        queueDepth: realm !== undefined && realm.busy() ? 1 : 0,
        ...(realm?.current() === undefined ? {} : { currentTask: realm.current() }),
        ...(derived.reason === undefined ? {} : { lastError: derived.reason }),
      }
    },
    pool: () => ({ manager: true, agents: config.agents }),
    repositories: () => {
      const snapshot = sync.snapshot()
      return {
        index: snapshot.loaded.index,
        source: snapshot.loaded.source,
        valid: snapshot.loaded.errors.length === 0,
        errors: snapshot.loaded.errors,
        sync: snapshot.sync,
      }
    },
    model: () => model === undefined
      ? { provider: 'unknown', model: 'unknown', resolved: false }
      : {
          provider: model.provider,
          model: model.model,
          ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
          resolved: true,
        },
    mounts: () => ({
      app: '/ -> 127.0.0.1:' + config.devserverPort,
      panel: '/_builder/',
      api: '/_builder/api/',
      harness: '/_harness/ -> 127.0.0.1:' + config.bridgePort,
      ui: '/_ui/ -> the harness web UI',
      code: '/_code/ -> 127.0.0.1:' + config.editorPort,
    }),
    urlFor: node => workspaceUrl(config, node),
  })

  realm = createRealm({
    config,
    broker,
    store,
    hub,
    logger,
    bridge: () => ({
      async send(taskId, text) {
        const result = await postBridge(config, taskId, text)
        return result
      },
      async cancel(taskId) {
        await fetchBridge(config, `/_harness/tasks/${encodeURIComponent(taskId)}/cancel`, 'POST')
      },
      async poll(after, waitMs) {
        const response = await fetchBridge(config, `/_harness/messages?after=${after}&wait=${waitMs}`, 'GET')
        if (!response.ok) throw new Error(`the bridge answered ${response.status}`)
        const body = await response.json() as { events?: { seq: number; taskId: string; kind: string; text: string; at: string }[] }
        return body.events ?? []
      },
      async taskState(taskId) {
        const response = await fetchBridge(config, `/_harness/tasks/${encodeURIComponent(taskId)}`, 'GET')
        if (response.status === 404) return undefined
        if (!response.ok) throw new Error(`the bridge answered ${response.status}`)
        return await response.json() as { taskId: string; state: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'; events: unknown[] }
      },
      sessionId: () => driver.status().sessionId,
    }),
    presence: () => ({
      state: driver.status().ready ? 'idle' : 'starting',
      harness: driver.kind,
      queueDepth: 0,
    }),
  })
  hub.useDelivery(realm as DeliverySeam)

  await hub.start().catch((error: unknown) => {
    logger.error({ event: 'hub.start.failed', message: 'the hub failed to start; the panel keeps serving local history', error })
  })

  // ---- the harness UI and the gateway
  const ui = driver.kind === 'stub' || driver.webUrl() === undefined && config.harnessKind === 'stub'
    ? undefined
    : createHarnessUi({
        baseUrl: () => driver.webUrl(),
        mintCookie: () => driver.mintCookie(),
        logger,
      })
  const gateway = await createGateway({
    config,
    logger,
    hub,
    bridge: () => undefined,
    bridgeHandler: async (req, res) => { await bridge.handle(req, res) },
    ...(ui === undefined ? {} : { ui }),
    sync,
    preview: () => {
      const snapshot = devserver.snapshot()
      const lastError = devserver.lastErrorLine()
      return {
        ready: snapshot.ready,
        port: snapshot.port === 0 ? config.devserverPort : snapshot.port,
        status: snapshot.status,
        command: snapshot.command === '' ? config.devserverCommand : snapshot.command,
        ...(lastError === undefined ? {} : { lastError }),
        tail: devserver.tail(),
        cwd: snapshot.cwd === '' ? devserverCwd : snapshot.cwd,
      }
    },
    editor: {
      state: editor.state,
      ensure: async () => await editor.ensure(),
    },
    ...(env.KAB_RESET_HARNESS === 'disabled'
      ? {}
      : {
          resetHarness: async () => {
            const reset = await driver.reset()
            return { sessionId: reset.sessionId }
          },
        }),
  } as Parameters<typeof createGateway>[0])

  const address = await gateway.start()
  logger.info({
    event: 'gateway.listening',
    message: `gateway listening on 0.0.0.0:${address.port}; bridge on /_harness; broker ${config.broker.url}`,
    detail: { port: address.port, node: config.nodeId, role: config.role, harness: driver.kind },
  })

  await ensureWorkspace(config, logger)

  const prune = setInterval(() => { void store.prune() }, 60 * 60 * 1000)
  prune.unref?.()

  let shuttingDown = false
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    logger.info({ event: 'node.stopping', message: `kab-node stopping on ${signal}` })
    clearInterval(prune)
    await sync.stop().catch(() => undefined)
    await Promise.allSettled([
      gateway.stop(),
      hub.stop(),
      broker.close(),
      devserver.stop(),
      driver.stop(),
      editor.stop(),
    ])
    process.exit(0)
  }
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => { void shutdown(signal) })
  }
  process.on('unhandledRejection', (reason) => {
    // A rejected promise must never take the pod down: the gateway keeps
    // serving local history and the panel even when one background step fails.
    logger.error({ event: 'node.unhandled', message: 'an unhandled rejection was contained', error: reason })
  })
  return 0
}

/** One authenticated bridge call. */
async function fetchBridge(config: NodeConfig, path: string, method: 'GET' | 'POST', body?: unknown): Promise<Response> {
  return await fetch(`http://127.0.0.1:${config.bridgePort}${path}`, {
    method,
    headers: {
      authorization: `bearer ${config.harnessToken}`,
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

/** `POST /_harness/messages`, with the bridge's own refusal passed through. */
async function postBridge(config: NodeConfig, taskId: string, text: string): Promise<{ accepted: boolean; error?: string }> {
  const response = await fetchBridge(config, '/_harness/messages', 'POST', { taskId, text, mode: 'queue' })
  if (response.ok) return { accepted: true }
  const detail = await response.text().catch(() => '')
  return { accepted: false, error: `bridge ${response.status}: ${detail.slice(0, 200)}` }
}

/**
 * `mise trust` and `mise install` in the preview's directory (SPEC §6.3.1).
 *
 * Idempotent on a warm `/data`: `mise install` is a no-op when the pinned
 * toolchain is present. A missing manifest, or no `mise` on PATH, is normal and
 * is not an error.
 * @param cwd - the primary repository's clone.
 * @param logger - for the one line about it.
 */
async function provisionToolchain(cwd: string, logger: SinkLogger): Promise<void> {
  const manifest = await stat(join(cwd, 'mise.toml')).then(() => true, () => false)
  const versions = await stat(join(cwd, '.tool-versions')).then(() => true, () => false)
  if (!manifest && !versions) {
    logger.info({ event: 'mise.skipped', message: `toolchain: no mise.toml or .tool-versions in ${cwd}; nothing to provision` })
    return
  }
  const run = (args: string[]): Promise<{ code: number; stderr: string }> => new Promise(resolvePromise => {
    execFile('mise', args, { cwd, timeout: 300_000, maxBuffer: 8 * 1024 * 1024 }, (error, _stdout, stderr) => {
      resolvePromise({ code: error === null ? 0 : 1, stderr: String(stderr) })
    })
  })
  const trust = await run(['trust', '--yes'])
  logger.info({
    event: 'mise.trust',
    message: trust.code === 0
      ? `toolchain: mise trust ok in ${cwd}`
      : `toolchain: mise trust failed in ${cwd}; the preview will report mise's own error`,
    detail: { cwd, ...(trust.code === 0 ? {} : { stderr: trust.stderr.split('\n').slice(-3).join('\n') }) },
  })
  const install = await run(['install'])
  logger.info({
    event: 'mise.install',
    message: install.code === 0
      ? `toolchain: mise install ok in ${cwd} (idempotent on a warm /data)`
      : `toolchain: mise install failed in ${cwd}; the preview will report mise's own error`,
    detail: { cwd, ...(install.code === 0 ? {} : { stderr: install.stderr.split('\n').slice(-3).join('\n') }) },
  })
}

/**
 * Apply the managed `AGENTS.md` block when the workspace is writable (SPEC §6.2).
 * @param config - resolved config.
 * @param logger - for the outcome.
 */
async function ensureWorkspace(config: NodeConfig, logger: Logger): Promise<void> {
  try {
    const result = await adoptWorkspaceAgentsMd({ workspaceDir: config.workspaceDir, marker: config.app, title: config.app })
    logger.info({
      event: 'workspace.agents_md',
      message: result.changed
        ? `workspace: AGENTS.md ${result.action ?? 'updated'} the managed block at ${config.workspaceDir}/AGENTS.md`
        : `workspace: AGENTS.md unchanged (${result.reason})`,
      detail: { ...result },
    })
  } catch (error) {
    logger.warn({ event: 'workspace.agents_md_failed', message: `workspace: cannot apply the AGENTS.md block: ${(error as Error).message}` })
  }
}

const invokedDirectly = process.argv[1]?.endsWith('node.ts') === true
  || process.argv[1]?.endsWith('node.mjs') === true
if (invokedDirectly) {
  const code = await main().catch((error: unknown) => {
    process.stderr.write(`kab-node: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
    return 1
  })
  if (code !== 0) process.exitCode = code
}

void HERE
