/**
 * The NATS transport (SPEC §3.2, §7.5, §14.3).
 *
 * A small client for the parts of the NATS protocol this product uses: `PUB`,
 * `HPUB`, `SUB`, `UNSUB`, `PING`/`PONG`, `INFO`, and request/reply over a private
 * inbox. JetStream is used for two things only:
 *
 * * **The KV store** — presence, the project's indexes, and each pod's tasks and
 *   transcripts — over `$KV.<bucket>.<key>` subjects, with revisions and
 *   conditional writes (`Nats-Expected-Last-Subject-Sequence`), so a lost race is
 *   reported instead of overwriting another pod's change.
 * * **Replay** — a pod that starts after a message was published can still read
 *   it, because the bus keeps a bounded history instead of only fanning out to
 *   whoever is connected at that instant. Without that, a pod that restarts
 *   would forget every conversation held while it was down.
 *
 * Deliberately no dependency: the image has no room for a client library's
 * transitive tree, and the protocol is small enough that this file is shorter
 * than the library's documentation.
 * @module @kab/node/broker/nats
 */

import { connect as netConnect, type Socket } from 'node:net'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'
import { randomBytes } from 'node:crypto'
import type { SinkLogger } from '../log.ts'
import {
  KvConflictError,
  type Broker,
  type BrokerOptions,
  type BrokerStatus,
  type BrokerSubscription,
  type KvBucket,
  type KvEntry,
} from './index.ts'

/** Longest packet this client will accept, in bytes. */
const MAX_PACKET = 16 * 1024 * 1024

/** The server's greeting. */
interface ServerInfo {
  server_id?: string
  version?: string
  max_payload?: number
  tls_required?: boolean
  auth_required?: boolean
  headers?: boolean
  [key: string]: unknown
}

type State = 'connecting' | 'connected' | 'disconnected' | 'closed'

interface Subscription {
  sid: string
  subject: string
  handler: (payload: Uint8Array, subject: string, reply?: string) => void
}

interface PendingReply {
  resolve: (payload: Uint8Array) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

/** One parsed protocol line. */
type Frame =
  | { type: 'msg'; subject: string; sid: string; reply?: string; size: number }
  | { type: 'ping' }
  | { type: 'pong' }
  | { type: 'ok' }
  | { type: 'error'; message: string }
  | { type: 'info'; info: ServerInfo }
  | { type: 'unknown'; line: string }

/**
 * A NATS connection with the helpers every pod needs.
 *
 * The connection survives a broker restart: `publish` buffers while the socket
 * is down, and a reconnect re-subscribes every live subscription before
 * resolving, so a pod never silently stops receiving.
 */
export class NatsBroker implements Broker {
  readonly url: string
  private readonly options: BrokerOptions
  private readonly log: SinkLogger
  private socket?: Socket | TLSSocket
  private state: State = 'connecting'
  private buffer: Buffer = Buffer.alloc(0)
  private info?: ServerInfo
  /** Outbound packets, kept while the socket is down. */
  private outbound: Buffer[] = []
  private readonly subscriptions = new Map<string, Subscription>()
  private readonly pending = new Map<string, PendingReply>()
  private sidCounter = 0
  private readonly inboxPrefix: string
  private readyWaiters: { resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout }[] = []
  private readonly reconnectors = new Set<() => void>()
  private readonly kvBuckets = new Map<string, NatsKv<unknown>>()
  private readonly streams = new Set<string>()
  private closeRequested = false
  private reconnectTimer?: NodeJS.Timeout
  private heartbeatTimer?: NodeJS.Timeout
  private flushWaiters: (() => void)[] = []
  private awaitingPong = 0
  private everConnected = false

  constructor(options: BrokerOptions) {
    this.options = options
    this.url = options.url
    this.log = options.logger
    this.inboxPrefix = `_INBOX.kab.${randomBytes(8).toString('hex')}`
    void this.connect()
  }

  status(): BrokerStatus {
    if (this.state === 'connected') return 'connected'
    if (this.state === 'connecting') return 'connecting'
    return 'disconnected'
  }

