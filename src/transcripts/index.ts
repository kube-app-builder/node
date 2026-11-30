/**
 * The project-local transcript store (SPEC §3.4, §5.4, §7.5).
 *
 * Every pod keeps its **own** conversations on its own volume, in the same JSONL
 * shape v2 used under a manager. The file is the pod's private copy; the broker
 * is what makes it the project's. Two copies exist on purpose:
 *
 * * **Local, durable, complete.** A pod that restarts re-reads its transcripts
 *   from disk before the broker is reachable, so its conversations are on screen
 *   immediately and a broker outage never loses history.
 * * **Published, replayable.** Every task and every event is published on the
 *   broker as it happens, so the other pods — and the pod itself after a
 *   reinstall — can rebuild what they have missed from the retained log.
 *
 * The transcript's first line is the task record and its settled state is the
 * last line; appends are `O_APPEND` with one whole line each, so a crash costs at
 * most the last event (SPEC §3.4).
 * @module @kab/node/transcripts
 */

import { mkdir, open, readdir, readFile, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { SinkLogger } from '../log.ts'
import { replaceFile } from './atomic.ts'
import type { EventKind, TaskState } from '../broker/wire.ts'
import { isSettled } from '../broker/wire.ts'

/** The kinds of line a transcript holds. */
export type TranscriptKind = 'task' | 'event' | 'settled'

/** One line of a transcript. */
export interface TranscriptLine {
  /** `task` opens the file, `event` is a turn event, `settled` closes it. */
  kind: TranscriptKind
  /** Per-task, gap-free, starting at 1 for events; `0` for the opening line. */
  seq: number
  at: string
  /** The task this line belongs to. */
  taskId: string
  /** The event kind, for `event` lines. */
  event?: EventKind
  /** The verbatim text, for `event` lines. */
  text?: string
  /** The state after this line, for `task` and `settled` lines. */
  state?: TaskState
  /** A stable code, for a failure or a cancellation. */
  code?: string
  /** The workspace the user addressed (opening line only). */
  workspace?: string
  /** The pod that ran the turn (opening line only). */
  agent?: string
  /** The chat id the task came from (opening line only). */
  origin?: string
  /** When the task settled (opening line of an imported settled task). */
  settledAt?: string
}

/** One task, as this pod knows it. */
export interface LocalTask {
  taskId: string
  /** The workspace the user addressed: `auto`, `all`, `manager`, or an agent. */
  workspace: string
  /** The pod that ran the turn (this pod). */
  agent: string
  /** The chat id the task came from. */
  origin: string
  state: TaskState
  /** The user's text, verbatim. */
  text: string
  createdAt: string
  settledAt?: string
  code?: string
}

/** One event in a task's transcript. */
export interface LocalEvent {
  seq: number
  kind: EventKind
  text: string
  at: string
}

/** A task with its transcript. */
export interface LocalTranscript extends LocalTask {
  events: LocalEvent[]
  /** The next sequence number, so a client knows what to resume from. */
  next: number
  /** Whether retention dropped older events. */
  truncated?: boolean
}

/** A summary row, for the history list. */
export interface LocalSummary extends LocalTask {
  events: number
}

/** Options for {@link createTranscriptStore}. */
export interface TranscriptStoreOptions {
  /** `<data>/state/transcripts`. */
  dir: string
  logger: SinkLogger
  /** Retention in days; `0` keeps everything. */
  retentionDays?: number
  /** Clock, injectable for tests. */
  now?: () => Date
}

/** The store's surface. */
export interface TranscriptStore {
  /** Persist the opening line of a task, and return the record. */
  create(task: LocalTask): Promise<LocalTask>
  /** Append one event with the next sequence, and return it. */
  append(taskId: string, event: { kind: EventKind; text: string; at?: string }): Promise<LocalEvent>
  /** Close a task; idempotent, and a no-op once settled. */
  settle(taskId: string, state: TaskState, options?: { code?: string; at?: string }): Promise<LocalTask | undefined>
  /** Move a task into `running` (the first event of a turn). */
  start(taskId: string): Promise<LocalTask | undefined>
  /** One task with its transcript. */
  get(taskId: string): Promise<LocalTranscript | undefined>
  /** Every task, newest first, optionally filtered by the workspace addressed. */
  list(options?: { workspace?: string; after?: number; limit?: number }): Promise<{ tasks: LocalSummary[]; next: number }>
  /** Tasks that are not settled, oldest first. */
  open(): Promise<LocalTask[]>
  /** Rebuild the in-memory index from disk (boot, and after an import). */
  load(): Promise<number>
  /** Apply an event received from another pod — only for tasks this pod owns. */
  applyRemoteEvent(taskId: string, event: LocalEvent): Promise<boolean>
  /** Apply a task record received from another pod — only for tasks it owns. */
  applyRemoteTask(task: LocalTask): Promise<boolean>
  /** Forget tasks older than the retention window. */
  prune(): Promise<number>
  /** Whether this pod owns the task (it ran the turn). */
  owns(taskId: string): boolean
  /** The number of tasks held. */
  size(): number
}

/** Read one transcript file into its task and lines. */
export function parseTranscript(text: string): { task?: LocalTask; events: LocalEvent[]; settled?: TranscriptLine } {
  let task: LocalTask | undefined
  const events: LocalEvent[] = []
  let settled: TranscriptLine | undefined
  for (const raw of text.split('\n')) {
    if (raw.trim() === '') continue
    let line: TranscriptLine
    try {
      line = JSON.parse(raw) as TranscriptLine
    } catch {
      // A torn last line from a crash is dropped: the O_APPEND rule means at
      // most the last event is lost (SPEC §3.4).
      continue
    }
    if (line.kind === 'task') {
      task = {
        taskId: line.taskId,
        workspace: line.workspace ?? 'auto',
        agent: line.agent ?? '',
        origin: line.origin ?? line.taskId,
        state: line.state ?? 'queued',
        text: line.text ?? '',
        createdAt: line.at,
        ...(line.code === undefined ? {} : { code: line.code }),
        ...(line.settledAt === undefined ? {} : { settledAt: line.settledAt }),
      }
      continue
    }
    if (line.kind === 'event' && line.event !== undefined) {
      events.push({ seq: line.seq, kind: line.event, text: line.text ?? '', at: line.at })
      continue
    }
    if (line.kind === 'settled') {
      settled = line
      if (task !== undefined) {
        task = {
          ...task,
          state: line.state ?? task.state,
          settledAt: line.at,
          ...(line.code === undefined ? {} : { code: line.code }),
        }
      }
    }
  }
  return { task, events, ...(settled === undefined ? {} : { settled }) }
}

/** Append one whole line with `O_APPEND`. */
async function appendLine(path: string, line: TranscriptLine): Promise<void> {
  const handle = await open(path, 'a', 0o644)
  try {
    await handle.write(`${JSON.stringify(line)}\n`)
  } finally {
    await handle.close()
  }
}

/**
 * Build the store.
 *
 * The index is in memory (a project's history is thousands of tasks, not
 * millions) and rebuilt from disk at boot; every write goes to disk first, so a
 * crash never leaves the index ahead of the file.
 * @param options - directory, retention, and logger.
 * @returns the store, loaded.
 */
export async function createTranscriptStore(options: TranscriptStoreOptions): Promise<TranscriptStore> {
  const now = options.now ?? (() => new Date())
  const tasks = new Map<string, LocalTranscript>()
  await mkdir(options.dir, { recursive: true })

  /** The file a task lives in. */
  function pathFor(taskId: string): string {
    // A task id is a UUID, but a remote one could be anything: refuse a path
    // separator rather than trusting the caller (SPEC §10.3: one owner only).
    if (!/^[A-Za-z0-9_.:-]+$/.test(taskId) || taskId.includes('..')) {
      throw new Error(`${JSON.stringify(taskId)} is not a valid task id for a transcript file`)
    }
    return join(options.dir, `${taskId}.jsonl`)
  }

  function summary(task: LocalTranscript): LocalSummary {
    return {
      taskId: task.taskId,
      workspace: task.workspace,
      agent: task.agent,
      origin: task.origin,
      state: task.state,
      text: task.text,
      createdAt: task.createdAt,
      ...(task.settledAt === undefined ? {} : { settledAt: task.settledAt }),
      ...(task.code === undefined ? {} : { code: task.code }),
      events: task.events.length,
    }
  }

  const store: TranscriptStore = {
    async create(task) {
      const existing = tasks.get(task.taskId)
      if (existing !== undefined) return existing
      const record: LocalTranscript = { ...task, events: [], next: 1 }
      tasks.set(task.taskId, record)
      await appendLine(pathFor(task.taskId), {
        kind: 'task',
        seq: 0,
        at: task.createdAt,
        taskId: task.taskId,
        state: task.state,
        text: task.text,
        code: task.code,
        workspace: task.workspace,
        agent: task.agent,
        origin: task.origin,
      } as TranscriptLine)
      return { ...task }
    },

    async append(taskId, event) {
      const task = tasks.get(taskId)
      if (task === undefined) throw new Error(`no task ${taskId} in this pod's transcripts`)
      const next: LocalEvent = {
        seq: task.next,
        kind: event.kind,
        text: event.text,
        at: event.at ?? now().toISOString(),
      }
      task.next += 1
      task.events.push(next)
      if (task.state === 'queued') task.state = 'running'
      await appendLine(pathFor(taskId), {
        kind: 'event',
        seq: next.seq,
        at: next.at,
        taskId,
        event: next.kind,
        text: next.text,
      })
      return next
    },

    async settle(taskId, state, settleOptions = {}) {
      const task = tasks.get(taskId)
      if (task === undefined) return undefined
      if (isSettled(task.state)) return { ...task }
      task.state = state
      task.settledAt = settleOptions.at ?? now().toISOString()
      if (settleOptions.code !== undefined) task.code = settleOptions.code
      await appendLine(pathFor(taskId), {
        kind: 'settled',
        seq: task.next,
        at: task.settledAt,
        taskId,
        state,
        code: settleOptions.code,
      })
      return { ...task }
    },

    async start(taskId) {
      const task = tasks.get(taskId)
      if (task === undefined) return undefined
      task.state = 'running'
      return { ...task }
    },

    async get(taskId) {
      const task = tasks.get(taskId)
      if (task === undefined) return undefined
      return {
        ...task,
        events: [...task.events],
        next: task.next,
        ...(task.truncated === true ? { truncated: true } : {}),
      }
    },

    async list(listOptions = {}) {
      const all = [...tasks.values()]
        .filter(task => listOptions.workspace === undefined || task.workspace === listOptions.workspace)
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.taskId.localeCompare(left.taskId))
      const after = listOptions.after ?? 0
      const limit = listOptions.limit ?? 50
      const page = all.slice(after, after + limit)
      return { tasks: page.map(summary), next: after + page.length }
    },

    async open() {
      return [...tasks.values()]
        .filter(task => !isSettled(task.state))
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
        .map(task => ({ ...task }))
    },

    async load() {
      let loaded = 0
      let entries: string[]
      try {
        entries = await readdir(options.dir)
      } catch {
        return 0
      }
      for (const entry of entries) {
        if (!entry.endsWith('.jsonl')) continue
        let text: string
        try {
          text = await readFile(join(options.dir, entry), 'utf8')
        } catch {
          continue
        }
        const parsed = parseTranscript(text)
        if (parsed.task === undefined) continue
        const task: LocalTranscript = {
          ...parsed.task,
          events: parsed.events,
          next: parsed.events.length === 0 ? 1 : Math.max(...parsed.events.map(event => event.seq)) + 1,
        }
        tasks.set(task.taskId, task)
        loaded += 1
      }
      if (loaded > 0) {
        options.logger.info({
          event: 'transcripts.loaded',
          message: `loaded ${loaded} transcript(s) from ${options.dir}`,
        })
      }
      return loaded
    },

    async applyRemoteEvent(taskId, event) {
      const task = tasks.get(taskId)
      if (task === undefined) return false
      if (task.events.some(existing => existing.seq === event.seq)) return false
      if (event.seq !== task.next) {
        // A gap means a lost event; the retained log is the way back, so the
        // event is dropped rather than appended out of order.
        return false
      }
      task.next += 1
      task.events.push(event)
      if (task.state === 'queued') task.state = 'running'
      await appendLine(pathFor(taskId), {
        kind: 'event',
        seq: event.seq,
        at: event.at,
        taskId,
        event: event.kind,
        text: event.text,
      })
      return true
    },

    async applyRemoteTask(incoming) {
      const existing = tasks.get(incoming.taskId)
      if (existing !== undefined) {
        if (incoming.state === existing.state) return false
        if (isSettled(existing.state)) return false
        existing.state = incoming.state
        if (incoming.settledAt !== undefined) existing.settledAt = incoming.settledAt
        if (incoming.code !== undefined) existing.code = incoming.code
        await replaceFile(pathFor(incoming.taskId), render(existing))
        return true
      }
      const record: LocalTranscript = { ...incoming, events: [], next: 1 }
      tasks.set(incoming.taskId, record)
      await appendLine(pathFor(incoming.taskId), {
        kind: 'task',
        seq: 0,
        at: incoming.createdAt,
        taskId: incoming.taskId,
        state: incoming.state,
        text: incoming.text,
        workspace: incoming.workspace,
        agent: incoming.agent,
        origin: incoming.origin,
      } as TranscriptLine)
      return true
    },

    async prune() {
      const days = options.retentionDays ?? 0
      if (days <= 0) return 0
      const cutoff = now().getTime() - days * 24 * 60 * 60 * 1000
      let removed = 0
      for (const [taskId, task] of tasks) {
        if (!isSettled(task.state)) continue
        const when = Date.parse(task.settledAt ?? task.createdAt)
        if (!Number.isFinite(when) || when > cutoff) continue
        tasks.delete(taskId)
        await unlink(pathFor(taskId)).catch(() => undefined)
        removed += 1
      }
      if (removed > 0) {
        options.logger.info({ event: 'transcripts.pruned', message: `pruned ${removed} settled transcript(s)` })
      }
      return removed
    },

    owns(taskId) {
      return tasks.has(taskId)
    },

    size() {
      return tasks.size
    },
  }

  /** Render a transcript back to its file, for a state-only change. */
  function render(task: LocalTranscript): string {
    const lines: string[] = [JSON.stringify({
      kind: 'task',
      seq: 0,
      at: task.createdAt,
      taskId: task.taskId,
      state: task.state,
      text: task.text,
      workspace: task.workspace,
      agent: task.agent,
      origin: task.origin,
    })]
    for (const event of task.events) {
      lines.push(JSON.stringify({ kind: 'event', seq: event.seq, at: event.at, taskId: task.taskId, event: event.kind, text: event.text }))
    }
    if (task.settledAt !== undefined) {
      lines.push(JSON.stringify({ kind: 'settled', seq: task.next, at: task.settledAt, taskId: task.taskId, state: task.state, code: task.code }))
    }
    return `${lines.join('\n')}\n`
  }

  await store.load()
  return store
}

/** Whether a transcript file is old enough to prune. */
export async function olderThan(path: string, days: number, now = Date.now()): Promise<boolean> {
  try {
    const info = await stat(path)
    return now - info.mtimeMs > days * 24 * 60 * 60 * 1000
  } catch {
    return false
  }
}
