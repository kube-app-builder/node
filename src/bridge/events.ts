/**
 * The bridge event log (SPEC v2 §6.5).
 *
 * One append-only log per bridge process, keyed by the manager-minted `taskId`.
 * Guarantees, in order of how easy they are to get wrong:
 *
 * - **`seq` is gap-free and monotonic per bridge process.** `append()` is the
 *   only allocator, it is synchronous, and a refused append does not consume a
 *   number, so two concurrent appends cannot interleave and a burst of 100
 *   events yields 1..100 with no holes.
 * - **The poll never claims a gap.** `collect(after)` returns the smallest
 *   contiguous run above the cursor and stops at the first hole; when the log
 *   dropped events a caller had not seen, the result says `truncated: true`
 *   instead of skipping a number silently.
 * - **Retention is per task** (default 5 000). The cap is on retained events, not
 *   on sequence numbers, so a truncated task keeps a contiguous tail and the
 *   surviving sequence numbers stay strictly increasing.
 * - **Everything reads one source.** The poll, the task read, the state
 *   derivation, and the queue depth all derive from these events, so there is no
 *   second copy that can disagree.
 *
 * There is no persistence: SPEC §6.5's "resume from the persisted cursor" rule
 * applies to the manager's cursor across a *bridge restart*, and a bridge
 * restart resets `seq` to 1, which is exactly why the manager must not treat
 * `seq` as global across restarts. What the DSH driver persists is its session
 * id (`KAB_HARNESS_STATE`), not the event log.
 * @module @kab/agent/bridge/events
 */

/**
 * The event kinds SPEC §6.5 allows.
 *
 * `reasoning` is the model's own thinking, which is not the answer: a reader
 * must be able to read it, and must be able to tell it apart from what the agent
 * actually said or did. It is its own kind for exactly that reason — folding it
 * into `assistant` would put the private deliberation in the same bubble as the
 * answer, and dropping it (which is what happened before this kind existed) left
 * the panel showing a well-reasoned turn as if the model had not thought at all.
 */
export const EVENT_KINDS = ['assistant', 'reasoning', 'tool', 'status', 'error'] as const

/** One kind of bridge event. */
export type EventKind = (typeof EVENT_KINDS)[number]

/** One event as the manager reads it (SPEC §6.5 shape, exactly). */
export interface BridgeEvent {
  /** Gap-free, monotonic per bridge process. */
  seq: number
  /** The task this event belongs to. */
  taskId: string
  kind: EventKind
  /** Harness output verbatim. Never rewritten. */
  text: string
  /** ISO-8601 arrival time. */
  at: string
}

/** A task's derived state, from the events alone. */
export type TaskState = 'queued' | 'running' | 'done' | 'failed' | 'cancelled'

/** The result of reading one task. */
export interface TaskRecord {
  taskId: string
  state: TaskState
  events: BridgeEvent[]
  /** Present and true once an event of this task was dropped. */
  truncated?: true
}

/** The result of one poll. */
export interface PollResult {
  events: BridgeEvent[]
  /** The cursor to pass as `after` next time. */
  next: number
  /** True when an event the caller had not seen was dropped before this read. */
  truncated?: true
}

/** Options for {@link EventLog}. */
export interface EventLogOptions {
  /** Retained events per task. Default 5 000 (SPEC §6.5). */
  retention?: number
  /** Clock override for tests. */
  now?: () => Date
  /** Maximum tasks retained before the oldest task is forgotten. */
  maxTasks?: number
}

interface TaskLog {
  taskId: string
  events: BridgeEvent[]
  /** How many events this task had dropped by the retention cap. */
  dropped: number
  /**
   * The sequence number of the newest dropped event, or 0 when nothing was
   * dropped. A cursor at or above this number has already seen every loss, which
   * is what makes truncation exact rather than a guess.
   */
  droppedThrough: number
}

/** Whether an event settles the turn it belongs to. */
function settlesTurn(event: BridgeEvent): boolean {
  if (event.kind === 'error') return true
  if (event.kind !== 'status') return false
  // The stub driver mints `status` on send and on cancel; the DSH driver mints
  // `turn/end: <kind>` from the harness's own closer. Both mean "no turn is
  // active any more", and the text is the harness's own wording, so only
  // documented tokens match.
  return /\b(turn\/end|turn end|cancelled|canceled)\b/i.test(event.text)
}

/**
 * The per-bridge event log. One instance per bridge process.
 */
