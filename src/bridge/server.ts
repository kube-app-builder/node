/**
 * The harness bridge HTTP service (SPEC v2 §6.5, exactly).
 *
 * Six endpoints under `/_harness/`, one handler shared by the two listeners the
 * pod runs — `127.0.0.1:8081` (SPEC §3.3) and the mount on the gateway's `8080`
 * (so the chart exposes one port). Both share one handler and one event log, so
 * a poll through either sees the same `seq` sequence.
 *
 * ```
 * GET  /_harness/status                    { protocolVersion, harness, state, agent, sessionId, cwd, queueDepth, devserverPort, since }
 * POST /_harness/messages                  { taskId, text, mode: "queue" } -> { taskId, accepted: true, sessionId }
 * GET  /_harness/messages?after=&wait=     { events: [{ seq, taskId, kind, text, at }], next }
 * GET  /_harness/tasks/{taskId}            { taskId, state, events[, truncated] }
 * POST /_harness/tasks/{taskId}/cancel     { taskId, cancelled }
 * POST /_harness/reset                     { sessionId }
 * ```
 *
 * Rules this file enforces:
 *
 * - **Auth on every request**: `authorization: bearer <KAB_HARNESS_TOKEN>`,
 *   compared with `crypto.timingSafeEqual` on equal-length buffers. A length
 *   mismatch returns `false` without an early return that would leak the length.
 *   `401` carries no body detail.
 * - **The token never leaves the process**: it is not accepted from a URL or a
 *   query parameter, it is never logged (the logger masks it literally), and no
 *   response contains it.
 * - **`seq` is gap-free and monotonic**, allocated only by the event log.
 * - **`wait` is capped at 30 000 ms** and returns immediately when events exist.
 * - **Retention is per task (default 5 000)** and truncation is explicit.
 * @module @kab/agent/bridge/server
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { readJson, sendError, sendJson } from '../http-util.ts'
import type { SinkLogger } from '../log.ts'
import { EventLog, type BridgeEvent } from './events.ts'
import { deriveState, type BridgeState } from './state.ts'
import type { HarnessDriver } from '../harness/driver.ts'
import { DriverNotReadyError, PROTOCOL_VERSION } from '../harness/driver.ts'

/** Cap on a long-poll, in milliseconds (SPEC §6.5: "capped at 30 000"). */
export const MAX_WAIT_MS = 30_000

/**
 * Clamp a requested long-poll to the cap.
 *
 * The cap is absolute: a caller cannot ask the bridge to hold a request longer
 * than {@link MAX_WAIT_MS}, whatever it sends. A configured cap may only lower
 * it (the tests use a small one so the clamp is observable in milliseconds).
 * @param requested - the `wait` value from the query string, in milliseconds.
 * @param cap - the effective cap, default {@link MAX_WAIT_MS}.
 * @returns a non-negative integer no greater than `cap` or {@link MAX_WAIT_MS}.
 */
export function clampWait(requested: number, cap: number = MAX_WAIT_MS): number {
  const effective = Math.min(Math.max(0, Math.trunc(cap)), MAX_WAIT_MS)
  if (!Number.isFinite(requested) || requested <= 0) return 0
  return Math.min(Math.trunc(requested), effective)
}

/** Prefix the bridge answers under, on both listeners. */
export const BRIDGE_PREFIX = '/_harness'

/** The harness name reported in `status` (SPEC §6.5: `harness`). */
export type HarnessName = string

/** Everything the bridge needs to answer. */
export interface BridgeOptions {
  /** The one event log for this process. */
  events: EventLog
  /** The selected driver. */
  driver: HarnessDriver
  /** Bearer token (never logged, never echoed). */
  token: string
  /** Agent name, reported as `agent`. */
  agent: string
  /** Working directory, reported as `cwd` (SPEC §6.5: `/workspace`). */
  cwd: string
  /** Preview port, reported as `devserverPort`. */
  devserverPort: number
  /** Log level for the per-request line. */
  logger: SinkLogger
  /** Effective long-poll cap, default {@link MAX_WAIT_MS}; may only lower it. */
  maxWaitMs?: number
  /** Clock override for tests. */
  now?: () => number
}