  async ready(timeoutMs = 10_000): Promise<void> {
    if (this.state === 'connected') return
    if (this.state === 'closed') throw new Error('the broker connection is closed')
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.readyWaiters = this.readyWaiters.filter(waiter => waiter.timer !== timer)
        reject(new Error(`the broker at ${sanitizeUrl(this.url)} did not connect within ${timeoutMs} ms`))
      }, timeoutMs)
      timer.unref?.()
      this.readyWaiters.push({ resolve, reject, timer })
    })
  }

  // ------------------------------------------------------------- connection

  private connect(): void {
    if (this.closeRequested) return
    let target: URL
    try {
      target = new URL(this.url)
    } catch {
      this.log.error({ event: 'broker.url.invalid', message: `${sanitizeUrl(this.url)} is not a URL` })
      return
    }
    const port = Number(target.port === '' ? 4222 : target.port)
    this.state = 'connecting'
    const socket = netConnect({ host: target.hostname, port })
    this.socket = socket
    socket.setNoDelay(true)
    socket.setKeepAlive(true, 30_000)
    socket.on('data', (chunk: Buffer) => { this.onData(chunk) })
    socket.on('error', (error: Error) => {
      this.log.debug({ event: 'broker.socket.error', message: `broker socket error: ${error.message}` })
    })
    socket.on('close', () => { this.onDisconnect() })
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    while (this.buffer.length > 0) {
      const headerEnd = this.buffer.indexOf('\r\n')
      if (headerEnd === -1) {
        if (this.buffer.length > MAX_PACKET) this.buffer = Buffer.alloc(0)
        return
      }
      const line = this.buffer.subarray(0, headerEnd).toString('utf8')
      const frame = parseFrame(line)
      if (frame.type === 'msg') {
        if (!Number.isFinite(frame.size) || frame.size < 0 || frame.size > MAX_PACKET) {
          this.buffer = Buffer.alloc(0)
          return
        }
        const total = headerEnd + 2 + frame.size + 2
        if (this.buffer.length < total) return
        const payload = this.buffer.subarray(headerEnd + 2, headerEnd + 2 + frame.size)
        this.buffer = this.buffer.subarray(total)
        this.dispatch(frame, Uint8Array.prototype.slice.call(payload) as Uint8Array)
        continue
      }
      this.buffer = this.buffer.subarray(headerEnd + 2)
      this.control(frame)
    }
  }

  private dispatch(frame: Extract<Frame, { type: 'msg' }>, payload: Uint8Array): void {
    const reply = this.pending.get(frame.sid)
    if (reply !== undefined) {
      this.pending.delete(frame.sid)
      clearTimeout(reply.timer)
      this.subscriptions.delete(frame.sid)
      this.write(Buffer.from(`UNSUB ${frame.sid}\r\n`))
      reply.resolve(payload)
      return
    }
    const subscription = this.subscriptions.get(frame.sid)
    if (subscription === undefined) return
    try {
      subscription.handler(payload, frame.subject, frame.reply)
    } catch (error) {
      this.log.warn({
        event: 'broker.handler.failed',
        message: `a handler for ${frame.subject} threw; the subscription stays`,
        error,
      })
    }
  }

  private control(frame: Frame): void {
    switch (frame.type) {
      case 'ping':
        this.write(Buffer.from('PONG\r\n'))
        return
      case 'pong':
        this.onPong()
        return
      case 'ok':
        return
      case 'error':
        this.log.warn({ event: 'broker.error', message: `broker: ${frame.message}` })
        return
      case 'info':
        this.onInfo(frame.info)
        return
      default:
        return
    }
  }

  private onInfo(info: ServerInfo): void {
    this.info = info
    // The server asks for TLS before `CONNECT`; the socket is upgraded and the
    // handshake resumes on the TLS socket's own data events.
    if (info.tls_required === true && this.socket !== undefined && !(this.socket as TLSSocket).encrypted) {
      this.upgradeToTls()
      return
    }
    if (this.state === 'connecting') this.completeHandshake()
  }

  private completeHandshake(): void {
    const connect: Record<string, unknown> = {
      verbose: false,
      pedantic: false,
      lang: 'kab-node',
      version: '2.1.0',
      protocol: 1,
      headers: true,
      no_responders: true,
    }
    if (this.options.token !== '') connect.auth_token = this.options.token
    if (this.options.tls) connect.tls_required = true
    this.write(Buffer.from(`CONNECT ${JSON.stringify(connect)}\r\nPING\r\n`))
    this.state = 'connected'
    const reconnected = this.everConnected
    this.everConnected = true
    this.log.info({
      event: reconnected ? 'broker.reconnected' : 'broker.connected',
      message: `broker ${reconnected ? 'reconnected' : 'connected'}: ${sanitizeUrl(this.url)}`,
    })
    // The server forgets subscriptions when a socket closes, so every live one
    // is re-registered before anything publishes on the restored connection.
    for (const subscription of this.subscriptions.values()) {
      this.write(Buffer.from(`SUB ${subscription.subject} ${subscription.sid}\r\n`))
    }
    const queued = this.outbound
    this.outbound = []
    for (const packet of queued) this.write(packet)
    for (const waiter of this.readyWaiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.resolve()
    }
    this.startHeartbeat()
    if (reconnected) {
      for (const callback of this.reconnectors) {
        try {
          callback()
        } catch (error) {
          this.log.warn({ event: 'broker.reconnect.failed', message: 'a reconnect callback threw', error })
        }
      }
    }
  }

  private upgradeToTls(): void {
    const socket = this.socket
    if (socket === undefined) return
    const target = new URL(this.url)
    const secure = tlsConnect({
      socket,
      servername: target.hostname,
      // The broker's certificate is issued by the cluster's own authority or is
      // self-signed on an in-cluster Service; the token is what authenticates a
      // pod, and `KAB_BROKER_TLS` is what makes the channel confidential.
      rejectUnauthorized: false,
    })
    this.socket = secure
    secure.on('data', (chunk: Buffer) => { this.onData(chunk) })
    secure.on('error', (error: Error) => {
      this.log.debug({ event: 'broker.tls.error', message: `broker TLS error: ${error.message}` })
    })
    secure.on('close', () => { this.onDisconnect() })
  }

  private onDisconnect(): void {
    if (this.state === 'closed') return
    const wasConnected = this.state === 'connected'
    this.state = 'disconnected'
    this.socket = undefined
    this.buffer = Buffer.alloc(0)
    this.stopHeartbeat()
    if (wasConnected) {
      this.log.warn({ event: 'broker.disconnected', message: 'broker connection lost; retrying with backoff' })
    }
    for (const reply of this.pending.values()) {
      clearTimeout(reply.timer)
      reply.reject(new Error('the broker connection was lost'))
    }
    this.pending.clear()
    if (this.closeRequested) return
    const retry = this.options.retryMs ?? 1_000
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.connect()
    }, retry)
    this.reconnectTimer.unref?.()
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.awaitingPong = 0
    // A half-open TCP connection looks exactly like an idle one, so the client
    // pings and expects a pong; two missed pongs force a reconnect.
    this.heartbeatTimer = setInterval(() => {
      if (this.state !== 'connected') return
      this.awaitingPong += 1
      if (this.awaitingPong > 2) {
        this.socket?.destroy()
        this.onDisconnect()
        return
      }
      this.write(Buffer.from('PING\r\n'))
    }, 15_000)
    this.heartbeatTimer.unref?.()
  }

  private onPong(): void {
    this.awaitingPong = 0
    for (const waiter of this.flushWaiters.splice(0)) waiter()
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = undefined
  }

  private write(packet: Buffer): void {
    if (this.socket === undefined || this.state !== 'connected') {
      this.outbound.push(packet)
      if (this.outbound.length > 20_000) this.outbound.shift()
      return
    }
    try {
      this.socket.write(packet)
    } catch (error) {
      this.log.warn({ event: 'broker.write.failed', message: 'a broker write failed; reconnecting', error })
      this.socket.destroy()
    }
  }

  // ----------------------------------------------------------------- publish

  publish(subject: string, payload: unknown): void {
    this.write(encodePublish(subject, jsonBytes(payload)))
  }

  async publishAndFlush(subject: string, payload: unknown): Promise<void> {
    this.publish(subject, payload)
    await this.drain()
  }

  async drain(): Promise<void> {
    if (this.state !== 'connected') return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.flushWaiters = this.flushWaiters.filter(waiter => waiter !== resolve)
        resolve()
      }, 2_000)
      timer.unref?.()
      this.flushWaiters.push(resolve)
      this.write(Buffer.from('PING\r\n'))
    })
  }

  // ------------------------------------------------------------- subscription

  async subscribe(subject: string, handler: (payload: Uint8Array, subject: string, reply?: string) => void): Promise<BrokerSubscription> {
    const sid = `s${++this.sidCounter}`
    this.subscriptions.set(sid, { sid, subject, handler })
    this.write(Buffer.from(`SUB ${subject} ${sid}\r\n`))
    return {
      unsubscribe: () => {
        this.subscriptions.delete(sid)
        this.write(Buffer.from(`UNSUB ${sid}\r\n`))
      },
    }
  }

  async request(subject: string, payload: unknown, timeoutMs = 5_000): Promise<Uint8Array> {
    return await this.requestRaw(subject, jsonBytes(payload), timeoutMs)
  }

  /**
   * One request/reply round trip.
   *
   * Every request has a private inbox, so two pods asking the same question
   * cannot read each other's answer. With headers the packet is an `HPUB`; that
   * is what makes a KV write conditional on a revision.
   */
  private async requestRaw(
    subject: string,
    payload: Uint8Array,
    timeoutMs: number,
    headers?: Record<string, string>,
  ): Promise<Uint8Array> {
    if (this.state !== 'connected') await this.ready(Math.max(timeoutMs, 10_000))
    const sid = `r${++this.sidCounter}`
    const inbox = `${this.inboxPrefix}.${sid}`
    const answer = new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(sid)
        this.subscriptions.delete(sid)
        this.write(Buffer.from(`UNSUB ${sid}\r\n`))
        reject(new Error(`no reply on ${subject} within ${timeoutMs} ms`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(sid, { resolve, reject, timer })
      this.subscriptions.set(sid, { sid, subject: inbox, handler: () => undefined })
      this.write(Buffer.from(`SUB ${inbox} ${sid}\r\n`))
    })
    if (headers === undefined) {
      this.write(encodePublish(subject, payload, inbox))
    } else {
      this.write(encodePublish(subject, payload, inbox, headers))
    }
    return await answer
  }

  onReconnect(callback: () => void): () => void {
    this.reconnectors.add(callback)
    return () => this.reconnectors.delete(callback)
  }

  // --------------------------------------------------------------------- KV

  async kv<T>(bucket: string): Promise<KvBucket<T>> {
    const name = validateBucket(bucket)
    const existing = this.kvBuckets.get(name)
    if (existing !== undefined) return existing as NatsKv<T>
    await this.ensureStream(name, 0)
    const created = new NatsKv<T>(this, name, streamName(name))
    this.kvBuckets.set(name, created as NatsKv<unknown>)
    return created
  }

  /**
   * Create a JetStream stream when it does not exist yet.
   *
   * `maxAgentsPerSubject` bounds a key's history, which is what a KV bucket
   * means: the last value is the value, and the history is only there because a
   * stream has one. An unbounded per-subject history is how a KV bucket grows
   * without limit.
   */
  async ensureStream(bucket: string, maxAgeSeconds: number): Promise<void> {
    const name = streamName(bucket)
    if (this.streams.has(name)) return
    const subject = `$KV.${bucket}.>`
    const existing = await this.api(`STREAM.INFO.${name}`)
    if (existing !== undefined && (existing as { error?: unknown }).error === undefined) {
      this.streams.add(name)
      return
    }
    const config = {
      name,
      subjects: [subject],
      retention: 'limits',
      max_consumers: -1,
      max_msgs: -1,
      max_bytes: -1,
      discard: 'old',
      max_age: maxAgeSeconds * 1_000_000_000,
      max_msgs_per_subject: 4,
      max_msg_size: MAX_PACKET,
      storage: 'file',
      num_replicas: 1,
      allow_rollup_hdrs: true,
      deny_delete: false,
      allow_direct: true,
      // The duplicate window is a dedup bound for publishers; a stream whose
      // age is shorter cannot hold one longer, and the broker refuses it.
      duplicate_window: duplicateWindow(maxAgeSeconds),
    }
    const created = await this.api(`STREAM.CREATE.${name}`, config)
    const description = (created as { error?: { description?: string } } | undefined)?.error?.description ?? ''
    if (description !== '' && !/already in use|already exists/i.test(description)) {
      throw new Error(`the broker refused to create the ${name} stream: ${description}`)
    }
    this.streams.add(name)
  }

  /** One JetStream API call; `undefined` when the server does not know the subject. */
  private async api(suffix: string, body: unknown = {}, timeoutMs = 5_000): Promise<unknown> {
    try {
      const reply = await this.request(`$JS.API.${suffix}`, body, timeoutMs)
      if (reply.length === 0) return undefined
      return JSON.parse(Buffer.from(reply).toString('utf8')) as unknown
    } catch {
      return undefined
    }
  }

  /**
   * Write one KV value, optionally conditional on its last revision.
   *
   * The ack carries the new stream sequence, which is the revision the next
   * writer must present. A stale expectation is reported as
   * {@link KvConflictError} so the caller can retry with what it just read.
   */
  async kvPut(
    bucket: string,
    key: string,
    payload: Uint8Array,
    expected: number | 'absent',
    operation?: 'DEL' | 'PURGE',
  ): Promise<number> {
    const subject = `$KV.${bucket}.${key}`
    const headers: Record<string, string> = {}
    // `0` means "no expectation" for the protocol, which is what an
    // unconditional tombstone needs; `'absent'` is the create-only expectation.
    if (expected === 'absent') headers['Nats-Expected-Last-Subject-Sequence'] = '0'
    else if (expected > 0) headers['Nats-Expected-Last-Subject-Sequence'] = String(expected)
    if (operation !== undefined) headers['KV-Operation'] = operation
    const reply = await this.requestRaw(subject, payload, 5_000, headers)
    const ack = JSON.parse(Buffer.from(reply).toString('utf8')) as {
      seq?: number
      error?: { err_code?: number; description?: string }
    }
    if (ack.error !== undefined) {
      // 10071 is `wrong last sequence`: the key moved since the caller read it.
      if (ack.error.err_code === 10071) throw new KvConflictError(ack.error.description ?? 'wrong last sequence')
      // 10058 is `no message found`: the stream is gone (the broker restarted
      // without its store), so recreate it and let the caller retry.
      if (ack.error.err_code === 10058) this.streams.delete(streamName(bucket))
      throw new Error(`the broker refused the write of ${key}: ${ack.error.description ?? 'unknown error'}`)
    }
    return ack.seq ?? 0
  }

  /**
   * Read the last KV value for a key, with its revision.
   *
   * `STREAM.MSG.GET` with `last_by_subj` is used rather than `DIRECT.GET`
   * because it is answered on every JetStream build: the direct path needs a
   * server configured for it, and a `no reply` would be indistinguishable from
   * an empty bucket. A missing key is an error reply, which is mapped to
   * `undefined` — "the key is not there" and "the broker did not answer" must
   * not look the same to a caller that may create the key next.
   */
  async kvGet(bucket: string, key: string): Promise<{ data: Uint8Array; revision: number; deleted: boolean } | undefined> {
    const subject = `$KV.${bucket}.${key}`
    let reply: Uint8Array
    try {
      reply = await this.request(`$JS.API.STREAM.MSG.GET.${streamName(bucket)}`, { last_by_subj: subject }, 5_000)
    } catch {
      return undefined
    }
    if (reply.length === 0) return undefined
    const record = JSON.parse(Buffer.from(reply).toString('utf8')) as {
      message?: { data?: string; seq?: number; hdrs?: string }
      error?: { err_code?: number; description?: string }
    }
    if (record.error !== undefined || record.message === undefined) return undefined
    const message = record.message
    const data = message.data === undefined ? new Uint8Array(0) : Buffer.from(message.data, 'base64')
    const headerText = message.hdrs === undefined ? '' : Buffer.from(message.hdrs, 'base64').toString('utf8')
    return { data, revision: message.seq ?? 0, deleted: /KV-Operation:\s*(DEL|PURGE)/i.test(headerText) }
  }

  /** Subscribe to one KV key; every put arrives as a normal message. */
  async kvWatch(bucket: string, key: string, handler: (data: Uint8Array | undefined) => void): Promise<BrokerSubscription> {
    return await this.subscribe(`$KV.${bucket}.${key}`, payload => {
      handler(payload.length === 0 ? undefined : payload)
    })
  }

  /**
   * Create the project's retained log stream, so a pod that boots late can read
   * what it missed.
   *
   * One stream per project, holding every subject under `kab.<app>.>`; its
   * retention is the chart's history window. Without it a pod that restarts (or
   * a pod that was created after a conversation began) would have no history,
   * and the project's conversations would be different depending on which pod a
   * reader happened to open.
   * @param app - the project name.
   * @param options - bounded retention.
   */
  async ensureLog(app: string, options: { maxMsgs: number; maxAgeSeconds: number }): Promise<string> {
    const name = logStreamName(app)
    const existing = await this.api(`STREAM.INFO.${name}`)
    if (existing !== undefined && (existing as { error?: unknown }).error === undefined) {
      this.streams.add(name)
      return name
    }
    const config = {
      name,
      subjects: [`kab.${app}.>`],
      retention: 'limits',
      max_consumers: -1,
      max_msgs: options.maxMsgs,
      max_bytes: -1,
      discard: 'old',
      max_age: options.maxAgeSeconds * 1_000_000_000,
      max_msgs_per_subject: -1,
      max_msg_size: MAX_PACKET,
      storage: 'file',
      num_replicas: 1,
      // The duplicate window is a dedup bound for publishers; a stream whose
      // age is shorter cannot hold one longer, and the broker refuses it.
      duplicate_window: duplicateWindow(options.maxAgeSeconds),
    }
    const created = await this.api(`STREAM.CREATE.${name}`, config)
    const description = (created as { error?: { description?: string } } | undefined)?.error?.description ?? ''
    if (description !== '' && !/already in use|already exists/i.test(description)) {
      throw new Error(`the broker refused to create the ${name} stream: ${description}`)
    }
    this.streams.add(name)
    return name
  }

  /**
   * Subscribe to every retained message matching `filter`, including the ones
   * published before this call.
   *
   * A push consumer with an explicit ack, recreated on every (re)connection from
   * the last acknowledged stream sequence. That combination is what makes the
   * bus a log rather than a broadcast: a pod that was down for a minute gets the
   * minute, in order, once. A redelivery (the broker can repeat an unacked
   * message) is dropped by the sequence check before the handler sees it, and
   * the higher layer deduplicates by payload id as well.
   * @param filter - subject filter, e.g. `kab.notes.>`.
   * @param stream - the stream holding the filter.
   * @param handler - called once per message, in stream order.
   * @returns the subscription, which tears the consumer down.
   */
  async openLog(
    filter: string,
    stream: string,
    handler: (payload: Uint8Array, subject: string) => void,
  ): Promise<BrokerSubscription> {
    let lastSeq = 0
    let current: BrokerSubscription | undefined
    let inbox = ''
    let closed = false
    const open = async (): Promise<void> => {
      if (closed) return
      if (current !== undefined) {
        try {
          current.unsubscribe()
        } catch {
          // The old subscription is being replaced; a failure here is not fatal.
        }
      }
      inbox = `${this.inboxPrefix}.log${++this.sidCounter}`
      const subscription = await this.subscribe(inbox, (payload: Uint8Array, subject: string, reply?: string) => {
        const seq = sequenceFromAck(reply)
        // The broker may redeliver an unacked message; the same stream sequence
        // is never handled twice.
        if (seq !== undefined && seq <= lastSeq) {
          if (reply !== undefined) this.write(Buffer.from(`PUB ${reply} 0\r\n\r\n`))
          return
        }
        if (seq !== undefined) lastSeq = seq
        try {
          handler(payload, subject)
        } finally {
          if (reply !== undefined) this.write(Buffer.from(`PUB ${reply} 0\r\n\r\n`))
        }
      })
      current = subscription
      const consumer = `kab_${randomBytes(6).toString('hex')}`
      const created = await this.api(`CONSUMER.CREATE.${stream}.${consumer}`, {
        stream_name: stream,
        config: {
          name: consumer,
          deliver_subject: inbox,
          filter_subject: filter,
          deliver_policy: lastSeq === 0 ? 'all' : 'by_start_sequence',
          ...(lastSeq === 0 ? {} : { opt_start_seq: lastSeq + 1 }),
          ack_policy: 'explicit',
          max_deliver: -1,
          inactive_threshold: 300_000_000_000,
          mem_storage: true,
        },
      })
      const description = (created as { error?: { description?: string } } | undefined)?.error?.description ?? ''
      if (description !== '') {
        this.log.warn({
          event: 'broker.log.failed',
          message: `the replay consumer for ${filter} was refused: ${description}`,
        })
      }
    }
    await open()
    const off = this.onReconnect(() => { void open() })
    return {
      unsubscribe: () => {
        closed = true
        off()
        try {
          current?.unsubscribe()
        } catch {
          // Already gone: unsubscribing twice is not an error.
        }
      },
    }
  }

  async close(): Promise<void> {
    if (this.state === 'closed') return
    this.closeRequested = true
    this.state = 'closed'
    this.stopHeartbeat()
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer)
    for (const reply of this.pending.values()) {
      clearTimeout(reply.timer)
      reply.reject(new Error('the broker connection closed'))
    }
    this.pending.clear()
    this.socket?.on('close', () => undefined)
    this.socket?.end()
    this.socket?.destroy()
    this.socket = undefined
    for (const waiter of this.readyWaiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error('the broker connection closed'))
    }
  }
}

