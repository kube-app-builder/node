/**
 * The harness's own web UI, proxied to a browser (SPEC §7.2, §8.1).
 *
 * `dsh web` is a real web application: it serves the conversation, the composer,
 * the tool rows, the reasoning disclosure, and the whole visual language the
 * project asks its builder to look like. Every pod already runs that program —
 * the bridge drives it over RPC — so the honest way to show a person the
 * conversation is to let them open the same UI the harness renders.
 *
 * Two things stand between a browser and that UI:
 *
 * 1. **It listens on `127.0.0.1`** inside the pod, so nothing outside can reach
 *    it. This proxy forwards to it.
 * 2. **It requires a cookie.** `dsh web` prints a one-shot launch token and
 *    trades it at `GET /connect?token=…` for a `dsh-auth-<random>` cookie. The
 *    token must never reach a browser (it is the harness's whole
 *    authentication), so this proxy performs the exchange *server-side* and sets
 *    the resulting cookie on the browser's origin. The token stays in the
 *    process.
 *
 * The upstream's own `Host` is irrelevant to it and its absolute redirects point
 * at `127.0.0.1:<port>`, so responses are rewritten to the mount prefix. That
 * rewrite is deliberately narrow: only `location`, only absolute URLs on the
 * upstream origin, and never a body — DSH's client is same-origin and asks for
 * its assets relatively.
 * @module @kab/node/gateway/harness-ui
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { request as httpRequest } from 'node:http'
import { firstCookiePair } from '../harness/dsh.ts'
import type { SinkLogger } from '../log.ts'

/** The mount prefix a browser uses. */
export const UI_PREFIX = '/_ui'

/** Headers that must not cross the proxy in either direction. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/** What the mount needs. */
export interface HarnessUiOptions {
  /** The loopback origin of the harness, or undefined before it is ready. */
  baseUrl: () => string | undefined
  /**
   * Mint a cookie for the upstream.
   *
   * Implemented by the driver's client, which holds the launch token in memory.
   * It is called once per browser session, not once per request: the cookie is
   * then the browser's, and this proxy only relays it.
   * @returns the `name=value` pair, or undefined when the harness cannot mint one.
   */
  mintCookie: () => Promise<string | undefined>
  logger: SinkLogger
  connectTimeoutMs?: number
}

/** The mount. */
export interface HarnessUi {
  handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<void>
  upgrade(req: IncomingMessage, socket: Socket, head: Buffer, path: string): Promise<void>
}

/** Capitalise a header name the way Node's own headers object does. */
function titleCase(name: string): string {
  return name.replace(/(^|-)([a-z])/g, (_match, dash: string, letter: string) => `${dash}${letter.toUpperCase()}`)
}

/**
 * Rewrite an absolute redirect on the upstream origin to the mount prefix.
 * @param value - the `location` header.
 * @param base - `http://127.0.0.1:<port>`.
 * @param prefix - `/_ui`.
 * @returns the rewritten value.
 */
export function rewriteRedirect(value: string, base: string, prefix: string): string {
  if (!value.startsWith(base)) return value
  const rest = value.slice(base.length)
  return rest.startsWith('/') ? `${prefix}${rest}` : `${prefix}/${rest}`
}

/**
 * Build the mount.
 * @param options - the harness's loopback origin and the cookie mint.
 * @returns the mount.
 */
