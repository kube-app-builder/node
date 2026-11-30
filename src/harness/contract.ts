/**
 * The harness driver contract (SPEC v2 §7.1).
 *
 * This module holds the seam itself — the types, the two refusal errors, and the
 * protocol version — so the drivers can implement it without importing the
 * factory that builds them. `driver.ts` re-exports everything here, so callers
 * keep importing one module.
 * @module @kab/agent/harness/contract
 */

import type { BridgeEvent, EventLog } from '../bridge/events.ts'
import type { SinkLogger } from '../log.ts'

/** The protocol version the bridge speaks (SPEC §6.5, §7.3). */
export const PROTOCOL_VERSION = 1

/** Driver kinds (SPEC §7.1). */
export type DriverKind = 'stub' | 'dsh'

/** A driver's own report of the harness, never invented progress (SPEC §7.1). */
export interface HarnessStatus {
  /** Which driver answered. */
  kind: DriverKind
  /** Whether the harness process is up and usable. */
  ready: boolean
  /** Queue depth as the harness reports it; `0` when the harness has no queue. */
  queueDepth: number
  /** Session id, when the driver has one. */
  sessionId?: string
  /** Human-readable reason when the driver is not ready. */
  reason?: string
}

/** What the driver hands back when a message is accepted. */
export interface SendResult {
  sessionId: string
  /** The event the driver minted on acceptance, if any. */
  event?: BridgeEvent
}

/** Options shared by the drivers. */
export interface DriverOptions {
  /** The bridge's event log: the driver appends here so there is one source. */
  events: EventLog
  /** Bridge logger. */
  logger: SinkLogger
  /** Harness loopback port (the DSH driver uses it). */
  port: number
  /** Working directory reported as `cwd` (SPEC §6.5: `/workspace`). */
  cwd: string
  /** Executable to spawn for the `dsh` driver; `DSH_BIN`, default `dsh`. */
  bin?: string
  /** `DSH_HOME` for the `dsh` driver; `DSH_HOME`, default `/data/dsh-home`. */
  home?: string
  /** Where the `dsh` driver persists the resolved session id. */
  statePath?: string
  /** The permission pair the pod runs with; the `dsh` driver refuses anything but `never`. */
  permission?: { sandbox?: string; approval?: string }
}

/**
 * A harness driver.
 *
 * `poll(after, waitMs)` reads the driver's own view of the log; the bridge calls
 * it for `GET /_harness/messages` so a driver may translate native events before
 * they are stored. The stub appends directly and delegates to the log.
 */
export interface HarnessDriver {
  /** Which driver this is. */
  readonly kind: DriverKind
  /** Spawn or attach the harness process; idempotent. */
  start(): Promise<void>
  /** The harness's own state. */
  status(): HarnessStatus
  /** Accept one task. Must not run two turns at once on the same harness. */
  send(taskId: string, text: string): Promise<SendResult>
  /** Read events after a cursor, waiting up to `waitMs`. */
  poll(after: number, waitMs: number): Promise<{ events: BridgeEvent[]; next: number }>
  /** Cancel one task; `false` when it is not running. */
  cancel(taskId: string): Promise<boolean>
  /** Start a fresh harness session in the same workspace. */
  reset(): Promise<{ sessionId: string }>
  /** Stop the harness process; called on shutdown. */
  stop(): Promise<void>
  /**
   * The harness's own web UI, as a browser should load it.
   *
   * The harness the bridge drives is the same program a person opens in a
   * browser, and its UI is the transcript the project wanted (`dsh web`). A
   * driver that has one names the loopback origin here so the gateway can proxy
   * it; a driver with no UI (`stub`) returns `undefined` and the panel falls back
   * to the bridge's own rendering.
   * @returns the loopback base URL, or undefined when the driver has no UI.
   */
  webUrl(): string | undefined
  /**
   * Exchange the harness's launch token for a session cookie.
   *
   * The token authenticates the whole harness, so it never leaves this process:
   * the gateway proxies the UI and sets only the cookie (SPEC §10.4).
   * @returns the `name=value` pair, or undefined when the driver has no UI.
   */
  mintCookie(): Promise<string | undefined>
}

/** Raised when a driver cannot be started, with the reason in the message. */
export class DriverUnavailableError extends Error {
  override readonly name: string = 'DriverUnavailableError'
  /** The driver that was asked for. */
  readonly kind: DriverKind
  /** What would have to change for it to start, in one clause. */
  readonly requirement: string

  constructor(kind: DriverKind, requirement: string, detail: string) {
    super(`harness driver "${kind}" cannot start: ${detail} (required: ${requirement})`)
    this.kind = kind
    this.requirement = requirement
  }
}

/** Raised when a driver receives a request it cannot honour yet. */
export class DriverNotReadyError extends Error {
  override readonly name: string = 'DriverNotReadyError'
  /** The driver that refused. */
  readonly kind: DriverKind

  constructor(kind: DriverKind, detail: string) {
    super(`harness driver "${kind}" is not ready: ${detail}`)
    this.kind = kind
  }
}

