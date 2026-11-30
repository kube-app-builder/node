/**
 * The pod's hub: the distributed replacement for the manager's runtime
 * (SPEC §5.4, §7.5, §8.3).
 *
 * Every pod runs one, and every hub is a peer. It owns five things:
 *
 * 1. **Presence.** Each pod publishes its own record on its own subject and
 *    never writes another pod's key, so a stale record from a pod that died is
 *    reported `unreachable` by TTL rather than by a manager's judgement.
 * 2. **Conversations.** A chat message is addressed to `auto`, `all`, `manager`,
 *    or one agent. The hub decides whether *this* pod should run it — by rank for
 *    `all`, by availability for `auto` — and, when it does, mints the task,
 *    publishes it, and hands it to the realm that owns the bridge.
 * 3. **Fan-out.** The hub subscribes to the project's retained log, so a pod can
 *    show a conversation that ran on another pod and replays what it missed
 *    while it was down.
 * 4. **The status document.** The panel and the status page read the union of
 *    the presence records, which is what the manager used to assemble from the
 *    Kubernetes API.
 * 5. **Deduplication.** A redelivered chat id, task state, or event is dropped
 *    before any side effect, because the broker may repeat a message after a
 *    reconnect.
 * @module @kab/node/hub
 */

import type { NodeConfig } from '../config.ts'
import type { SinkLogger } from '../log.ts'
import type { Broker, BrokerSubscription, KvBucket } from '../broker/index.ts'
import {
  allRecipients,
  rankOf,
  Subjects,
  ALL_TARGET,
  AUTO_TARGET,
  MANAGER_NODE,
} from '../broker/subjects.ts'
import {
  parseAnnounce,
  parseChat,
  parseEvent,
  parsePresence,
  parseTask,
  PROTOCOL_VERSION,
  type ChatEnvelope,
  type NodeStatus,
  type PresenceWire,
  type TaskState,
  type TaskWire,
} from '../broker/wire.ts'
import { isSettled } from '../broker/wire.ts'
import type { TranscriptStore } from '../transcripts/index.ts'

/** One row of the status model (SPEC §5.5). */
export interface PoolMember {
  name: string
  podName: string
  role: 'manager' | 'agent'
  status: NodeStatus
  harness: string
  queueDepth: number
  currentTask?: string
  lastError?: string
  model?: string
  sessionId?: string
  since: string
  /** When this pod last reported; older than the TTL means `unreachable`. */
  seenAt: string
  /** Whether this pod is the one serving the request. */
  self: boolean
  /** Where to open this pod's own origin, when the chart publishes one. */
  url: string
}

/** One conversation, as the panel and the history list see it. */
export interface Conversation extends TaskWire {
  /** Whether this pod owns the transcript (it ran the turn). */
  local: boolean
  events: { seq: number; kind: string; text: string; at: string }[]
  truncated?: boolean
}

/** One recipient of a submission, and the task id minted for it. */
export interface RoutedTask {
  /** The chat id, sent to this recipient. */
  taskId: string
  /** `all`, `auto`, the agent name, or `manager`. */
  target: string
  /** Whether this pod runs it. */
  local: boolean
}

/**
 * What `POST /_builder/api/messages` answers.
 *
 * A broadcast has one task per recipient, because each pod runs its own turn and
 * keeps its own transcript; a single message has exactly one entry. `taskId` is
 * the first recipient's task, which is what a caller that addresses one pod
 * expects and what a broadcast's history shows first.
 */
export interface SubmitResult {
  taskId: string
  workspace: string
  agent?: string
  state: TaskState
  queued: boolean
  tasks: RoutedTask[]
}

/** The status document `/_builder/api/status` serves (SPEC §5.5, §9). */
export interface HubStatus {
  app: string
  node: string
  role: 'manager' | 'agent'
  version: string
  protocol: number
  broker: { url: string; status: string }
  presence: { ttlSeconds: number }
  pool: { members: PoolMember[]; counts: Record<NodeStatus, number> }
  queue: { depth: number; limit: number }
  harness: { kind: string; state: string }
  model: { provider: string; model: string; reasoningEffort?: string; resolved: boolean }
  repositories: { index: unknown; source: string; valid: boolean; errors: unknown[]; sync: unknown }
  /** The mounts this origin serves, so a reader can see what is where. */
  mounts: Record<string, string>
  /**
   * How a message reaches the project: the pod `auto` would pick right now, the
   * fan-out order, and this pod's peers.
   */
  routes: { auto: string | null; all: string[]; peers: string[] }
  uptimeSeconds: number
}

