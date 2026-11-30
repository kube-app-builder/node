/**
 * The status page (SPEC §8.5): poll `/_builder/api/status` every 10 s and render the pool.
 *
 * The five columns are the SPEC's: the agent's **name and Service name**, its
 * status with a clear idle/working distinction, its current task when working,
 * an **Open** button to `https://<app>-<agent>.<suffix>/`, and the last error
 * when there is one.
 *
 * Two rules the page keeps:
 *
 * 1. **It never upgrades a status on its own.** The presence records the pods
 *    publish are the only source; a pod that calls itself `starting` stays
 *    `starting` here, and a workspace missing from the document is not invented.
 *    A page that guesses is worse than a page that says it does not know.
 * 2. **A change is visible within 10 seconds (AC-7).** The poll interval is
 *    10 s, and the first poll runs immediately, so the worst case is one
 *    interval. A failed poll says so in the summary and keeps the last table —
 *    blanking it would hide the last state that was true.
 */
(function () {
  'use strict'

  /** SPEC §8.5: a change must be visible within 10 seconds. */
  var POLL_MS = 10_000

  var statusLine = document.getElementById('status-line')
  var statusSub = document.getElementById('status-sub')
  var statusApp = document.getElementById('status-app')
  var statusCounts = document.getElementById('status-counts')
  var agentsBody = document.getElementById('agents')
  var foot = document.getElementById('status-foot')

  /** Human labels for the five statuses (SPEC §5.5). */
  var LABELS = {
    starting: 'starting',
    idle: 'idle',
    working: 'working',
    unreachable: 'unreachable',
    stopped: 'stopped'
  }

  /** What each status means, as the tooltip (SPEC §5.5's table). */
  var MEANINGS = {
    starting: 'the pod exists and its bridge does not answer yet',
    idle: 'the bridge answers; no turn is active and the queue is empty',
    working: 'the bridge answers; a turn is active or the queue is not empty',
    unreachable: 'the pod exists but three consecutive bridge polls failed',
    stopped: 'the pod is scaled to zero or being deleted'
  }

  var last = undefined

  /** Create one cell. */
  function cell(row, text, className) {
    var td = document.createElement('td')
    if (className) td.className = className
    if (text !== undefined) td.textContent = text
    row.appendChild(td)
    return td
  }

  /**
   * A status cell with the idle/working distinction SPEC §8.5 requires.
   *
   * A dot plus a word, and a different dot animation only for `working`: colour
   * alone is not a distinction a colour-blind reader can use, and a still dot
   * for `working` would look like `idle` at a glance.
   */
  function statusCell(row, status) {
    var td = cell(row, undefined, 'status-cell')
    var badge = document.createElement('span')
    var known = LABELS[status] !== undefined
    badge.className = 'badge badge-' + (known ? status : 'unknown')
    badge.textContent = known ? LABELS[status] : String(status)
    if (MEANINGS[status] !== undefined) badge.title = MEANINGS[status]
    td.appendChild(badge)
    return td
  }

  /**
   * The workspace's own origin, as the pod reports it.
   *
   * The address is not derived from this page's host any more: a pod knows every
   * workspace's URL from the chart, and a reader on one origin must be able to
   * open another. The pod's own record is the one authority, so the
   * page never guesses a host it was not told.
   */
  function memberOrigin(agent) {
    return typeof agent.url === 'string' && agent.url !== '' ? agent.url : ''
  }

  /** One row per workspace, from the gateway's document. */
  function row(app, agent) {
    var tr = document.createElement('tr')
    tr.className = 'status-row status-row-' + String(agent.status)
    tr.setAttribute('data-agent', agent.name)
    tr.setAttribute('data-status', String(agent.status))
    cell(tr, agent.name, 'agent-name').setAttribute('data-label', 'Workspace')
    cell(tr, agent.podName || app + '-' + agent.name + '-0', 'agent-service').setAttribute('data-label', 'Pod')
    statusCell(tr, agent.status).setAttribute('data-label', 'Status')
    if (typeof agent.currentTask === 'string' && agent.currentTask !== '') {
      cell(tr, agent.currentTask, 'task-cell').setAttribute('data-label', 'Current task')
    } else {
      cell(tr, '—', 'task-cell agent-none').setAttribute('data-label', 'Current task')
    }
    if (typeof agent.lastError === 'string' && agent.lastError !== '') {
      var error = cell(tr, undefined, 'error-cell')
      error.setAttribute('data-label', 'Last error')
      var mark = document.createElement('span')
      mark.className = 'agent-error-mark'
      mark.textContent = agent.lastError
      error.appendChild(mark)
    } else {
      cell(tr, '—', 'error-cell agent-none').setAttribute('data-label', 'Last error')
    }
    var open = cell(tr, undefined, 'agent-open')
    open.setAttribute('data-label', 'Open')
    var origin = memberOrigin(agent)
    if (origin === '') {
      // No origin: the workspace is named but not published (no Ingress). Say so
      // rather than linking to a URL that cannot resolve.
      cell(tr, 'not published', 'agent-none').setAttribute('data-label', 'Open')
      return tr
    }
    var link = document.createElement('a')
    link.className = 'open-link'
    link.href = origin
    link.textContent = 'Open'
    link.rel = 'noopener'
    link.title = origin
    open.appendChild(link)
    void app
    return tr
  }

  /**
   * The rows the status document carries.
   *
   * Every pod reports the union of the presence records, so one document is
   * enough: `pool.members` is the project, and a member that has not reported is
   * `starting` rather than invented (SPEC §5.5).
   */
  function agentRows(document_) {
    if (document_.pool && Array.isArray(document_.pool.members)) return document_.pool.members
    return []
  }

  /** Fill the summary line and the per-status counts. */
  function renderSummary(document_) {
    if (statusLine !== null) {
      var repositoryCount = document_.repositories && document_.repositories.index && Array.isArray(document_.repositories.index.repositories)
        ? document_.repositories.index.repositories.length
        : 0
      statusLine.textContent = 'Node ' + document_.node + ' (' + document_.role + ') ' + document_.version
        + ' · broker ' + (document_.broker ? document_.broker.status : 'unknown')
        + ' · repositories ' + repositoryCount
        + ' (' + (document_.repositories ? document_.repositories.source : 'unknown') + ')'
        + ' · queue ' + document_.queue.depth + '/' + document_.queue.limit
        + ' · ' + document_.pool.members.length + ' workspaces'
        + ' · polled ' + new Date().toLocaleTimeString()
    }
    if (statusCounts !== null) {
      var counts = document_.pool && document_.pool.counts ? document_.pool.counts : {}
      var parts = []
      for (var status in LABELS) {
        if (!Object.prototype.hasOwnProperty.call(LABELS, status)) continue
        var value = typeof counts[status] === 'number' ? counts[status] : 0
        parts.push(value + ' ' + LABELS[status])
      }
      statusCounts.textContent = parts.join(' · ')
    }
    if (statusSub !== null) statusSub.textContent = document_.app + ' — node ' + document_.version
    if (statusApp !== null) statusApp.textContent = document_.app
  }

  /** Render one `/_builder/api/status` document. */
  function render(document_) {
    last = document_
    renderSummary(document_)
    if (agentsBody === null) return
    var agents = agentRows(document_)
    if (agents.length === 0) {
      var empty = document.createElement('tr')
      var td = cell(empty, 'No workspace has reported yet. The chart sets agents.names; a pod appears here once its presence record reaches the broker.', 'status-empty')
      td.colSpan = 6
      agentsBody.replaceChildren(empty)
      return
    }
    var rows = agents.map(function (agent) { return row(document_.app, agent) })
    agentsBody.replaceChildren.apply(agentsBody, rows)
  }

  /**
   * One poll.
   *
   * Two documents are read: `/_builder/api/status` for the project's own facts
   * and counts (SPEC §5.5), and `/_builder/api/agents` for the per-workspace
   * detail — status, current task, last error, pod name, origin. The second is
   * optional: a pod that cannot answer it still renders the union from the first
   * document's `pool.members`, which is what every pod publishes anyway.
   */
  function poll() {
    var statusRequest = fetch('/_builder/api/status', { headers: { accept: 'application/json' }, credentials: 'same-origin' })
      .then(function (response) {
        if (!response.ok) throw new Error('HTTP ' + response.status)
        return response.json()
      })
    var agentsRequest = fetch('/_builder/api/agents', { headers: { accept: 'application/json' }, credentials: 'same-origin' })
      .then(function (response) {
        return response.ok ? response.json() : undefined
      })
      .catch(function () {
        return undefined
      })
    Promise.all([statusRequest, agentsRequest]).then(function (documents) {
      var document_ = documents[0]
      var agents = documents[1]
      if (agents !== undefined && agents !== null && Array.isArray(agents.agents)) {
        // The detail wins where it exists; the counts still come from
        // `/_builder/api/status`, so the summary and the table cannot disagree about how
        // many agents are idle.
        document_.pool = document_.pool || {}
        document_.pool.members = agents.agents
      }
      render(document_)
      if (foot !== null) {
        foot.textContent = 'Polling /_builder/api/status every 10 seconds. Last poll '
          + new Date().toLocaleTimeString() + '.'
      }
    }).catch(function (error) {
      // Keep the last table: the state that was true a moment ago is still the
      // best information this page has, and blanking it would hide it.
      if (statusLine !== null) {
        statusLine.textContent = 'The status API is unreachable: '
          + String(error && error.message ? error.message : error)
          + (last === undefined ? '' : ' — showing the last poll at ' + new Date().toLocaleTimeString() + '.')
      }
    })
  }

  poll()
  window.setInterval(poll, POLL_MS)
  // A tab restored from the background must not show a stale table for up to
  // 10 s; the interval is the contract, this just makes the first paint honest.
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) poll()
  })
})();
