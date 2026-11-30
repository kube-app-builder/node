/**
 * The wire contract between pods (SPEC §7.5).
 *
 * Every payload on the broker is JSON in one of the shapes below. They are the
 * distributed replacement for the v2 manager→agent HTTP bridge: a pod publishes a
 * chat message on a subject derived from its target, the recipient publishes a
 * transcript event back, and both sides keep one record of the task in the KV
 * bucket that owns it. No pod calls another pod's HTTP surface for control.
 *
 * Two rules make a message broker safe for this:
 *
 * 1. **Every payload carries `protocol` and the project name.** A broker is a
 *    shared bus: a subject from another project, or from a release that predates
 *    this one, must be dropped and reported, never half-applied.
 * 2. **Validation is total.** A message is admitted only when every field it
 *    needs is present, of the right type, and within bounds. The recipient is
 *    the security boundary here (SPEC §10.1), so it validates rather than trusts.
 * @module @kab/node/broker/wire
 */

/** Version of the pod-to-pod protocol. A mismatch is dropped and logged. */
export const PROTOCOL_VERSION = 2

/** Subject prefix for every payload this product publishes. */
export const SUBJECT_ROOT = 'kab'

/** A payload's shape identifier. */
export type MessageKind = 'chat' | 'task' | 'event' | 'presence' | 'announce' | 'ack'

/** The recipient a chat message is addressed to. */
export type ChatTarget = 'auto' | 'all' | 'manager' | string

/** Longest chat text a pod accepts over the broker (bytes, UTF-8). */
export const MAX_CHAT_BYTES = 256 * 1024

/** Longest task or chat id. */
export const MAX_ID_LENGTH = 200

/** A task's state, exactly as SPEC §5.4 defines it. */
export const TASK_STATES = ['queued', 'running', 'done', 'failed', 'cancelled'] as const
export type TaskState = (typeof TASK_STATES)[number]

/** The states a task cannot leave. */
export const SETTLED_STATES: readonly TaskState[] = ['done', 'failed', 'cancelled']

/** Whether a state is final. */
export function isSettled(state: TaskState): boolean {
  return SETTLED_STATES.includes(state)
}

/** Transcript event kinds (SPEC §6.5, §8.3). */
export const EVENT_KINDS = ['user', 'assistant', 'reasoning', 'tool', 'status', 'error'] as const
export type EventKind = (typeof EVENT_KINDS)[number]

/** The kinds the harness bridge may mint (the transcript adds `user`). */
export const BRIDGE_EVENT_KINDS = ['assistant', 'reasoning', 'tool', 'status', 'error'] as const

/** A pod status in the presence document (SPEC §5.5). */
export const NODE_STATUSES = ['starting', 'idle', 'working', 'unreachable', 'stopped'] as const
export type NodeStatus = (typeof NODE_STATUSES)[number]

/** The common envelope every payload carries. */
export interface Envelope {
  /** Always {@link PROTOCOL_VERSION}. */
  protocol: number
  /** The payload shape. */
  kind: MessageKind
  /** `<app>`: the project the payload belongs to. */
  app: string
  /** When the sender produced the payload (ISO-8601). */
  at: string
}

/** One chat message addressed to one workspace or to all of them. */
export interface ChatEnvelope extends Envelope {
  kind: 'chat'
  /** Sender-minted id; the recipient uses it to deduplicate a retried publish. */
  id: string
  /** The addressed workspace: `auto`, `all`, `manager`, or an agent name. */
  to: ChatTarget
  /** The sender's workspace id. */
  from: string
  /** The user's text, verbatim. */
  text: string
}

/** A task record, as the pod that accepted it publishes it. */
export interface TaskWire extends Envelope {
  kind: 'task'
  taskId: string
  /** The workspace the user addressed. */
  workspace: ChatTarget
  /** The pod running the turn. */
  agent: string
  /** The chat id this task came from, when any. */
  origin: string
  state: TaskState
  /** The user's text, verbatim. */
  text: string
  createdAt: string
  settledAt?: string
  /** Stable failure or cancellation code. */
  code?: string
}

/** One transcript event, published by the pod that owns the transcript. */
export interface EventWire extends Envelope {
  kind: 'event'
  taskId: string
  /** The transcript's gap-free sequence, per task. */
  seq: number
  kindOf: EventKind
  /** Harness output verbatim. */
  text: string
  /** The pod that produced the event. */
  from: string
}