/** The bridge surface the realm owns (SPEC §6.5). */
export interface LocalBridge {
  send(taskId: string, text: string): Promise<{ accepted: boolean; error?: string }>
  cancel(taskId: string): Promise<void>
  status(): { state: NodeStatus; harness: string; sessionId?: string; queueDepth: number; currentTask?: string }
}

/** The delivery seam a hub calls to run a turn. */
export interface DeliverySeam {
  run(taskId: string): Promise<void>
  cancel(taskId: string): Promise<void>
  /** Whether this pod can take another turn right now. */
  free(): boolean
}

/** A sink for the panel's live stream (SPEC §8.3). */
export interface EventSink {
  send(event: string, data: unknown, id?: string): void
}

/** Everything the hub needs. */
export interface HubOptions {
  config: NodeConfig
  broker: Broker
  store: TranscriptStore
  logger: SinkLogger
  /** The local presence, updated by the realm as its state changes. */
  presence: () => {
    status: NodeStatus
    harness: string
    sessionId?: string
    queueDepth: number
    currentTask?: string
    lastError?: string
  }
  /** The workspace list this project declares: `manager` and the agents, in order. */
  pool: () => { manager: boolean; agents: string[] }
  /** The repository index, for the status document. */
  repositories?: () => { index: unknown; source: string; valid: boolean; errors: unknown[]; sync: unknown }
  /** The model this pod resolves, credential-free. */
  model?: () => { provider: string; model: string; reasoningEffort?: string; resolved: boolean }
  /** The mounts this origin serves, for the status document. */
  mounts?: () => Record<string, string>
  /** The image version, reported and stored on the presence record. */
  version: string
  /** Clock, for tests. */
  now?: () => Date
  /** Publish a presence heartbeat every N milliseconds (default 10 000). */
  heartbeatMs?: number
  /** Ask for a roll call every N milliseconds (default 30 000). */
  rollCallMs?: number
  /** The public URL of one workspace (SPEC §3.5), for the Open buttons. */
  urlFor?: (node: string) => string
}

/** The hub's surface. */
export interface Hub {
  start(): Promise<void>
  stop(): Promise<void>
  submit(workspace: string, text: string): Promise<SubmitResult>
  cancel(taskId: string): Promise<Conversation | undefined>
  conversation(taskId: string): Promise<Conversation | undefined>
  history(options?: { workspace?: string; agent?: string; after?: number; limit?: number }): Promise<{ conversations: Conversation[]; next: number }>
  members(): PoolMember[]
  counts(): Record<NodeStatus, number>
  status(): HubStatus
  subscribe(sink: EventSink): () => void
  replay(cursor: string): Promise<{ taskId: string; events: { seq: number; kind: string; text: string; at: string }[] } | undefined>
  brokerStatus(): string
  /**
   * Register the realm's turn runner.
   *
   * The hub decides *who* runs a message; the realm owns the bridge that runs the
   * turn (SPEC §6.5, §7). Keeping them apart is what lets the messaging layer be
   * tested against a broker with no harness in the way.
   */
  useDelivery(seam: DeliverySeam): void
  /** Re-read this pod's store after an import, so history reflects it. */
  refresh(): void
}

const STATES: readonly NodeStatus[] = ['starting', 'idle', 'working', 'unreachable', 'stopped']

/** Whether an id was seen before; bounded so it cannot grow forever. */
class SeenSet {
  private readonly ids = new Set<string>()
  private readonly order: string[] = []
  private readonly limit: number

  constructor(limit = 5_000) {
    this.limit = limit
  }

  add(id: string): boolean {
    if (this.ids.has(id)) return false
    this.ids.add(id)
    this.order.push(id)
    while (this.order.length > this.limit) {
      const oldest = this.order.shift()
      if (oldest !== undefined) this.ids.delete(oldest)
    }
    return true
  }
}

/**
 * Build the hub.
 *
 * Nothing here binds a port or starts a child: it is the messaging brain the
 * gateway calls, which is what makes it testable against a broker with no HTTP
 * server in the way.
 * @param options - configuration, broker, store, and the realm's presence.
 * @returns the hub, not yet started.
 */
