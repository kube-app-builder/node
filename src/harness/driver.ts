/**
 * The harness driver seam (SPEC v2 §7.1).
 *
 * A driver is the only component that knows a harness's wire format. It
 * implements, against one local process, the six operations the bridge exposes:
 * start, send, poll, cancel, status, reset. The bridge never speaks a harness's
 * native protocol, so switching a project's harness does not touch the manager
 * or the chat UI (PLAN.md D4).
 *
 * There are two drivers (SPEC §7.1):
 *
 * - `dsh` (default) — the real harness, in `./dsh.ts`. It is the only driver a
 *   released project runs.
 * - `stub` — a protocol-conformant diagnostic driver with no model behind it. It
 *   starts no process and says so, accepts a message, mints a single `status`
 *   event with its own wording ("no harness is attached …"), and never
 *   fabricates an `assistant` event. Inventing text would put a conversation in
 *   the manager's transcript that never happened.
 *
 * `createDriver` refuses a kind it cannot build by throwing
 * {@link DriverUnavailableError}; the process exits non-zero rather than serving
 * a bridge with no harness.
 * @module @kab/agent/harness/driver
 */

import type { BridgeEvent, EventKind, EventLog } from '../bridge/events.ts'
import type { SinkLogger } from '../log.ts'
import { DshDriver } from './dsh.ts'
import {
  DriverNotReadyError,
  DriverUnavailableError,
  type DriverKind,
  type DriverOptions,
  type HarnessDriver,
  type HarnessStatus,
  type SendResult,
} from './contract.ts'

export * from './contract.ts'

/**
 * The phase-1 driver: it answers status and accepts nothing that would look
 * like model output.
 *
 * `send()` does not fail: a bridge that refused every message would leave the
 * manager unable to distinguish "no harness yet" from "the bridge is broken".
 * Instead it appends one `status` event that says, verbatim, that no harness is
 * attached, and settles the task. That is the honest behaviour the spec asks
 * for — the manager shows the status line, not fabricated assistant text.
 */
export class StubDriver implements HarnessDriver {
  readonly kind = 'stub' as const
  private readonly events: EventLog
  private readonly log: SinkLogger
  private readonly cwd: string
  private sessionId: string
  private ready = false
  private startedAt?: string

  constructor(options: DriverOptions) {
    this.events = options.events
    this.log = options.logger
    this.cwd = options.cwd
    this.sessionId = `stub-${Math.random().toString(36).slice(2, 10)}`
  }

  /** Mark the stub ready; nothing is spawned. */
  async start(): Promise<void> {
    if (this.ready) return
    this.ready = true
    this.startedAt = new Date().toISOString()
    this.log.info({
      event: 'harness.ready',
      message: `harness driver "stub" ready (no harness process; cwd ${this.cwd})`,
      detail: { kind: this.kind, sessionId: this.sessionId, mode: 'stub' },
    })
  }

  /** The stub's own state; `queueDepth` is real, the queue is the event log. */
  status(): HarnessStatus {
    return {
      kind: this.kind,
      ready: this.ready,
      queueDepth: this.events.pendingTasks().length,
      sessionId: this.sessionId,
      ...(this.ready
        ? {}
        : { reason: 'the stub driver has not been started' }),
    }
  }

  /**
   * Accept one message without pretending a model answered it.
   * @param taskId - manager-minted id.
   * @param text - the message, echoed in the status line only.
   * @returns the session id and the minted status event.
   */
  async send(taskId: string, text: string): Promise<SendResult> {
    if (!this.ready) throw new DriverNotReadyError(this.kind, 'call start() first')
    const summary = text.length > 120 ? `${text.slice(0, 120)}…` : text
    const event = this.events.append(
      taskId,
      'status',
      `stub driver: turn started for ${JSON.stringify(summary)}; no harness is attached in phase 1, so there is no model output.`,
    )
    return { sessionId: this.sessionId, event }
  }

  /**
   * Finish an open stub turn, minting the `turn/end` status event.
   *
   * This is the stub's stand-in for a harness completing a turn, and it exists so
   * the state machine (`idle` → `working` → `idle`) is observable and testable
   * before a real harness exists. It mints a `status` event and nothing else: no
   * assistant text is ever fabricated. Phase 3's DSH driver replaces it with
   * `session/wait`'s `turn/end` mapping (SPEC §7.2).
   * @param taskId - the task whose turn should settle.
   * @returns true when the task had an open turn.
   */
  finish(taskId: string): boolean {
    if (!this.events.isTaskActive(taskId)) return false
    this.events.append(taskId, 'status', `stub driver: turn/end for ${taskId}; no harness is attached in phase 1.`)
    return true
  }

  /**
   * Read events after a cursor.
   * @param after - exclusive cursor.
   * @param waitMs - long-poll budget.
   * @returns the events and the next cursor.
   */
  async poll(after: number, waitMs: number): Promise<{ events: BridgeEvent[]; next: number }> {
    const result = await this.events.poll(after, waitMs)
    return { events: result.events, next: result.next }
  }

  /**
   * Cancel one task by appending the settling `status` event.
   * @param taskId - task id.
   * @returns true when the task had an open turn.
   */
  async cancel(taskId: string): Promise<boolean> {
    if (!this.events.isTaskActive(taskId)) return false
    this.events.append(taskId, 'status', `stub driver: turn/end (cancelled) for ${JSON.stringify(taskId)}`)
    return true
  }

  /** Start a fresh stub session; the event log is cleared with it. */
  async reset(): Promise<{ sessionId: string }> {
    this.events.clear()
    this.sessionId = `stub-${Math.random().toString(36).slice(2, 10)}`
    this.startedAt = new Date().toISOString()
    this.log.info({
      event: 'harness.reset',
      message: `harness driver "stub" started a fresh session`,
      detail: { kind: this.kind, sessionId: this.sessionId },
    })
    return { sessionId: this.sessionId }
  }

  /**
   * The stub harness renders no UI: there is no conversation to show.
   * @returns always undefined.
   */
  webUrl(): string | undefined {
    return undefined
  }

  /**
   * The stub harness issues no cookie.
   * @returns always undefined.
   */
  async mintCookie(): Promise<string | undefined> {
    return undefined
  }

  /** Nothing to stop. */
  async stop(): Promise<void> {
    this.ready = false
  }

  /** When the current session started. */
  get since(): string | undefined {
    return this.startedAt
  }
}

/** Every event kind the stub may mint, exported for the tests. */
export const STUB_EVENT_KINDS: readonly EventKind[] = ['status']

/**
 * Build the driver named by configuration (SPEC §7.1).
 *
 * `dsh` is the default and what a released project runs; `stub` stays available
 * as the documented diagnostic value. A build that cannot start its configured
 * driver throws instead of answering the protocol as if a harness were running.
 * @param kind - `dsh` or `stub`.
 * @param options - log, logger, port, cwd, and the `dsh` settings.
 * @returns the driver.
 * @throws {PermissionRefusedError} when `dsh` is asked to run with any approval policy but `never`.
 */
export function createDriver(kind: DriverKind, options: DriverOptions): HarnessDriver {
  if (kind === 'stub') return new StubDriver(options)
  if (kind === 'dsh') return new DshDriver(options)
  throw new DriverUnavailableError(
    kind,
    'kind "dsh" or "stub" (SPEC §7.1)',
    `"${String(kind)}" is not a harness driver`,
  )
}
