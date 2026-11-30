/**
 * The gateway's public surface (SPEC §3.5, §9).
 *
 * One import site for the binary and the tests, so a module rename cannot
 * silently leave half the server pointing at an old path.
 * @module @kab/node/gateway
 */

export {
  createGateway,
  defaultPublicDir,
  escapeHtml,
  launcherVersion,
  renderShell,
  renderWorkspaceOptions,
  workspaceList,
  NODE_VERSION,
  SECURITY_HEADERS,
  SSE_HEARTBEAT_MS,
  type Gateway,
  type GatewayOptions,
} from './server.ts'
export { createHarnessUi, UI_PREFIX, type HarnessUi } from './harness-ui.ts'
export { createPreview, type PreviewFacts, type PreviewMount } from './preview.ts'
export { forwardRequest, forwardUpgrade, type PreviewTarget, type ProxyContext } from './proxy.ts'
export { renderUnavailable } from './page.ts'
export {
  API_PREFIX,
  BUILDER_PREFIX,
  CODE_PREFIX,
  DSH_PREFIX,
  HARNESS_PREFIX,
  RESERVED_PREFIXES,
  RETIRED_PREFIXES,
  classifyPath,
  retiredPrefix,
  type ClassifiedPath,
  type RouteOwner,
} from './routes.ts'