/** One pod's presence record (SPEC §5.5, §9). */
export interface PresenceWire extends Envelope {
  kind: 'presence'
  /** The pod's workspace id: `manager` or an agent name. */
  node: string
  role: 'manager' | 'agent'
  status: NodeStatus
  /** The harness driver the pod runs. */
  harness: string
  /** The harness session id, when it has one. */
  sessionId?: string
  /** Tasks accepted and not settled on this pod. */
  queueDepth: number
  /** The task this pod is running, when working. */
  currentTask?: string
  /** The last error this pod saw, verbatim. */
  lastError?: string
  /** When the pod booted. */
  since: string
  /** When this record was written. */
  seenAt: string
  /** The provider/model this pod resolves, credential-free. */
  model?: string
  /** The hierarchy rank of the last `all` message this pod handled. */
  rank: string
  /** The version of this image, from `KAB_VERSION` when set. */
  version: string
}

/** One announcement on the shared subject: a pod booted, or asks for presence. */
export interface AnnounceWire extends Envelope {
  kind: 'announce'
  /** Why the announcer published: a boot, a reconnection, or a periodic roll-call. */
  reason: 'boot' | 'reconnect' | 'roll-call'
  /** The pod announcing. */
  node: string
  role: 'manager' | 'agent'
  /** The hierarchy rank of the announcer, when it has one. */
  rank?: string
}

/** One acknowledgement of a task by the pod that accepted it. */
export interface AckWire extends Envelope {
  kind: 'ack'
  taskId: string
  /** The pod that accepted it. */
  agent: string
  accepted: boolean
  /** Why not, when refused. */
  error?: string
}

/** A parsed payload, or the reason it was refused. */
export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string }

const APP_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/** Whether a value is a DNS-1123 label (a node name, `manager`, `auto`, an app). */
export function isLabel(value: unknown): value is string {
  return typeof value === 'string' && APP_PATTERN.test(value)
}

/** Whether a value is a plausible task or chat id. */
export function isId(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.length <= MAX_ID_LENGTH && !/\s/.test(value)
}

/** Whether a value is a non-empty string within a byte budget. */
export function isText(value: unknown, maxBytes = MAX_CHAT_BYTES): value is string {
  return typeof value === 'string' && value !== '' && Buffer.byteLength(value, 'utf8') <= maxBytes
}

/** Whether a value is an ISO-8601 timestamp this process could have written. */
export function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(value) && Number.isFinite(Date.parse(value))
}

/** Parse JSON into an object, or explain why not. */
export function parseJson(payload: Uint8Array | string): Parsed<Record<string, unknown>> {
  let text: string
  try {
    text = typeof payload === 'string' ? payload : new TextDecoder().decode(payload)
  } catch {
    return { ok: false, error: 'payload is not UTF-8 text' }
  }
  let value: unknown
  try {
    value = JSON.parse(text) as unknown
  } catch {
    return { ok: false, error: 'payload is not JSON' }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, error: 'payload is not a JSON object' }
  }
  return { ok: true, value: value as Record<string, unknown> }
}

/**
 * Check the fields every payload shares.
 * @param record - the parsed object.
 * @param app - the project this pod serves.
 * @param kind - the expected `kind`.
 * @returns the refusal reason, or undefined when the envelope is sound.
 */
function checkEnvelope(record: Record<string, unknown>, app: string, kind: MessageKind): string | undefined {
  if (record.protocol !== PROTOCOL_VERSION) {
    return `protocol ${JSON.stringify(record.protocol)} is not ${PROTOCOL_VERSION}`
  }
  if (record.kind !== kind) return `kind ${JSON.stringify(record.kind)} is not ${kind}`
  if (record.app !== app) return `app ${JSON.stringify(record.app)} is not ${app}`
  if (!isTimestamp(record.at)) return 'at is not an ISO-8601 timestamp'
  return undefined
}

function optional<T>(value: unknown, check: (value: unknown) => value is T): T | undefined | false {
  if (value === undefined) return undefined
  return check(value) ? value : false
}

/**
 * Parse one chat message.
 * @param payload - raw broker bytes.
 * @param app - the project this pod serves.
 * @returns the envelope, or the refusal reason.
 */