export function createHub(options: HubOptions): Hub {
  const { config, broker, logger } = options
  const now = options.now ?? (() => new Date())
  const subjects = new Subjects(config.app)
  const seenChats = new SeenSet()
  const seenTasks = new SeenSet()
  /** Peers' latest presence, keyed by node. */
  const peers = new Map<string, PresenceWire>()
  /** Conversations this pod imported from the broker, keyed by task id. */
  const remote = new Map<string, Conversation>()
  const sinks = new Set<EventSink>()
  /** The task this pod is running, if any (one turn at a time, SPEC §5.4). */
  let running: string | undefined
  /** The last dispatch time per pod, for `auto`'s least-recently-used rule. */
  const lastUsed = new Map<string, string>()
  /** When this pod accepted the turn it still holds, for the busy window. */
  const busySince = new Map<string, string>()
  let rollCallId = ''
  const startedAt = now().toISOString()
  const subscriptions: BrokerSubscription[] = []
  let heartbeatTimer: NodeJS.Timeout | undefined
  let rollCallTimer: NodeJS.Timeout | undefined
  let presenceBucket: KvBucket<PresenceWire> | undefined
  let started = false
  let delivery: DeliverySeam | undefined
  /** The conversations this pod owns, for the status document's depth. */
  let queueDepth = 0

  function publish(event: string, data: unknown, id?: string): void {
    for (const sink of sinks) {
      try {
        sink.send(event, data, id)
      } catch {
        sinks.delete(sink)
      }
    }
  }

  function urlFor(node: string): string {
    return options.urlFor?.(node) ?? ''
  }

  function ownPresence(): PresenceWire {
    const facts = options.presence()
    const pool = options.pool()
    const order = allRecipients(pool.manager, pool.agents)
    const model = options.model?.()
    return {
      protocol: PROTOCOL_VERSION,
      kind: 'presence',
      app: config.app,
      at: startedAt,
      node: config.nodeId,
      role: config.role,
      status: facts.status,
      harness: facts.harness,
      queueDepth: facts.queueDepth,
      since: startedAt,
      seenAt: now().toISOString(),
      rank: rankOf(order, config.nodeId) ?? '',
      version: options.version,
      ...(facts.sessionId === undefined ? {} : { sessionId: facts.sessionId }),
      ...(facts.currentTask === undefined ? {} : { currentTask: facts.currentTask }),
      ...(facts.lastError === undefined ? {} : { lastError: facts.lastError }),
      ...(model === undefined || !model.resolved
        ? {}
        : { model: `${model.provider}/${model.model}${model.reasoningEffort === undefined ? '' : `@${model.reasoningEffort}`}` }),
    }
  }

  async function writePresence(): Promise<void> {
    if (presenceBucket === undefined) return
    try {
      // The key is this pod's own, so a plain overwrite races nobody: the only
      // writer is this pod, and a compare-and-set would add a retry loop to a
      // record whose author never changes.
      const existing = await presenceBucket.get(config.nodeId)
      await presenceBucket.update(config.nodeId, ownPresence(), existing?.revision ?? 0)
    } catch (error) {
      logger.debug({ event: 'presence.write.failed', message: 'could not write presence to the broker', error })
    }
  }

  function statusOf(record: PresenceWire): NodeStatus {
    if (record.status === 'stopped') return 'stopped'
    const age = now().getTime() - Date.parse(record.seenAt)
    if (!Number.isFinite(age)) return 'unreachable'
    return age > config.nodeTtlSeconds * 1000 ? 'unreachable' : record.status
  }

  function members(): PoolMember[] {
    const pool = options.pool()
    const order = allRecipients(pool.manager, pool.agents)
    const out: PoolMember[] = []
    for (const node of order) {
      const self = node === config.nodeId
      const record: PresenceWire = self ? ownPresence() : peers.get(node) ?? {
        protocol: PROTOCOL_VERSION,
        kind: 'presence',
        app: config.app,
        at: startedAt,
        node,
        role: node === MANAGER_NODE ? 'manager' : 'agent',
        status: 'starting',
        harness: 'unknown',
        queueDepth: 0,
        since: startedAt,
        seenAt: startedAt,
        rank: rankOf(order, node) ?? '',
        version: '',
      }
      out.push({
        name: node,
        podName: `${config.app}-${node}-0`,
        role: record.role,
        status: self ? record.status : statusOf(record),
        harness: record.harness,
        queueDepth: record.queueDepth,
        ...(record.currentTask === undefined ? {} : { currentTask: record.currentTask }),
        ...(record.lastError === undefined ? {} : { lastError: record.lastError }),
        ...(record.model === undefined ? {} : { model: record.model }),
        ...(record.sessionId === undefined ? {} : { sessionId: record.sessionId }),
        since: record.since,
        seenAt: record.seenAt,
        self,
        url: urlFor(node),
      })
    }
    return out
  }

  function counts(): Record<NodeStatus, number> {
    const out: Record<NodeStatus, number> = { starting: 0, idle: 0, working: 0, unreachable: 0, stopped: 0 }
    for (const member of members()) out[member.status] += 1
    return out
  }

  // ------------------------------------------------------------ conversations

  async function fromLocal(taskId: string): Promise<Conversation | undefined> {
    const local = await options.store.get(taskId)
    if (local === undefined) return undefined
    return {
      protocol: PROTOCOL_VERSION,
      kind: 'task',
      app: config.app,
      at: local.createdAt,
      taskId: local.taskId,
      workspace: local.workspace,
      agent: local.agent,
      origin: local.origin,
      state: local.state,
      text: local.text,
      createdAt: local.createdAt,
      ...(local.settledAt === undefined ? {} : { settledAt: local.settledAt }),
      ...(local.code === undefined ? {} : { code: local.code }),
      local: true,
      events: local.events,
      ...(local.truncated === true ? { truncated: true } : {}),
    }
  }

  async function conversation(taskId: string): Promise<Conversation | undefined> {
    return (await fromLocal(taskId)) ?? remote.get(taskId)
  }

  function isAddressedToMe(target: string): boolean {
    if (target === config.nodeId) return true
    if (target === MANAGER_NODE) return config.nodeId === MANAGER_NODE
    return false
  }

  function isFree(): boolean {
    if (delivery !== undefined) return delivery.free()
    return running === undefined
  }

  /**
   * The `auto` candidates, in preference order.
   *
   * The least recently used idle pod first. A pod that is running a turn, or
   * that this process knows is busy, is not a candidate; that is the rule that
   * keeps one turn per pod (SPEC §5.4, AC-6) without a central queue.
   */
  function autoCandidates(): string[] {
    const pool = options.pool()
    const order = allRecipients(pool.manager, pool.agents)
    const live = members()
    const available = order.filter(node => {
      // `auto` picks an agent, never the manager: the manager's own session is
      // addressed by name, and a user who types a message into `auto` expects a
      // worker (SPEC §5.4, §8.2).
      if (node === MANAGER_NODE) return false
      if (node === config.nodeId) {
        if (isFree()) return true
        // A pod that has held a turn past the busy window is not offered for
        // `auto` any more, so a wedged harness cannot absorb the project's work.
        const held = busySince.get(node)
        if (held === undefined || config.autoMaxBusySeconds <= 0) return false
        return now().getTime() - Date.parse(held) > config.autoMaxBusySeconds * 1000
      }
      const member = live.find(entry => entry.name === node)
      return member !== undefined && member.status === 'idle'
    })
    return available.sort((left, right) => {
      const leftAt = lastUsed.get(left) ?? ''
      const rightAt = lastUsed.get(right) ?? ''
      if (leftAt !== rightAt) return leftAt < rightAt ? -1 : 1
      return order.indexOf(left) - order.indexOf(right)
    })
  }

  /** Record that this pod accepted a chat message and mint its task. */
  async function accept(chat: ChatEnvelope): Promise<Conversation | undefined> {
    if (!isFree()) return undefined
    const createdAt = now().toISOString()
    const taskId = chat.id
    await options.store.create({
      taskId,
      workspace: chat.to,
      agent: config.nodeId,
      origin: chat.id,
      state: 'queued',
      text: chat.text,
      createdAt,
    })
    const task: TaskWire = {
      protocol: PROTOCOL_VERSION,
      kind: 'task',
      app: config.app,
      at: createdAt,
      taskId,
      workspace: chat.to,
      agent: config.nodeId,
      origin: chat.id,
      state: 'queued',
      text: chat.text,
      createdAt,
    }
    broker.publish(subjects.task(config.nodeId), task)
    publish('task', task)
    running = taskId
    queueDepth = 1
    lastUsed.set(config.nodeId, createdAt)
    busySince.set(config.nodeId, createdAt)
    logger.info({
      event: 'hub.accepted',
      message: `accepted ${taskId} for ${chat.to}`,
      agent: config.nodeId,
      detail: { taskId, to: chat.to, from: chat.from },
    })
    return await fromLocal(taskId)
  }

  function stripLocal(task: Conversation): TaskWire {
    const { local: _local, events: _events, truncated: _truncated, ...wire } = task
    return wire
  }

  async function publishTask(taskId: string): Promise<void> {
    const task = await fromLocal(taskId)
    if (task === undefined) return
    broker.publish(subjects.task(config.nodeId), stripLocal(task))
    publish('task', stripLocal(task))
  }

  /** Run the turn for a task this pod just accepted. */
  async function runAccepted(taskId: string): Promise<void> {
    if (delivery === undefined) return
    try {
      await delivery.run(taskId)
    } catch (error) {
      logger.error({ event: 'hub.turn.failed', message: `the turn for ${taskId} failed`, error })
    } finally {
      if (running === taskId) {
        running = undefined
        queueDepth = 0
      }
      busySince.delete(config.nodeId)
      await publishTask(taskId)
    }
  }

  // --------------------------------------------------------------- fan-out

  /**
   * Whether a chat message is this pod's to run.
   *
   * `all` is **one turn**, not one turn per pod: it is addressed to the project,
   * and the project runs it where the hierarchy says — `manager` first, then the
   * pool in chart order — provided that pod is free. If the first member is
   * busy, the next free pod takes it; if every pod is busy, the message is
   * reported and not run, because a broadcast that ran on four harnesses at
   * once would be four independent answers presented as one (SPEC §5.4).
   * `auto` behaves the same way, ranked by least-recent use.
   */
  function addressed(chat: ChatEnvelope, subject: string): boolean {
    // A pod never runs its own message: the sender accepted it locally, or it
    // was addressed to another pod. The one exception is a broadcast, which a
    // pod may have sent and still be the one the hierarchy picked to run it.
    if (chat.from === config.nodeId && chat.to !== ALL_TARGET) return false
    if (chat.to === ALL_TARGET) {
      // A broadcast is delivered to **one** pod — the first free one in the
      // hierarchy, chosen by the sender from the same presence every pod sees —
      // so it is one answer, not one per pod. The subject is the address: a pod
      // runs the broadcast only if it was the recipient.
      return subject === subjects.message(config.nodeId)
    }
    if (chat.to === AUTO_TARGET) return autoCandidates()[0] === config.nodeId
    return isAddressedToMe(chat.to)
  }

  function handleChat(payload: Uint8Array, subject: string): void {
    const parsed = parseChat(payload, config.app)
    if (!parsed.ok) {
      logger.warn({ event: 'hub.chat.dropped', message: `a chat message was refused: ${parsed.error}` })
      return
    }
    const chat = parsed.value
    if (!seenChats.add(chat.id)) return
    if (!addressed(chat, subject)) return
    void accept(chat).then(async accepted => {
      if (accepted === undefined) {
        // A race: the pod was free when the message was addressed and busy when
        // it arrived. The sender sees no task for it, so the message is left
        // for recovery (`recoverOpen`) rather than silently dropped.
        logger.warn({ event: 'hub.chat.busy', message: `${chat.id} arrived while this pod was busy` })
        return
      }
      await runAccepted(accepted.taskId)
    })
  }

  function handleTask(payload: Uint8Array): void {
    const parsed = parseTask(payload, config.app)
    if (!parsed.ok) {
      logger.warn({ event: 'hub.task.dropped', message: `a task record was refused: ${parsed.error}` })
      return
    }
    const task = parsed.value
    if (task.agent === config.nodeId) return
    if (!seenTasks.add(`${task.taskId}:${task.state}:${task.settledAt ?? ''}`)) return
    const existing = remote.get(task.taskId)
    const next: Conversation = {
      ...task,
      local: false,
      events: existing?.events ?? [],
      ...(existing?.truncated === true ? { truncated: true } : {}),
    }
    remote.set(task.taskId, next)
    publish('task', next)
  }

  function handleEvent(payload: Uint8Array): void {
    const parsed = parseEvent(payload, config.app)
    if (!parsed.ok) {
      logger.warn({ event: 'hub.event.dropped', message: `a transcript event was refused: ${parsed.error}` })
      return
    }
    const event = parsed.value
    // A pod reads its own events from its store: the replay of its own log must
    // not append a second copy, and the store is the authority on its sequence.
    if (event.from === config.nodeId) return
    const existing = remote.get(event.taskId)
    if (existing === undefined) return
    if (existing.events.some(entry => entry.seq === event.seq)) return
    existing.events.push({ seq: event.seq, kind: event.kindOf, text: event.text, at: event.at })
    existing.events.sort((left, right) => left.seq - right.seq)
    publish('task-event', { taskId: event.taskId, seq: event.seq, kind: event.kindOf, text: event.text, at: event.at }, `${event.taskId}:${event.seq}`)
  }

  function handlePresence(payload: Uint8Array): void {
    const parsed = parsePresence(payload, config.app)
    if (!parsed.ok) {
      logger.warn({ event: 'hub.presence.dropped', message: `a presence record was refused: ${parsed.error}` })
      return
    }
    const record = parsed.value
    if (record.node === config.nodeId) return
    const previous = peers.get(record.node)
    peers.set(record.node, record)
    if (previous === undefined || previous.status !== record.status) {
      publish('agent', {
        name: record.node,
        role: record.role,
        status: statusOf(record),
        harness: record.harness,
        queueDepth: record.queueDepth,
        ...(record.currentTask === undefined ? {} : { currentTask: record.currentTask }),
        ...(record.lastError === undefined ? {} : { lastError: record.lastError }),
      })
    }
  }

  function handleAnnounce(payload: Uint8Array): void {
    const parsed = parseAnnounce(payload, config.app)
    if (!parsed.ok) return
    const announce = parsed.value
    if (announce.node === config.nodeId) return
    if (announce.reason === 'roll-call') {
      // Answer each roll call once, so the asker learns about a pod that booted
      // before it was listening, without a presence storm.
      if (announce.at === rollCallId) return
      rollCallId = announce.at
      broker.publish(subjects.presence(config.nodeId), ownPresence())
      return
    }
    broker.publish(subjects.presence(config.nodeId), ownPresence())
    publish('agent', { name: announce.node, status: 'starting', role: announce.role })
  }

  /** Route one retained-log message to its handler. */
  function classify(subject: string, payload: Uint8Array): void {
    const parts = subject.split('.')
    if (parts.length < 3) return
    switch (parts[2]) {
      case 'message':
        handleChat(payload, subject)
        return
      case 'task':
        handleTask(payload)
        return
      case 'event':
        handleEvent(payload)
        return
      case 'presence':
        handlePresence(payload)
        return
      case 'announce':
        handleAnnounce(payload)
        return
      default:
        return
    }
  }

  const hub: Hub = {
    async start() {
      if (started) return
      started = true
      presenceBucket = await broker.kv<PresenceWire>(subjects.presenceBucket)
      const logStream = await broker.ensureLog(config.app, {
        maxMsgs: 50_000,
        maxAgeSeconds: Math.max(config.historyRetentionDays, 1) * 24 * 60 * 60,
      })
      // The retained log is the project's memory: it replays what was published
      // before this pod existed, so a restarted pod still shows the
      // conversations held while it was down (SPEC §11, AC-15).
      subscriptions.push(await broker.openLog(`kab.${config.app}.>`, logStream, (payload, subject) => {
        classify(subject, payload)
      }))
      await writePresence()
      broker.publish(subjects.announce, {
        protocol: PROTOCOL_VERSION,
        kind: 'announce',
        app: config.app,
        at: now().toISOString(),
        reason: 'boot',
        node: config.nodeId,
        role: config.role,
      })
      heartbeatTimer = setInterval(() => { void writePresence() }, options.heartbeatMs ?? 10_000)
      heartbeatTimer.unref?.()
      rollCallTimer = setInterval(() => {
        broker.publish(subjects.announce, {
          protocol: PROTOCOL_VERSION,
          kind: 'announce',
          app: config.app,
          at: now().toISOString(),
          reason: 'roll-call',
          node: config.nodeId,
          role: config.role,
        })
      }, options.rollCallMs ?? 30_000)
      rollCallTimer.unref?.()
      broker.onReconnect(() => {
        // A pod that reconnects has missed presence writes; announce again so
        // the peers' tables come back without waiting for the next heartbeat.
        void writePresence()
        broker.publish(subjects.announce, {
          protocol: PROTOCOL_VERSION,
          kind: 'announce',
          app: config.app,
          at: now().toISOString(),
          reason: 'reconnect',
          node: config.nodeId,
          role: config.role,
        })
      })
      logger.info({
        event: 'hub.started',
        message: `hub started as ${config.nodeId} (${config.role}); broker ${broker.status()}`,
        detail: { node: config.nodeId, role: config.role, logStream, subjects: subjects.base },
      })
    },

    async stop() {
      if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer)
      if (rollCallTimer !== undefined) clearInterval(rollCallTimer)
      for (const subscription of subscriptions.splice(0)) subscription.unsubscribe()
      if (presenceBucket !== undefined) {
        await presenceBucket.delete(config.nodeId).catch(() => undefined)
      }
      started = false
    },

    async submit(workspace, text) {
      const pool = options.pool()
      const known = workspace === AUTO_TARGET || workspace === ALL_TARGET
        || workspace === MANAGER_NODE || pool.agents.includes(workspace)
      if (!known) throw new HubError('agent_not_found', `no workspace ${JSON.stringify(workspace)} in this project`, 404)

      // A message to this pod is run here without a round trip through the bus;
      // the other pods still learn about it from the task record it publishes.
      if (workspace === config.nodeId) {
        const accepted = await accept({
          protocol: PROTOCOL_VERSION,
          kind: 'chat',
          app: config.app,
          at: now().toISOString(),
          id: randomId(),
          to: workspace,
          from: config.nodeId,
          text,
        })
        if (accepted === undefined) {
          throw new HubError('agent_unreachable', `${workspace} is busy; nothing was queued`, 409)
        }
        void runAccepted(accepted.taskId)
        return {
          taskId: accepted.taskId,
          workspace,
          agent: config.nodeId,
          state: 'running',
          queued: false,
          tasks: [{ taskId: accepted.taskId, target: config.nodeId, local: true }],
        }
      }

      if (workspace === ALL_TARGET) {
        // One message on the fan-out subject: the pod the hierarchy picks runs
        // the turn, and every pod sees the task it produced. Addressing it once
        // is what makes a broadcast one answer instead of N.
        const order = allRecipients(pool.manager, pool.agents)
        const target = order.find(node => (node === config.nodeId ? isFree() : (members().find(entry => entry.name === node)?.status === 'idle')))
        if (target === undefined) {
          throw new HubError('agent_unreachable', 'every workspace is busy; the broadcast was not sent to any of them', 409)
        }
        const id = randomId()
        broker.publish(subjects.message(target), {
          protocol: PROTOCOL_VERSION,
          kind: 'chat',
          app: config.app,
          at: now().toISOString(),
          id,
          to: ALL_TARGET,
          from: config.nodeId,
          text,
        })
        return {
          taskId: id,
          workspace,
          state: 'queued',
          queued: true,
          tasks: [{ taskId: id, target, local: target === config.nodeId }],
        }
      }

      const target = workspace === AUTO_TARGET ? autoCandidates()[0] : workspace
      if (target === undefined) {
        throw new HubError('agent_unreachable', 'no agent is idle right now; nothing was queued', 409)
      }
      const id = randomId()
      broker.publish(subjects.message(target), {
        protocol: PROTOCOL_VERSION,
        kind: 'chat',
        app: config.app,
        at: now().toISOString(),
        id,
        to: target,
        from: config.nodeId,
        text,
      })
      return {
        taskId: id,
        workspace,
        agent: target,
        state: 'queued',
        queued: true,
        tasks: [{ taskId: id, target, local: target === config.nodeId }],
      }
    },

    async cancel(taskId) {
      const local = await fromLocal(taskId)
      if (local !== undefined) {
        const settled = await options.store.settle(taskId, 'cancelled')
        if (running === taskId) {
          running = undefined
          queueDepth = 0
          busySince.delete(config.nodeId)
        }
        await delivery?.cancel(taskId).catch(() => undefined)
        if (settled !== undefined) await publishTask(taskId)
        return await fromLocal(taskId)
      }
      const peer = remote.get(taskId)
      if (peer === undefined) return undefined
      // A task another pod owns is cancelled by asking its owner over the broker;
      // this pod only marks its own copy so the panel reflects the request.
      broker.publish(subjects.message(peer.agent), {
        protocol: PROTOCOL_VERSION,
        kind: 'chat',
        app: config.app,
        at: now().toISOString(),
        id: `cancel-${randomId()}`,
        to: peer.agent,
        from: config.nodeId,
        text: '',
      })
      peer.state = 'cancelled'
      publish('task', peer)
      return peer
    },

    async conversation(taskId) {
      return await conversation(taskId)
    },

    async history(historyOptions = {}) {
      const local = await options.store.list(historyOptions)
      const conversations: Conversation[] = []
      for (const task of local.tasks) {
        const full = await fromLocal(task.taskId)
        if (full !== undefined) conversations.push(full)
      }
      const fromPeers = [...remote.values()]
        .filter(task => historyOptions.workspace === undefined || task.workspace === historyOptions.workspace)
        .filter(task => historyOptions.agent === undefined || task.agent === historyOptions.agent)
      const normalise = (task: Conversation): Conversation => {
        // History is grouped by the pod that ran a conversation, never by the
        // target it was addressed to (SPEC §8.2). `all` and `auto` are routing
        // targets, so a task addressed to them is shown as its agent's.
        const workspace = task.workspace === AUTO_TARGET || task.workspace === ALL_TARGET
          ? task.agent
          : task.workspace
        return { ...task, workspace }
      }
      const merged = [...conversations, ...fromPeers]
        .map(normalise)
        .filter(task => task.state !== 'cancelled' && task.text !== '')
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.taskId.localeCompare(left.taskId))
      const after = historyOptions.after ?? 0
      const limit = historyOptions.limit ?? 50
      const page = merged.slice(after, after + limit)
      return { conversations: page, next: after + page.length }
    },

    members,
    counts,
    status: () => {
      const pool = options.pool()
      const order = allRecipients(pool.manager, pool.agents)
      const facts = options.presence()
      const model = options.model?.() ?? { provider: 'unknown', model: 'unknown', resolved: false }
      const repositoryState = options.repositories?.() ?? {
        index: { version: 1, repositories: [] },
        source: 'empty',
        valid: true,
        errors: [],
        sync: {},
      }
      return {
        app: config.app,
        node: config.nodeId,
        role: config.role,
        version: options.version,
        protocol: PROTOCOL_VERSION,
        broker: { url: broker.url, status: broker.status() },
        presence: { ttlSeconds: config.nodeTtlSeconds },
        pool: { members: members(), counts: counts() },
        queue: { depth: queueDepth, limit: config.queueLimit },
        harness: { kind: config.harnessKind, state: facts.status },
        model,
        repositories: repositoryState,
        mounts: options.mounts?.() ?? {},
        routes: {
          auto: autoCandidates()[0] ?? null,
          all: order,
          peers: order.filter(node => node !== config.nodeId),
        },
        uptimeSeconds: (now().getTime() - Date.parse(startedAt)) / 1000,
      }
    },

    subscribe(sink) {
      sinks.add(sink)
      // A new subscriber starts with the pool it missed, so the status pane has
      // something to draw before the next heartbeat.
      sink.send('agents', members())
      return () => sinks.delete(sink)
    },

    async replay(cursor) {
      const at = cursor.lastIndexOf(':')
      if (at === -1) return undefined
      const taskId = cursor.slice(0, at)
      const seq = Number.parseInt(cursor.slice(at + 1), 10)
      if (!Number.isFinite(seq) || seq < 0) return undefined
      const task = await conversation(taskId)
      if (task === undefined) return undefined
      return {
        taskId,
        events: task.events
          .filter(event => event.seq > seq)
          .map(event => ({ seq: event.seq, kind: event.kind, text: event.text, at: event.at })),
      }
    },

    brokerStatus: () => broker.status(),

    useDelivery(seam) {
      delivery = seam
    },

    refresh() {
      // Nothing to rebuild: the store and the peer table are read live on every
      // call. The hook exists so the realm can say "history may have changed"
      // after an import without the gateway knowing how the store is laid out.
    },
  }

  return hub
}

/** An API-level refusal with a stable code (SPEC §9). */
export class HubError extends Error {
  override readonly name = 'HubError'
  readonly code: string
  readonly status: number

  constructor(code: string, message: string, status = 409) {
    super(message)
    this.code = code
    this.status = status
  }
}

/** A random id, safe on a subject and as a file name. */
export function randomId(): string {
  return globalThis.crypto.randomUUID()
}

/** Re-export, so the gateway and the realm share one definition. */
export { STATES as POOL_STATES, isSettled }
