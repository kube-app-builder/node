/**
 * The DSH driver (SPEC v2 §7.2): one local `dsh --profile web` process behind the
 * bridge, speaking the wire protocol this image has measured against
 * `dsh` 0.2.2-rc.5.
 *
 * The protocol, in the order the driver uses it:
 *
 * 1. **Spawn** `dsh --profile web --no-open --host 127.0.0.1 --port <port>` in its
 *    own process group with `DSH_HOME` and `DSH_PERMISSION_MODE=danger-full-access`.
 *    It prints exactly one readiness line, `dsh web: http://127.0.0.1:<port>/?token=<43>`;
 *    the token is kept in memory only and the URL is redacted before any log line.
 * 2. **Exchange** the token with `GET /connect?token=…&interactions=none`, which
 *    answers `302` with a `set-cookie: dsh-auth-<random>=…` header. The cookie name
 *    is dynamic, so it is parsed; only the `name=value` pair is replayed.
 * 3. **RPC** `POST /api/<method>` with
 *    `{ type: 'client-request', rpcId, method, payload: { args } }`. A `401` means
 *    the cookie is stale: re-exchange and retry once, never crash.
 * 4. **Session**: reuse the newest `session/list` row whose `cwd` is `/workspace`
 *    (or the id this pod persisted), otherwise `session/create`.
 * 5. **Turn**: `session/prompt` with `mode: "queue"`, then `session/wait` for the
 *    progress signal and `session/events` for the transcript. `session/wait`'s
 *    `output.records` is empty in practice even on a successful turn, so the
 *    transcript always comes from `session/events`, paged backwards from the
 *    latest cursor and deduplicated by `seq`.
 *
 * Mapping to bridge events (§7.2):
 *
 * | DSH session event | bridge |
 * |---|---|
 * | `assistant/message` | `reasoning` then `assistant`: the thinking blocks, then the text blocks, both verbatim |
 * | `assistant/message` with thinking and no text | `reasoning` only, because there is no answer to draw |
 * | `tool/call`, `tool/result` | `tool`, the call name/arguments or result text verbatim |
 * | `turn/end` (`reason.kind !== "error"`) | `status` |
 * | `turn/end` (`reason.kind === "error"`) | `error`, `reason.error.message` verbatim |
 * | `approval/asked`, `approval/policy !== "never"`, `pendingInput` | fail closed: `error`, then cancel |
 *
 * A turn that ends without any assistant text and without tool output produces an
 * `error` saying so. Text is never invented.
 *
 * Failure handling (SPEC §11): a crash bumps the generation, invalidates the
 * cookie and the cached session, and restarts with the shared
 * {@link RestartTracker} backoff while `status()` reports `starting`. A missing
 * model credential surfaces the harness's own `MISSING_CREDENTIAL` message, which
 * names the variable.
 * @module @kab/agent/harness/dsh
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { DEFAULT_BACKOFF, RestartTracker, type BackoffPolicy } from '../../packages/supervisor/src/backoff.ts'
import { LogRing } from '../../packages/supervisor/src/ring.ts'
import type { BridgeEvent, EventKind, EventLog } from '../bridge/events.ts'
import { REQUIRED_APPROVAL, REQUIRED_SANDBOX } from '../config.ts'
import type { SinkLogger } from '../log.ts'
import type { DriverOptions, HarnessDriver, HarnessStatus, SendResult } from './contract.ts'
import { DriverNotReadyError, DriverUnavailableError } from './contract.ts'

/** The readiness line `dsh web` prints once, trimmed (SPEC §7.2, measured). */
export const READINESS_PATTERN = /^dsh web: (https?:\/\/\S+)$/

/** Length of the launch token in the readiness URL (43 base64url characters). */
export const LAUNCH_TOKEN_LENGTH = 43

/** The approval policy every harness must run under (SPEC §7.4, AC-13). */
export const NEVER_APPROVAL = 'never'

/** Raised when the pod is configured to let the harness ask a human (SPEC §7.4). */
export class PermissionRefusedError extends DriverUnavailableError {
  override readonly name: string = 'PermissionRefusedError'
  /** The approval policy that was configured. */
  readonly approval: string

  constructor(approval: string) {
    super(
      'dsh',
      `approval "never" and sandbox "${REQUIRED_SANDBOX}" (SPEC §7.4)`,
      `the pod asked for approval policy ${JSON.stringify(approval)}; v2 has no "ask" path and DSH_PERMISSION_MODE must be "${REQUIRED_SANDBOX}"`,
    )
    this.approval = approval
  }
}

/** A protocol-level failure: a response the driver cannot use. */
export class DshProtocolError extends Error {
  override readonly name = 'DshProtocolError'
  /** The assertion or request that failed. */
  readonly step: string

  constructor(step: string, detail: string) {
    super(`dsh ${step}: ${detail}`)
    this.step = step
  }
}

/** A Remote RPC error envelope (`{ ok: false, error }`). */
export class DshRpcError extends Error {
  override readonly name = 'DshRpcError'
  readonly method: string
  readonly code: string
  readonly details?: unknown

  constructor(method: string, code: string, message: string, details?: unknown) {
    super(message)
    this.method = method
    this.code = code
    if (details !== undefined) this.details = details
  }
}

/** The cookie is missing or stale; the driver re-exchanges once. */
export class DshUnauthorizedError extends Error {
  override readonly name = 'DshUnauthorizedError'
  constructor(message = 'the harness answered 401; the cookie is stale') {
    super(message)
  }
}

/** Parse a readiness line, returning the URL (which still carries the token). */
export function parseReadinessLine(line: string): string | undefined {
  const match = READINESS_PATTERN.exec(line.trim())
  return match === null ? undefined : match[1]
}

/**
 * Strip the launch token from a readiness URL so it can be logged.
 *
 * The token is the one thing on that line that must not be copied into a log, a
 * status body, or an error. Redaction is explicit here rather than relying only
 * on the logger's pattern redactions, because the driver also puts URLs into
 * `Error` messages that never pass through the logger.
 * @param url - readiness URL, with or without a token.
 * @returns the same URL with every `token` query value replaced.
 */
export function redactReadinessUrl(url: string): string {
  return url.replace(/([?&]token=)[^&\s]*/g, '$1[redacted]')
}

/** Cookie attributes that are never a cookie name, whatever a header puts first. */
const COOKIE_ATTRIBUTES = new Set([
  'path', 'domain', 'expires', 'max-age', 'secure', 'httponly', 'samesite', 'priority', 'partitioned',
])

/**
 * Extract the `name=value` pair from a `set-cookie` header value.
 *
 * The cookie name is dynamic (`dsh-auth-<random>`), so it is parsed and never
 * assumed. Attributes after the first `;` are dropped: replaying them would send
 * `Path`, `HttpOnly`, and `SameSite` as cookie values. A header that *is* an
 * attribute (`Path=/; HttpOnly`) yields nothing, so a malformed exchange cannot
 * be replayed as a credential and turned into an authentication loop.
 * @param header - one `set-cookie` header value.
 * @returns the pair, or undefined when the header has no cookie.
 */
