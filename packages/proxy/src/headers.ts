/**
 * Header hygiene for the gateway's loopback proxying (SPEC v2 §6.4, §3.5).
 *
 * Lifted from v1 `packages/proxy/src/headers.ts` unchanged in behaviour: the
 * rules are pure functions so they can be unit-tested without sockets — which
 * request headers survive, which are rewritten, and how upstream response
 * headers are corrected.
 *
 * v2 drops the HTML injection module (the app owns its reload, §6.4), so this
 * file is the whole of the vendored proxy.
 * @module @kab/proxy/headers
 */

import type { IncomingHttpHeaders } from 'node:http'

/** Hop-by-hop headers a proxy must never forward in either direction. */
export const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/**
 * Request headers forwarded to a devserver.
 *
 * `accept-encoding` is present here and removed later for navigation requests
 * only (see {@link buildForwardHeaders}).
 */
const FORWARDED_REQUEST_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'authorization',
  'cache-control',
  'content-type',
  'content-length',
  'cookie',
  'if-match',
  'if-modified-since',
  'if-none-match',
  'if-range',
  'if-unmodified-since',
  'pragma',
  'range',
  'user-agent',
  'x-request-id',
])

/** Browser navigation markers used to decide whether a response is a document. */
export interface NavigationHints {
  /** `sec-fetch-dest` when present. */
  fetchDest?: string
  /** `accept` header when present. */
  accept?: string
}

/**
 * Whether a request is a document navigation (so `accept-encoding` must be
 * dropped: the body may be inspected by the devserver's own tooling and a
 * compressed document is not a document anyone can read in a `503` page).
 * @param hints - the two headers that decide it.
 * @returns true for navigations.
 */
export function isNavigation(hints: NavigationHints): boolean {
  if (hints.fetchDest === 'document' || hints.fetchDest === 'iframe') return true
  if (hints.accept === undefined) return false
  return hints.accept.includes('text/html')
}

/**
 * Build the header set sent upstream.
 *
 * - Only allow-listed headers plus `host`, `origin`, `referer` are copied.
 * - `origin`/`referer` are rewritten to the app origin the browser used, so a
 *   devserver's own origin check sees a consistent value.
 * - `x-forwarded-*` is always replaced, never appended.
 * @param headers - inbound request headers.
 * @param options - external origin, upstream authority, and navigation flag.
 * @returns a flat header record suitable for `http.request`.
 */
export function buildForwardHeaders(
  headers: IncomingHttpHeaders,
  options: {
    /** `https://notes-dev1.feavy.world` — the origin the browser used. */
    externalOrigin: string
    /** `127.0.0.1:4100` — the devserver authority. */
    upstreamAuthority: string
    /** `http` or `https`, from `x-forwarded-proto` or the listener. */
    externalProto: string
    /** Remote address of the browser. */
    remoteAddress?: string
    /** True for document navigations. */
    navigation: boolean
    /** Overrides `host` (the DSH mount rewrites it). */
    hostOverride?: string
    /** Overrides `origin` (the DSH mount rewrites it). */
    originOverride?: string
  },
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue
    if (HOP_BY_HOP.has(name)) continue
    if (name.startsWith('x-forwarded-')) continue
    if (name === 'host' || name === 'origin' || name === 'referer') continue
    // A WebSocket handshake is only valid with these forwarded verbatim; the
    // upgrade path sets `connection`/`upgrade` itself afterwards.
    if (name.startsWith('sec-websocket-')) {
      out[name] = value
      continue
    }
    if (!FORWARDED_REQUEST_HEADERS.has(name) && !name.startsWith('if-')) continue
    out[name] = value
  }
  if (options.navigation) delete out['accept-encoding']
  out.host = options.hostOverride ?? options.upstreamAuthority
  if (options.originOverride !== undefined) {
    out.origin = options.originOverride
  } else if (headers.origin !== undefined) {
    out.origin = options.externalOrigin
  }
  if (headers.referer !== undefined) {
    out.referer = rewriteAbsoluteUpstream(headers.referer, options.upstreamAuthority, options.externalOrigin)
      ?? headers.referer
  }
  out['x-forwarded-proto'] = options.externalProto
  out['x-forwarded-host'] = new URL(options.externalOrigin).host
  if (options.remoteAddress !== undefined) out['x-forwarded-for'] = options.remoteAddress
  return out
}