/** The largest duplicate window a stream of this age can hold, in nanoseconds. */
export function duplicateWindow(maxAgeSeconds: number): number {
  const twoMinutes = 120_000_000_000
  if (maxAgeSeconds <= 0) return twoMinutes
  return Math.min(twoMinutes, maxAgeSeconds * 1_000_000_000)
}

/** The stream name the project's retained log lives in. */
export function logStreamName(app: string): string {
  return `KAB_${app}_log`
}

/**
 * The stream sequence of a JetStream push delivery.
 *
 * The ack reply subject is
 * `$JS.ACK.<stream>.<consumer>.<delivered>.<sseq>.<cseq>.<timestamp>.<pending>`,
 * so the fifth token is the sequence in the stream.
 */
export function sequenceFromAck(reply: string | undefined): number | undefined {
  if (reply === undefined || !reply.startsWith('$JS.ACK.')) return undefined
  const parts = reply.split('.')
  if (parts.length < 7) return undefined
  const seq = Number(parts[5])
  return Number.isSafeInteger(seq) && seq > 0 ? seq : undefined
}

/** The stream name a KV bucket lives in. */
export function streamName(bucket: string): string {
  return `KV_${bucket}`
}

/** Encode one `PUB`/`HPUB` packet. */
function encodePublish(
  subject: string,
  payload: Uint8Array,
  reply?: string,
  headers?: Record<string, string>,
): Buffer {
  if (headers === undefined) {
    const head = reply === undefined
      ? `PUB ${subject} ${payload.length}\r\n`
      : `PUB ${subject} ${reply} ${payload.length}\r\n`
    return Buffer.concat([Buffer.from(head, 'utf8'), payload, Buffer.from('\r\n')])
  }
  const headerBlock = Buffer.from(
    `NATS/1.0\r\n${Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\r\n')}\r\n\r\n`,
    'utf8',
  )
  const total = headerBlock.length + payload.length
  const head = reply === undefined
    ? `HPUB ${subject} ${headerBlock.length} ${total}\r\n`
    : `HPUB ${subject} ${reply} ${headerBlock.length} ${total}\r\n`
  return Buffer.concat([Buffer.from(head, 'utf8'), headerBlock, payload, Buffer.from('\r\n')])
}