export function cookiePair(header: string): string | undefined {
  const first = header.split(';', 1)[0]?.trim() ?? ''
  const at = first.indexOf('=')
  if (at <= 0) return undefined
  const name = first.slice(0, at).trim()
  const value = first.slice(at + 1).trim()
  if (name === '' || value === '') return undefined
  if (COOKIE_ATTRIBUTES.has(name.toLowerCase())) return undefined
  return `${name}=${value}`
}

/** The first usable cookie among `set-cookie` header values. */
export function firstCookiePair(headers: readonly string[]): string | undefined {
  for (const header of headers) {
    const pair = cookiePair(header)
    if (pair !== undefined) return pair
  }
  return undefined
}

/** The launch token inside a readiness URL. */
export function launchToken(url: string): string | undefined {
  try {
    const token = new URL(url).searchParams.get('token')
    return token === null || token === '' ? undefined : token
  } catch {
    return undefined
  }
}

/** One `session/events` record. */
export interface DshSessionRecord {
  type: 'event'
  event: {
    type: string
    seq: number
    time: number
    data: Record<string, unknown>
  }
}

/** One `session/events` page. */
export interface DshEventsPage {
  cursor: number
  records: DshSessionRecord[]
  hasMore: boolean
}

/** The passive session state `session/state` and `session/wait` report. */
export interface DshSessionState {
  cursor: number
  active: boolean
  running: boolean
  queue: readonly unknown[] | null
  pendingInput: readonly string[]
}

/** Why a `session/wait` returned. */
export interface DshWaitValue {
  reason: 'idle' | 'input-required' | 'timeout'
  state: DshSessionState
  output: { records: DshSessionRecord[]; truncated: boolean }
}

/** One row of `session/list`. */
export interface DshSessionSummary {
  sessionId: string
  cwd?: string
  updatedAt?: number
  blank?: boolean
  running?: boolean
}

/** What one mapped session event becomes on the bridge. */
export interface MappedEvent {
  kind: 'assistant' | 'reasoning' | 'tool' | 'status' | 'error'
  text: string
  /** Settlement intent, so the pump does not have to re-parse the text. */
  settles?: 'done' | 'failed'
  /** True when the event is an assistant message carrying visible text. */
  assistantText?: boolean
  /**
   * The model's thinking, when this message carried any.
   *
   * It travels *with* the answer it produced rather than as a separate mapped
   * event, because the two come from one `assistant/message` and the pump must
   * append the reasoning before the answer it explains.
   */
  reasoning?: string
}

/** Join the text blocks of a message's content array, verbatim. */
function textOfContent(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const record = block as Record<string, unknown>
    if (record.type === 'text' && typeof record.text === 'string') parts.push(record.text)
  }
  return parts.join('\n')
}

/**
 * Join the reasoning blocks of a message's content array, verbatim.
 *
 * DSH records the model's thinking as `{ type: 'reasoning', text }` blocks ahead
 * of the `text` blocks in the same `assistant/message`. They are not the answer:
 * a reader needs them, and needs to see that they are the model's deliberation
 * rather than something the agent said. Before this, the driver read only `text`
 * blocks, so a turn's reasoning was discarded between the harness and the
 * bridge and the panel could never have shown it (SPEC §6.5, §8.2).
 * @param content - the message's content array.
 * @returns the reasoning text, newline-joined, or `''` when there is none.
 */
function reasoningOfContent(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const record = block as Record<string, unknown>
    if (record.type === 'reasoning' && typeof record.text === 'string') parts.push(record.text)
  }
  return parts.join('\n')
}

/** Read `data.reason` of a `turn/end` as an error, when it is one. */
function turnEndError(data: Record<string, unknown>): { message: string; code?: string } | undefined {
  const reason = data.reason
  if (typeof reason !== 'object' || reason === null) return undefined
  const record = reason as Record<string, unknown>
  if (record.kind !== 'error') return undefined
  const error = record.error
  if (typeof error === 'object' && error !== null) {
    const failure = error as Record<string, unknown>
    const message = typeof failure.message === 'string' && failure.message !== ''
      ? failure.message
      : `the harness ended the turn with an error (${JSON.stringify(failure)})`
    return { message, ...(typeof failure.code === 'string' ? { code: failure.code } : {}) }
  }
  return { message: typeof error === 'string' ? error : 'the harness ended the turn with an error' }
}

/**
 * Map one DSH session event to a bridge event, or nothing.
 *
 * This is the whole §7.2 table in one pure function, so the compat check and the
 * driver cannot drift apart.
 * @param type - the session event type.
 * @param data - the event payload.
 * @param turn - the turn the pump is driving, used to ignore stale closers.
 * @returns the bridge event, or undefined when the event is not surface output.
 */
export function mapSessionEvent(type: string, data: Record<string, unknown>, turn?: number): MappedEvent | undefined {
  switch (type) {
    case 'assistant/message': {
      const message = data.message
      const record = typeof message === 'object' && message !== null ? message as Record<string, unknown> : {}
      const text = textOfContent(record.content)
      const reasoning = reasoningOfContent(record.content)
      if (text === '' && reasoning === '') return undefined
      // A message with reasoning but no answer is still worth surfacing: the
      // model thought and then stopped (a max-tokens finish, or a turn that
      // produced only deliberation). Returning `assistant` with empty text would
      // make the pump draw an empty bubble, so that case is a reasoning event.
      if (text === '') return { kind: 'reasoning', text: reasoning }
      return {
        kind: 'assistant',
        text,
        assistantText: true,
        ...(reasoning === '' ? {} : { reasoning }),
      }
    }
    case 'tool/call': {
      const name = typeof data.name === 'string' ? data.name : 'tool'
      const args = typeof data.arguments === 'string' ? data.arguments : ''
      return { kind: 'tool', text: `tool/call ${name} ${args}`.trimEnd() }
    }
    case 'tool/result': {
      const message = data.message
      const record = typeof message === 'object' && message !== null ? message as Record<string, unknown> : {}
      const text = textOfContent(record.content)
      const callId = typeof record.toolCallId === 'string' ? record.toolCallId : ''
      const label = record.isError === true ? 'tool/result (error)' : 'tool/result'
      return { kind: 'tool', text: `${label}${callId === '' ? '' : ` ${callId}`}: ${text}` }
    }
    case 'turn/end': {
      const failure = turnEndError(data)
      if (failure !== undefined) {
        return { kind: 'error', text: failure.message, settles: 'failed' }
      }
      const reason = data.reason
      const kind = typeof reason === 'object' && reason !== null && typeof (reason as Record<string, unknown>).kind === 'string'
        ? String((reason as Record<string, unknown>).kind)
        : 'completed'
      const endedTurn = typeof data.turn === 'number' ? data.turn : turn
      return { kind: 'status', text: `turn/end: ${kind} (turn ${endedTurn ?? '?'})`, settles: 'done' }
    }
    default:
      return undefined
  }
}