export function createHarnessUi(options: HarnessUiOptions): HarnessUi {
  const { logger } = options

  /** The target for one request, or undefined before the harness is up. */
  function target(): { base: string; host: string; port: number } | undefined {
    const base = options.baseUrl()
    if (base === undefined) return undefined
    try {
      const url = new URL(base)
      return { base: `${url.protocol}//${url.host}`, host: url.hostname, port: Number(url.port === '' ? 80 : url.port) }
    } catch {
      return undefined
    }
  }

  async function proxy(req: IncomingMessage, res: ServerResponse, path: string, upgrade: false): Promise<void>
  async function proxy(req: IncomingMessage, socket: Socket, path: string, upgrade: true): Promise<void>
  async function proxy(
    req: IncomingMessage,
    destination: ServerResponse | Socket,
    path: string,
    upgrade: boolean,
  ): Promise<void> {
    const upstream = target()
    if (upstream === undefined) {
      if (upgrade) {
        ;(destination as Socket).end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n')
        return
      }
      const res = destination as ServerResponse
      res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end('<!doctype html><p>The harness is not running in this pod yet. The panel renders the bridge events.</p>')
      return
    }
    // The cookie is minted once per request only when the browser does not
    // already hold one; a browser that has it is relayed unchanged, so the
    // launch token is exchanged exactly once per browser session.
    const existing = cookieHeader(req)
    const minted = existing === undefined ? await options.mintCookie() : undefined
    const cookie = existing ?? minted
    const headers: Record<string, string | string[] | undefined> = {}
    for (const [name, value] of Object.entries(req.headers)) {
      if (HOP_BY_HOP.has(name)) continue
      if (name === 'host') continue
      headers[name] = value
    }
    if (cookie !== undefined) headers.cookie = cookie
    const relative = path.startsWith(UI_PREFIX) ? path.slice(UI_PREFIX.length) : path
    const upstreamPath = relative === '' ? '/' : relative
    const outbound = httpRequest({
      host: upstream.host,
      port: upstream.port,
      method: req.method,
      path: upstreamPath,
      headers,
      timeout: options.connectTimeoutMs ?? 10_000,
    })
    if (upgrade) {
      const socket = destination as Socket
      outbound.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
        const lines = [`HTTP/1.1 101 Switching Protocols`]
        for (const [name, value] of Object.entries(upstreamRes.headers)) {
          if (HOP_BY_HOP.has(name.toLowerCase())) continue
          lines.push(`${titleCase(name)}: ${Array.isArray(value) ? value.join(', ') : value ?? ''}`)
        }
        socket.write(`${lines.join('\r\n')}\r\n\r\n`)
        if (upstreamHead.length > 0) socket.write(upstreamHead)
        upstreamSocket.pipe(socket)
        socket.pipe(upstreamSocket)
        upstreamSocket.on('error', () => socket.destroy())
        socket.on('error', () => upstreamSocket.destroy())
        upstreamSocket.on('close', () => socket.destroy())
        socket.on('close', () => upstreamSocket.destroy())
      })
      outbound.on('response', (upstreamRes) => {
        // The harness refused the upgrade: relay its answer rather than hanging.
        socket.write(`HTTP/1.1 ${upstreamRes.statusCode ?? 502} ${upstreamRes.statusMessage ?? 'Bad Gateway'}\r\n`)
        for (const [name, value] of Object.entries(upstreamRes.headers)) {
          if (HOP_BY_HOP.has(name.toLowerCase())) continue
          socket.write(`${titleCase(name)}: ${Array.isArray(value) ? value.join(', ') : value ?? ''}\r\n`)
        }
        socket.write('\r\n')
        upstreamRes.pipe(socket)
      })
      outbound.on('error', (error: Error) => {
        logger.warn({ event: 'harness.ui.error', message: `the harness UI upgrade failed: ${error.message}` })
        socket.destroy()
      })
      req.pipe(outbound)
      return
    }
    const res = destination as ServerResponse
    outbound.on('response', (upstreamRes) => {
      const headersOut: Record<string, string | string[]> = {}
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        if (HOP_BY_HOP.has(name.toLowerCase())) continue
        headersOut[name] = Array.isArray(value) ? value : value ?? ''
      }
      const location = upstreamRes.headers.location
      if (typeof location === 'string') headersOut.location = rewriteRedirect(location, upstream.base, UI_PREFIX)
      res.writeHead(upstreamRes.statusCode ?? 502, headersOut)
      upstreamRes.pipe(res)
    })
    outbound.on('error', (error: Error) => {
      logger.warn({ event: 'harness.ui.error', message: `the harness UI request failed: ${error.message}` })
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end('<!doctype html><p>The harness did not answer. The panel still serves the bridge events.</p>')
      } else {
        res.destroy()
      }
    })
    req.pipe(outbound)
  }

  return {
    async handle(req, res, path) {
      await proxy(req, res, path, false)
    },
    async upgrade(req, socket, head, path) {
      void head
      await proxy(req, socket, path, true)
    },
  }
}

/** The browser's harness cookie header, when it already holds one. */
function cookieHeader(req: IncomingMessage): string | undefined {
  const header = req.headers.cookie
  if (typeof header !== 'string' || header === '') return undefined
  // `firstCookiePair` expects the header values that may carry the harness
  // cookie; a browser with any `dsh-auth-*` cookie is relayed as-is.
  return firstCookiePair([header]) ?? header
}
