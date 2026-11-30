/**
 * The builder panel's document behaviour: tabs, conversations, the transcript,
 * the editor, and the status pane.
 *
 * This file is the panel the launcher frames (`/_builder/?dock=1`). It is not the
 * application's document, and it must never assume it is the only thing on
 * screen: the split gave up part of the viewport to it, so everything here is
 * sized by its container rather than by the window.
 *
 * The rules that shape it, in the order they appear:
 *
 * 1. **Verbatim relay (SPEC §5.4).** Agent text is never summarised,
 *    paraphrased, prefixed, or annotated. Assistant text is rendered as Markdown
 *    through `KabMarkdown`, whose every node is built with `textContent`; tool
 *    output and errors are set as `textContent` verbatim. There is no
 *    `innerHTML` in this file, and no string that reaches one.
 * 2. **A resumed stream neither duplicates nor drops an event.** The cursor is
 *    `{taskId, seq}`; `Last-Event-ID` is `taskId:seq`, so the manager resumes
 *    from the last event this page applied. `KabChatModel.applyEvent` drops a
 *    replayed event and reports a gap, and a gap triggers a transcript refetch
 *    rather than a silent hole.
 * 3. **Streaming appends.** A new `assistant` event is a new block; a block is
 *    appended to the growing turn, so a reader can see the pieces arrive in
 *    order, once each. The scroll stays pinned only when the reader is already
 *    at the bottom.
 * 4. **The panel is one of three panes.** Chat, Editor and Status are tabs
 *    inside it, and the last one is remembered in `kab.chat.v1`; no pane is
 *    mounted before it is opened, and the editor is started by the first open.
 *    The Status pane is drawn in place, never navigated to: the panel's head is
 *    not allowed to swap the document, or the tabs and the split go with it.
 * 5. **The selected conversation is the one that was clicked.** The history
 *    drawer selects a task, not just a workspace, and `state.task` keeps it
 *    across a reload and across stream events. A workspace is the container; a
 *    conversation inside it is what a reader opens.
 * 6. **Closing is the launcher's job.** The ✕ posts a message to the parent; a
 *    panel opened on its own (an app whose HTML could not be rewritten) stays a
 *    page rather than a frame nothing can close.
 */