/** The `GET /_harness/status` response body. */
export interface BridgeStatusBody {
  protocolVersion: number
  harness: HarnessName
  state: BridgeState
  agent: string
  sessionId: string | null
  cwd: string
  queueDepth: number
  devserverPort: number
  since: string
}

/** A single refusal code the bridge owns (the manager's §9 list is separate). */
export type BridgeErrorCode =
  | 'unauthorized'
  | 'not_found'
  | 'invalid_request'
  | 'task_exists'
  | 'driver_unavailable'
  | 'method_not_allowed'

/**
 * Compare two tokens in constant time.
 *
 * `timingSafeEqual` throws on unequal lengths, so the length test happens first —
 * but it is not an early *return of a different code path*: both the length
 * mismatch and the byte mismatch return the same `false`, through one function,
 * so a caller cannot distinguish them by behaviour or by timing beyond the
 * length itself (which the attacker already knows).
 * @param provided - the header value, without the `bearer ` prefix.
 * @param expected - the configured token.
 * @returns true only when both are byte-identical.
 */
export function constantTimeEqual(provided: string, expected: string): boolean {
  const left = Buffer.from(provided, 'utf8')
  const right = Buffer.from(expected, 'utf8')
  // `timingSafeEqual` requires equal lengths; pad neither, compare a fixed
  // all-zero buffer in that case so the work done is the same shape.
  const a = left.length === right.length ? left : Buffer.alloc(right.length)
  const b = right
  const equal = timingSafeEqual(a, b)
  return equal && left.length === right.length
}

/**
 * Extract the bearer token from an `authorization` header.
 * A URL never carries the token: query parameters are not read here.
 * @param header - the raw header, if any.
 * @returns the token, or undefined when the header is absent or malformed.
 */
export function bearerToken(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? header[0] : header
  if (value === undefined) return undefined
  const match = /^bearer[ \t]+(.+)$/i.exec(value.trim())
  if (match === null) return undefined
  const token = match[1]!.trim()
  return token === '' ? undefined : token
}

/** Parse a non-negative integer query parameter, or undefined. */
function queryInt(url: URL, name: string): number | undefined {
  const raw = url.searchParams.get(name)
  if (raw === null) return undefined
  if (!/^\d+$/.test(raw)) return undefined
  const value = Number(raw)
  return Number.isSafeInteger(value) ? value : undefined
}

/**
 * The bridge handler.
 *
 * One instance per process; mount {@link handle} on every listener. It is an
 * `http.RequestListener`, so `createServer(bridge.handle)` is the whole wiring.
 */
export class Bridge {
  private readonly events: EventLog
  private readonly driver: HarnessDriver
  private readonly token: string
  private readonly agent: string
  private readonly cwd: string
  private readonly devserverPort: number
  private readonly log: SinkLogger
  private readonly now: () => number
  private readonly maxWaitMs: number
  private readonly since: string
  /** Where the first message was accepted, for `since` after `starting`. */
  private startedAt?: string

  constructor(options: BridgeOptions) {
    this.events = options.events
    this.driver = options.driver
    this.token = options.token
    this.agent = options.agent
    this.cwd = options.cwd
    this.devserverPort = options.devserverPort
    this.log = options.logger
    this.now = options.now ?? Date.now
    this.maxWaitMs = clampWait(MAX_WAIT_MS, options.maxWaitMs ?? MAX_WAIT_MS)
    this.since = new Date(this.now()).toISOString()
  }

  /** The shared event log, so a second listener cannot create a second sequence. */
  get eventLog(): EventLog {
    return this.events
  }