/** An approval request in the log or in `pendingInput` (SPEC §7.4). */
export interface ApprovalSignal {
  /** Where it was seen. */
  source: 'event' | 'pendingInput' | 'policy'
  /** A sentence naming exactly what was refused. */
  text: string
}

/**
 * Inspect one session event for anything that would let a human be asked.
 *
 * Under `never` nothing may wait for an answer, so an approval request is a
 * protocol failure the driver reports, never something the manager relays.
 * @param type - session event type.
 * @param data - event payload.
 * @returns the signal, when the event is one.
 */
export function approvalSignal(type: string, data: Record<string, unknown>): ApprovalSignal | undefined {
  if (type === 'approval/asked') {
    const tool = typeof data.toolName === 'string' ? data.toolName : 'a tool'
    return {
      source: 'event',
      text: `the harness requested approval for ${tool}, but approval is "never" in this pod (SPEC §7.4); the driver refused the request and cancelled the turn`,
    }
  }
  if (type === 'approval/policy') {
    const policy = data.policy
    if (policy !== NEVER_APPROVAL) {
      return {
        source: 'policy',
        text: `the harness session runs approval policy ${JSON.stringify(policy)}, not "never" (SPEC §7.4, AC-13); refusing to drive it`,
      }
    }
  }
  return undefined
}

/** The `set` of permission events a session must open with (SPEC §7.4). */
export interface PermissionCheck {
  ok: boolean
  detail?: string
}

/**
 * Assert the session's opening permission events.
 *
 * The measured first three events are `permission/preset: danger-full-access`,
 * `sandbox/mode: danger-full-access`, `approval/policy: never`. A session that
 * does not carry them means the pod or the profile is misconfigured, and the
 * driver fails closed instead of running an unconfined-or-asking harness.
 * @param records - the session's opening records.
 * @returns ok, or the first mismatch.
 */
export function checkPermissionEvents(records: readonly DshSessionRecord[]): PermissionCheck {
  let sawPolicy = false
  for (const record of records) {
    const { type, data } = record.event
    if (type === 'approval/policy') {
      sawPolicy = true
      if (data.policy !== NEVER_APPROVAL) {
        return {
          ok: false,
          detail: `approval/policy is ${JSON.stringify(data.policy)}; this pod requires "never" (SPEC §7.4)`,
        }
      }
    }
    if (type === 'sandbox/mode' && data.mode !== REQUIRED_SANDBOX) {
      return {
        ok: false,
        detail: `sandbox/mode is ${JSON.stringify(data.mode)}; this pod requires "${REQUIRED_SANDBOX}" (SPEC §7.4)`,
      }
    }
  }
  if (!sawPolicy) {
    return { ok: false, detail: 'the session log has no approval/policy event, so the policy cannot be verified (SPEC §7.4)' }
  }
  return { ok: true }
}

/** Options the DSH driver needs beyond the shared {@link DriverOptions}. */
export interface DshDriverSettings {
  /** Executable, default `dsh` (or `DSH_BIN`). */
  bin: string
  /** `DSH_HOME` for the child. */
  home: string
  /** Where the resolved session id is persisted, when configured. */
  statePath?: string
  /** Restart policy, default {@link DEFAULT_BACKOFF}. */
  backoff?: BackoffPolicy
  /** Extra environment for the child. */
  env?: Record<string, string>
  /** How long to wait for the readiness line, default 60 s. */
  spawnTimeoutMs?: number
  /** How long one turn may run before the driver reports a timeout, default 30 min. */
  turnTimeoutMs?: number
  /** Base wait budget for one `session/wait`, default 20 s. */
  waitMs?: number
  /** Per-request HTTP timeout, default 30 s (waits add their own budget). */
  requestTimeoutMs?: number
}

/** Every option the {@link DshDriver} accepts. */
export interface DshDriverOptions extends DriverOptions, Omit<DshDriverSettings, 'bin' | 'home'> {
  /** Executable to spawn, default `dsh`. */
  bin?: string
  /** `DSH_HOME` for the child, default `/data/dsh-home`. */
  home?: string
}

/** The interval between two progress reads while a turn runs, in milliseconds. */
const PROGRESS_POLL_MS = 250

/** Consecutive idle samples with no new event before the driver calls it stalled. */
const STALL_LIMIT = 80

/** Cap on backward pages read for one tick, so a bug cannot loop forever. */
const MAX_EVENT_PAGES = 50

/**
 * The low-level DSH HTTP client: readiness origin, cookie, and the Remote RPC
 * envelope. It knows nothing about the bridge.
 */
export class DshClient {
  private readonly log: SinkLogger
  private readonly timeoutMs: number
  private origin?: string
  private cookie?: string
  private token?: string
  private counter = 0

  constructor(options: { logger: SinkLogger; requestTimeoutMs?: number }) {
    this.log = options.logger
    this.timeoutMs = options.requestTimeoutMs ?? 30_000
  }

  /** The loopback origin of the harness, once it printed its readiness line. */
  get baseUrl(): string | undefined {
    return this.origin
  }

  /**
   * The harness's web UI, which is the same loopback server the bridge calls.
   *
   * The gateway proxies this so the panel can show the conversation the harness
   * itself renders, rather than an imitation of it (`SPEC §7.2`).
   * @returns the loopback origin, or undefined before the readiness line.
   */
  webUrl(): string | undefined {
    return this.origin
  }

  /** Whether a cookie is held. The value is never exposed. */
  get hasCookie(): boolean {
    return this.cookie !== undefined
  }

  /**
   * The held cookie pair, for the gateway that proxies the UI to a browser.
   *
   * This is the one place the value leaves the client, and it goes to the
   * gateway in the same process, which uses it as a request header and never
   * writes it to a response or a log (SPEC §10.4).
   * @returns the `name=value` pair, or undefined before `connect`.
   */
  cookiePair(): string | undefined {
    return this.cookie
  }

  /** Forget the origin, the cookie, and the launch token (a new generation). */
  reset(): void {
    this.origin = undefined
    this.cookie = undefined
    this.token = undefined
  }

  /**
   * Adopt a readiness URL and remember its launch token (in memory only).
   * @param url - the URL from the readiness line.
   * @throws {DshProtocolError} when the URL has no token.
   */
  adopt(url: string): void {
    const token = launchToken(url)
    if (token === undefined) {
      throw new DshProtocolError('readiness', `the readiness URL ${redactReadinessUrl(url)} carries no token`)
    }
    this.origin = new URL(url).origin
    this.token = token
    this.cookie = undefined
  }

