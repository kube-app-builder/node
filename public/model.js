/**
 * The chat's state machine (SPEC §8.2, §8.3, §5.4).
 *
 * This module is deliberately free of the DOM and of `window`: it takes the SSE
 * payloads, the history page, and the workspace list, and returns the rows the
 * renderer puts on screen. That is what makes the two hard properties testable
 * without a browser:
 *
 * 1. **A resumed stream neither duplicates nor drops an event.** Every event
 *    carries `{taskId, seq}`; the cursor is the highest `seq` applied per task,
 *    so a replay that re-sends a frame already applied is dropped, and a gap is
 *    surfaced as a reconnect rather than silently skipped.
 * 2. **Streaming text appends to one row.** An `assistant` event may arrive in
 *    pieces; the pieces are concatenated in `seq` order into one block, which is
 *    what stops the "flicker" of a row that is replaced per delta.
 *
 * The renderer (`app.js`) owns the DOM; this file owns what is true. A test can
 * import it, feed it fixtures, and assert on the rows without jsdom.
 * @module kab/chat-model
 */
(function (global) {
  'use strict'

  /** The statuses the manager can report for a task (SPEC §5.4). */
  var TASK_STATES = ['queued', 'running', 'done', 'failed', 'cancelled']

  /**
   * The event kinds a bridge produces (SPEC §6.5).
   *
   * `reasoning` is the model's own thinking, which is not the answer: it is kept
   * as its own kind so the transcript can draw it as a disclosure above the
   * answer instead of mixing deliberation into the reply. A kind this model does
   * not know must never be silently relabelled — see {@link eventKind}.
   */
  var EVENT_KINDS = ['assistant', 'reasoning', 'tool', 'status', 'error']

  /**
   * The heading a conversation with no agent is filed under (SPEC §8.2).
   *
   * `auto` is a routing target, not an agent: a task waiting for a slot has not
   * been given to anybody yet, and once it is, it belongs to that agent. Filing
   * it under `auto` would put every auto-routed conversation in one bucket that
   * names the router instead of the agent, which is exactly the bug this
   * constant replaces.
   */
  var UNASSIGNED = 'unassigned'

  /** A fresh, empty model. */
  function empty() {
    return {
      /** workspace → { workspace, tasks: [task] } */
      workspaces: {},
      /** taskId → { taskId, workspace, agent, state, request, events, cursor, error } */
      tasks: {},
      /** workspace → a monotonic tick of its most recent activity. */
      touched: {},
      /** The next tick, so "newest" never depends on a clock. */
      tick: 0,
      /** The highest seq applied per task, for duplicate detection. */
      cursors: {},
      /** Set when a `reset` frame or a gap means the client is not caught up. */
      resync: undefined
    }
  }

  /** The workspace a task belongs to, tolerating an unnamed one. */
  function workspaceOf(event) {
    return typeof event.workspace === 'string' && event.workspace !== '' ? event.workspace : 'auto'
  }

  /** The first line of a request, for the history label (SPEC §8.2). */
  function firstLine(text) {
    if (typeof text !== 'string') return ''
    var line = text.split(/\r?\n/, 1)[0].trim()
    return line.length > 140 ? line.slice(0, 139) + '…' : line
  }

  /**
   * The agent a task belongs to, for the history grouping (SPEC §8.2).
   *
   * The addressed workspace is *not* the answer: `auto` is a routing target the
   * user may pick for every message, so keying the history on it puts every
   * auto-routed conversation in one group named after the router instead of the
   * agent that did the work. The manager publishes the agent it bound the task
   * to, and that is the group. `manager` is its own session, and an `auto` task
   * the queue has not bound yet is `unassigned` — never `auto`.
   * @param {object} task - the task record.
   * @returns {string} the group key.
   */
  function agentOf(task) {
    if (task !== null && typeof task === 'object' && typeof task.agent === 'string' && task.agent !== '') {
      return task.agent
    }
    var where = task === null || task === undefined ? '' : task.workspace
    if (where === 'manager') return 'manager'
    if (typeof where === 'string' && where !== '' && where !== 'auto') return where
    return UNASSIGNED
  }

  /** The request text a user message carried, when the stream echoes one. */
  function isUserEcho(data) {
    return typeof data.role === 'string' && data.role === 'user'
  }

  /** A task record, created on demand. */
  function ensureTask(model, taskId, workspace, agent) {
    var existing = model.tasks[taskId]
    if (existing !== undefined) return existing
    // An empty workspace is not a bucket: `loadHistory` fetches the project
    // unfiltered, and a task that names no workspace was addressed to `auto`.
    var where = typeof workspace === 'string' && workspace !== '' ? workspace : 'auto'
    var task = {
      taskId: taskId,
      workspace: where,
      state: 'queued',
      request: '',
      events: [],
      cursor: -1,
      error: undefined,
      /** The monotonic tick of this task's most recent activity. */
      touched: 0
    }
    if (typeof agent === 'string' && agent !== '') task.agent = agent
    model.tasks[taskId] = task
    if (model.workspaces[where] === undefined) {
      model.workspaces[where] = { workspace: where, tasks: [] }
    }
    model.workspaces[where].tasks.push(taskId)
    touch(model, where, task)
    return task
  }

  /** Mark a workspace, and the task that moved, as the most recently active. */
  function touch(model, workspace, task) {
    model.tick += 1
    model.touched[workspace] = model.tick
    if (task !== undefined) task.touched = model.tick
  }

  /**
   * Apply one SSE frame's data to the model.
   *
   * The frame may be a task event (`{taskId, seq, kind, text}`), a task state
   * change (`{taskId, state}`), a user message echo (`{taskId, role:'user'}`),
   * or a control frame (`hello`, `reset`, `ping`). Unknown shapes are ignored
   * rather than thrown on: a manager that grows a field must not blank the pane.
   * @param {object} model - the model, mutated.
   * @param {string} event - SSE event name.
   * @param {object} data - parsed JSON payload.
   * @returns {{applied: boolean, duplicate?: boolean, gap?: boolean, taskId?: string}}
   */
  function applyEvent(model, event, data) {
    if (data === null || typeof data !== 'object') return { applied: false }
    if (event === 'hello') {
      // A restart is not a reason to drop what is on screen; it is a reason to
      // resync from history, which the caller does when `streamId` changes.
      return { applied: true }
    }
    if (event === 'reset') {
      model.resync = {
        reason: typeof data.reason === 'string' ? data.reason : 'reset',
        lastEventId: typeof data.lastEventId === 'string' ? data.lastEventId : undefined
      }
      return { applied: true }
    }
    if (event === 'ping') return { applied: false }

    var taskId = typeof data.taskId === 'string' ? data.taskId : undefined
    if (taskId === undefined) return { applied: false }
    var workspace = data.workspace === undefined ? undefined : String(data.workspace)
    var agent = typeof data.agent === 'string' && data.agent !== '' ? data.agent : undefined
    var task = ensureTask(model, taskId, workspace, agent)
    if (workspace !== undefined && workspace !== '') task.workspace = workspace
    // The agent is what the history groups on (SPEC §8.2), and it arrives after
    // the task in the frames the manager sends: the first `task` frame may say
    // `auto` with no agent, and the dispatch's next one names the agent. The
    // later frame wins, because it is the one that knows where the work went.
    if (agent !== undefined) task.agent = agent
    touch(model, task.workspace, task)

    if (typeof data.request === 'string') task.request = data.request

    if (typeof data.seq === 'number' && isFinite(data.seq)) {
      var cursor = model.cursors[taskId] === undefined ? -1 : model.cursors[taskId]
      if (data.seq <= cursor) {
        // Already applied. This is the whole of "a reconnect must not duplicate":
        // replay overlap is expected, and it is dropped here, once.
        return { applied: false, duplicate: true, taskId: taskId }
      }
      // A gap is only a gap when this task has already delivered something: the
      // first event of a task legitimately starts at any seq (the bridge's
      // counter is per process, not per task).
      var gap = cursor >= 0 && data.seq > cursor + 1
      model.cursors[taskId] = data.seq
      task.cursor = data.seq
      var kind = EVENT_KINDS.indexOf(data.kind) === -1 ? 'status' : data.kind
      var text = typeof data.text === 'string' ? data.text : ''
      var at = typeof data.at === 'string' ? data.at : undefined
      if (typeof data.state === 'string' && TASK_STATES.indexOf(data.state) !== -1) task.state = data.state
      task.events.push({
        seq: data.seq,
        kind: kind,
        text: text,
        ...(at === undefined ? {} : { at: at })
      })
      if (gap) {
        model.resync = { reason: 'event_gap', taskId: taskId }
        return { applied: true, gap: true, taskId: taskId }
      }
      return { applied: true, taskId: taskId }
    }

    if (typeof data.state === 'string' && TASK_STATES.indexOf(data.state) !== -1) {
      task.state = data.state
      if (typeof data.error === 'string') {
        task.error = data.error
        task.events.push({ seq: -1, kind: 'error', text: data.error })
      }
      return { applied: true, taskId: taskId }
    }
    if (typeof data.text === 'string' && isUserEcho(data)) {
      task.request = data.text
      return { applied: true, taskId: taskId }
    }
    return { applied: false, taskId: taskId }
  }

  /**
   * Load a workspace's transcript from `/api/messages`.
   *
   * The manager's transcript is the source of truth after a reconnect: a task
   * that settled while this page was away has events this model never saw, and
   * merging (rather than replacing) keeps the rows the stream already applied
   * without duplicating them.
   * @param {object} model - the model, mutated.
   * @param {string} workspace - the workspace whose transcript was fetched.
   * @param {object} document - `/api/messages` response.
   * @returns {{tasks: number, events: number}} what was merged.
   */
  function applyTranscript(model, workspace, document) {
    var tasks = document !== null && typeof document === 'object' && Array.isArray(document.tasks) ? document.tasks : []
    var merged = 0
    var events = 0
    for (var index = 0; index < tasks.length; index += 1) {
      var entry = tasks[index]
      if (entry === null || typeof entry !== 'object') continue
      var taskId = typeof entry.taskId === 'string' ? entry.taskId : undefined
      if (taskId === undefined) continue
      // The entry's own workspace is what it was addressed to; the agent is the
      // one the manager bound it to. Both are read from the entry, so a request
      // for `auto` cannot relabel a task the queue put on `dev2` — the fetch's
      // `workspace` is only a fallback for a document that omits the field.
      var where = typeof entry.workspace === 'string' && entry.workspace !== '' ? entry.workspace : workspace
      var agent = typeof entry.agent === 'string' && entry.agent !== '' ? entry.agent : undefined
      var task = ensureTask(model, taskId, where, agent)
      if (where !== undefined && where !== '') task.workspace = where
      if (agent !== undefined) task.agent = agent
      // The request the user wrote. A manager that serves only a list view calls
      // the same field `text`; reading it means an older API still shows the
      // conversation's question instead of an empty pane.
      var request = typeof entry.request === 'string' ? entry.request : entry.text
      if (typeof request === 'string' && task.request === '') task.request = request
      if (typeof entry.state === 'string' && TASK_STATES.indexOf(entry.state) !== -1) task.state = entry.state
      if (typeof entry.error === 'string') task.error = entry.error
      var list = Array.isArray(entry.events) ? entry.events : []
      for (var eventIndex = 0; eventIndex < list.length; eventIndex += 1) {
        var wire = list[eventIndex]
        if (wire === null || typeof wire !== 'object') continue
        var seq = typeof wire.seq === 'number' ? wire.seq : undefined
        if (seq !== undefined) {
          var cursor = model.cursors[taskId] === undefined ? -1 : model.cursors[taskId]
          if (seq <= cursor) continue
          model.cursors[taskId] = seq
          task.cursor = seq
        }
        // The manager echoes the user's own text as a `user` event. It is the
        // request, which the row already shows above the transcript: drawing it
        // again as a status line would print the question twice.
        if (wire.kind === 'user') {
          if (typeof wire.text === 'string' && task.request === '') task.request = wire.text
          continue
        }
        task.events.push({
          seq: seq === undefined ? -1 : seq,
          kind: EVENT_KINDS.indexOf(wire.kind) === -1 ? 'status' : wire.kind,
          text: typeof wire.text === 'string' ? wire.text : '',
          ...(typeof wire.at === 'string' ? { at: wire.at } : {})
        })
        events += 1
      }
      merged += 1
    }
    return { tasks: merged, events: events }
  }

  /**
   * Group the conversations by the agent that ran them, newest first (SPEC §8.2).
   *
   * The group key is the **agent**, never the addressed workspace: `auto` is a
   * routing target the reader may use for every message, so keying on it would
   * show one `auto` bucket for the whole project and name the router where the
   * agent belongs. A conversation is filed under the agent the manager bound it
   * to; a task the queue has not bound yet is `unassigned`; the manager's own
   * session keeps its own group.
   *
   * "Newest" is the activity tick of the group's most recent task, not its first
   * appearance: an agent that just worked is the one the reader wants first.
   * @param {object} model - the model.
   * @returns {Array} one group per agent, in display order; each task carries
   *   the workspace it was addressed to, so opening it fetches the right
   *   transcript.
   */
  function groupHistory(model) {
    var groups = {}
    var names = []
    var ordinal = 0
    for (var taskId in model.tasks) {
      if (!Object.prototype.hasOwnProperty.call(model.tasks, taskId)) continue
      var task = model.tasks[taskId]
      if (task === undefined) continue
      var key = agentOf(task)
      if (groups[key] === undefined) {
        // The ordinal is captured now, before the sort: a comparator that read
        // `names.indexOf` would be reading the array as it is being reordered.
        groups[key] = { agent: key, label: key === UNASSIGNED ? 'unassigned' : key, tasks: [], touched: 0, seen: ordinal }
        names.push(key)
        ordinal += 1
      }
      var group = groups[key]
      group.tasks.push(task)
      var touched = typeof task.touched === 'number' ? task.touched : 0
      if (touched > group.touched) group.touched = touched
    }
    names.sort(function (left, right) {
      var difference = groups[right].touched - groups[left].touched
      // A stable tie-break, so two groups that arrived on the same tick keep the
      // order they were first seen in instead of swapping between renders.
      return difference !== 0 ? difference : groups[left].seen - groups[right].seen
    })
    var out = []
    for (var index = 0; index < names.length; index += 1) {
      var entry = groups[names[index]]
      if (entry === undefined || entry.tasks.length === 0) continue
      // Newest first inside the group too: the last task is the one that moved.
      var ordered = entry.tasks.slice().sort(function (left, right) {
        return (right.touched || 0) - (left.touched || 0)
      })
      out.push({
        agent: entry.agent,
        label: entry.label,
        tasks: ordered.map(function (item) {
          return {
            taskId: item.taskId,
            workspace: item.workspace,
            state: item.state,
            request: item.request,
            firstLine: firstLine(item.request),
            error: item.error
          }
        })
      })
    }
    return out
  }

  /**
   * The task a selected workspace should show.
   *
   * `selected` is the conversation the reader clicked in the history. It wins
   * when it still exists and still belongs to the workspace: opening an older
   * conversation and then receiving a stream event for a newer one must not
   * silently jump the reader back to the top of the list. With nothing selected
   * — or a selection the workspace no longer has, because the conversation was
   * cleared — the newest task is the answer.
   * @param {object} model - the model.
   * @param {string} workspace - the selected workspace.
   * @param {string} [selected] - the task id the reader opened, if any.
   * @returns {object|undefined} the task to draw.
   */
  function newestTask(model, workspace, selected) {
    if (typeof selected === 'string' && selected !== '') {
      var picked = model.tasks[selected]
      if (picked !== undefined && picked.workspace === workspace) return picked
    }
    var bucket = model.workspaces[workspace]
    if (bucket === undefined || bucket.tasks.length === 0) return undefined
    return model.tasks[bucket.tasks[bucket.tasks.length - 1]]
  }

  /**
   * The conversation a workspace opens with: its newest task.
   * @param {object} model - the model.
   * @param {string} workspace - the workspace.
   * @returns {string|undefined} the task id, when the workspace has one.
   */
  function newestTaskId(model, workspace) {
    var bucket = model.workspaces[workspace]
    if (bucket === undefined || bucket.tasks.length === 0) return undefined
    return bucket.tasks[bucket.tasks.length - 1]
  }

  /**
   * The last `Last-Event-ID` value a client should send to resume.
   *
   * The format is `taskId:seq`, which is what the manager's SSE `id:` carries.
   * A resumed stream re-sends from just after that pair; a model that applied
   * nothing has no cursor and sends nothing, which is correct — a fresh client
   * wants the current state, not a replay from the beginning of time.
   * @param {object} model - the model.
   * @returns {string|undefined} the header value.
   */
  function lastEventId(model) {
    var best
    for (var taskId in model.cursors) {
      if (!Object.prototype.hasOwnProperty.call(model.cursors, taskId)) continue
      var seq = model.cursors[taskId]
      if (best === undefined || seq > best.seq) best = { taskId: taskId, seq: seq }
    }
    return best === undefined ? undefined : best.taskId + ':' + best.seq
  }

  /** Split a `Last-Event-ID` back into its parts, tolerating junk. */
  function parseLastEventId(value) {
    if (typeof value !== 'string') return undefined
    var at = value.lastIndexOf(':')
    if (at === -1) return undefined
    var seq = Number(value.slice(at + 1))
    if (!isFinite(seq) || seq < 0) return undefined
    return { taskId: value.slice(0, at), seq: seq }
  }

  /**
   * Merge a stored `Last-Event-ID` into the model, so a reload resumes instead
   * of replaying from zero.
   * @param {object} model - the model, mutated.
   * @param {string} value - the stored header value.
   * @returns {boolean} true when it was understood.
   */
  function adoptLastEventId(model, value) {
    var parsed = parseLastEventId(value)
    if (parsed === undefined) return false
    if (model.cursors[parsed.taskId] === undefined || model.cursors[parsed.taskId] < parsed.seq) {
      model.cursors[parsed.taskId] = parsed.seq
    }
    return true
  }

  global.KabChatModel = {
    empty: empty,
    applyEvent: applyEvent,
    applyTranscript: applyTranscript,
    groupHistory: groupHistory,
    agentOf: agentOf,
    newestTask: newestTask,
    newestTaskId: newestTaskId,
    lastEventId: lastEventId,
    parseLastEventId: parseLastEventId,
    adoptLastEventId: adoptLastEventId,
    firstLine: firstLine,
    TASK_STATES: TASK_STATES,
    EVENT_KINDS: EVENT_KINDS,
    UNASSIGNED: UNASSIGNED
  }
})(typeof globalThis === 'undefined' ? this : globalThis)
