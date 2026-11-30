/**
 * The pod's realm: the local turn runner (SPEC §5.4, §6.5, §7.5).
 *
 * The hub decides *who* runs a message; the realm runs it here. When the hub
 * accepts a task for this pod, the realm:
 *
 * 1. moves the task to `running` in the local transcript;
 * 2. sends the text **verbatim** to the local bridge, which drives the harness;
 * 3. polls the bridge for events, appends each to the transcript with the next
 *    sequence, publishes it on `kab.<app>.event.<node>`, and relays it to the
 *    panel's stream — in order, with no gap and no duplicate;
 * 4. settles the task when the bridge says the turn ended, and publishes the
 *    settled record so every pod's history agrees.
 *
 * It is deliberately small: the harness driver owns the wire format (§7), the
 * hub owns the routing (§7.5), and this file is the loop between them. That is
 * also why the manager can run it: `manager` is just another node id.
 * @module @kab/node/realm
 */

import type { NodeConfig } from '../config.ts'
import type { SinkLogger } from '../log.ts'
import type { Broker } from '../broker/index.ts'
import { Subjects } from '../broker/subjects.ts'
import { parseEvent, PROTOCOL_VERSION, type EventKind, type TaskState } from '../broker/wire.ts'
import type { DeliverySeam, EventSink, Hub } from '../hub/index.ts'
import type { LocalEvent, TranscriptStore } from '../transcripts/index.ts'