export class EventLog {
  private readonly retention: number
  private readonly now: () => Date
  private readonly maxTasks: number
  private readonly tasks = new Map<string, TaskLog>()
  /** Task ids in arrival order, for the `maxTasks` eviction. */
  private readonly order: string[] = []
  private seq = 0
  private readonly waiters = new Set<() => void>()

  constructor(options: EventLogOptions = {}) {
    this.retention = Math.max(1, options.retention ?? 5000)
    this.now = options.now ?? (() => new Date())
    this.maxTasks = Math.max(1, options.maxTasks ?? 500)
  }

  /** The last sequence number handed out. */
  get lastSeq(): number {
    return this.seq
  }

  /** Task ids currently retained, oldest first. */
  get taskIds(): string[] {
    return [...this.order]
  }

  /** Whether a task id is known (even when its events were all dropped). */
  has(taskId: string): boolean {
    return this.tasks.has(taskId)
  }

  /**
   * Append one event for a task.
   *
   * `seq` is allocated here and only here, so a caller cannot create a gap. The
   * arrival time is stamped by the log, not by the caller.
   * @param taskId - the manager-minted task id.
   * @param kind - one of {@link EVENT_KINDS}.
   * @param text - harness output verbatim.
   * @returns the stored event.
   */
  append(taskId: string, kind: EventKind, text: string): BridgeEvent {
    if (!EVENT_KINDS.includes(kind)) {
      throw new Error(`invalid bridge event kind ${JSON.stringify(kind)}`)
    }
    if (taskId === '') throw new Error('a bridge event needs a task id')
    const event: BridgeEvent = {
      seq: this.seq + 1,
      taskId,
      kind,
      text,
      at: this.now().toISOString(),
    }
    this.seq = event.seq
    let log = this.tasks.get(taskId)
    if (log === undefined) {
      log = { taskId, events: [], dropped: 0, droppedThrough: 0 }
      this.tasks.set(taskId, log)
      this.order.push(taskId)
      this.evictTasks()
    }
    log.events.push(event)
    while (log.events.length > this.retention) {
      const dropped = log.events.shift()
      if (dropped !== undefined) log.droppedThrough = dropped.seq
      log.dropped += 1
    }
    this.wake()
    return event
  }

  /**
   * Read one task.
   * @param taskId - task id.
   * @returns the record, or undefined when the task is unknown.
   */
  task(taskId: string): TaskRecord | undefined {
    const log = this.tasks.get(taskId)
    if (log === undefined) return undefined
    const record: TaskRecord = {
      taskId,
      state: this.taskState(taskId),
      events: [...log.events],
    }
    if (log.dropped > 0) record.truncated = true
    return record
  }

  /**
   * Derive a task's state from its events.
   *
   * `queued` until the driver accepts it, `running` while a turn is open,
   * `cancelled` when the harness reports a cancellation, `failed` when the last
   * settling event is an `error`, else `done`.
   * @param taskId - task id.
   * @returns the state; `queued` for an unknown task so a caller never crashes.
   */
  taskState(taskId: string): TaskState {
    const log = this.tasks.get(taskId)
    if (log === undefined) return 'queued'
    if (log.events.length === 0) return 'queued'
    const last = log.events[log.events.length - 1]!
    if (last.kind === 'error') return 'failed'
    if (settlesTurn(last)) {
      return /\b(cancelled|canceled)\b/i.test(last.text) ? 'cancelled' : 'done'
    }
    return 'running'
  }

  /**
   * Whether the task's turn is open (it has events and none settles it).
   * @param taskId - task id.
   * @returns true while the harness is working on that task.
   */
  isTaskActive(taskId: string): boolean {
    const log = this.tasks.get(taskId)
    if (log === undefined || log.events.length === 0) return false
    return this.taskState(taskId) === 'running'
  }

  /** How many tasks have an open turn. */
  get activeTasks(): number {
    let count = 0
    for (const [taskId] of this.tasks) if (this.isTaskActive(taskId)) count += 1
    return count
  }

  /** Tasks accepted but not settled, oldest first. */
  pendingTasks(): string[] {
    const out: string[] = []
    for (const taskId of this.order) {
      const state = this.taskState(taskId)
      if (state === 'queued' || state === 'running') out.push(taskId)
    }
    return out
  }

