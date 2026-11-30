/**
 * The broker: the only path between pods (SPEC §3.2, §7.5).
 *
 * Every pod is a peer. There is no manager to call, so a pod that wants another
 * pod to do something publishes a message on a subject the other pod subscribes
 * to, and reads the answer from the broker rather than from an HTTP socket.
 * Subjects are derived from the project, the target, and nothing else:
 *
 * | Subject | Publisher | Subscriber |
 * |---|---|---|
 * | `kab.<app>.message.<workspace>` | the sender | the addressed pod, every pod for `all`, any idle pod for `auto` |
 * | `kab.<app>.task.<agent>` | the pod running the turn | every pod (the project's task index) |
 * | `kab.<app>.event.<agent>` | the pod running the turn | every pod (transcript fan-out) |
 * | `kab.<app>.presence.<node>` | every pod | every pod (the status model) |
 * | `kab.<app>.announce` | every pod | every pod (boot, reconnection, roll call) |
 *
 * The design keeps three properties a distributed system needs and a manager
 * used to provide for free:
 *
 * 1. **One writer per key.** A task lives in the KV bucket of the pod that ran
 *    it, and only that pod writes its record. The sender writes its own chat
 *    record in its own bucket. Nobody writes a key another pod owns.
 * 2. **No lost update on the shared counters.** The project's monotonic
 *    counter, the message index and the message log are updated with a
 *    compare-and-set revision loop; a lost race is retried, never overwritten.
 * 3. **Deduplication is durable.** A subscriber remembers the last id it
 *    accepted from each sender, so a redelivery after a reconnect cannot run the
 *    same prompt twice.
 * @module @kab/node/broker
 */

import type { SinkLogger } from '../log.ts'

export * from './wire.ts'
export * from './subjects.ts'

/** One KV entry, with the revision a compare-and-set needs. */
export interface KvEntry<T> {
  value: T
  /** Monotonic per key; the value to pass back to `update`. */
  revision: number
}

/** A compare-and-set that lost the race. */
export class KvConflictError extends Error {
  override readonly name = 'KvConflictError'
  constructor(message = 'the key changed since it was read') {
    super(message)
  }
}

/** The broker's own connection state, for the status document. */
export type BrokerStatus = 'connected' | 'connecting' | 'disconnected'

/**
 * A key-value bucket, revisioned and conditional.
 *
 * The interface is small on purpose: a distributed store's most common bug is a
 * read-modify-write that assumed no one else was writing. Every write that can
 * race takes the revision it read, so the loser is told instead of silently
 * erasing the winner's change.
 */
export interface KvBucket<T> {
  /** Read one key; `undefined` when it does not exist. */
  get(key: string): Promise<KvEntry<T> | undefined>
  /** Create a key that must not exist; throws {@link KvConflictError} when it does. */
  create(key: string, value: T): Promise<number>
  /** Replace a key only if its revision still matches. */
  update(key: string, value: T, revision: number): Promise<number>
  /** Remove a key, whatever its revision. */
  delete(key: string): Promise<void>
  /** Every key in the bucket. */
  keys(): Promise<string[]>
  /** Watch one key; the callback runs with `undefined` after a delete. */
  watch(key: string, callback: (entry: KvEntry<T> | undefined) => void): Promise<() => void>
}

/** A live subscription. */
export interface BrokerSubscription {
  unsubscribe(): void
}

/** Options for one broker connection. */
export interface BrokerOptions {
  url: string
  token: string
  tls: boolean
  reconnectMs: number
  logger: SinkLogger
  /** Delay between connection attempts, in milliseconds (default 1 000). */
  retryMs?: number
}

/** A broker connection with the helpers every pod needs. */
export interface Broker {
  /** The URL, without credentials (never log the token). */
  readonly url: string
  status(): BrokerStatus
  /** Publish a JSON payload, fire and forget. */
  publish(subject: string, payload: unknown): void
  /** Publish and wait until the broker has it (tests and shutdown). */
  publishAndFlush(subject: string, payload: unknown): Promise<void>
  /** Subscribe to one subject; the handler receives the raw bytes. */
  subscribe(subject: string, handler: (payload: Uint8Array, subject: string, reply?: string) => void): Promise<BrokerSubscription>
  /**
   * Create the project's retained log, so a pod that boots late can read what it
   * missed. One stream per project, bounded by the chart's history window.
   */
  ensureLog(app: string, options: { maxMsgs: number; maxAgeSeconds: number }): Promise<string>
  /**
   * Subscribe to every retained message matching `filter`, including the ones
   * published before this call, in stream order and exactly once.
   */
  openLog(filter: string, stream: string, handler: (payload: Uint8Array, subject: string) => void): Promise<BrokerSubscription>
  /** Request/reply, used for the roll call and the tests' handshake. */
  request(subject: string, payload: unknown, timeoutMs?: number): Promise<Uint8Array>
  /** A KV bucket by name, created on first use. */
  kv<T>(bucket: string): Promise<KvBucket<T>>
  /** Resolve once connected, or reject after `timeoutMs`. */
  ready(timeoutMs?: number): Promise<void>
  /** Resolve once every published and subscribed message has been processed. */
  drain(): Promise<void>
  /** Called whenever the connection comes back after a drop. */
  onReconnect(callback: () => void): () => void
  close(): Promise<void>
}

/**
 * Retry a compare-and-set update until it lands.
 *
 * A lost race is normal on a shared counter: two pods bumping the project's
 * sequence at the same moment is the expected case, not an error. The loop is
 * bounded so a permanently failing write surfaces instead of spinning.
 * @param read - read the current value.
 * @param write - attempt to write it, with the revision that was read.
 * @param attempt - the transition to apply, which must be a pure function.
 * @param tries - how many revisions to try before giving up.
 * @returns the revision written, and the value it wrote.
 */
export async function cas<T>(
  read: () => Promise<KvEntry<T> | undefined>,
  write: (value: T, revision: number) => Promise<number>,
  attempt: (current: T | undefined) => T,
  tries = 25,
): Promise<{ revision: number; value: T }> {
  let lastError: unknown
  for (let index = 0; index < tries; index += 1) {
    const current = await read()
    const next = attempt(current?.value)
    try {
      const revision = current === undefined
        ? await write(next, 0)
        : await write(next, current.revision)
      return { revision, value: next }
    } catch (error) {
      if (!(error instanceof KvConflictError)) throw error
      lastError = error
      // A tiny jitter keeps two retrying pods from colliding forever.
      await new Promise(resolve => setTimeout(resolve, Math.random() * (index + 1) * 2))
    }
  }
  throw lastError instanceof Error ? lastError : new KvConflictError('cas gave up after repeated conflicts')
}