(function () {
  'use strict'

  /** One key for the whole shell, per project, as SPEC §8.1 requires. */
  var STORAGE_KEY = 'kab.chat.v1'
  /** The panes this version has; a stored name outside it is not restored. */
  var PANE_NAMES = ['chat', 'editor', 'status']
  /** How close to the bottom still counts as "at the bottom", in pixels. */
  var STICKY_SLACK = 48
  /** Backoff for the stream's reconnect, capped. */
  var RECONNECT_MIN_MS = 1000
  var RECONNECT_MAX_MS = 15000
  /**
   * How many conversations the drawer asks for.
   *
   * SPEC §8.2 groups history by agent, and an agent's conversations are not
   * bounded by the open workspace, so the default page of 50 would drop whole
   * groups on a busy project. The API caps this at 500.
   */
  var HISTORY_PAGE = 200

  var panel = document.getElementById('panel')
  var panelBody = document.getElementById('panel-body')
  var panelTabs = document.getElementById('panel-tabs')
  var composer = document.getElementById('composer')
  var messageInput = document.getElementById('message')
  var workspaceSelect = document.getElementById('workspace')
  var scrollback = document.getElementById('scrollback')
  var chatEmpty = document.getElementById('chat-empty')
  var sendButton = document.getElementById('send')
  var historyList = document.getElementById('history-list')
  var sessionToggle = document.getElementById('session-toggle')
  var paneChat = document.getElementById('pane-chat')
  var editorBody = document.getElementById('editor-body')
  var editorEmpty = document.getElementById('editor-empty')
  var statusPane = document.getElementById('status-pane')
  var statusEmpty = document.getElementById('status-empty')
  var statusTable = document.getElementById('status-table')
  var statusAgents = document.getElementById('status-agents')
  var statusFoot = document.getElementById('status-foot')
  var statusNote = document.getElementById('status-note')

  var model = globalThis.KabChatModel.empty()
  var markdown = globalThis.KabMarkdown

  /**
   * Everything persisted under {@link STORAGE_KEY}.
   *
   * `task` is the conversation the reader opened, inside `workspace`; an empty
   * one means "whatever is newest".
   */
  /**
   * `draft` is a blank conversation the reader asked for with ＋: no task yet,
   * so nothing is drawn above the composer. It is separate from `task` because
   * an empty `task` means "show the newest conversation", which is the opposite
   * of what ＋ must do.
   */
  var state = { pane: 'chat', workspace: 'auto', task: '', draft: false, lastEventId: '', pending: [] }

  /** The live stream and its reconnect state. */
  var stream = { source: undefined, retryMs: RECONNECT_MIN_MS, timer: undefined, failures: 0 }

  /** The editor: `idle` until the first open, then whatever the manager said. */
  var editor = { state: 'idle', iframe: undefined, reason: '', folder: '' }

  /**
   * Set while a transcript fetch is in flight, so a burst of gaps is one fetch.
   * `queued` is the workspace the newest request wanted, not just a flag: replaying
   * an older one would refetch a list the reader has already left.
   */
  var transcript = { inFlight: false, queued: false }

  /**
   * The whole-project history fetch that fills the drawer.
   *
   * Separate from {@link transcript} on purpose: the transcript request decides
   * what the reader is looking at, while this one only enumerates conversations
   * so the drawer can group them by agent. One `queued` flag is enough; a second
   * request while one is in flight just marks that another pass is due.
   */
  var historyFetch = { inFlight: false, queued: false }

  // ---------------------------------------------------------------- storage

  /** Read the persisted state, tolerating anything a previous version wrote. */
  function loadState() {
    var raw
    try {
      raw = window.localStorage.getItem(STORAGE_KEY)
    } catch (error) {
      return
    }
    if (raw === null) return
    var parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      return
    }
    if (typeof parsed !== 'object' || parsed === null) return
    // A prior version could store a pane this one no longer has (Preview). An
    // unknown pane is not restored; the default, the chat, is.
    if (PANE_NAMES.indexOf(parsed.pane) !== -1) state.pane = parsed.pane
    if (typeof parsed.workspace === 'string') state.workspace = parsed.workspace
    if (typeof parsed.task === 'string') state.task = parsed.task
    // A draft is a blank screen the reader asked for; it survives a reload for
    // the same reason the selected conversation does.
    if (parsed.draft === true) state.draft = true
    if (typeof parsed.lastEventId === 'string') state.lastEventId = parsed.lastEventId
    if (Array.isArray(parsed.pending)) {
      // The pending queue is a list of `{workspace, text}` records in this
      // version; a previous version wrote bare strings. Keep the records.
      state.pending = parsed.pending.filter(function (entry) {
        return entry !== null && typeof entry === 'object'
          && typeof entry.workspace === 'string' && typeof entry.text === 'string'
      })
    }
  }

  /** Persist the whole state; a quota error must never break the pane. */
  function saveState() {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
    } catch (error) {
      /* a locked-down browser: the UI keeps working for this view */
    }
  }

  // ---------------------------------------------------------------- panes

  /** Switch the panel's tab. */
  function setPane(pane) {
    state.pane = pane
    if (panelBody !== null) panelBody.setAttribute('data-active-pane', pane)
    if (panelTabs !== null) {
      var tabs = panelTabs.querySelectorAll('.ptab')
      for (var index = 0; index < tabs.length; index += 1) {
        var tab = tabs[index]
        var active = tab.getAttribute('data-pane') === pane
        tab.classList.toggle('is-active', active)
        tab.setAttribute('aria-selected', active ? 'true' : 'false')
      }
    }
    saveState()
    if (pane === 'editor') openEditor()
    if (pane === 'status') pollStatus()
  }

  function bindTabs() {
    if (panelTabs === null) return
    panelTabs.addEventListener('click', function (event) {
      var target = event.target
      if (!(target instanceof HTMLElement)) return
      var button = target.closest('.ptab')
      if (button === null) return
      var pane = button.getAttribute('data-pane')
      if (PANE_NAMES.indexOf(pane) !== -1) setPane(pane)
    })
  }

  // ---------------------------------------------------------------- workspace

  /** The workspaces this page offers, read from the server-rendered options. */
  function workspaceOptions() {
    var out = []
    if (workspaceSelect === null) return out
    for (var index = 0; index < workspaceSelect.options.length; index += 1) {
      out.push(workspaceSelect.options[index].value)
    }
    return out
  }

  /**
   * Apply the stored selection, falling back to `auto` when the agent is gone
   * (SPEC §8.2). This is the one place the rule lives.
   */
  function applyWorkspace() {
    var options = workspaceOptions()
    if (options.indexOf(state.workspace) === -1) state.workspace = 'auto'
    if (workspaceSelect !== null) workspaceSelect.value = state.workspace
    renderScrollback()
    // The editor's folder belongs to the workspace it was opened for. Switching
    // workspaces puts the pane back to its unopened state, so the next Editor
    // open asks for the new clone instead of silently editing the old one.
    if (editor.state !== 'idle') resetEditor()
  }

  /** Return the editor pane to "not opened yet", dropping any frame. */
  function resetEditor() {
    editor.state = 'idle'
    editor.reason = ''
    if (editor.iframe !== undefined && editor.iframe.parentNode !== null) editor.iframe.remove()
    editor.iframe = undefined
    if (editorBody !== null && editorEmpty !== null && editorEmpty.parentNode === null) {
      editorBody.appendChild(editorEmpty)
    }
  }

  function bindWorkspace() {
    if (workspaceSelect === null) return
    workspaceSelect.addEventListener('change', function () {
      state.workspace = workspaceSelect.value
      // A draft belongs to the workspace it was started in. Navigating to
      // another agent is a request to see *its* work, so the blank screen ends
      // here rather than following the reader around.
      state.draft = false
      applyWorkspace()
      saveState()
      loadTranscript(state.workspace)
      setDrawer(false)
    })
  }

  // ---------------------------------------------------------------- rows

  /** True when the scrollback is close enough to the bottom to auto-scroll. */
  function atBottom() {
    if (scrollback === null) return true
    return scrollback.scrollHeight - scrollback.scrollTop - scrollback.clientHeight < STICKY_SLACK
  }

  /** Scroll to the newest row, unless the reader scrolled away. */
  function scrollToEnd(stick) {
    if (scrollback === null || !stick) return
    var reduced = window.matchMedia !== undefined && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduced) scrollback.scrollTop = scrollback.scrollHeight
    else scrollback.scrollTo({ top: scrollback.scrollHeight, behavior: 'smooth' })
  }

  /** One quiet meta line under a row: workspace and time, never a summary. */
  function metaRow(text) {
    var meta = document.createElement('div')
    meta.className = 'row-meta'
    var span = document.createElement('span')
    span.textContent = text
    meta.appendChild(span)
    return meta
  }

  /** One user message: a right-aligned bubble and its meta line. */
  function userRow(text, meta, pending) {
    var row = document.createElement('article')
    row.className = 'row row-user'
    if (pending === true) row.setAttribute('data-pending', 'true')
    var bubble = document.createElement('div')
    bubble.className = 'user-bubble'
    // SPEC §5.4: verbatim. `textContent` is the whole guarantee.
    bubble.textContent = text
    row.appendChild(bubble)
    if (meta) row.appendChild(metaRow(meta))
    return row
  }

  /** One assistant message, rendered as Markdown through the safe renderer. */
  function assistantRow(text, meta) {
    var row = document.createElement('article')
    row.className = 'row row-assistant'
    var body = document.createElement('div')
    body.className = 'md-body'
    markdown.render(document, body, markdown.parse(text))
    row.appendChild(body)
    // No per-row speaker label: the transcript reads as one turn, the way the
    // harness renders it. `meta` is kept for the caller's symmetry and for a
    // future annotation; it is not invented onto the row.
    void meta
    return row
  }

  /**
   * One tool call: a collapsed line with the tool's name, and the verbatim
   * output behind it. Closed by default, so a long build log does not bury the
   * conversation.
   */
  function toolRow(text, meta) {
    var details = document.createElement('details')
    details.className = 'row row-tool'
    var summary = document.createElement('summary')
    var who = document.createElement('span')
    who.className = 'tool-name'
    who.textContent = toolName(text)
    summary.appendChild(who)
    var hint = document.createElement('span')
    hint.className = 'tool-hint'
    hint.textContent = 'output'
    summary.appendChild(hint)
    details.appendChild(summary)
    var body = document.createElement('div')
    body.className = 'tool-output'
    // The output is the agent's, verbatim: `textContent`, no formatting.
    body.textContent = text
    details.appendChild(body)
    return details
  }

  /**
   * The tool name, taken from the output itself.
   *
   * A bridge event carries `text` only (SPEC §6.5), so the name is the first
   * non-empty line when it looks like one, and the generic word otherwise. It is
   * never invented beyond that.
   */
  function toolName(text) {
    var first = String(text || '').split(/\r?\n/, 1)[0].trim()
    if (first === '' || first.length > 80) return 'tool'
    return first
  }

  /** One status line: chrome, not a message. */
  function statusRow(text, meta, kind) {
    var row = document.createElement('div')
    row.className = 'row row-status'
    row.setAttribute('data-kind', kind || 'idle')
    var dot = document.createElement('span')
    dot.className = 'dot'
    var body = document.createElement('span')
    body.className = 'row-text'
    body.textContent = text
    row.appendChild(dot)
    row.appendChild(body)
    if (meta) {
      var note = document.createElement('span')
      note.className = 'row-meta'
      note.textContent = meta
      row.appendChild(note)
    }
    return row
  }

  /** One error, with the verbatim manager or agent text. */
  function errorRow(text, meta) {
    var row = document.createElement('article')
    row.className = 'row row-error'
    var line = document.createElement('div')
    line.className = 'error-line'
    line.textContent = text
    row.appendChild(line)
    if (meta) row.appendChild(metaRow(meta))
    return row
  }

  /**
   * The model's own thinking, as a disclosure above the answer it produced.
   *
   * Reasoning is not the answer, so it must not be drawn like one: a reader
   * scrolling the conversation wants the reply, and wants to be able to open the
   * deliberation when they care how it was reached. It is collapsed by default
   * for that reason, and it is the agent's text verbatim — `textContent`, no
   * Markdown — because it is the model's speech, not a formatted document.
   *
   * It is a disclosure rather than a hidden row: the model did this work, and a
   * transcript that silently omits it is not the record of the turn.
   */
  function reasoningRow(text, meta) {
    var details = document.createElement('details')
    details.className = 'row row-reasoning'
    var summary = document.createElement('summary')
    var label = document.createElement('span')
    label.className = 'reasoning-label'
    label.textContent = 'Thinking'
    summary.appendChild(label)
    var hint = document.createElement('span')
    hint.className = 'reasoning-hint'
    hint.textContent = reasoningSummary(text)
    summary.appendChild(hint)
    details.appendChild(summary)
    var body = document.createElement('div')
    body.className = 'reasoning-text'
    // Verbatim: the model's thinking, not a summary of it.
    body.textContent = text
    details.appendChild(body)
    if (meta) details.appendChild(metaRow(meta))
    return details
  }

  /**
   * The one-line preview shown next to "Thinking" while it is collapsed.
   *
   * Taken from the thinking itself, so the closed row still says something true
   * about what is inside instead of only that something is.
   */
  function reasoningSummary(text) {
    var line = String(text || '').split(/\r?\n/, 1)[0].trim()
    if (line === '') return ''
    return line.length > 90 ? line.slice(0, 89) + '…' : line
  }

  /**
   * The row for one event, by kind.
   *
   * A lifecycle event carries no `text` — the bridge records that a turn began
   * and settled, and the state itself is what the row would say. Rendering it
   * would draw an empty line with a dot, which reads like a bug in the
   * transcript; the row is not drawn at all, and `undefined` says so.
   */
  function eventRow(event, meta) {
    var text = typeof event.text === 'string' ? event.text : ''
    if (event.kind === 'assistant') return text === '' ? undefined : assistantRow(text, meta)
    if (event.kind === 'reasoning') return text === '' ? undefined : reasoningRow(text, meta)
    if (event.kind === 'tool') return text === '' ? undefined : toolRow(text, meta)
    if (event.kind === 'error') return errorRow(text === '' ? 'The agent reported an error.' : text, meta)
    if (text === '') return undefined
    return statusRow(text, meta, 'idle')
  }

  /** Append one event's row, unless the event had nothing to say. */
  function appendEvent(list, event, meta) {
    var row = eventRow(event, meta)
    if (row !== undefined) list.push(row)
  }

  /**
   * What is already on screen for the current conversation.
   *
   * Counting DOM children was wrong twice over: the empty state is a child
   * until the first message, and a status note is a child that is not an event.
   * Tracking the model position instead makes an append exactly the difference
   * between what the model has and what was drawn.
   */
  var drawn = { taskId: '', events: 0, request: false }

  /**
   * The conversation this page shows, or `undefined` for a blank draft.
   *
   * One function, because the transcript, the history highlight, and the
   * "which task is streaming" test must agree; two of them disagreeing is how
   * clicking the fourth conversation used to land on the first.
   *
   * `state.draft` is checked first and is not the same thing as
   * `state.task === ''`. The model treats an empty selection as "the reader has
   * not chosen, so show the newest conversation", which is right after a reload
   * — but it is exactly wrong for the ＋ button, whose whole job is to show
   * *nothing*. Without this flag, ＋ cleared the selection, the fallback picked
   * the newest task again, and the button appeared dead.
   */
  function selectedTask() {
    if (state.draft === true) return undefined
    return globalThis.KabChatModel.newestTask(model, state.workspace, state.task)
  }

  /** What a conversation with no bound agent is called on screen. */
  var UNASSIGNED_LABEL = 'waiting for an agent'

  /**
   * The name a conversation is labelled with: the agent that ran it.
   *
   * `auto` never labels a conversation — it is the routing target the reader
   * chose, not who answered. A task the queue has not bound yet says so rather
   * than naming a router, which is what used to put every auto-routed turn
   * under one `auto` heading (SPEC §8.2).
   */
  function conversationAgent(task) {
    var agent = globalThis.KabChatModel.agentOf(task)
    return agent === 'unassigned' ? UNASSIGNED_LABEL : agent
  }

  /**
   * Render the selected conversation into the scrollback.
   *
   * The rows are rebuilt from the model when the selection changes, and appended
   * one at a time while a task streams, so a delta never re-renders what is
   * already on screen — which is what keeps the scroll and the reader's place.
   */
  function renderScrollback() {
    if (scrollback === null) return
    var task = selectedTask()
    var nodes = []
    if (task !== undefined) {
      // The meta line names the agent that ran the conversation, not the
      // workspace the reader addressed: `auto` on every turn says where the
      // message was sent, not who did the work (SPEC §8.2).
      var who = conversationAgent(task)
      if (task.request !== '') nodes.push(userRow(task.request, who, false))
      for (var index = 0; index < task.events.length; index += 1) {
        appendEvent(nodes, task.events[index], '')
      }
      // The status line already says what is happening, so it carries the agent
      // only when there is one: an unassigned task's meta used to repeat the
      // sentence above it ("Queued, waiting for an agent. waiting for an agent").
      var named = who === UNASSIGNED_LABEL ? '' : who
      if (task.state === 'queued') nodes.push(statusRow('Queued, waiting for an agent.', named, 'queued'))
      else if (task.state === 'running') nodes.push(statusRow('Working…', named, 'working'))
      else if (task.state === 'cancelled') nodes.push(statusRow('Cancelled.', named, 'idle'))
    }
    // A message posted but not yet echoed by the manager keeps its bubble on
    // screen, dimmed, instead of vanishing until the stream catches up.
    for (var pendingIndex = 0; pendingIndex < state.pending.length; pendingIndex += 1) {
      var pending = state.pending[pendingIndex]
      if (pending.workspace === state.workspace) nodes.push(userRow(pending.text, 'sending…', true))
    }
    var keep = scrollback.scrollTop
    var stick = atBottom()
    for (var child = scrollback.firstChild; child !== null;) {
      var next = child.nextSibling
      scrollback.removeChild(child)
      child = next
    }
    if (nodes.length === 0) {
      if (chatEmpty !== null) scrollback.appendChild(chatEmpty)
    } else {
      for (var nodeIndex = 0; nodeIndex < nodes.length; nodeIndex += 1) scrollback.appendChild(nodes[nodeIndex])
    }
    drawn = {
      taskId: task === undefined ? '' : task.taskId,
      events: task === undefined ? 0 : task.events.length,
      request: task !== undefined && task.request !== ''
    }
    scrollback.scrollTop = stick ? scrollback.scrollHeight : keep
  }

  /** Remove the empty state once a conversation exists. */
  function clearEmpty() {
    if (chatEmpty !== null && chatEmpty.parentNode !== null) chatEmpty.remove()
  }

  /** Append only the rows the model grew, then keep the scroll honest. */
  function appendNewRows() {
    if (scrollback === null) return
    var task = selectedTask()
    if (task === undefined) return
    var hasRequest = task.request !== ''
    if (drawn.taskId !== task.taskId) {
      // A different conversation: a full render is the correct answer.
      renderScrollback()
      return
    }
    if (drawn.events > task.events.length) {
      renderScrollback()
      return
    }
    var stick = atBottom()
    clearEmpty()
    if (hasRequest && !drawn.request) {
      scrollback.appendChild(userRow(task.request, conversationAgent(task)))
      drawn.request = true
    }
    var added = []
    for (var index = drawn.events; index < task.events.length; index += 1) {
      appendEvent(added, task.events[index], '')
    }
    for (var rowIndex = 0; rowIndex < added.length; rowIndex += 1) scrollback.appendChild(added[rowIndex])
    drawn.events = task.events.length
    scrollToEnd(stick)
  }

  /** A gateway or transport error, rendered as its own row, verbatim. */
  function appendError(code, message) {
    if (scrollback === null) return
    var stick = atBottom()
    clearEmpty()
    scrollback.appendChild(errorRow(message + (code ? ' [' + code + ']' : ''), state.workspace))
    scrollToEnd(stick)
  }

  /** A status note appended without a task (a reset, a reconnect). */
  function appendStatus(text) {
    if (scrollback === null) return
    var stick = atBottom()
    clearEmpty()
    scrollback.appendChild(statusRow(text, 'gateway', 'idle'))
    scrollToEnd(stick)
  }

  // ---------------------------------------------------------------- history

  /**
   * Render the conversation groups (SPEC §8.2).
   *
   * Newest first, grouped by the **agent** that ran each conversation — never by
   * the addressed workspace, because `auto` is a routing target and not an
   * agent: grouping on it collapsed every auto-routed conversation into one
   * bucket named after the router. Each conversation is labelled with its state
   * and the first line of its request, and every one is its own button: opening
   * one selects *that task* and loads the transcript of the workspace it was
   * addressed to.
   */
  function renderHistory() {
    if (historyList === null) return
    var groups = globalThis.KabChatModel.groupHistory(model)
    var active = selectedTask()
    var activeTaskId = active === undefined ? '' : active.taskId
    var nodes = []
    for (var index = 0; index < groups.length; index += 1) {
      var group = groups[index]
      var section = document.createElement('section')
      section.className = 'drawer-group'
      section.setAttribute('data-agent', group.agent)
      var head = document.createElement('div')
      head.className = 'drawer-agent'
      var name = document.createElement('span')
      // The heading names the agent, and the untouched `auto` router is never a
      // heading: a task it has not bound is filed under `unassigned`.
      name.textContent = group.label
      var count = document.createElement('span')
      count.className = 'count'
      count.textContent = String(group.tasks.length)
      head.appendChild(name)
      head.appendChild(count)
      section.appendChild(head)
      for (var taskIndex = 0; taskIndex < group.tasks.length; taskIndex += 1) {
        var task = group.tasks[taskIndex]
        var button = document.createElement('button')
        button.type = 'button'
        button.className = 'drawer-task'
        if (task.workspace === state.workspace && task.taskId === activeTaskId) button.classList.add('is-active')
        button.setAttribute('data-task-id', task.taskId)
        button.setAttribute('data-workspace', task.workspace)
        button.setAttribute('data-agent', group.agent)
        var badge = document.createElement('span')
        badge.className = 'task-state'
        badge.setAttribute('data-state', task.state)
        badge.title = task.state
        button.appendChild(badge)
        var label = document.createElement('span')
        label.className = 'label'
        label.textContent = task.firstLine === '' ? task.taskId : task.firstLine
        button.appendChild(label)
        section.appendChild(button)
      }
      nodes.push(section)
    }
    if (nodes.length === 0) {
      var empty = document.createElement('p')
      empty.className = 'drawer-empty'
      empty.textContent = 'No conversation yet. Each agent keeps its own here, newest first.'
      nodes.push(empty)
    }
    historyList.replaceChildren.apply(historyList, nodes)
  }

  /**
   * Open one conversation: select its workspace *and* its task, load its
   * transcript, close the drawer.
   *
   * Both halves are persisted before the transcript request goes out, so a
   * reload (or a stream event that arrives while the request is in flight)
   * keeps the conversation the reader picked instead of falling back to the
   * newest one.
   */
  function openConversation(workspace, taskId) {
    if (workspace === undefined || workspace === '') return
    state.workspace = workspace
    state.task = taskId === undefined ? '' : taskId
    // Opening a conversation is the opposite of ＋: it leaves the draft.
    state.draft = false
    if (workspaceSelect !== null) workspaceSelect.value = workspace
    applyWorkspace()
    saveState()
    loadTranscript(workspace)
    renderHistory()
    setDrawer(false)
  }

  /** Show or hide the sessions drawer (narrow panels only). */
  function setDrawer(open) {
    if (paneChat === null) return
    paneChat.setAttribute('data-drawer', open ? 'open' : 'closed')
    if (sessionToggle !== null) sessionToggle.setAttribute('aria-expanded', open ? 'true' : 'false')
  }

  function bindHistory() {
    if (sessionToggle !== null) {
      sessionToggle.addEventListener('click', function () {
        var open = paneChat !== null && paneChat.getAttribute('data-drawer') !== 'open'
        setDrawer(open)
        // Opening the drawer enumerates the project's conversations, which the
        // open workspace's transcript fetch cannot: other agents' work is not in
        // it, and the drawer is grouped by agent (SPEC §8.2).
        if (open) loadHistory()
      })
    }
    if (historyList !== null) {
      historyList.addEventListener('click', function (event) {
        var target = event.target
        if (!(target instanceof HTMLElement)) return
        var button = target.closest('button[data-workspace]')
        if (button === null) return
        openConversation(button.getAttribute('data-workspace'), button.getAttribute('data-task-id') || '')
      })
    }
    var newSession = document.getElementById('new-session')
    if (newSession !== null) {
      newSession.addEventListener('click', function () {
        // A new conversation for this workspace: blank the transcript and let
        // the gateway's next task mint its own identity. The other workspaces'
        // transcripts are untouched (SPEC §8.2), so the model is not thrown
        // away — only this workspace's selection is, and `draft` is what makes
        // the blank screen survive the model's "show the newest" fallback.
        startDraft()
      })
    }
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') setDrawer(false)
    })
  }

  /**
   * Begin a blank conversation in the current workspace (the ＋ button).
   *
   * The screen goes empty, the next message starts a fresh task, and nothing
   * else in the project moves. If this workspace is mid-turn the button says so
   * instead of starting a second conversation on an agent that is still busy —
   * that is the routing rule (§5.4), and silently clearing the screen would
   * only look like the turn had been abandoned.
   */
  function startDraft() {
    var open = globalThis.KabChatModel.newestTask(model, state.workspace)
    if (open !== undefined && open.state === 'running') {
      appendStatus('This workspace is still working; finish or cancel that turn before starting another.')
      return
    }
    state.task = ''
    state.draft = true
    drawn = { taskId: '', events: 0, request: false }
    saveState()
    renderScrollback()
    renderHistory()
    if (messageInput !== null) messageInput.focus()
    setDrawer(false)
  }

  // ---------------------------------------------------------------- transcript

  /**
   * Fetch one workspace's transcript from the gateway (SPEC §8.2).
   *
   * The transcript is the source of truth after a reconnect: a task that settled
   * while this page was away has events the stream never delivered, and merging
   * (rather than replacing) keeps what is on screen without duplicating it.
   */
  function loadTranscript(workspace) {
    if (transcript.inFlight) {
      // Remember which workspace the newest request wants; replaying an older
      // one would refetch a list the reader has already left.
      transcript.queued = workspace
      return
    }
    transcript.inFlight = true
    var url = '/_builder/api/messages?workspace=' + encodeURIComponent(workspace)
    fetch(url, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
      .then(function (response) {
        if (!response.ok) throw new Error('HTTP ' + response.status)
        return response.json()
      })
      .then(function (document_) {
        globalThis.KabChatModel.applyTranscript(model, workspace, document_)
        // A workspace with no selection opens on its newest conversation. A
        // task the manager no longer has (a cleared history) falls back the
        // same way, so the pane never stays on a conversation that is gone.
        // A draft is the exception: the reader asked for a blank screen, and
        // filling it in here is what made ＋ look broken after a reload.
        if (state.draft !== true && (state.task === '' || model.tasks[state.task] === undefined)) {
          state.task = globalThis.KabChatModel.newestTaskId(model, state.workspace) || ''
          saveState()
        }
        renderScrollback()
        renderHistory()
      })
      .catch(function (error) {
        appendStatus('History for ' + workspace + ' could not be loaded: ' + String(error && error.message ? error.message : error))
      })
      .then(function () {
        transcript.inFlight = false
        if (transcript.queued !== false) {
          var wanted = typeof transcript.queued === 'string' ? transcript.queued : state.workspace
          transcript.queued = false
          loadTranscript(wanted)
        }
      })
  }

  /**
   * Fetch the project's whole history, across every workspace (SPEC §8.2).
   *
   * The drawer groups conversations by agent, and the agents are not the
   * composition of one workspace: a conversation addressed to `auto` ran on
   * whichever agent the queue chose. Loading only the selected workspace left
   * the drawer without the rest of the project, so this fetch is unfiltered and
   * merges each task into the workspace it was addressed to. It never touches
   * the selection: which conversation is open is `loadTranscript`'s business.
   */
  function loadHistory() {
    if (historyFetch.inFlight) {
      historyFetch.queued = true
      return
    }
    historyFetch.inFlight = true
    // A page size, not an enumeration: the store's default page is 50 and the
    // drawer groups whatever it gets, so asking for more keeps a busy project's
    // older groups from silently disappearing off the end.
    fetch('/_builder/api/messages?limit=' + HISTORY_PAGE, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
      .then(function (response) {
        if (!response.ok) throw new Error('HTTP ' + response.status)
        return response.json()
      })
      .then(function (document_) {
        // An empty workspace argument: each entry names its own, and the
        // agent it carries is what the group heading reads.
        globalThis.KabChatModel.applyTranscript(model, '', document_)
        renderHistory()
      })
      .catch(function (error) {
        // The open conversation keeps working; only the drawer is stale, and it
        // says so rather than pretending the project has one conversation.
        if (historyList !== null) {
          var note = document.createElement('p')
          note.className = 'drawer-empty'
          note.textContent = 'The conversation list could not be loaded: '
            + String(error && error.message ? error.message : error)
          historyList.appendChild(note)
        }
      })
      .then(function () {
        historyFetch.inFlight = false
        if (historyFetch.queued) {
          historyFetch.queued = false
          loadHistory()
        }
      })
  }

  // ---------------------------------------------------------------- composer

  /** Grow the textarea with its content, up to the stylesheet's cap. */
  function autoGrow() {
    if (messageInput === null) return
    messageInput.style.setProperty('height', 'auto')
    messageInput.style.setProperty('height', messageInput.scrollHeight + 'px')
  }

  /** Post one message; a refusal is rendered verbatim, never invented over. */
  function send() {
    if (messageInput === null) return
    var text = messageInput.value
    if (text.trim() === '') return
    if (sendButton !== null) sendButton.disabled = true
    var workspace = state.workspace
    // Every send is a new conversation until the manager answers with its
    // task id, so the reader is put into a draft: otherwise the previous turn's
    // transcript would stay on screen under the message being sent. Clearing
    // `task` alone does not do it — an empty selection means "show the newest",
    // which is the conversation that was already there.
    state.task = ''
    state.draft = true
    state.pending.push({ workspace: workspace, text: text })
    saveState()
    renderScrollback()
    clearEmpty()
    scrollToEnd(true)
    messageInput.value = ''
    autoGrow()
    var payload = JSON.stringify({ workspace: state.workspace, text: text })
    fetch('/_builder/api/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
      credentials: 'same-origin'
    }).then(function (response) {
      return response.json().catch(function () {
        return { error: 'invalid_request', message: 'HTTP ' + response.status + ' with no JSON body' }
      }).then(function (body) {
        state.pending = state.pending.filter(function (entry) { return entry.text !== text })
        saveState()
        if (response.ok) {
          // The task's own events arrive on the stream; the accepted id is only
          // shown when the manager already settled the task, so a fast failure
          // is not hidden behind a "queued" that never was.
          if (typeof body.taskId === 'string') {
            globalThis.KabChatModel.applyEvent(model, 'accepted', {
              taskId: body.taskId,
              workspace: body.workspace || workspace,
              state: body.state,
              request: text,
              // The agent the queue bound the task to, when it already ran it:
              // the history groups on this, so dropping it would file the first
              // turn of an auto-routed conversation under `auto` until a later
              // frame happened to repeat it.
              ...(typeof body.agent === 'string' && body.agent !== '' ? { agent: body.agent } : {})
            })
            // The task the reader just started is the conversation they are in,
            // even when an earlier turn in the same workspace is still open.
            state.task = body.taskId
            state.draft = false
            saveState()
          }
          renderScrollback()
          renderHistory()
          return
        }
        renderScrollback()
        appendError(body.error || 'invalid_request', body.message || ('HTTP ' + response.status))
      })
    }).catch(function (error) {
      state.pending = state.pending.filter(function (entry) { return entry.text !== text })
      saveState()
      renderScrollback()
      appendError('harness_error', String(error && error.message ? error.message : error))
    }).then(function () {
      if (sendButton !== null) sendButton.disabled = false
      if (messageInput !== null) messageInput.focus()
    })
  }

  function bindComposer() {
    if (composer === null) return
    composer.addEventListener('submit', function (event) {
      event.preventDefault()
      send()
    })
    if (messageInput !== null) {
      messageInput.addEventListener('input', autoGrow)
      messageInput.addEventListener('keydown', function (event) {
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault()
          send()
        }
      })
    }
  }

  // ---------------------------------------------------------------- stream

  /**
   * Follow `/api/stream` with `Last-Event-ID` resume.
   *
   * `EventSource` sends the header itself when it reconnects, from the `id:` of
   * the last frame. That is exactly the cursor this model keeps, but the model's
   * cursor must also survive a page reload, so the id is stored in
   * `localStorage` and passed as a query parameter on the first connection (the
   * native header cannot be set by hand). The manager accepts both forms.
   *
   * A reconnect must not duplicate or drop an event: duplicates are dropped by
   * `applyEvent`'s cursor, and a gap triggers a transcript refetch rather than a
   * silent hole. A `reset` frame means the gateway does not know the cursor — a
   * restart, or a truncated log — so the same refetch happens, with the reader
   * told.
   */
  function connectStream() {
    if (typeof window.EventSource !== 'function') {
      appendStatus('This browser has no EventSource, so live updates are off; reload to see new output.')
      return
    }
    if (stream.source !== undefined) stream.source.close()
    var stored = globalThis.KabChatModel.lastEventId(model) || state.lastEventId
    var query = []
    if (stored !== '') query.push('lastEventId=' + encodeURIComponent(stored))
    if (state.workspace !== '') query.push('workspace=' + encodeURIComponent(state.workspace))
    var url = '/_builder/api/stream'
    if (query.length > 0) url += '?' + query.join('&')
    var source = new window.EventSource(url)
    stream.source = source

    source.addEventListener('open', function () {
      stream.retryMs = RECONNECT_MIN_MS
      stream.failures = 0
      if (panel !== null) panel.setAttribute('data-stream-alive', '1')
    })

    source.addEventListener('hello', function (event) {
      var payload
      try {
        payload = JSON.parse(event.data)
      } catch (error) {
        return
      }
      if (panel !== null && payload && typeof payload.streamId === 'string') {
        var previous = panel.getAttribute('data-stream')
        panel.setAttribute('data-stream', payload.streamId)
        if (previous !== null && previous !== payload.streamId) {
          // The pod restarted: the cursor belongs to another process. Refetch
          // instead of pretending the gap never happened (SPEC §5.4).
          appendStatus('The pod restarted; reloading the conversation from its saved state.')
          loadTranscript(state.workspace)
        }
      }
    })

    source.addEventListener('message', function (event) {
      applyFrame('message', event)
    })

    var names = ['task', 'user', 'assistant', 'tool', 'status', 'error', 'done']
    for (var index = 0; index < names.length; index += 1) {
      source.addEventListener(names[index], function (event) {
        applyFrame(event.type, event)
      })
    }

    source.addEventListener('reset', function (event) {
      var payload = {}
      try {
        payload = JSON.parse(event.data)
      } catch (error) {
        payload = {}
      }
      appendStatus('The event stream could not resume from '
        + String(payload.lastEventId || 'the last event id')
        + ' (' + String(payload.reason || 'reset') + '); reloading the conversation.')
      loadTranscript(state.workspace)
    })

    source.addEventListener('ping', function () {
      if (panel !== null) panel.setAttribute('data-stream-alive', '1')
    })

    source.onerror = function () {
      if (panel !== null) panel.setAttribute('data-stream-alive', '0')
      stream.failures += 1
      if (stream.failures === 1) appendStatus('The live stream dropped; reconnecting…')
      if (stream.timer !== undefined) window.clearTimeout(stream.timer)
      stream.retryMs = Math.min(RECONNECT_MAX_MS, stream.retryMs * 2)
      stream.timer = window.setTimeout(function () {
        if (stream.source !== undefined) stream.source.close()
        connectStream()
      }, stream.retryMs)
    }
  }

  /** Apply one SSE frame, then update only what changed. */
  function applyFrame(event, frame) {
    var payload
    try {
      payload = JSON.parse(frame.data)
    } catch (error) {
      appendStatus('The gateway sent a frame that is not JSON; it was not applied.')
      return
    }
    var id = typeof frame.lastEventId === 'string' ? frame.lastEventId : (typeof frame.id === 'string' ? frame.id : '')
    var result = globalThis.KabChatModel.applyEvent(model, event, payload)
    if (id !== '') {
      state.lastEventId = id
      saveState()
    }
    if (result.duplicate) return
    if (result.gap) {
      appendStatus('An event was missed; reloading the conversation from the gateway.')
      loadTranscript(state.workspace)
      return
    }
    if (result.taskId !== undefined) {
      var task = model.tasks[result.taskId]
      // Only the open conversation grows on screen. A task in another workspace,
      // or an older conversation in this one, changes the history list but must
      // not append its rows to the transcript the reader is reading.
      var open = selectedTask()
      if (task !== undefined && open !== undefined && task.taskId === open.taskId) appendNewRows()
      renderHistory()
      // "Turn complete." belongs to the conversation that just finished. On a
      // blank draft (＋) there is no conversation on screen, so a background
      // turn ending in the same workspace must not write a row into the void.
      var showing = open !== undefined && task !== undefined && task.taskId === open.taskId
      if (showing && task !== undefined && task.state === 'done' && task.workspace === state.workspace) {
        appendStatus('Turn complete.', conversationAgent(task), 'done')
      }
    }
  }

  // ---------------------------------------------------------------- status

  /**
   * The manager's status, inside the panel (SPEC §8.5).
   *
   * The Status tab used to be a link to `/_builder/status.html`, which replaced
   * the panel's document and lost the launcher with it. It is a pane now, drawn
   * from the same two documents the standalone page reads, so the tabs and the
   * split stay exactly where they were while a reader looks at the pool.
   *
   * The rules the standalone page keeps, kept here:
   *
   * 1. **It never upgrades a status on its own.** An agent the manager calls
   *    `starting` stays `starting`; nothing is inferred from a previous poll.
   * 2. **A failed poll keeps the last table** and says so in the summary,
   *    because the state that was true a moment ago is still the best
   *    information this pane has.
   */
  var STATUS_POLL_MS = 10000
  /** Human labels for the five statuses (SPEC §5.5), shared with the page. */
  var STATUS_LABELS = {
    starting: 'starting',
    idle: 'idle',
    working: 'working',
    unreachable: 'unreachable',
    stopped: 'stopped'
  }

  /** One cell with a label for the compact layout. */
  function statusCell(row, text, label, className) {
    var td = document.createElement('td')
    if (className !== undefined) td.className = className
    td.setAttribute('data-label', label)
    if (text !== undefined) td.textContent = text
    row.appendChild(td)
    return td
  }

  /** The status badge: a word and a dot, so colour is not the only signal. */
  function statusBadge(row, status) {
    var td = statusCell(row, undefined, 'Status', 'status-cell')
    var badge = document.createElement('span')
    var known = STATUS_LABELS[status] !== undefined
    badge.className = 'badge badge-' + (known ? status : 'unknown')
    badge.textContent = known ? STATUS_LABELS[status] : String(status)
    td.appendChild(badge)
    return td
  }

  /**
   * One row of the status table, from the status document.
   *
   * Named for the table it builds, never `statusRow`: that name belongs to the
   * chat's own status line (`statusRow(text, meta, kind)`), and the two
   * functions shadowing each other drew a `<tr>` inside the transcript.
   */
  function agentStatusRow(agent, app) {
    var row = document.createElement('tr')
    row.className = 'status-row status-row-' + String(agent.status)
    row.setAttribute('data-agent', agent.name)
    row.setAttribute('data-status', String(agent.status))
    statusCell(row, agent.name, 'Agent', 'agent-name')
    statusBadge(row, agent.status)
    var task = typeof agent.currentTask === 'string' && agent.currentTask !== '' ? agent.currentTask : '—'
    statusCell(row, task, 'Current task', task === '—' ? 'task-cell agent-none' : 'task-cell')
    var error = typeof agent.lastError === 'string' && agent.lastError !== '' ? agent.lastError : '—'
    statusCell(row, error, 'Last error', error === '—' ? 'error-cell agent-none' : 'error-cell')
    void app
    return row
  }

  /** Draw one `/_builder/api/status` document (plus the agents detail). */
  function renderStatus(document_) {
    if (statusPane === null) return
    var agents = Array.isArray(document_.agents) ? document_.agents : []
    if (agents.length === 0) {
      // No detail document yet: the pool is still the truth, and an agent with
      // no reported status is `starting`, which is what the counts say.
      var desired = document_.pool && Array.isArray(document_.pool.desired) ? document_.pool.desired : []
      agents = desired.map(function (name) { return { name: name, status: 'starting' } })
    }
    if (statusEmpty !== null && agents.length > 0) statusEmpty.hidden = true
    if (statusTable !== null && agents.length > 0) statusTable.hidden = false
    if (statusAgents !== null) {
      statusAgents.replaceChildren.apply(statusAgents, agents.map(function (agent) {
        return agentStatusRow(agent, document_.app)
      }))
    }
    var counts = document_.pool && document_.pool.statuses ? document_.pool.statuses : {}
    var parts = []
    for (var status in STATUS_LABELS) {
      if (!Object.prototype.hasOwnProperty.call(STATUS_LABELS, status)) continue
      var value = typeof counts[status] === 'number' ? counts[status] : 0
      parts.push(value + ' ' + STATUS_LABELS[status])
    }
    if (statusFoot !== null) {
      statusFoot.textContent = 'Manager ' + document_.version
        + ' · repositories ' + (document_.repositories ? document_.repositories.length : 0)
        + ' · queue ' + document_.queue.depth + '/' + document_.queue.limit
        + ' · ' + document_.pool.desired.length + '/' + document_.pool.maxAgents + ' agents'
        + ' · ' + parts.join(' · ')
        + ' · polled ' + new Date().toLocaleTimeString()
    }
    if (statusNote !== null) statusNote.textContent = 'polled every 10 s'
  }

  /** One poll of the status pane; the agents detail wins where it exists. */
  function pollStatus() {
    if (statusPane === null) return
    var statusRequest = fetch('/_builder/api/status', { headers: { accept: 'application/json' }, credentials: 'same-origin' })
      .then(function (response) {
        if (!response.ok) throw new Error('HTTP ' + response.status)
        return response.json()
      })
    var agentsRequest = fetch('/_builder/api/agents', { headers: { accept: 'application/json' }, credentials: 'same-origin' })
      .then(function (response) { return response.ok ? response.json() : undefined })
      .catch(function () { return undefined })
    Promise.all([statusRequest, agentsRequest]).then(function (documents) {
      var document_ = documents[0]
      var agents = documents[1]
      if (agents !== undefined && agents !== null && Array.isArray(agents.agents)) document_.agents = agents.agents
      renderStatus(document_)
    }).catch(function (error) {
      // Keep the last table: the reason goes above it, never in place of it.
      if (statusEmpty !== null) {
        statusEmpty.hidden = false
        statusEmpty.textContent = 'The status API is unreachable: '
          + String(error && error.message ? error.message : error)
      }
    })
  }

  function bindStatus() {
    if (statusPane === null) return
    pollStatus()
    window.setInterval(function () {
      if (state.pane === 'status') pollStatus()
    }, STATUS_POLL_MS)
  }

  // ---------------------------------------------------------------- editor

  /**
   * Open the editor, lazily (SPEC §8.1).
   *
   * The first open requests `/_code/` for the selected workspace and the manager
   * forwards it to that agent's own gateway, which starts code-server on demand.
   * So the folder the editor opens is a path *in the agent's pod*
   * (`/workspace/<clone>`), which is the only pod that has one. The manager
   * answers a page naming the reason when the editor cannot run; a pane that has
   * an explanation is never a blank frame.
   */
  function openEditor() {
    if (editorBody === null || editor.state === 'running' || editor.state === 'starting') return
    editor.state = 'starting'
    var folder = workspaceFolder(state.workspace)
    editor.folder = folder
    if (editor.iframe === undefined) {
      var frame = document.createElement('iframe')
      frame.id = 'editor-frame'
      frame.title = 'Editor'
      frame.className = 'frame'
      editor.iframe = frame
    }
    var src = '/_code/?folder=' + encodeURIComponent(folder)
    // A probe first: the manager answers JSON on a fetch and a page on a
    // navigation, and asking for JSON tells this pane whether to frame the
    // editor or to explain it.
    fetch(src, {
      credentials: 'same-origin',
      headers: { accept: 'application/json' }
    }).then(function (response) {
      return response.text().then(function (text) {
        return { ok: response.ok, status: response.status, text: text }
      })
    }).then(function (result) {
      if (result.ok) {
        editor.state = 'running'
        showEditorFrame(src)
        return
      }
      var refusal = explainEditor(result)
      // A 503 that says the editor is still starting is not a failure: frame it,
      // and the page inside reloads itself until code-server answers. A refusal
      // with a sentence attached is the manager explaining itself, and that is
      // what the pane shows.
      if (result.status === 503 && refusal === undefined) {
        editor.state = 'running'
        showEditorFrame(src)
        retryEditorWhenReady(src)
        return
      }
      var reason = refusal === undefined
        ? 'The manager answered HTTP ' + result.status + ' for the editor.'
        : refusal
      editor.state = 'failed'
      editor.reason = reason
      showEditorExplanation(reason)
    }).catch(function (error) {
      var reason = 'The editor could not be reached: ' + String(error && error.message ? error.message : error)
      editor.state = 'failed'
      editor.reason = reason
      showEditorExplanation(reason)
    })
  }

  /**
   * Turn one editor refusal into the sentence the pane shows.
   *
   * `undefined` means the manager did not explain itself, which is how a
   * "starting" 503 is told apart from a failure with a reason.
   */
  function explainEditor(result) {
    var message
    try {
      var body = JSON.parse(result.text)
      if (body !== null && typeof body === 'object' && typeof body.message === 'string') message = body.message
    } catch (error) {
      message = undefined
    }
    return message
  }

  /**
   * Probe again until the editor answers, then load it.
   *
   * code-server takes a few seconds to boot the first time, and the pane should
   * not make the reader click again to notice. The loop is bounded by the
   * manager's own readiness budget: after that the pane says what it saw.
   * @param {string} src - the editor URL to load once the probe passes.
   * @param {number} [attempt] - how many probes have run already.
   */
  function retryEditorWhenReady(src, attempt) {
    var tried = attempt === undefined ? 0 : attempt
    window.setTimeout(function () {
      // The reader moved on (another workspace, another pane): stop.
      if (editor.state !== 'running' || state.pane !== 'editor') return
      fetch(src, { credentials: 'same-origin', headers: { accept: 'application/json' } })
        .then(function (response) {
          if (response.ok) {
            showEditorFrame(src)
            return
          }
          if (tried >= 40) {
            var reason = 'code-server did not answer within 40 seconds. The manager keeps trying; reopen this pane to check again.'
            editor.state = 'failed'
            editor.reason = reason
            showEditorExplanation(reason)
            return
          }
          retryEditorWhenReady(src, tried + 1)
        })
        .catch(function () {
          if (tried >= 40) {
            editor.state = 'failed'
            showEditorExplanation('The editor could not be reached; the manager keeps trying.')
            return
          }
          retryEditorWhenReady(src, tried + 1)
        })
    }, 1000)
  }

  /** Show the editor iframe, replacing any explanation. */
  function showEditorFrame(src) {
    if (editorBody === null || editor.iframe === undefined) return
    if (editorEmpty !== null && editorEmpty.parentNode !== null) editorEmpty.remove()
    if (editor.iframe.parentNode === null) editorBody.appendChild(editor.iframe)
    if (editor.iframe.getAttribute('src') !== src) editor.iframe.setAttribute('src', src)
  }

  /** Show the explanation, never an empty frame. */
  function showEditorExplanation(reason) {
    if (editorBody === null) return
    if (editor.iframe !== undefined && editor.iframe.parentNode !== null) editor.iframe.remove()
    var note = document.createElement('div')
    note.id = 'editor-empty'
    note.className = 'pane-empty'
    var title = document.createElement('p')
    title.className = 'empty-title'
    title.textContent = 'The editor is not available.'
    note.appendChild(title)
    var body = document.createElement('p')
    body.className = 'is-verbatim'
    body.textContent = reason
    note.appendChild(body)
    var hint = document.createElement('p')
    hint.textContent = 'The chat and the status pane keep working. Fix the reason above, then open this pane again.'
    note.appendChild(hint)
    editorBody.replaceChildren(note)
  }

  /**
   * The folder code-server should open: the selected workspace's primary clone.
   *
   * The manager validates it is inside `/workspace`; this only composes it. The
   * repository index is server-rendered into the page so the path is the one the
   * manager actually syncs, not a guess from the workspace name.
   */
  function workspaceFolder(workspace) {
    var root = document.body.getAttribute('data-workspace-dir') || '/workspace'
    if (workspace === 'manager') return root
    var primary = primaryRepository()
    if (primary === '') return root
    return root + '/' + primary
  }

  /** The primary repository's clone directory, from the server-rendered index. */
  function primaryRepository() {
    var node = document.getElementById('primary-repository')
    var value = node === null ? '' : (node.getAttribute('data-path') || '')
    return value === '' ? '' : value
  }

  // ---------------------------------------------------------------- close

  /**
   * Tell the launcher to close the panel.
   *
   * The panel is usually framed by `chrome.js` on the application page, and the
   * split is that script's to undo. Opened on its own origin, the button falls
   * back to the app, which is the only sensible destination.
   */
  function closePanel() {
    if (window.parent !== window) {
      window.parent.postMessage({ type: 'kab:close' }, window.location.origin)
      return
    }
    window.location.assign('/')
  }

  // ---------------------------------------------------------------- boot

  loadState()
  if (state.lastEventId !== '') globalThis.KabChatModel.adoptLastEventId(model, state.lastEventId)
  applyWorkspace()
  setPane(state.pane)
  bindTabs()
  bindWorkspace()
  bindComposer()
  bindHistory()
  bindStatus()
  var closeButton = document.getElementById('close-panel')
  if (closeButton !== null) closeButton.addEventListener('click', closePanel)
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      var drawerOpen = paneChat !== null && paneChat.getAttribute('data-drawer') === 'open'
      if (!drawerOpen) closePanel()
    }
  })
  connectStream()
  renderHistory()
  loadTranscript(state.workspace)
  // The drawer is grouped by agent, so it needs every workspace's history, not
  // just the one that is open (SPEC §8.2).
  loadHistory()
  autoGrow()
})();
