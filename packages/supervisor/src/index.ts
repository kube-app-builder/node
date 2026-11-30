/**
 * `@kab/supervisor` — process supervision for the preview devserver (and, from
 * phase 3, the harness child).
 *
 * Vendored copy of the v1 `packages/supervisor` with `app.ts` reduced to the
 * single-child case: v2 supervises exactly one preview devserver per agent pod.
 * `SHARED_CODE_VERSION` is the constant both image repositories assert.
 * @module @kab/supervisor
 */

/**
 * Version of the vendored shared modules (proxy, supervisor, agents-md).
 *
 * The manager repository carries the same number; a test in both repositories
 * asserts it so a diverging copy is a red check rather than a silent drift
 * (PLAN.md D9, §3).
 */
export const SHARED_CODE_VERSION = 1

export {
  backoffDelay,
  DEFAULT_BACKOFF,
  RestartTracker,
  type BackoffPolicy,
  type RestartDecision,
} from './backoff.ts'

export { LogRing, stripAnsi, truncateBytes, type LogRingOptions, type RingLine } from './ring.ts'

export {
  pidOnPort,
  probeHttp,
  probePort,
  waitForFreePort,
  waitForPortFree,
  type PortProbe,
} from './ports.ts'