/**
 * Rewrite an absolute URL that points at the upstream back to the app origin.
 * @param value - `location`, `refresh`, or `referer` value.
 * @param upstreamAuthority - `127.0.0.1:4100`.
 * @param externalOrigin - `https://notes-dev1.feavy.world`.
 * @returns the rewritten value, or undefined when no rewrite applies.
 */
export function rewriteAbsoluteUpstream(
  value: string,
  upstreamAuthority: string,
  externalOrigin: string,
): string | undefined {
  const patterns = [
    `http://${upstreamAuthority}`,
    `https://${upstreamAuthority}`,
    `//${upstreamAuthority}`,
  ]
  for (const prefix of patterns) {
    if (value.startsWith(prefix)) {
      const rest = value.slice(prefix.length)
      return `${externalOrigin}${rest.startsWith('/') ? '' : '/'}${rest}`
    }
  }
  return undefined
}

/**
 * Correct response headers for a body the proxy forwarded untouched.
 *
 * `bodyModified` exists because the manager image's DSH mount rewrites a body;
 * the agent gateway never does (no reload injection), so it always passes
 * `false` and the upstream `content-encoding`/`content-length` survive verbatim.
 * @param headers - upstream response headers.
 * @param options - whether the body changed, its new length, external origin.
 * @returns headers safe to send to the browser.
 */
export function buildResponseHeaders(
  headers: IncomingHttpHeaders,
  options: {
    /** The proxy modified the body: drop length/encoding. */
    bodyModified: boolean
    /** Exact new body length when known. */
    bodyLength?: number
    /** External origin for absolute-location rewriting. */
    externalOrigin: string
    /** Upstream authority for absolute-location rewriting. */
    upstreamAuthority: string
  },
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue
    if (HOP_BY_HOP.has(name)) continue
    if (name === 'content-length' || name === 'content-encoding') continue
    if (name === 'location' || name === 'refresh') continue
    out[name] = value
  }
  if (options.bodyModified) {
    // A rewritten body is identity-encoded; the browser must not try to decode it.
    out['content-length'] = String(options.bodyLength ?? 0)
  } else {
    // An untouched body keeps the upstream bytes exactly, so its declared
    // encoding stays valid whether or not a length was advertised: a chunked
    // gzip response carries no `content-length` and still needs the header.
    // Dropping it makes the browser execute compressed bytes as source.
    if (headers['content-encoding'] !== undefined) out['content-encoding'] = headers['content-encoding']
    if (headers['content-length'] !== undefined) out['content-length'] = headers['content-length']
    else if (options.bodyLength !== undefined) out['content-length'] = String(options.bodyLength)
  }
  const location = headers.location
  if (location !== undefined && typeof location === 'string') {
    out.location = rewriteAbsoluteUpstream(location, options.upstreamAuthority, options.externalOrigin)
      ?? location
  }
  const refresh = headers.refresh
  if (refresh !== undefined && typeof refresh === 'string') {
    // `5;url=http://127.0.0.1:4100/x` is legal and must be rewritten too.
    out.refresh = refresh.replace(
      /url=([^\s;]+)/i,
      (_match, url: string) => `url=${rewriteAbsoluteUpstream(url, options.upstreamAuthority, options.externalOrigin) ?? url}`,
    )
  }
  return out
}

/**
 * Rewrite `Set-Cookie` `Path` attributes (used by a mounted prefix).
 *
 * Not used by the agent gateway (nothing is mounted under a prefix here), but
 * kept with the vendored module so the manager copy and this one stay identical;
 * a test asserts the shared-code version, not the call sites.
 * @param cookies - `set-cookie` values.
 * @param prefix - mount prefix such as `/_dsh/`.
 * @returns rewritten cookie strings.
 */
export function rewriteCookiePaths(cookies: readonly string[], prefix: string): string[] {
  return cookies.map(cookie => {
    if (/(^|;)\s*path=/i.test(cookie)) {
      return cookie.replace(/(^|;)(\s*)path=[^;]*/i, `$1$2Path=${prefix}`)
    }
    return `${cookie}; Path=${prefix}`
  })
}