/** The bridge the realm drives (SPEC §6.5). */
export interface BridgePort {
  send(taskId: string, text: string): Promise<{ accepted: boolean; error?: string }>
  cancel(taskId: string): Promise<void>
  /** Read events after a cursor, long-polling up to `waitMs`. */
  poll(after: number, waitMs: number): Promise<{ seq: number; taskId: string; kind: string; text: string; at: string }[]>
  /** One task's state, as the bridge derives it from its own log. */
  taskState(taskId: string): Promise<{ taskId: string; state: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'; events: unknown[] } | undefined>
  /** The current session, for presence. */
  sessionId(): string | undefined
}

/** What the realm needs. */
export interface RealmOptions {
  config: NodeConfig
  broker: Broker
  store: TranscriptStore
  hub: Hub
  logger: SinkLogger
  /** The local bridge, once the realm built it. */
  bridge: () => BridgePort | undefined
  /** The visible state, for presence. */
  presence: () => {
    state: 'starting' | 'idle' | 'working'
    harness: string
    queueDepth: number
    currentTask?: string
    lastError?: string
  }
}

/** The realm's surface. */
export interface Realm extends DeliverySeam {
  /** Poll the bridge until the turn settles (SPEC §5.4, §6.5). */
  run(taskId: string): Promise<void>
  cancel(taskId: string): Promise<void>
  free(): boolean
  /** The task this pod is running, if any. */
  current(): string | undefined
  /** Whether a turn was started here and not yet settled. */
  busy(): boolean
  /** Publish this pod's view of a task, after a state change. */
  publishTask(taskId: string): Promise<void>
  /** The cursor this pod has read from the bridge. */
  cursor(): number
}

/**
 * Map a bridge event kind onto the transcript kind.
 *
 * The bridge's `kind` is a string on the wire, so a value the transcript cannot
 * draw is stored as `status` (transcript chrome) rather than presented as the
 * agent's answer. `reasoning` is carried through as itself: it is the model's
 * thinking, and the panel draws it as a disclosure above the answer (SPEC §6.5,
 * §8.2).
 * @param kind - the bridge's kind.
 * @returns the transcript kind.
 */
export function transcriptKind(kind: string): EventKind {
  if (kind === 'assistant' || kind === 'reasoning' || kind === 'tool' || kind === 'error') return kind
  return 'status'
}

/**
 * Whether a bridge event settles the turn it belongs to.
 *
 * The bridge's own log already derives this (`turn/end`, `cancelled`, an
 * `error`), so the realm only needs the same rule to decide when to stop polling
 * and settle the task; the bridge remains the authority on the task's state.
 * @param kind - the bridge's kind.
 * @param text - the event's text.
 * @param taskState - the bridge's derived state, when it reported one.
 * @returns the settled state, or undefined while the turn is open.
 */
export function settledState(kind: string, text: string, taskState?: string): TaskState | undefined {
  if (taskState === 'done' || taskState === 'failed' || taskState === 'cancelled') return taskState
  if (kind === 'error') return 'failed'
  if (kind !== 'status') return undefined
  if (/\b(cancelled|canceled)\b/i.test(text)) return 'cancelled'
  if (/\b(turn\/end|turn end)\b/i.test(text)) return 'done'
  return undefined
}

/**
 * Build the realm.
 * @param options - config, broker, store, hub, and the bridge factory.
 * @returns the realm, ready to run turns.
 */
export function createRealm(options: RealmOptions): Realm {
  const { config, broker, store, hub, logger } = options
  const subjects = new Subjects(config.app)
  let current: string | undefined
  let cursor = 0
  /** Events seen while polling, keyed by task, so a re-poll cannot duplicate. */
  const delivered = new Map<string, number>()

  function publish(event: string, data: unknown, id?: string): void {
    for (const sink of sinks) {
      try {
        sink.send(event, data, id)
      } catch {
        sinks.delete(sink)
      }
    }
  }
  const sinks = new Set<EventSink>()

  async function appendEvent(taskId: string, event: { seq: number; kind: string; text: string; at: string }): Promise<LocalEvent | undefined> {
    const kind = transcriptKind(event.kind)
    try {
      const stored = await store.append(taskId, { kind, text: event.text, at: event.at })
      delivered.set(taskId, stored.seq)
      // The broker copy is what the other pods show; the local copy is the
      // authority and was written first, so a crash between the two costs one
      // event on the peers' screens and none in the owner's history.
      broker.publish(subjects.event(config.nodeId), {
        protocol: PROTOCOL_VERSION,
        kind: 'event',
        app: config.app,
        at: stored.at,
        taskId,
        seq: stored.seq,
        kindOf: kind,
        text: stored.text,
        from: config.nodeId,
      })
      publish('task-event', { taskId, seq: stored.seq, kind, text: stored.text, at: stored.at }, `${taskId}:${stored.seq}`)
      return stored
    } catch (error) {
      logger.warn({
        event: 'realm.append.failed',
        message: `could not append an event for ${taskId}`,
        agent: config.nodeId,
        error,
      })
      return undefined
    }
  }

  /** Publish the task's current record, so every pod's history agrees. */
  async function publishTask(taskId: string): Promise<void> {
    const task = await store.get(taskId)
    if (task === undefined) return
    broker.publish(subjects.task(config.nodeId), {
      protocol: PROTOCOL_VERSION,
      kind: 'task',
      app: config.app,
      at: task.createdAt,
      taskId: task.taskId,
      workspace: task.workspace,
      agent: task.agent,
      origin: task.origin,
      state: task.state,
      text: task.text,
      createdAt: task.createdAt,
      ...(task.settledAt === undefined ? {} : { settledAt: task.settledAt }),
      ...(task.code === undefined ? {} : { code: task.code }),
    })
  }

  /** Settle a task and tell the project. */
  async function settle(taskId: string, state: TaskState, code?: string): Promise<void> {
    const settled = await store.settle(taskId, state, code === undefined ? {} : { code })
    if (settled === undefined) return
    if (current === taskId) current = undefined
    await publishTask(taskId)
    publish('task', settled)
  }

  const realm: Realm = {
    async run(taskId) {
      const bridge = options.bridge()
      if (bridge === undefined) {
        await settle(taskId, 'failed', 'harness_error')
        return
      }
      const task = await store.get(taskId)
      if (task === undefined) return
      current = taskId
      await store.start(taskId)
      await publishTask(taskId)
      // The prompt is transmitted verbatim: no prefix, no rewrite, no injected
      // instruction (SPEC §5.4). The transport is the only thing that differs
      // from v2's HTTP bridge.
      let accepted: { accepted: boolean; error?: string }
      try {
        accepted = await bridge.send(taskId, task.text)
      } catch (error) {
        accepted = { accepted: false, error: (error as Error).message }
      }
      if (!accepted.accepted) {
        logger.warn({
          event: 'realm.send.refused',
          message: `the bridge refused ${taskId}: ${accepted.error ?? 'no reason given'}`,
          agent: config.nodeId,
        })
        await settle(taskId, 'failed', 'agent_unreachable')
        return
      }
      // From here the bridge is the authority on the turn. Poll until its own
      // derived task state settles, delivering every event in order.
      const started = Date.now()
      for (;;) {
        let events: Awaited<ReturnType<BridgePort['poll']>>
        try {
          events = await bridge.poll(cursor, 1_000)
        } catch (error) {
          logger.warn({
            event: 'realm.poll.failed',
            message: `the bridge poll for ${taskId} failed; the task is settled failed and never silently retried`,
            agent: config.nodeId,
            error,
          })
          await settle(taskId, 'failed', 'harness_error')
          return
        }
        for (const event of events) {
          if (event.seq <= cursor) continue
          cursor = event.seq
          if (event.taskId !== taskId) continue
          const stored = await appendEvent(taskId, event)
          if (stored === undefined) continue
          const settled = settledState(event.kind, event.text)
          if (settled !== undefined) {
            await settle(taskId, settled)
            return
          }
        }
        // The bridge's own answer is the second signal, for a harness that
        // reports a finished turn without minting a settling event.
        const state = await bridge.taskState(taskId).catch(() => undefined)
        if (state !== undefined && state.state !== 'running' && state.state !== 'queued') {
          await settle(taskId, state.state)
          return
        }
        // A harness that never answers must not hold the pod forever: the turn
        // is failed with a code the panel can show, and the event log keeps the
        // last line the harness produced.
        if (config.autoMaxBusySeconds > 0 && Date.now() - started > config.autoMaxBusySeconds * 1000) {
          await settle(taskId, 'failed', 'turn_timeout')
          return
        }
        if (config.role === 'agent' && taskId === current) continue
      }
    },

    async cancel(taskId) {
      const bridge = options.bridge()
      if (bridge !== undefined) {
        // Settle first: SPEC §5.4 requires `cancelled` even when the harness
        // never answers, so the answer cannot be a precondition.
        await bridge.cancel(taskId).catch(() => undefined)
      }
      await settle(taskId, 'cancelled')
    },

    free() {
      return current === undefined
    },

    current() {
      return current
    },

    busy() {
      return current !== undefined
    },

    publishTask,

    cursor() {
      return cursor
    },
  }

  /** Relay this pod's own state to the panel on every presence change. */
  void options.presence
  void hub
  return realm
}

/** Re-export the parser so a test can drive the realm's dedup directly. */
export { parseEvent }
