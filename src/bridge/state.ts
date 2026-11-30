/**
 * Bridge state derivation (SPEC v2 §6.5).
 *
 * `state` MUST be derived from the harness, not from the last manager request:
 * `idle` when no turn is active and the queue is empty, `working` otherwise.
 * The single source is the event log plus the driver's `status()`; nothing here
 * caches a "last request" flag that a poll could accidentally set.
 *
 * The Phase 1 sequence the tests prove is:
 *
 * ```
 * starting  ->  idle  (driver ready, no session, empty log)
 * idle      ->  working  (POST a message: the stub driver mints a status event)
 * working   ->  idle  (the minted event settles the turn)
 * ```
 *
 * A pod whose driver is not ready is `starting`, never `idle`: the manager MUST
 * NOT delegate to an agent before its bridge answers (SPEC §5.3), and a false
 * `idle` is what would let it.
 * @module @kab/agent/bridge/state
 */

import type { EventLog } from './events.ts'
import type { HarnessDriver } from '../harness/driver.ts'

/** The two states SPEC §6.5 allows an answering bridge to report. */
export type BridgeState = 'starting' | 'idle' | 'working'

/** The full derived state, with the reasons a caller can log. */
export interface DerivedState {
  state: BridgeState
  /** Tasks accepted and not settled; equals the queue depth. */
  queueDepth: number
  /** Why the derivation landed where it did, for the startup log and tests. */
  reason: string
}

/**
 * Derive the bridge state.
 *
 * Order matters: a not-ready driver wins over everything, because the manager
 * uses this field to decide whether it may send work at all. Then any open turn
 * or accepted-but-unsettled task makes it `working`; otherwise `idle`.
 * @param driver - the live driver.
 * @param events - the bridge event log (the single source for task state).
 * @returns the state, the queue depth, and a reason.
 */
export function deriveState(driver: HarnessDriver, events: EventLog): DerivedState {
  const status = driver.status()
  if (!status.ready) {
    return {
      state: 'starting',
      queueDepth: 0,
      reason: status.reason ?? `driver "${driver.kind}" is not ready`,
    }
  }
  const pending = events.pendingTasks()
  if (pending.length > 0) {
    return {
      state: 'working',
      queueDepth: pending.length,
      reason: `${pending.length} pending task(s): ${pending.slice(0, 3).join(', ')}`,
    }
  }
  if (events.activeTasks > 0) {
    return { state: 'working', queueDepth: events.activeTasks, reason: 'a turn is active' }
  }
  // A driver that holds a task the log has no event for yet is still working.
  // The DSH driver accepts a message, hands it to `session/prompt`, and only
  // learns the turn started from `session/wait`/`session/events`; without this
  // the bridge would answer `idle` in that window and the manager could
  // dispatch a second task to an agent that is already busy (SPEC §5.4, §7.1).
  if (status.queueDepth > 0) {
    return { state: 'working', queueDepth: status.queueDepth, reason: `the driver reports ${status.queueDepth} queued task(s)` }
  }
  return { state: 'idle', queueDepth: 0, reason: 'no active turn and an empty queue' }
}
