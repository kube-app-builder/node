/**
 * `@kab/proxy` — header hygiene for the preview proxy.
 *
 * Vendored copy of v1 `packages/proxy`, minus HTML injection: the v2 gateway
 * never rewrites a preview response body (SPEC §6.4: the app owns its reload).
 * @module @kab/proxy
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
  buildForwardHeaders,
  buildResponseHeaders,
  HOP_BY_HOP,
  isNavigation,
  rewriteAbsoluteUpstream,
  rewriteCookiePaths,
} from './headers.ts'
