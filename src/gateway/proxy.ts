/**
 * The app origin proxy (SPEC §6.4, §8.1).
 *
 * `everything else` on a pod's origin is that pod's primary repository
 * devserver. The header hygiene is the vendored `packages/proxy/src/headers.ts`:
 * an allow-list of request headers, `x-forwarded-*` replaced rather than
 * appended, absolute upstream locations rewritten to the external origin, and
 * hop-by-hop headers dropped in both directions.
 *
 * Two things this file deliberately does not do:
 *
 * - **No reload injection.** The app owns its reload signal; the gateway passes
 *   bytes through and never rewrites an HTML body. The launcher is a separate
 *   concern, injected only for a document navigation, by {@link forwardRequest}
 *   when the caller asked for it.
 * - **No retry.** A devserver that is not ready is the gateway's `503` page, not
 *   a proxy error with a blank frame.
 * @module @kab/node/gateway/proxy
 */

import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { connect, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'
import { buildForwardHeaders, buildResponseHeaders, isNavigation } from '#proxy'
import type { SinkLogger } from '../log.ts'

/** Where the preview devserver listens. */
export interface PreviewTarget {
  host: string
  port: number
}

/** What the proxy needs from the request. */
export interface ProxyContext {
  /** External origin the browser used, e.g. `https://notes-dev1.feavy.world`. */
  externalOrigin: string
  /** Upstream authority, `127.0.0.1:4100`. */
  upstreamAuthority: string
  /** `http` or `https`, from the listener and `x-forwarded-proto`. */
  externalProto: string
  /** Client address, for `x-forwarded-for`. */
  remoteAddress?: string
  /** Bridge logger. */
  logger: SinkLogger
  /** Upstream connect timeout. */
  connectTimeoutMs?: number
  /** Replace the request target (path and query) before forwarding. */
  pathOverride?: string
  /**
   * Rewrite an HTML document before it reaches the browser.
   *
   * Used for the launcher, which is the only thing this gateway adds to the
   * app's own page (SPEC §8.1). Runs only for a document navigation, and only
   * when the body is small enough to buffer; a document that is not eligible is
   * streamed untouched rather than truncated.
   */
  documentTransform?: (html: string) => string
}

/** Largest document the proxy will buffer to inject the launcher. */
export const MAX_TRANSFORM_BYTES = 2 * 1024 * 1024

/**
 * Forward one request to the app's devserver.
 * @param req - inbound request.
 * @param res - inbound response.
 * @param target - loopback devserver.
 * @param context - externals, logger, and the optional document transform.
 */
export async function forwardRequest(
  req: IncomingMessage,
  res: ServerResponse,
  target: PreviewTarget,
  context: ProxyContext,
): Promise<void> {
  const navigation = isNavigation({
    ...(typeof req.headers['sec-fetch-dest'] === 'string' ? { fetchDest: req.headers['sec-fetch-dest'] } : {}),
    ...(typeof req.headers.accept === 'string' ? { accept: req.headers.accept } : {}),
  })
  const transform = context.documentTransform !== undefined && navigation
  const headers = buildForwardHeaders(req.headers, {
    externalOrigin: context.externalOrigin,
    upstreamAuthority: context.upstreamAuthority,
    externalProto: context.externalProto,
    ...(context.remoteAddress === undefined ? {} : { remoteAddress: context.remoteAddress }),
    // A document may be buffered to inject the launcher, so the upstream must
    // hand it over uncompressed; everything else is passed through as-is.
    navigation: transform,
  })
  const path = context.pathOverride ?? req.url ?? '/'
  await new Promise<void>((resolve) => {
    const upstream = httpRequest({ host: target.host, port: target.port, method: req.method, path, headers }, (response) => {
      const type = response.headers['content-type'] ?? ''
      const isDocument = transform && typeof type === 'string' && type.includes('text/html') && response.statusCode !== 204
      if (!isDocument) {
        const responseHeaders = buildResponseHeaders(response.headers, {
          bodyModified: false,
          externalOrigin: context.externalOrigin,
          upstreamAuthority: context.upstreamAuthority,
        })
        res.writeHead(response.statusCode ?? 502, responseHeaders)
        response.pipe(res)
        response.on('end', () => { resolve() })
        response.on('error', (error: Error) => {
          context.logger.warn({ event: 'preview.upstream_error', message: `preview: upstream response failed: ${error.message}` })
          res.destroy()
          resolve()
        })
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      response.on('data', (chunk: Buffer) => {
        size += chunk.byteLength
        if (size <= MAX_TRANSFORM_BYTES) chunks.push(chunk)
      })
      response.on('end', () => {
        if (size > MAX_TRANSFORM_BYTES) {
          // Too large to rewrite: relay what was read and stop, rather than
          // serving half a document. The app is still readable, just without
          // the launcher on this one navigation.
          context.logger.warn({
            event: 'preview.transform.skipped',
            message: `the document at ${path} is ${size} bytes, larger than ${MAX_TRANSFORM_BYTES}; passed through without the launcher`,
          })
          const responseHeaders = buildResponseHeaders(response.headers, {
            bodyModified: true,
            externalOrigin: context.externalOrigin,
            upstreamAuthority: context.upstreamAuthority,
          })
          res.writeHead(response.statusCode ?? 200, responseHeaders)
          res.end(Buffer.concat(chunks))
          resolve()
          return
        }
        const encoding = String(response.headers['content-encoding'] ?? '').toLowerCase()
        let body: Buffer
        try {
          body = Buffer.concat(chunks)
          if (encoding === 'gzip') body = gunzipSync(body)
          else if (encoding === 'deflate') body = inflateSync(body)
          else if (encoding === 'br') body = brotliDecompressSync(body)
        } catch {
          body = Buffer.concat(chunks)
        }
        const html = context.documentTransform?.(body.toString('utf8')) ?? body.toString('utf8')
        const responseHeaders = buildResponseHeaders(response.headers, {
          bodyModified: true,
          externalOrigin: context.externalOrigin,
          upstreamAuthority: context.upstreamAuthority,
        })
        const out = Buffer.from(html, 'utf8')
        res.writeHead(response.statusCode ?? 200, { ...responseHeaders, 'content-length': String(out.byteLength) })
        res.end(out)
        resolve()
      })
      response.on('error', (error: Error) => {
        context.logger.warn({ event: 'preview.upstream_error', message: `preview: upstream response failed: ${error.message}` })
        res.destroy()
        resolve()
      })
    })
    upstream.setTimeout(context.connectTimeoutMs ?? 5_000, () => {
      upstream.destroy(new Error('the devserver did not answer in time'))
    })
    upstream.on('error', (error: Error) => {
      context.logger.warn({
        event: 'preview.unreachable',
        message: `preview: devserver ${context.upstreamAuthority} unreachable: ${error.message}`,
      })
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(`the preview devserver at ${context.upstreamAuthority} did not answer\n`)
      } else {
        res.destroy()
      }
      resolve()
    })
    req.pipe(upstream)
    req.on('error', () => { upstream.destroy(); resolve() })
  })
}

/**
 * Forward a WebSocket upgrade to the preview devserver.
 *
 * A raw socket pipe, so a framework's HMR socket works unchanged. There is no
 * frame inspection and no rewriting: the app's reload channel is its own.
 * @param req - inbound upgrade request.
 * @param socket - inbound socket.
 * @param head - bytes already read.
 * @param target - devserver address.
 * @returns true when the pipe was established.
 */
export function forwardUpgrade(
  req: IncomingMessage,
  socket: Socket | Duplex,
  head: Buffer,
  target: PreviewTarget,
): boolean {
  const upstream = connect(target.port, target.host, () => {
    const lines = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1`]
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      if (Array.isArray(value)) for (const item of value) lines.push(`${name}: ${item}`)
      else lines.push(`${name}: ${value}`)
    }
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
    if (head.length > 0) upstream.write(head)
    upstream.pipe(socket)
    socket.pipe(upstream)
  })
  upstream.on('error', () => { socket.destroy() })
  socket.on('error', () => { upstream.destroy() })
  return true
}