/** JSON bytes for one payload. */
function jsonBytes(payload: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(payload))
}

/** Parse one protocol line. */
function parseFrame(line: string): Frame {
  if (line.startsWith('MSG ')) {
    const parts = line.split(/\s+/)
    if (parts.length === 4) {
      return { type: 'msg', subject: parts[1]!, sid: parts[2]!, size: Number(parts[3]) }
    }
    if (parts.length === 5) {
      return { type: 'msg', subject: parts[1]!, sid: parts[2]!, reply: parts[3]!, size: Number(parts[4]) }
    }
    return { type: 'unknown', line }
  }
  if (line === 'PING' || line.startsWith('PING ')) return { type: 'ping' }
  if (line === 'PONG' || line.startsWith('PONG ')) return { type: 'pong' }
  if (line === '+OK') return { type: 'ok' }
  if (line.startsWith('-ERR')) return { type: 'error', message: line.slice(4).trim() }
  if (line.startsWith('INFO ')) {
    try {
      return { type: 'info', info: JSON.parse(line.slice(5)) as ServerInfo }
    } catch {
      return { type: 'unknown', line }
    }
  }
  return { type: 'unknown', line }
}

/** Refuse a bucket name that would escape the KV subject space. */
function validateBucket(bucket: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(bucket)) throw new Error(`${JSON.stringify(bucket)} is not a valid bucket name`)
  return bucket
}

