/**
 * Restart policy shared by app devservers and the DSH process.
 *
 * SPEC §6.1 / §10.1: backoff 1s, 2s, 4s, 8s, 16s, capped at 30s, and never more
 * than 10 restarts in 10 minutes before the supervised thing is reported as a
 * crash loop. The policy is a pure function of timestamps so it is testable
 * without spawning anything.
 * @module @builder/supervisor/backoff
 */

/** Tunable crash-loop policy. */
export interface BackoffPolicy {
  /** Backoff for the first restart, in milliseconds. */
  initialDelayMs: number
  /** Doubling factor. */
  factor: number
  /** Ceiling for a single delay. */
  maxDelayMs: number
  /** Restart budget inside the window. */
  maxRestarts: number
  /** Sliding window length, in milliseconds. */
  windowMs: number
}

/** The policy both supervisors use. */
export const DEFAULT_BACKOFF: BackoffPolicy = {
  initialDelayMs: 1000,
  factor: 2,
  maxDelayMs: 30_000,
  maxRestarts: 10,
  windowMs: 10 * 60_000,
}

/** Decision for one restart request. */
export type RestartDecision =
  | { action: 'restart'; delayMs: number; attempt: number }
  | { action: 'crash_loop'; delayMs: 0; attempt: number; restarts: number }

/**
 * Sliding-window restart tracker.
 *
 * `record()` must be called when a process actually starts; `decide()` computes
 * the delay for the next restart and whether the budget is exhausted.
 */
export class RestartTracker {
  private readonly policy: BackoffPolicy
  private readonly now: () => number
  private restarts: number[] = []
  private attempts = 0

  constructor(policy: BackoffPolicy = DEFAULT_BACKOFF, now: () => number = Date.now) {
    this.policy = policy
    this.now = now
  }

  /** Record one restart at the current instant and prune the window. */
  record(): void {
    const at = this.now()
    this.attempts += 1
    this.restarts.push(at)
    this.restarts = this.restarts.filter(time => at - time <= this.policy.windowMs)
  }

  /**
   * Decide the next restart.
   * @returns the delay, the attempt number, or a crash-loop verdict.
   */
  decide(): RestartDecision {
    const at = this.now()
    this.restarts = this.restarts.filter(time => at - time <= this.policy.windowMs)
    const attempt = this.attempts + 1
    if (this.restarts.length >= this.policy.maxRestarts) {
      return { action: 'crash_loop', delayMs: 0, attempt, restarts: this.restarts.length }
    }
    const exponent = Math.min(this.restarts.length, 10)
    const delayMs = Math.min(
      this.policy.initialDelayMs * this.policy.factor ** exponent,
      this.policy.maxDelayMs,
    )
    return { action: 'restart', delayMs, attempt }
  }

  /** Reset after a healthy period or an explicit operator restart. */
  reset(): void {
    this.restarts = []
    this.attempts = 0
  }

  /** How many restarts remain inside the window. */
  get remaining(): number {
    const at = this.now()
    const recent = this.restarts.filter(time => at - time <= this.policy.windowMs)
    return Math.max(0, this.policy.maxRestarts - recent.length)
  }
}

/**
 * Compute a backoff delay from a restart count (pure helper for tests and docs).
 * @param restarts - how many restarts already happened in the window.
 * @param policy - the policy to apply.
 * @returns the delay in milliseconds.
 */
export function backoffDelay(restarts: number, policy: BackoffPolicy = DEFAULT_BACKOFF): number {
  return Math.min(policy.initialDelayMs * policy.factor ** Math.min(restarts, 10), policy.maxDelayMs)
}
