/**
 * Path classification for a node origin (SPEC §3.5, §7.5, §9).
 *
 * One function decides which subsystem owns a path, so the server never
 * re-derives it and a prefix cannot be half-handled in two places. Matching is by
 * whole path segment: `/_builderx` is not `/_builder`.
 *
 * **The application owns the origin root.** A person who types a pod's hostname
 * lands on the primary repository's devserver, exactly as they would without a
 * gateway, and the builder is a panel the launcher opens over it (SPEC §8.1). The
 * gateway's own surface therefore lives under prefixes the app cannot claim:
 *
 * | Prefix | Owner |
 * |---|---|
 * | `/_builder/api` | the JSON API (§9) |
 * | `/_builder` | the panel, its assets, and its status page |
 * | `/_harness` | the local bridge (§6.5) |
 * | `/_ui` | the harness's own web UI (§7.2) |
 * | `/_dsh` | the same UI under the name v2 used |
 * | `/_code` | the local code-server (§8.5.1) |
 * | everything else | the application |
 *
 * `/_agents` and `/_preview` are **not** routes: they were the manager's proxies,
 * and there is no manager. The agent origin answers `404` for them exactly as it
 * did in v2, which keeps a link from an old page honest instead of forwarding it
 * to a pod the sender never named.
 * @module @kab/node/gateway/routes
 */

/** Prefix serving the panel, its API, and its assets. */
export const BUILDER_PREFIX = '/_builder'

/** The JSON API (SPEC §9). */
export const API_PREFIX = '/_builder/api'

/** The harness's own web UI (SPEC §7.2). */
export const UI_PREFIX = '/_ui'

/** The harness UI under v2's name, so an old bookmark still works. */
export const DSH_PREFIX = '/_dsh'

/** The local code-server (SPEC §8.5.1). */
export const CODE_PREFIX = '/_code'

/** The local harness bridge (SPEC §6.5). */
export const HARNESS_PREFIX = '/_harness'

/** Prefixes that exist only on a manager origin, answered `404` here. */
export const RETIRED_PREFIXES = ['/_agents', '/_preview'] as const

/** Every prefix the gateway reserves, in classification order. */
export const RESERVED_PREFIXES = [
  API_PREFIX,
  BUILDER_PREFIX,
  UI_PREFIX,
  DSH_PREFIX,
  CODE_PREFIX,
  HARNESS_PREFIX,
] as const

/** The owner of a request path. */
export type RouteOwner = 'api' | 'builder' | 'ui' | 'dsh' | 'code' | 'harness' | 'app'

/** One classified path. */
export interface ClassifiedPath {
  owner: RouteOwner
  /** Path after the owner prefix; `/` for a bare prefix. */
  rest: string
}

/**
 * Strip a mount prefix, matching whole segments only.
 * @param pathname - URL pathname.
 * @param prefix - reserved prefix.
 * @returns the remainder, or undefined when the path is not under the prefix.
 */
export function stripPrefix(pathname: string, prefix: string): string | undefined {
  if (pathname === prefix) return '/'
  if (pathname.startsWith(`${prefix}/`)) return pathname.slice(prefix.length)
  return undefined
}

/**
 * Classify one request path.
 *
 * The order is the contract: the API (the longest reserved prefix) first, then
 * the panel, then the harness mounts, then the editor, and everything left —
 * `/` included — is the application.
 * @param pathname - URL pathname.
 * @returns the owner and the remainder.
 */
export function classifyPath(pathname: string): ClassifiedPath {
  const apiRest = stripPrefix(pathname, API_PREFIX)
  if (apiRest !== undefined) return { owner: 'api', rest: apiRest }
  for (const [owner, prefix] of [
    ['builder', BUILDER_PREFIX],
    ['ui', UI_PREFIX],
    ['dsh', DSH_PREFIX],
    ['harness', HARNESS_PREFIX],
    ['code', CODE_PREFIX],
  ] as const) {
    const rest = stripPrefix(pathname, prefix)
    if (rest !== undefined) return { owner, rest }
  }
  return { owner: 'app', rest: pathname }
}

/** Whether a path names a retired manager-only mount (SPEC §8.6, removed). */
export function retiredPrefix(pathname: string): string | undefined {
  return RETIRED_PREFIXES.find(prefix => pathname === prefix || pathname.startsWith(`${prefix}/`))
}

/**
 * Sanitize a `/_builder/*` path segment into a file name under `public/`.
 *
 * The server resolves the result against the asset root and refuses anything that
 * escapes it, but the cheap rejection happens here: a `..`, an encoded separator,
 * or a NUL never reaches the filesystem call.
 * @param rest - path after `/_builder`, starting with `/`.
 * @returns a relative asset path, or undefined when it is not servable.
 */
export function assetPath(rest: string): string | undefined {
  let decoded: string
  try {
    decoded = decodeURIComponent(rest)
  } catch {
    return undefined
  }
  if (decoded === '' || decoded === '/') return 'index.html'
  const trimmed = decoded.startsWith('/') ? decoded.slice(1) : decoded
  if (trimmed === '' || trimmed.endsWith('/')) return undefined
  if (trimmed.includes('\u0000') || trimmed.includes('\\')) return undefined
  const segments = trimmed.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) return undefined
  return trimmed
}

/** Content types the panel needs; anything else is served as octets. */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  webp: 'image/webp',
  ico: 'image/x-icon',
  woff2: 'font/woff2',
  map: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
}

/**
 * Content type for one asset path.
 * @param path - relative asset path.
 * @returns the media type, defaulting to octets.
 */
export function contentTypeFor(path: string): string {
  const dot = path.lastIndexOf('.')
  if (dot === -1) return 'application/octet-stream'
  return CONTENT_TYPES[path.slice(dot + 1).toLowerCase()] ?? 'application/octet-stream'
}