export function parseChat(payload: Uint8Array | string, app: string): Parsed<ChatEnvelope> {
  const parsed = parseJson(payload)
  if (!parsed.ok) return parsed
  const record = parsed.value
  const envelope = checkEnvelope(record, app, 'chat')
  if (envelope !== undefined) return { ok: false, error: envelope }
  if (!isId(record.id)) return { ok: false, error: 'id is missing or malformed' }
  if (!isLabel(record.to)) return { ok: false, error: 'to is not a workspace name' }
  if (!isLabel(record.from)) return { ok: false, error: 'from is not a workspace name' }
  if (!isText(record.text)) {
    return { ok: false, error: `text is empty or larger than ${MAX_CHAT_BYTES} bytes` }
  }
  return {
    ok: true,
    value: {
      protocol: PROTOCOL_VERSION,
      kind: 'chat',
      app,
      at: record.at as string,
      id: record.id,
      to: record.to,
      from: record.from,
      text: record.text,
    },
  }
}

/**
 * Parse one task record.
 * @param payload - raw broker bytes.
 * @param app - the project this pod serves.
 * @returns the record, or the refusal reason.
 */
export function parseTask(payload: Uint8Array | string, app: string): Parsed<TaskWire> {
  const parsed = parseJson(payload)
  if (!parsed.ok) return parsed
  const record = parsed.value
  const envelope = checkEnvelope(record, app, 'task')
  if (envelope !== undefined) return { ok: false, error: envelope }
  if (!isId(record.taskId)) return { ok: false, error: 'taskId is missing or malformed' }
  if (!isLabel(record.agent)) return { ok: false, error: 'agent is not a workspace name' }
  if (!isLabel(record.workspace)) return { ok: false, error: 'workspace is not a workspace name' }
  if (!isId(record.origin)) return { ok: false, error: 'origin is missing or malformed' }
  if (!(TASK_STATES as readonly string[]).includes(record.state as string)) {
    return { ok: false, error: `state ${JSON.stringify(record.state)} is not a task state` }
  }
  if (!isText(record.text)) return { ok: false, error: 'text is empty or too large' }
  if (!isTimestamp(record.createdAt)) return { ok: false, error: 'createdAt is not a timestamp' }
  const settledAt = optional(record.settledAt, isTimestamp)
  if (settledAt === false) return { ok: false, error: 'settledAt is not a timestamp' }
  const code = optional(record.code, (value): value is string => typeof value === 'string' && value !== '')
  if (code === false) return { ok: false, error: 'code is not a string' }
  return {
    ok: true,
    value: {
      protocol: PROTOCOL_VERSION,
      kind: 'task',
      app,
      at: record.at as string,
      taskId: record.taskId,
      workspace: record.workspace,
      agent: record.agent,
      origin: record.origin,
      state: record.state as TaskState,
      text: record.text,
      createdAt: record.createdAt,
      ...(settledAt === undefined ? {} : { settledAt }),
      ...(code === undefined ? {} : { code }),
    },
  }
}

/**
 * Parse one transcript event.
 * @param payload - raw broker bytes.
 * @param app - the project this pod serves.
 * @returns the event, or the refusal reason.
 */
export function parseEvent(payload: Uint8Array | string, app: string): Parsed<EventWire> {
  const parsed = parseJson(payload)
  if (!parsed.ok) return parsed
  const record = parsed.value
  const envelope = checkEnvelope(record, app, 'event')
  if (envelope !== undefined) return { ok: false, error: envelope }
  if (!isId(record.taskId)) return { ok: false, error: 'taskId is missing or malformed' }
  if (!Number.isInteger(record.seq) || (record.seq as number) < 1) {
    return { ok: false, error: 'seq is not a positive integer' }
  }
  if (!(EVENT_KINDS as readonly string[]).includes(record.kindOf as string)) {
    return { ok: false, error: `kindOf ${JSON.stringify(record.kindOf)} is not an event kind` }
  }
  if (typeof record.text !== 'string') return { ok: false, error: 'text is not a string' }
  if (!isLabel(record.from)) return { ok: false, error: 'from is not a workspace name' }
  return {
    ok: true,
    value: {
      protocol: PROTOCOL_VERSION,
      kind: 'event',
      app,
      at: record.at as string,
      taskId: record.taskId,
      seq: record.seq as number,
      kindOf: record.kindOf as EventKind,
      text: record.text,
      from: record.from,
    },
  }
}

/**
 * Parse one presence record.
 * @param payload - raw broker bytes.
 * @param app - the project this pod serves.
 * @returns the record, or the refusal reason.
 */
