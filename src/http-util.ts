/**
 * Small HTTP helpers shared by the manager's endpoints (SPEC §9).
 *
 * Lifted from v1 unchanged in behaviour: JSON/error/text writers, a bounded body
 * reader, cookie parsing, and the same-origin check every write goes through.
 * @module @kab/manager/http-util
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

/** JSON body cap for the manager API; every document it accepts is small. */
export const MAX_JSON_BODY = 1024 * 1024

/** One API error body. */
export interface ApiErrorBody {
  error: string
  message: string
  details?: Record<string, unknown>
}

/**
 * Send a JSON response.
 * @param res - response to write.
 * @param status - HTTP status.
 * @param value - JSON-serializable body.
 * @param headers - extra headers.
 */
export function sendJson(
  res: ServerResponse,
  status: number,
  value: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) {
    res.end()
    return
  }
  const body = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
    ...headers,
  })
  res.end(body)
}

/**
 * Send a JSON error.
 * @param res - response to write.
 * @param status - HTTP status.
 * @param code - stable machine code.
 * @param message - human text.
 * @param details - extra structured detail.
 */
export function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): void {
  const body: ApiErrorBody = { error: code, message }
  if (details !== undefined) body.details = details
  sendJson(res, status, body)
}

/**
 * Send a plain-text / HTML response with a status.
 * @param res - response to write.
 * @param status - HTTP status.
 * @param contentType - content type header.
 * @param body - response body.
 * @param headers - extra headers.
 */
export function sendText(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: string,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) {
    res.end()
    return
  }
  const buffer = Buffer.from(body, 'utf8')
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': String(buffer.byteLength),
    'cache-control': 'no-store',
    ...headers,
  })
  res.end(buffer)
}

/** Read a request body as UTF-8 text with a byte cap. */
export async function readBody(req: IncomingMessage, limit = MAX_JSON_BODY): Promise<string> {
  const declared = req.headers['content-length']
  if (declared !== undefined && Number(declared) > limit) {
    throw Object.assign(new Error('request body too large'), { status: 413 })
  }
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    total += buffer.byteLength
    if (total > limit) throw Object.assign(new Error('request body too large'), { status: 413 })
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Read and parse a JSON body; a malformed body is a 400. */
export async function readJson<T = unknown>(req: IncomingMessage, limit = MAX_JSON_BODY): Promise<T> {
  const text = await readBody(req, limit)
  if (text.trim() === '') throw Object.assign(new Error('empty request body'), { status: 400 })
  try {
    return JSON.parse(text) as T
  } catch {
    throw Object.assign(new Error('request body is not valid JSON'), { status: 400 })
  }
}

/** Parse a `Cookie` header into a name→value map. */
export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>()
  if (header === undefined) return out
  for (const segment of header.split(';')) {
    const at = segment.indexOf('=')
    if (at === -1) continue
    const name = segment.slice(0, at).trim()
    if (name === '') continue
    out.set(name, segment.slice(at + 1).trim())
  }
  return out
}

/**
 * Same-origin check for write endpoints (SPEC §9).
 *
 * Accepts `sec-fetch-site: same-origin` or an `Origin` whose host equals the
 * request host. `none` (a direct address-bar visit) is also allowed because the
 * builder cookie still has to be present.
 * @param req - inbound request.
 * @param host - normalized request host.
 * @returns true when the request is same-origin.
 */
export function isSameOrigin(req: IncomingMessage, host: string): boolean {
  const site = req.headers['sec-fetch-site']
  if (typeof site === 'string' && (site === 'same-origin' || site === 'none')) return true
  const origin = req.headers.origin
  if (typeof origin !== 'string') return false
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase()
  } catch {
    return false
  }
}

/** A short URL-safe id, used for correlation ids. */
export function shortId(): string {
  return Math.random().toString(36).slice(2, 10)
}


/** Escape a value for an HTML text node or a double-quoted attribute. */
export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}