  /**
   * Exchange the launch token for the API cookie (`GET /connect`).
   *
   * The response is a `302` whose `set-cookie` name is dynamic; only the
   * `name=value` pair is kept and replayed.
   * @throws {DshProtocolError} on a non-302 answer or a missing cookie.
   */
  async connect(): Promise<void> {
    if (this.origin === undefined) throw new DshProtocolError('connect', 'no readiness origin')
    if (this.token === undefined) throw new DshProtocolError('connect', 'no launch token')
    const url = `${this.origin}/connect?token=${encodeURIComponent(this.token)}&interactions=none`
    const response = await fetch(url, {
      redirect: 'manual',
      headers: { 'user-agent': 'kab-agent/harness' },
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    // Drain the body so the socket is released.
    await response.body?.cancel()
    const cookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie') ?? '']
    const pair = firstCookiePair(cookies)
    if (response.status !== 302) {
      throw new DshProtocolError('connect', `expected 302 from /connect, got ${response.status}`)
    }
    if (pair === undefined) {
      throw new DshProtocolError('connect', '/connect answered 302 without a set-cookie pair')
    }
    this.cookie = pair
  }

  /**
   * Call one Remote method with the documented envelope.
   * @param method - `session/create`, `session/prompt`, …
   * @param args - the `payload.args` object.
   * @param timeoutMs - override for this call (a `session/wait` needs its own).
   * @returns the `result.value`.
   * @throws {DshUnauthorizedError} on `401`.
   * @throws {DshRpcError} on `{ ok: false }`.
   * @throws {DshProtocolError} on anything else.
   */
  async call<T>(method: string, args: Record<string, unknown>, timeoutMs = this.timeoutMs): Promise<T> {
    if (this.origin === undefined) throw new DshProtocolError(method, 'no readiness origin')
    if (this.cookie === undefined) throw new DshUnauthorizedError(`${method}: no cookie yet`)
    this.counter += 1
    const rpcId = `kab-${this.counter}-${randomUUID().slice(0, 8)}`
    const body = JSON.stringify({
      type: 'client-request',
      rpcId,
      method,
      payload: { args },
    })
    const response = await fetch(`${this.origin}/api/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: this.cookie,
        'user-agent': 'kab-agent/harness',
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (response.status === 401) {
      await response.body?.cancel()
      throw new DshUnauthorizedError(`${method}: the harness answered 401`)
    }
    const text = await response.text()
    if (!response.ok) {
      throw new DshProtocolError(method, `HTTP ${response.status}: ${text.slice(0, 200)}`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new DshProtocolError(method, 'the response is not JSON')
    }
    if (typeof parsed !== 'object' || parsed === null) {
      throw new DshProtocolError(method, 'the response is not an object')
    }
    const envelope = parsed as Record<string, unknown>
    if (envelope.type !== 'server-response') {
      throw new DshProtocolError(method, `unexpected envelope type ${JSON.stringify(envelope.type)}`)
    }
    if (typeof envelope.rpcId === 'string' && envelope.rpcId !== rpcId) {
      throw new DshProtocolError(method, 'the response rpcId does not match the request')
    }
    const result = envelope.result
    if (typeof result !== 'object' || result === null) {
      throw new DshProtocolError(method, 'the envelope has no result')
    }
    const record = result as Record<string, unknown>
    if (record.ok === false) {
      const error = typeof record.error === 'object' && record.error !== null
        ? record.error as Record<string, unknown>
        : {}
      throw new DshRpcError(
        method,
        typeof error.code === 'string' ? error.code : 'unknown',
        typeof error.message === 'string' ? error.message : 'the harness returned an error',
        error.details,
      )
    }
    if (record.ok !== true) {
      throw new DshProtocolError(method, 'the result is neither ok nor an error')
    }
    return record.value as T
  }

  /** `session/list` with the measured `{ _request: {} }` arguments. */
  async listSessions(): Promise<DshSessionSummary[]> {
    const value = await this.call<{ items?: DshSessionSummary[] }>('session/list', { _request: {} })
    return Array.isArray(value.items) ? value.items : []
  }

  /** `session/create` for one `cwd`, optionally reusing a named session. */
  async createSession(cwd: string, sessionId?: string): Promise<{ sessionId: string; agentPreset?: string }> {
    const request: Record<string, unknown> = { cwd }
    if (sessionId !== undefined) request.sessionId = sessionId
    return await this.call<{ sessionId: string; agentPreset?: string }>('session/create', { request })
  }

  /** `session/prompt` in `mode: "queue"`, text verbatim. */
  async prompt(sessionId: string, text: string, requestId = randomUUID()): Promise<void> {
    await this.call('session/prompt', {
      request: {
        requestId,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      },
    })
  }

  /** `session/wait`; the return value is the turn-progress signal. */
  async wait(sessionId: string, timeoutMs: number, afterSeq?: number): Promise<DshWaitValue> {
    const request: Record<string, unknown> = { sessionId, timeoutMs }
    if (afterSeq !== undefined) request.afterSeq = afterSeq
    return await this.call<DshWaitValue>('session/wait', { request }, timeoutMs + 15_000)
  }

  /** `session/state`; the honest status source. */
  async state(sessionId: string): Promise<DshSessionState> {
    return await this.call<DshSessionState>('session/state', { request: { sessionId } })
  }

  /** One `session/events` page. */
  async events(
    sessionId: string,
    options: { throughSeq?: number; beforeSeq?: number; maxMessages?: number } = {},
  ): Promise<DshEventsPage> {
    const request: Record<string, unknown> = { address: { kind: 'session', sessionId } }
    if (options.throughSeq !== undefined) request.throughSeq = options.throughSeq
    if (options.beforeSeq !== undefined) request.beforeSeq = options.beforeSeq
    request.maxMessages = options.maxMessages ?? 200
    return await this.call<DshEventsPage>('session/events', { request })
  }

  /** `session/cancel`, which keeps the queued inbox. */
  async cancel(sessionId: string): Promise<void> {
    await this.call('session/cancel', { request: { sessionId } })
  }
}

/**
 * Remove one specific task from the pump's queue, by identity.
 *
 * The pump's cleanup must not be "shift the head": `reset()` empties the queue
 * while a turn is still unwinding, so by the time the pump cleans up, the head
 * may be a task that arrived *after* the reset. Dropping that task would lose
 * work silently — nothing would ever report it — which is worse than failing it.
 * @param queue - the pump's queue, mutated in place.
 * @param task - the task whose turn just ended.
 * @returns true when it was still queued.
 */
export function dequeueTask(queue: { taskId: string }[], task: { taskId: string }): boolean {
  const index = queue.indexOf(task)
  if (index === -1) return false
  queue.splice(index, 1)
  return true
}

/** One task the pump owns. */
interface QueuedTask {
  taskId: string
  text: string
  /** Set once the turn settles (or is cancelled), so the pump drops its tail. */
  settled: boolean
  /** The turn number the pump is driving, once `turn/start` is seen. */
  turn?: number
  assistantText: boolean
  toolOutput: boolean
  /**
   * Set once the model's thinking has been appended for this turn.
   *
   * Tracked separately from `assistantText` because reasoning is not an answer:
   * a turn that thought and then produced nothing is still an empty answer, and
   * the "no assistant output" guard must keep saying so.
   */
  reasoning?: boolean
  cancelled: boolean
}

/** What the driver persists between restarts. */
interface PersistedSession {
  sessionId: string
  cwd: string
  savedAt: string
}

/**
 * The DSH driver: one child process, one session for the workspace, one turn at a
 * time, and the bridge event log as the only output.
 */
export class DshDriver implements HarnessDriver {
  readonly kind = 'dsh' as const
  private readonly events: EventLog
  private readonly log: SinkLogger
  private readonly port: number
  private readonly cwd: string
  private readonly settings: DshDriverSettings
  private readonly client: DshClient
  private readonly tracker: RestartTracker
  private readonly ring = new LogRing()
  private readonly queue: QueuedTask[] = []
  /** The live child, exposed for tests and diagnostics; never mutated by callers. */
  child?: ChildProcess
  private generation = 0
  private ready = false
  private started = false
  private stopping = false
  private lastError?: string
  /** Set when the restart budget is exhausted, so a waiter fails fast instead of hanging. */
  private crashLoop = false
  private sessionId?: string
  private eventCursor = -1
  private lastState?: DshSessionState
  private restartTimer?: NodeJS.Timeout
  private pumping = false
  private current?: QueuedTask
  private readyWaiters: { resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout }[] = []
  private initTimer?: NodeJS.Timeout
  private readonly initTimeoutMs: number
  private readonly turnTimeoutMs: number
  private readonly waitMs: number

  constructor(options: DshDriverOptions) {
    this.events = options.events
    this.log = options.logger
    this.port = options.port
    this.cwd = options.cwd
    this.settings = {
      bin: options.bin ?? 'dsh',
      home: options.home ?? '/data/dsh-home',
      ...(options.statePath === undefined ? {} : { statePath: options.statePath }),
      ...(options.backoff === undefined ? {} : { backoff: options.backoff }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.spawnTimeoutMs === undefined ? {} : { spawnTimeoutMs: options.spawnTimeoutMs }),
      ...(options.turnTimeoutMs === undefined ? {} : { turnTimeoutMs: options.turnTimeoutMs }),
      ...(options.waitMs === undefined ? {} : { waitMs: options.waitMs }),
      ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
    }
    const permission = options.permission ?? { sandbox: REQUIRED_SANDBOX, approval: REQUIRED_APPROVAL }
    assertNeverPermission(permission)
    this.tracker = new RestartTracker(this.settings.backoff ?? DEFAULT_BACKOFF)
    this.client = new DshClient({
      logger: this.log,
      ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
    })
    this.initTimeoutMs = this.settings.spawnTimeoutMs ?? 60_000
    this.turnTimeoutMs = this.settings.turnTimeoutMs ?? 30 * 60_000
    this.waitMs = this.settings.waitMs ?? 20_000
  }

  /** Which generation of the child is running (SPEC §7.2: bump on restart). */
  get currentGeneration(): number {
    return this.generation
  }

  /**
   * Whether a cookie is held right now. The value is never exposed; this exists
   * so a test can assert that a new generation starts with none (SPEC §7.2).
   */
  get hasCookie(): boolean {
    return this.client.hasCookie
  }

  /**
   * Spawn the harness and begin initialising it.
   *
   * This resolves once the child is launched, not once it is ready: the bridge
   * must answer `starting` immediately, and a slow or failing harness must not
   * hold the pod's other listeners hostage. Readiness is observable through
   * {@link status} and {@link waitUntilReady}.
   */
  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    this.stopping = false
    this.spawnGeneration()
  }

  /**
   * Wait until the driver is ready, for tests and the compatibility check.
   * @param timeoutMs - budget, default 60 s.
   * @throws when the driver reports a crash loop or the budget expires.
   */
  async waitUntilReady(timeoutMs = this.initTimeoutMs): Promise<void> {
    if (this.ready) return
    // Only an exhausted restart budget fails fast. A crash mid-restart is
    // normal: the next generation is already scheduled, and a waiter must wait
    // for it rather than being rejected by a transient error.
    if (this.crashLoop) throw new Error(this.lastError ?? 'the DSH driver is in a crash loop')
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.readyWaiters = this.readyWaiters.filter(entry => entry !== waiter)
          reject(new Error(`dsh did not become ready within ${timeoutMs} ms${this.lastError === undefined ? '' : `: ${this.lastError}`}`))
        }, timeoutMs),
      }
      waiter.timer.unref?.()
      this.readyWaiters.push(waiter)
    })
  }

  /** The driver's own report; `starting` (ready:false) until a session exists. */
  status(): HarnessStatus {
    const status: HarnessStatus = {
      kind: this.kind,
      ready: this.ready,
      queueDepth: this.queue.length,
    }
    if (this.sessionId !== undefined) status.sessionId = this.sessionId
    if (!this.ready) status.reason = this.lastError ?? 'the DSH harness is starting'
    return status
  }

  /** The last `session/state` sample, for tests and diagnostics. */
  get state(): DshSessionState | undefined {
    return this.lastState
  }

  /**
   * Accept one message and let the pump run it.
   * @throws {DriverNotReadyError} when there is no session yet.
   */
  async send(taskId: string, text: string): Promise<SendResult> {
    if (!this.ready || this.sessionId === undefined) {
      throw new DriverNotReadyError(this.kind, this.lastError ?? 'the harness session is not ready')
    }
    this.queue.push({ taskId, text, settled: false, assistantText: false, toolOutput: false, cancelled: false })
    this.pumpSoon()
    return { sessionId: this.sessionId }
  }

  /** Read events after a cursor; the driver appends into the shared log. */
  async poll(after: number, waitMs: number): Promise<{ events: BridgeEvent[]; next: number }> {
    const result = await this.events.poll(after, waitMs)
    return { events: result.events, next: result.next }
  }

  /**
   * Cancel one task.
   *
   * The turn is cancelled through `session/cancel` (which keeps the queued
   * inbox), the task settles as `cancelled`, and events the harness already
   * produced stay in the log.
   */
  async cancel(taskId: string): Promise<boolean> {
    const current = this.current
    if (current !== undefined && current.taskId === taskId && !current.settled) {
      current.cancelled = true
      await this.cancelTurn()
      this.settle(current, 'cancelled')
      return true
    }
    const index = this.queue.findIndex(task => task.taskId === taskId)
    if (index === -1) return false
    const [queued] = this.queue.splice(index, 1)
    if (queued === undefined) return false
    this.events.append(taskId, 'status', `cancelled before the harness started it (turn/end)`)
    return true
  }

  /**
   * Start a fresh session in the same workspace.
   *
   * The new session gets an id minted here, so it cannot collide with the one
   * being retired, and the bridge event log is cleared with it: a fresh session
   * has no prior tasks to resume.
   */
  async reset(): Promise<{ sessionId: string }> {
    if (!this.ready) throw new DriverNotReadyError(this.kind, this.lastError ?? 'the harness session is not ready')
    await this.cancelTurn()
    this.queue.length = 0
    // The pump may still be unwinding its current turn; it observes `stopping`
    // only on shutdown, so the flag is not cleared here. Clearing it would let a
    // second pump start while the first is still inside `driveTurn`.
    const sessionId = `session-${randomUUID()}`
    const created = await this.withReauth(() => this.client.createSession(this.cwd, sessionId))
    this.sessionId = created.sessionId
    this.eventCursor = -1
    this.lastState = undefined
    this.events.clear()
    await this.persistSession(created.sessionId)
    this.tracker.reset()
    this.log.info({
      event: 'harness.reset',
      message: `harness driver "dsh" started a fresh session ${created.sessionId}`,
      detail: { kind: this.kind, sessionId: created.sessionId },
    })
    return { sessionId: created.sessionId }
  }

  /**
   * The harness's own web UI — the same loopback server the bridge drives.
   *
   * The panel shows this rather than an imitation of it, so the conversation a
   * person reads is the one the harness rendered (SPEC §7.2).
   * @returns the loopback origin, or undefined before the readiness line.
   */
  webUrl(): string | undefined {
    return this.client.baseUrl
  }

  /**
   * Mint a session cookie for the proxied UI.
   *
   * Delegates to the client that already performs the exchange for RPC: it holds
   * the launch token in memory, trades it at `/connect`, and keeps only the
   * cookie pair. The browser never sees the token.
   * @returns the cookie pair, or undefined before the readiness line.
   */
  async mintCookie(): Promise<string | undefined> {
    if (this.client.baseUrl === undefined) return undefined
    await this.client.connect()
    return this.client.cookiePair()
  }

  /** Stop the child and suppress restarts. */
  async stop(): Promise<void> {
    this.stopping = true
    this.started = false
    if (this.restartTimer !== undefined) {
      clearTimeout(this.restartTimer)
      this.restartTimer = undefined
    }
    this.ready = false
    this.sessionId = undefined
    this.client.reset()
    this.rejectReadyWaiters(new Error('the DSH driver was stopped'))
    await this.killChild()
  }

  // --------------------------------------------------------------- internals

  private spawnGeneration(): void {
    if (this.stopping) return
    this.generation += 1
    const generation = this.generation
    // Every generation starts with no cookie and no session: the old ones refer
    // to a process that is gone (SPEC §7.2). `teardown()` already did this on the
    // crash path; doing it again here is what makes the rule hold for a restart
    // that was scheduled without one.
    this.teardown()
    this.ring.clear()
    const args = ['--profile', 'web', '--no-open', '--host', '127.0.0.1', '--port', String(this.port)]
    this.log.info({
      event: 'harness.dsh.spawn',
      message: `harness driver "dsh": spawning ${this.settings.bin} ${args.join(' ')} (generation ${generation})`,
      detail: { bin: this.settings.bin, port: this.port, generation, home: this.settings.home },
    })
    let child: ChildProcess
    try {
      child = spawn(this.settings.bin, args, {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ...this.settings.env,
          DSH_HOME: this.settings.home,
          DSH_PERMISSION_MODE: REQUIRED_SANDBOX,
        },
      })
    } catch (error) {
      this.failGeneration(generation, `spawn failed: ${(error as Error).message}`)
      return
    }
    this.child = child
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    let buffered = ''
    child.stdout?.on('data', (chunk: string) => {
      buffered += chunk
      let newline = buffered.indexOf('\n')
      while (newline !== -1) {
        const line = buffered.slice(0, newline).replace(/\r$/, '')
        buffered = buffered.slice(newline + 1)
        this.onStdoutLine(generation, line)
        newline = buffered.indexOf('\n')
      }
    })
    child.stderr?.on('data', (chunk: string) => { this.ring.push('err', chunk) })
    child.once('error', (error: Error) => {
      if (generation !== this.generation) return
      this.failGeneration(generation, `cannot run ${this.settings.bin}: ${error.message}`)
    })
    child.once('exit', (code, signal) => {
      this.ring.flush()
      if (generation !== this.generation) return
      if (this.stopping) return
      this.child = undefined
      this.teardown()
      this.scheduleRestart(`the harness exited (${code === null ? `signal ${String(signal)}` : `code ${code}`})${this.lastRingLine()}`)
    })
    const timer = setTimeout(() => {
      if (generation !== this.generation) return
      this.failGeneration(generation, `no readiness line within ${this.initTimeoutMs} ms${this.lastRingLine()}`)
    }, this.initTimeoutMs)
    timer.unref?.()
    this.initTimer = timer
  }

  private lastRingLine(): string {
    const line = this.ring.lastErrorLine()
    return line === undefined ? '' : `: ${line}`
  }

  private onStdoutLine(generation: number, line: string): void {
    const url = parseReadinessLine(line)
    if (url === undefined) {
      if (line.trim() !== '') this.ring.push('out', `${line}\n`)
      this.log.debug({
        event: 'harness.dsh.stdout',
        message: `harness driver "dsh": ${redactReadinessUrl(line)}`,
      })
      return
    }
    // The readiness line is the one line that must never be logged raw.
    this.log.info({
      event: 'harness.dsh.ready_line',
      message: `harness driver "dsh": ${redactReadinessUrl(url)}`,
      detail: { generation },
    })
    void this.initialize(generation, url)
  }

  private async initialize(generation: number, url: string): Promise<void> {
    try {
      this.client.adopt(url)
      await this.client.connect()
      const sessionId = await this.resolveSession()
      this.sessionId = sessionId
      // Everything the harness already logged belongs to earlier turns, so the
      // transcript reader starts just past it rather than replaying history.
      this.eventCursor = await this.assertSessionPermission(sessionId)
      if (generation !== this.generation) return
      if (this.initTimer !== undefined) {
        clearTimeout(this.initTimer)
        this.initTimer = undefined
      }
      this.ready = true
      this.lastError = undefined
      this.crashLoop = false
      this.log.info({
        event: 'harness.ready',
        message: `harness driver "dsh" ready: session ${sessionId} in ${this.cwd}`,
        detail: { kind: this.kind, sessionId, generation, port: this.port },
      })
      this.resolveReadyWaiters()
      this.pumpSoon()
    } catch (error) {
      if (generation !== this.generation) return
      const detail = error instanceof Error ? error.message : String(error)
      this.failGeneration(generation, `initialisation failed: ${detail}`)
    }
  }

  /** Resolve the session this pod owns: persisted id, newest matching row, or new. */
  private async resolveSession(): Promise<string> {
    const persisted = await this.readPersistedSession()
    let items: DshSessionSummary[] = []
    try {
      items = await this.withReauth(() => this.client.listSessions())
    } catch (error) {
      this.log.warn({
        event: 'harness.dsh.list_failed',
        message: `harness driver "dsh": session/list failed, creating a session: ${(error as Error).message}`,
      })
    }
    const matching = items.filter(item => item.cwd === this.cwd && typeof item.sessionId === 'string')
    if (persisted !== undefined && matching.some(item => item.sessionId === persisted)) {
      return persisted
    }
    if (matching.length > 0) {
      matching.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
      return matching[0]!.sessionId
    }
    const created = await this.withReauth(() => this.client.createSession(this.cwd))
    await this.persistSession(created.sessionId)
    return created.sessionId
  }

  /**
   * Read and assert the session's opening permission events (SPEC §7.4).
   *
   * The opening events (`permission/preset`, `sandbox/mode`, `approval/policy`)
   * are the first three records of the log, so they are read by paging backwards
   * from the observed end until seq 0 is in hand. A `throughSeq` above the
   * observed cursor is rejected by the harness, which is why the cut is never
   * guessed.
   * @returns the observed cursor after the check, for the transcript reader.
   */
  private async assertSessionPermission(sessionId: string): Promise<number> {
    const { records, cursor } = await this.pageBackwards(sessionId, 8)
    const check = checkPermissionEvents(records)
    if (!check.ok) {
      throw new DshProtocolError('permission', check.detail ?? 'the session permission cannot be verified')
    }
    return cursor
  }

  /**
   * Read backwards from the observed log end, bounded by a page budget.
   * @param sessionId - the session.
   * @param maxPages - how many pages to read at most.
   * @param stopAt - stop once a record with `seq <= stopAt` was read.
   * @returns the records in ascending seq order and the observed cursor.
   */
  private async pageBackwards(
    sessionId: string,
    maxPages: number,
    stopAt?: number,
  ): Promise<{ records: DshSessionRecord[]; cursor: number }> {
    const collected: DshSessionRecord[] = []
    let cursor = 0
    let beforeSeq: number | undefined
    for (let page = 0; page < maxPages; page += 1) {
      const result = await this.withReauth(() => this.client.events(sessionId, {
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
        maxMessages: 200,
      }))
      if (page === 0) cursor = result.cursor
      collected.push(...result.records)
      const oldest = result.records.reduce((min, record) => Math.min(min, record.event.seq), Number.POSITIVE_INFINITY)
      if (!result.hasMore || !Number.isFinite(oldest) || oldest <= 0) break
      if (stopAt !== undefined && oldest <= stopAt + 1) break
      beforeSeq = oldest
    }
    collected.sort((left, right) => left.event.seq - right.event.seq)
    return { records: collected, cursor }
  }

  private async readPersistedSession(): Promise<string | undefined> {
    const path = this.settings.statePath
    if (path === undefined) return undefined
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8')) as Partial<PersistedSession>
      if (parsed.cwd !== this.cwd || typeof parsed.sessionId !== 'string') return undefined
      return parsed.sessionId
    } catch {
      return undefined
    }
  }

  private async persistSession(sessionId: string): Promise<void> {
    const path = this.settings.statePath
    if (path === undefined) return
    const record: PersistedSession = { sessionId, cwd: this.cwd, savedAt: new Date().toISOString() }
    try {
      // The pod's /data/state exists, but a nested path may not; a missing
      // directory must not silently disable session reuse across a restart.
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
    } catch (error) {
      // A read-only /data must not take the harness down; the session is still
      // reusable through session/list.
      this.log.warn({
        event: 'harness.dsh.persist_failed',
        message: `harness driver "dsh": cannot persist the session id to ${path}: ${(error as Error).message}`,
      })
    }
  }

  /** Fail one generation: tear down, then restart with backoff. */
  private failGeneration(generation: number, reason: string): void {
    if (generation !== this.generation) return
    if (this.stopping) return
    this.teardown()
    void this.killChild()
    this.scheduleRestart(reason)
  }

  /** Drop everything that belonged to the dead child. */
  private teardown(): void {
    this.ready = false
    this.sessionId = undefined
    this.lastState = undefined
    this.eventCursor = -1
    this.client.reset()
    if (this.initTimer !== undefined) {
      clearTimeout(this.initTimer)
      this.initTimer = undefined
    }
  }

  private scheduleRestart(reason: string): void {
    if (this.stopping || this.restartTimer !== undefined) return
    this.lastError = reason
    const decision = this.tracker.decide()
    if (decision.action === 'crash_loop') {
      this.crashLoop = true
      this.lastError = `crash loop: ${decision.restarts} restarts inside the window; ${this.lastError}`
      // Nothing is scheduled any more, so a waiter must not be left holding a
      // promise that can never settle.
      this.rejectReadyWaiters(new Error(this.lastError))
      this.log.error({
        event: 'harness.dsh.crash_loop',
        message: `harness driver "dsh": ${this.lastError}`,
      })
      return
    }
    this.tracker.record()
    this.log.warn({
      event: 'harness.dsh.restart',
      message: `harness driver "dsh": restarting in ${decision.delayMs} ms (attempt ${decision.attempt}): ${this.lastError}`,
      detail: { delayMs: decision.delayMs, attempt: decision.attempt, generation: this.generation },
    })
    const timer = setTimeout(() => {
      this.restartTimer = undefined
      this.spawnGeneration()
    }, decision.delayMs)
    timer.unref?.()
    this.restartTimer = timer
  }

  private async killChild(): Promise<void> {
    const child = this.child
    this.child = undefined
    if (child === undefined || child.pid === undefined) return
    const exited = new Promise<void>((resolve) => { child.once('exit', () => { resolve() }) })
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      try { child.kill('SIGTERM') } catch { /* already gone */ }
    }
    const killer = setTimeout(() => {
      try { process.kill(-child.pid!, 'SIGKILL') } catch { /* already gone */ }
    }, 5000)
    killer.unref?.()
    await Promise.race([exited, sleep(7000)])
    clearTimeout(killer)
  }

  /** Re-exchange the cookie once on a 401, then retry. */
  private async withReauth<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation()
    } catch (error) {
      if (!(error instanceof DshUnauthorizedError)) throw error
      this.log.warn({
        event: 'harness.dsh.reauth',
        message: 'harness driver "dsh": the cookie was rejected (401); re-running the token exchange',
      })
      await this.client.connect()
      return await operation()
    }
  }

  private resolveReadyWaiters(): void {
    const waiters = this.readyWaiters
    this.readyWaiters = []
    for (const waiter of waiters) {
      clearTimeout(waiter.timer)
      waiter.resolve()
    }
  }

  private rejectReadyWaiters(error: Error): void {
    const waiters = this.readyWaiters
    this.readyWaiters = []
    for (const waiter of waiters) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }

  private pumpSoon(): void {
    if (this.pumping || this.stopping) return
    this.pumping = true
    void this.pump()
  }

  private async pump(): Promise<void> {
    try {
      while (!this.stopping && this.ready && this.queue.length > 0) {
        const task = this.queue[0]!
        this.current = task
        try {
          await this.driveTurn(task)
        } catch (error) {
          if (!task.settled) {
            this.append(task, 'error', `the harness driver failed: ${error instanceof Error ? error.message : String(error)}`)
          }
          this.log.error({
            event: 'harness.dsh.turn_failed',
            message: `harness driver "dsh": task ${task.taskId} failed`,
            error,
          })
        } finally {
          // Remove this exact task, never "the head": see {@link dequeueTask}.
          dequeueTask(this.queue, task)
          if (this.current === task) this.current = undefined
        }
      }
    } finally {
      this.pumping = false
      // A send() that raced the drain must still run.
      if (this.queue.length > 0 && this.ready && !this.stopping) this.pumpSoon()
    }
  }

  /** Prompt one task and drive its turn to a settling event. */
  private async driveTurn(task: QueuedTask): Promise<void> {
    const sessionId = this.sessionId
    if (sessionId === undefined) throw new Error('no session')
    await this.withReauth(() => this.client.prompt(sessionId, task.text))
    const deadline = Date.now() + this.turnTimeoutMs
    let idleRounds = 0
    while (!task.settled && !this.stopping) {
      if (Date.now() > deadline) {
        this.append(task, 'error', `the harness did not finish the turn within ${Math.round(this.turnTimeoutMs / 1000)} s; the turn was cancelled`)
        await this.cancelTurn()
        return
      }
      let wait: DshWaitValue
      try {
        wait = await this.withReauth(() => this.client.wait(sessionId, this.waitMs, Math.max(0, this.eventCursor)))
      } catch (error) {
        // A wait that fails is not a failed turn: read the log, and only give up
        // when the harness itself is gone.
        this.log.warn({
          event: 'harness.dsh.wait_failed',
          message: `harness driver "dsh": session/wait failed: ${(error as Error).message}`,
        })
        await sleep(PROGRESS_POLL_MS)
        await this.readNewEvents(task)
        continue
      }
      this.lastState = wait.state
      // The log is read first: an `approval/asked` event there names the tool,
      // which is a more useful report than the bare `pendingInput` category.
      const progressed = await this.readNewEvents(task)
      if (task.settled) break
      if (wait.state.pendingInput.length > 0) {
        this.failClosed(task, `the harness is waiting for input (${wait.state.pendingInput.join(', ')}); approval is "never" in this pod, so the driver refused it and cancelled the turn`)
        await this.cancelTurn()
        return
      }
      if (wait.reason === 'input-required') {
        this.failClosed(task, 'the harness reported input-required; approval is "never" in this pod, so nothing may be asked and the driver refused it')
        await this.cancelTurn()
        return
      }
      if (progressed) {
        idleRounds = 0
        continue
      }
      idleRounds += 1
      if (wait.reason === 'timeout') continue
      // `idle` with no new event: the transcript has not caught up yet, or the
      // prompt has not started. Poll a few times before calling it stalled.
      if (idleRounds >= STALL_LIMIT) {
        this.append(task, 'error', `the harness reported ${JSON.stringify(wait.reason)} for ${idleRounds} consecutive polls but the session log gained no turn/end; the driver stopped waiting`)
        await this.cancelTurn()
        return
      }
      await sleep(PROGRESS_POLL_MS)
    }
  }

  /**
   * Read every session event above the cursor, append the mapped ones, and stop
   * at the settling event of the turn the pump drives.
   *
   * `session/wait`'s `output.records` is empty in practice even on a completed
   * turn, so the transcript is always read here. Pages are taken backwards from
   * the observed log end and deduplicated by `seq`.
   * @returns whether anything new was read.
   */
  private async readNewEvents(task: QueuedTask): Promise<boolean> {
    const sessionId = this.sessionId
    if (sessionId === undefined) return false
    const { records } = await this.pageBackwards(sessionId, MAX_EVENT_PAGES, this.eventCursor)
    let progressed = false
    for (const record of records) {
      const event = record.event
      if (event.seq <= this.eventCursor) continue
      this.eventCursor = event.seq
      progressed = true
      const signal = approvalSignal(event.type, event.data)
      if (signal !== undefined) {
        this.failClosed(task, signal.text)
        return true
      }
      if (event.type === 'turn/start' && typeof event.data.turn === 'number') {
        task.turn ??= event.data.turn
        continue
      }
      if (event.type === 'turn/end') {
        const endedTurn = typeof event.data.turn === 'number' ? event.data.turn : undefined
        // A closer for an earlier turn is history, not this turn's outcome.
        if (task.turn !== undefined && endedTurn !== undefined && endedTurn < task.turn) continue
        if (task.cancelled) {
          // The cancel already settled this task; the harness's closer is the
          // consequence, not a second outcome.
          if (!task.settled) this.settle(task, 'done')
          continue
        }
      }
      const mapped = mapSessionEvent(event.type, event.data, task.turn)
      if (mapped === undefined) continue
      // The thinking comes before the answer it explains: the model reasons,
      // then speaks, and a transcript that put the deliberation after the answer
      // would read backwards.
      if (mapped.reasoning !== undefined && mapped.reasoning !== '') {
        this.append(task, 'reasoning', mapped.reasoning)
        task.reasoning = true
      }
      this.append(task, mapped.kind, mapped.text)
      if (mapped.assistantText === true) task.assistantText = true
      if (mapped.kind === 'reasoning') task.reasoning = true
      if (mapped.kind === 'tool') task.toolOutput = true
      if (mapped.settles !== undefined) {
        if (mapped.settles === 'done' && !task.assistantText && !task.toolOutput) {
          // A completed turn with no assistant text and no tool output is not a
          // successful answer; saying it "completed" would invent output.
          this.append(task, 'error', `the harness completed turn ${task.turn ?? '?'} but produced no assistant output`)
        }
        task.settled = true
        this.current = undefined
        break
      }
    }
    return progressed
  }

  /** Append one bridge event for a task, unless it is already settled. */
  private append(task: QueuedTask, kind: EventKind, text: string): BridgeEvent | undefined {
    if (task.settled) return undefined
    return this.events.append(task.taskId, kind, text)
  }

  /** Fail closed: the harness asked for something a human must never answer. */
  private failClosed(task: QueuedTask, text: string): void {
    this.log.error({
      event: 'harness.dsh.approval_refused',
      message: `harness driver "dsh": ${text}`,
      detail: { taskId: task.taskId },
    })
    this.append(task, 'error', text)
    task.cancelled = true
    task.settled = true
    this.current = undefined
  }

  /** Settle a task with a status event whose text the log reads as a turn end. */
  private settle(task: QueuedTask, outcome: 'cancelled' | 'done'): void {
    if (task.settled) return
    this.append(task, 'status', outcome === 'cancelled'
      ? `turn/end: cancelled (task ${task.taskId} cancelled by the manager)`
      : `turn/end: ${outcome}`)
    task.settled = true
  }

  /** Ask the harness to cancel the active turn; best effort. */
  private async cancelTurn(): Promise<void> {
    const sessionId = this.sessionId
    if (sessionId === undefined) return
    try {
      await this.withReauth(() => this.client.cancel(sessionId))
    } catch (error) {
      this.log.warn({
        event: 'harness.dsh.cancel_failed',
        message: `harness driver "dsh": session/cancel failed: ${(error as Error).message}`,
      })
    }
  }
}

/**
 * Refuse a permission pair that could ask a human (SPEC §7.4, AC-13).
 * @param permission - the sandbox and approval pair this pod would run with.
 * @throws {PermissionRefusedError} unless approval is exactly `never`.
 */
export function assertNeverPermission(permission: { sandbox?: string; approval?: string }): void {
  if (permission.approval !== REQUIRED_APPROVAL) {
    throw new PermissionRefusedError(permission.approval ?? 'unset')
  }
  if (permission.sandbox !== REQUIRED_SANDBOX) {
    throw new PermissionRefusedError(`sandbox ${JSON.stringify(permission.sandbox)} with approval ${JSON.stringify(permission.approval)}`)
  }
}