export function parsePresence(payload: Uint8Array | string, app: string): Parsed<PresenceWire> {
  const parsed = parseJson(payload)
  if (!parsed.ok) return parsed
  const record = parsed.value
  const envelope = checkEnvelope(record, app, 'presence')
  if (envelope !== undefined) return { ok: false, error: envelope }
  if (!isLabel(record.node)) return { ok: false, error: 'node is not a workspace name' }
  if (record.role !== 'manager' && record.role !== 'agent') return { ok: false, error: 'role is not manager|agent' }
  if (!(NODE_STATUSES as readonly string[]).includes(record.status as string)) {
    return { ok: false, error: `status ${JSON.stringify(record.status)} is not a node status` }
  }
  if (typeof record.harness !== 'string') return { ok: false, error: 'harness is not a string' }
  for (const field of ['sessionId', 'currentTask', 'lastError', 'model', 'version', 'rank'] as const) {
    const value = optional(record[field], (value): value is string => typeof value === 'string')
    if (value === false) return { ok: false, error: `${field} is not a string` }
  }
  if (!Number.isInteger(record.queueDepth) || (record.queueDepth as number) < 0) {
    return { ok: false, error: 'queueDepth is not a non-negative integer' }
  }
  if (!isTimestamp(record.since) || !isTimestamp(record.seenAt)) {
    return { ok: false, error: 'since/seenAt are not timestamps' }
  }
  return {
    ok: true,
    value: {
      protocol: PROTOCOL_VERSION,
      kind: 'presence',
      app,
      at: record.at as string,
      node: record.node,
      role: record.role,
      status: record.status as NodeStatus,
      harness: record.harness,
      queueDepth: record.queueDepth as number,
      since: record.since,
      seenAt: record.seenAt,
      rank: typeof record.rank === 'string' ? record.rank : '',
      version: typeof record.version === 'string' ? record.version : '',
      ...(typeof record.sessionId === 'string' ? { sessionId: record.sessionId } : {}),
      ...(typeof record.currentTask === 'string' ? { currentTask: record.currentTask } : {}),
      ...(typeof record.lastError === 'string' ? { lastError: record.lastError } : {}),
      ...(typeof record.model === 'string' ? { model: record.model } : {}),
    },
  }
}

/**
 * Parse one announcement.
 * @param payload - raw broker bytes.
 * @param app - the project this pod serves.
 * @returns the announcement, or the refusal reason.
 */
export function parseAnnounce(payload: Uint8Array | string, app: string): Parsed<AnnounceWire> {
  const parsed = parseJson(payload)
  if (!parsed.ok) return parsed
  const record = parsed.value
  const envelope = checkEnvelope(record, app, 'announce')
  if (envelope !== undefined) return { ok: false, error: envelope }
  if (!isLabel(record.node)) return { ok: false, error: 'node is not a workspace name' }
  if (record.role !== 'manager' && record.role !== 'agent') return { ok: false, error: 'role is not manager|agent' }
  if (!['boot', 'reconnect', 'roll-call'].includes(record.reason as string)) {
    return { ok: false, error: 'reason is not boot|reconnect|roll-call' }
  }
  return {
    ok: true,
    value: {
      protocol: PROTOCOL_VERSION,
      kind: 'announce',
      app,
      at: record.at as string,
      reason: record.reason as AnnounceWire['reason'],
      node: record.node,
      role: record.role,
      ...(typeof record.rank === 'string' ? { rank: record.rank } : {}),
    },
  }
}

/**
 * Parse one task acknowledgement.
 * @param payload - raw broker bytes.
 * @param app - the project this pod serves.
 * @returns the acknowledgement, or the refusal reason.
 */
export function parseAck(payload: Uint8Array | string, app: string): Parsed<AckWire> {
  const parsed = parseJson(payload)
  if (!parsed.ok) return parsed
  const record = parsed.value
  const envelope = checkEnvelope(record, app, 'ack')
  if (envelope !== undefined) return { ok: false, error: envelope }
  if (!isId(record.taskId)) return { ok: false, error: 'taskId is missing or malformed' }
  if (!isLabel(record.agent)) return { ok: false, error: 'agent is not a workspace name' }
  if (typeof record.accepted !== 'boolean') return { ok: false, error: 'accepted is not a boolean' }
  return {
    ok: true,
    value: {
      protocol: PROTOCOL_VERSION,
      kind: 'ack',
      app,
      at: record.at as string,
      taskId: record.taskId,
      agent: record.agent,
      accepted: record.accepted,
      ...(typeof record.error === 'string' ? { error: record.error } : {}),
    },
  }
}
