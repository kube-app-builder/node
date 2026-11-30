/**
 * The preview `503` page (SPEC v2 §6.4).
 *
 * "When it is not ready, the gateway MUST answer `503` with a page naming the
 * command and the last error line, never a blank iframe." The page is rendered
 * from the supervisor's snapshot every time, so it always names the command the
 * chart configured and the most recent captured error — or, when nothing has
 * failed yet, the lifecycle status and the log tail.
 * @module @kab/agent/gateway/page
 */

import { escapeHtml } from '../http-util.ts'
import type { DevserverSnapshot } from '../devserver/supervisor.ts'

/** Everything the page shows. */
export interface PreviewUnavailable {
  snapshot: DevserverSnapshot
  /** Last captured error line, when one exists. */
  lastError?: string
  /** Recent log tail, newest last. */
  tail: readonly string[]
}

/**
 * Render the `503` page.
 * @param details - snapshot and captured output.
 * @returns a complete HTML document.
 */
export function renderUnavailable(details: PreviewUnavailable): string {
  const { snapshot } = details
  const command = snapshot.command === '' ? '(no command configured)' : snapshot.command
  const lastError = details.lastError ?? ''
  const statusLine = describe(snapshot)
  const tail = details.tail.slice(-15)
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Preview not ready — ${escapeHtml(snapshot.cwd || '/workspace')}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; font: 15px/1.5 ui-sans-serif, system-ui, sans-serif; background: #101418; color: #e6e9ee; }
  main { max-width: 62rem; margin: 0 auto; padding: 3rem 1.5rem; }
  h1 { font-size: 1.35rem; margin: 0 0 .25rem; }
  .lede { color: #9aa4b2; margin: 0 0 2rem; }
  section { margin: 0 0 1.5rem; }
  h2 { font-size: .8rem; letter-spacing: .08em; text-transform: uppercase; color: #8b95a3; margin: 0 0 .5rem; }
  pre, code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  code, pre { background: #1a2027; border: 1px solid #2a323c; border-radius: 6px; }
  code { padding: .1rem .35rem; }
  pre { margin: 0; padding: .9rem 1rem; overflow-x: auto; white-space: pre-wrap; word-break: break-word; }
  .status { display: inline-block; padding: .05rem .45rem; border-radius: 999px; background: #2a323c; color: #cbd5e1; font-size: .8rem; }
  .foot { color: #7c8694; font-size: .85rem; margin-top: 2.5rem; }
</style>
</head>
<body>
<main>
  <h1>Preview not ready</h1>
  <p class="lede">The preview devserver is not answering yet. This page replaces the blank frame until it does; it refreshes itself every 5 seconds.</p>
  <section>
    <h2>Status</h2>
    <p><span class="status">${escapeHtml(snapshot.status)}</span> ${escapeHtml(statusLine)}</p>
  </section>
  <section>
    <h2>Command</h2>
    <pre id="command">${escapeHtml(command)}</pre>
  </section>
  <section>
    <h2>Last error</h2>
    <pre id="last-error">${lastError === '' ? 'No error captured yet.' : escapeHtml(lastError)}</pre>
  </section>
  <section>
    <h2>Recent output</h2>
    <pre id="tail">${tail.length === 0 ? 'Nothing captured yet.' : escapeHtml(tail.join('\n'))}</pre>
  </section>
  <p class="foot">Working directory: <code>${escapeHtml(snapshot.cwd || '/workspace')}</code> · port <code>${String(snapshot.port)}</code> · ${escapeHtml(snapshot.since)}</p>
</main>
<meta http-equiv="refresh" content="5">
</body>
</html>
`
}

/** One sentence describing the supervisor's state. */
function describe(snapshot: DevserverSnapshot): string {
  switch (snapshot.status) {
    case 'unconfigured':
      return 'No preview is configured for this workspace yet (no mise.toml and no primary repository).'
    case 'stopped':
      return 'The preview is configured but the supervisor has not started it.'
    case 'starting':
      return 'The command is starting; the port has not answered yet.'
    case 'failed':
      return `The last run failed${snapshot.exitCode === undefined ? '' : ` (exit ${String(snapshot.exitCode)})`}; it will be retried with backoff.`
    case 'crash_loop':
      return 'The command is crash-looping; restarts are paused until the window passes.'
    case 'ready':
      return 'The devserver is ready; this page should not be shown.'
  }
}