  /**
   * Whether any task that dropped events still holds one above the cursor.
   *
   * This is the condition the poll must not hide: the caller asked for
   * everything after `cursor`, the log still holds newer events for that task,
   * and at least one event in between is gone.
   * @param cursor - the caller's cursor.
   * @param taskId - optional filter.
   * @returns true when the log must say `truncated`.
   */
  droppedAbove(cursor: number, taskId?: string): boolean {
    for (const log of this.tasks.values()) {
      if (taskId !== undefined && log.taskId !== taskId) continue
      if (log.dropped === 0) continue
      // A cursor at or above `droppedThrough` has already seen every event that
      // was lost, so nothing above it is missing.
      if (log.droppedThrough > cursor) {
        const last = log.events[log.events.length - 1]
        if (last !== undefined && last.seq > cursor) return true
      }
    }
    return false
  }

  /**
   * Synchronously collect the events after a cursor.
   *
   * Unfiltered, this is the manager's cursor: strictly contiguous from the first
   * retained event above `after`, stopping at the first hole. Filtered by task,
   * the read is contiguous *within that task*, because global sequence numbers
   * are shared and a hole caused by another task must not hide this one's later
   * events.
   * @param after - exclusive cursor; `0` means "from the beginning".
   * @param taskId - optional task filter.
   * @returns the events and the next cursor.
   */
  collect(after: number, taskId?: string): PollResult {
    const cursor = Math.trunc(after)
    const all: BridgeEvent[] = []
    for (const log of this.tasks.values()) {
      if (taskId !== undefined && log.taskId !== taskId) continue
      all.push(...log.events)
    }
    all.sort((left, right) => left.seq - right.seq)
    const candidates = all.filter(event => event.seq > cursor)
    if (candidates.length === 0) {
      const empty: PollResult = { events: [], next: cursor }
      if (this.droppedAbove(cursor, taskId)) empty.truncated = true
      return empty
    }
    if (taskId !== undefined) {
      const result: PollResult = {
        events: candidates,
        next: candidates[candidates.length - 1]!.seq,
      }
      if (this.droppedAbove(cursor, taskId)) result.truncated = true
      return result
    }
    const first = candidates[0]!
    const events: BridgeEvent[] = []
    let expected = first.seq
    for (const event of candidates) {
      if (event.seq !== expected) break
      events.push(event)
      expected += 1
    }
    const next = events[events.length - 1]!.seq
    const result: PollResult = { events, next }
    // A gap between the cursor and the first retained event means numbers the
    // caller asked for are gone (retention drop or an evicted task), so the read
    // is marked rather than passed off as contiguous.
    if (first.seq > cursor + 1 || this.droppedAbove(next)) result.truncated = true
    return result
  }

  /**
   * Read events after a cursor, waiting for an append when there is nothing yet.
   *
   * Returns immediately when any event is available. The wait is clamped to the
   * SPEC's 30 000 ms cap as a second line of defence behind the bridge's own
   * clamp.
   * @param after - exclusive cursor.
   * @param waitMs - long-poll budget in milliseconds.
   * @param taskId - optional task filter.
   * @returns the contiguous events and the next cursor.
   */
  async poll(after: number, waitMs = 0, taskId?: string): Promise<PollResult> {
    const ready = this.collect(after, taskId)
    if (ready.events.length > 0) return ready
    const capped = Math.min(Math.max(0, Math.trunc(waitMs)), 30_000)
    if (capped === 0) return ready
    await this.waitForAppend(capped)
    return this.collect(after, taskId)
  }

  /** Wait for the next append or the timeout. */
  private async waitForAppend(waitMs: number): Promise<void> {
    await new Promise<void>((resolve) => {
      let settled = false
      let timer: NodeJS.Timeout | undefined
      const finish = (): void => {
        if (settled) return
        settled = true
        this.waiters.delete(finish)
        if (timer !== undefined) clearTimeout(timer)
        resolve()
      }
      // Deliberately *not* unref'd: a pending long-poll is a live HTTP request
      // holding a response open, and the process must not exit under it.
      timer = setTimeout(finish, waitMs)
      this.waiters.add(finish)
    })
  }

  /** Wake every waiter (called after an append). */
  wake(): void {
    for (const waiter of [...this.waiters]) waiter()
  }

  /** Drop the oldest task when the task ceiling is reached. */
  private evictTasks(): void {
    while (this.order.length > this.maxTasks) {
      const oldest = this.order.shift()
      if (oldest === undefined) return
      this.tasks.delete(oldest)
    }
  }

  /** Forget every task (the reset endpoint starts a fresh session). */
  clear(): void {
    this.tasks.clear()
    this.order.length = 0
  }
}