  /** The per-request entrypoint (bound so it can be passed to `createServer`). */
  readonly handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const started = this.now()
    let path = '/'
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      path = url.pathname
      if (!this.authorized(req)) {
        this.log.info({
          event: 'bridge.unauthorized',
          message: `bridge: 401 ${req.method ?? 'GET'} ${path}`,
          detail: { method: req.method, path },
        })
        // No body detail: the only thing a caller learns is that it failed.
        sendJson(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' })
        return
      }
      await this.route(req, res, url)
    } catch (error) {
      const status = (error as { status?: number }).status ?? 500
      const code = status === 400 ? 'invalid_request' : status === 413 ? 'invalid_request' : 'internal_error'
      if (status >= 500) {
        this.log.error({
          event: 'bridge.error',
          message: `bridge: ${req.method ?? 'GET'} ${path} failed`,
          error,
        })
      }
      sendError(res, status, code, status >= 500 ? 'the bridge failed to handle the request' : (error as Error).message)
    } finally {
      this.log.debug({
        event: 'bridge.request',
        message: `bridge: ${req.method ?? 'GET'} ${path}`,
        detail: { method: req.method, path, ms: this.now() - started },
      })
    }
  }

  /** Constant-time bearer check. */
  private authorized(req: IncomingMessage): boolean {
    const provided = bearerToken(req.headers.authorization)
    if (provided === undefined) return false
    return constantTimeEqual(provided, this.token)
  }

  private async route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const path = url.pathname.replace(/\/+$/, '') || '/'
    const method = req.method ?? 'GET'
    if (path === `${BRIDGE_PREFIX}/status`) {
      if (method !== 'GET') return this.methodNotAllowed(res, 'GET')
      return this.status(res)
    }
    if (path === `${BRIDGE_PREFIX}/messages`) {
      if (method === 'GET') return await this.readMessages(res, url)
      if (method === 'POST') return await this.postMessage(req, res)
      return this.methodNotAllowed(res, 'GET, POST')
    }
    if (path === `${BRIDGE_PREFIX}/reset`) {
      if (method !== 'POST') return this.methodNotAllowed(res, 'POST')
      return await this.reset(res)
    }
    const taskMatch = /^\/_harness\/tasks\/([^/]+)$/.exec(path)
    if (taskMatch !== null) {
      if (method !== 'GET') return this.methodNotAllowed(res, 'GET')
      return this.readTask(res, decodeURIComponent(taskMatch[1]!))
    }
    const cancelMatch = /^\/_harness\/tasks\/([^/]+)\/cancel$/.exec(path)
    if (cancelMatch !== null) {
      if (method !== 'POST') return this.methodNotAllowed(res, 'POST')
      return await this.cancelTask(res, decodeURIComponent(cancelMatch[1]!))
    }
    sendError(res, 404, 'not_found', 'no such bridge endpoint')
  }

  private methodNotAllowed(res: ServerResponse, allow: string): void {
    if (res.headersSent) return
    res.writeHead(405, { allow, 'content-type': 'application/json; charset=utf-8' })
    res.end(`${JSON.stringify({ error: 'method_not_allowed', message: `allowed: ${allow}` })}\n`)
  }

  /** `GET /_harness/status`. */
  private status(res: ServerResponse): void {
    const derived = deriveState(this.driver, this.events)
    const harnessStatus = this.driver.status()
    const body: BridgeStatusBody = {
      protocolVersion: PROTOCOL_VERSION,
      harness: this.driver.kind,
      state: derived.state,
      agent: this.agent,
      sessionId: harnessStatus.sessionId ?? null,
      cwd: this.cwd,
      queueDepth: derived.queueDepth,
      devserverPort: this.devserverPort,
      since: derived.state === 'starting' ? this.since : (this.startedAt ?? this.since),
    }
    sendJson(res, 200, body)
  }

  /** `POST /_harness/messages`. */
  private async postMessage(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson<Record<string, unknown>>(req)
    const taskId = body.taskId
    const text = body.text
    const mode = body.mode
    if (typeof taskId !== 'string' || taskId.trim() === '' || taskId.length > 200) {
      return sendError(res, 400, 'invalid_request', 'taskId must be a non-empty string of at most 200 characters')
    }
    if (typeof text !== 'string' || text === '') {
      return sendError(res, 400, 'invalid_request', 'text must be a non-empty string')
    }
    if (mode !== 'queue') {
      return sendError(res, 400, 'invalid_request', 'mode must be "queue"')
    }
    // Duplicate task ids are refused deterministically, before the driver sees
    // them, so a manager retry cannot run the same turn twice.
    if (this.events.has(taskId)) {
      return sendError(res, 409, 'task_exists', `task ${taskId} was already accepted by this bridge`)
    }
    let result
    try {
      result = await this.driver.send(taskId, text)
    } catch (error) {
      if (error instanceof DriverNotReadyError) {
        return sendError(res, 503, 'driver_unavailable', error.message)
      }
      throw error
    }
    this.startedAt ??= new Date(this.now()).toISOString()
    this.log.info({
      event: 'bridge.accepted',
      message: `bridge: accepted task ${taskId} (${Buffer.byteLength(text, 'utf8')} bytes)`,
      detail: { taskId, eventSeq: result.event?.seq },
    })
    sendJson(res, 200, { taskId, accepted: true, sessionId: result.sessionId })
  }

  /** `GET /_harness/messages?after=&wait=`. */
  private async readMessages(res: ServerResponse, url: URL): Promise<void> {
    const afterRaw = url.searchParams.get('after')
    const after = afterRaw === null ? 0 : queryInt(url, 'after')
    if (after === undefined) {
      return sendError(res, 400, 'invalid_request', 'after must be a non-negative integer')
    }
    const waitRaw = url.searchParams.get('wait')
    let wait = waitRaw === null ? 0 : queryInt(url, 'wait')
    if (wait === undefined) {
      return sendError(res, 400, 'invalid_request', 'wait must be a non-negative integer (milliseconds)')
    }
    wait = clampWait(wait, this.maxWaitMs)
    const result = await this.driver.poll(after, wait)
    const events: BridgeEvent[] = result.events.filter(event => event.seq > after)
    const next = events.length > 0 ? events[events.length - 1]!.seq : Math.max(after, result.next)
    const body: { events: BridgeEvent[]; next: number; truncated?: true } = { events, next }
    if (this.events.droppedAbove(after)) body.truncated = true
    sendJson(res, 200, body)
  }

  /** `GET /_harness/tasks/{taskId}`. */
  private readTask(res: ServerResponse, taskId: string): void {
    const record = this.events.task(taskId)
    if (record === undefined) {
      return sendError(res, 404, 'not_found', `no task ${taskId}`)
    }
    sendJson(res, 200, record)
  }

  /** `POST /_harness/tasks/{taskId}/cancel`. */
  private async cancelTask(res: ServerResponse, taskId: string): Promise<void> {
    if (!this.events.has(taskId)) {
      return sendError(res, 404, 'not_found', `no task ${taskId}`)
    }
    const cancelled = await this.driver.cancel(taskId)
    if (cancelled) {
      this.log.info({ event: 'bridge.cancelled', message: `bridge: cancelled task ${taskId}`, detail: { taskId } })
    }
    sendJson(res, 200, { taskId, cancelled })
  }

  /** `POST /_harness/reset`. */
  private async reset(res: ServerResponse): Promise<void> {
    const { sessionId } = await this.driver.reset()
    this.startedAt = new Date(this.now()).toISOString()
    sendJson(res, 200, { sessionId })
  }
}

/**
 * Start the loopback-only bridge listener (SPEC §3.3: `127.0.0.1:8081`).
 * @param bridge - the shared handler.
 * @param port - loopback port.
 * @returns the listening server.
 */
export async function listenLoopback(bridge: Bridge, port: number): Promise<Server> {
  const server = createServer((req, res) => { void bridge.handle(req, res) })
  server.keepAliveTimeout = 65_000
  server.headersTimeout = 66_000
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.removeListener('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen({ host: '127.0.0.1', port })
  })
  return server
}