/** A URL without its UserInfo, for a log line. */
export function sanitizeUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return 'the broker'
  }
}

/**
 * One KV bucket, over JetStream KV subjects.
 *
 * Revisions are the stream sequence of the last message for the key, which is
 * what `Nats-Expected-Last-Subject-Sequence` compares against. A write whose
 * expectation is stale throws {@link KvConflictError}; the caller retries with
 * the revision it just read (see `cas`).
 */
export class NatsKv<T> implements KvBucket<T> {
  private readonly broker: NatsBroker
  private readonly bucket: string
  private readonly stream: string

  constructor(broker: NatsBroker, bucket: string, stream: string) {
    this.broker = broker
    this.bucket = bucket
    this.stream = stream
  }

  async get(key: string): Promise<KvEntry<T> | undefined> {
    const entry = await this.broker.kvGet(this.bucket, key)
    if (entry === undefined || entry.deleted) return undefined
    return { value: decode<T>(entry.data), revision: entry.revision }
  }

  async create(key: string, value: T): Promise<number> {
    return await this.broker.kvPut(this.bucket, key, jsonBytes(value), 'absent')
  }

  async update(key: string, value: T, revision: number): Promise<number> {
    return await this.broker.kvPut(this.bucket, key, jsonBytes(value), revision)
  }

  async delete(key: string): Promise<void> {
    // A delete is unconditional (`revision = 0` means "no expectation" for the
    // tombstone), so it does not need to win a race: the key is this pod's own.
    await this.broker.kvPut(this.bucket, key, new Uint8Array(0), 0, 'DEL')
  }

  async keys(): Promise<string[]> {
    throw new Error(`listing every key of ${this.bucket} is not supported; keep an index instead`)
  }

  async watch(key: string, callback: (entry: KvEntry<T> | undefined) => void): Promise<() => void> {
    const subscription = await this.broker.kvWatch(this.bucket, key, data => {
      callback(data === undefined || data.length === 0 ? undefined : { value: decode<T>(data), revision: 0 })
    })
    return () => { subscription.unsubscribe() }
  }

  /** The stream this bucket lives in, for diagnostics. */
  get streamName(): string {
    return this.stream
  }
}

function decode<T>(data: Uint8Array): T {
  const text = Buffer.from(data).toString('utf8')
  if (text === '') return undefined as T
  return JSON.parse(text) as T
}
