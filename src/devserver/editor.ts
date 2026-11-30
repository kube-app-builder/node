/**
 * code-server supervision (SPEC v2 §3.3, §8.1).
 *
 * The Editor tab used to ask the manager for `/_code/`, and the manager image
 * carries no code-server (§14.3) — so the pane could only ever explain
 * `code-server: not found`. The editor belongs in the pod that has the
 * toolchain and the clones: this supervisor starts code-server inside the agent
 * pod, on loopback, and the manager forwards `/_code/` to this gateway. The
 * folder the editor opens is then a path in *this* pod (`/workspace/<clone>`),
 * which is the only pod where that path means anything.
 *
 * The rules it keeps, all from v1's editor supervisor and SPEC §8.1:
 *
 * - **Lazy.** Nothing is spawned until the first `/_code/` request, so a project
 *   whose editor is never opened pays for no VS Code.
 * - **Loopback only.** `--bind-addr 127.0.0.1:<port>`, `--auth none` (the
 *   gateway is the outer gate), and `--disable-proxy` so its port-forwarding
 *   routes cannot expose the devserver or the harness to a browser.
 * - **Explained, never blank.** Every failure records one sentence — the last
 *   stderr line when there is one — which is what the pane renders verbatim.
 * - **Readiness is `GET /healthz`**, the same probe code-server's own image uses,
 *   not "the port is bound": a bound port that has not finished booting answers
 *   `5xx`, and framing that is a white page.
 * @module @kab/agent/devserver/editor
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { probeHttp } from '../../packages/supervisor/src/ports.ts'
import type { SinkLogger } from '../log.ts'

/** Lifecycle of the editor child. */
export type EditorStatus = 'stopped' | 'starting' | 'running' | 'failed' | 'disabled'

/** A point-in-time view for the gateway's `503` page and the manager's status. */
export interface EditorState {
  status: EditorStatus
  port: number
  /** The folder the running instance was started with, when known. */
  folder?: string
  /** Why the editor is not available, verbatim, when it is not. */
  reason?: string
}

/** What the supervisor needs. */
export interface EditorSupervisorOptions {
  /** code-server command line (`KAB_EDITOR_COMMAND`), run through `/bin/sh -lc`. */
  command: string
  /** Loopback port (`KAB_EDITOR_PORT`). */
  port: number
  /** Durable data root (`/data`), for `--user-data-dir` and `--extensions-dir`. */
  dataDir: string
  /** Checkout root (`/workspace`); a requested folder must be inside it. */
  workspaceDir: string
  logger: SinkLogger
  /** Spawn seam, for a test that must not run a real code-server. */
  spawn?: typeof spawn
  /** Probe seam; resolves true when the child answers `/healthz`. */
  probe?: (port: number) => Promise<boolean>
  /** Readiness budget for one start. */
  readyTimeoutMs?: number
  /** Environment for the child; defaults to the process environment. */
  env?: NodeJS.ProcessEnv
}

/** The fixed flags that keep code-server loopback-only and dialog-free. */
export function editorArgs(options: {
  port: number
  userDataDir: string
  extensionsDir: string
  folder?: string
}): string[] {
  const args = [
    '--bind-addr', `127.0.0.1:${options.port}`,
    // The gateway (and the manager in front of it) is the outer gate: the child
    // binds loopback and is only reachable through `/_code/`.
    '--auth', 'none',
    // Its port-forwarding routes would expose every other loopback listener
    // (the preview devserver, the harness) to a browser, so they stay off.
    '--disable-proxy',
    '--disable-telemetry',
    '--disable-update-check',
    '--disable-workspace-trust',
    '--disable-getting-started-override',
    '--user-data-dir', options.userDataDir,
    '--extensions-dir', options.extensionsDir,
  ]
  if (options.folder !== undefined) args.push(options.folder)
  return args
}

/** Quote one argument for `/bin/sh -lc`. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * The readiness probe: code-server's own `/healthz`.
 *
 * `probeHttp` treats any status under 500 as an answer; code-server answers
 * `200` there, and an engine that answers `404` is a different program on the
 * port, which is a failure worth reporting rather than framing.
 * @param port - loopback port.
 * @returns true when code-server is ready.
 */
export async function probeEditor(port: number, timeoutMs = 1500): Promise<boolean> {
  return await probeHttp(port, '/healthz', timeoutMs)
}

/**
 * Owns exactly one code-server process, started by the first `/_code/` request.
 *
 * `ensure(folder)` never throws: every failure returns a state with a `reason`,
 * so the gateway can always answer the pane with a sentence instead of a blank
 * frame (SPEC §8.1).
 */
export class EditorSupervisor {
  private readonly options: EditorSupervisorOptions
  private readonly log: SinkLogger
  private readonly readyTimeoutMs: number
  private readonly inspect: (port: number) => Promise<boolean>
  private current: EditorState
  private child: ChildProcess | undefined
  private starting: Promise<EditorState> | undefined
  private stderr: string[] = []

  constructor(options: EditorSupervisorOptions) {
    this.options = options
    this.log = options.logger
    this.readyTimeoutMs = options.readyTimeoutMs ?? 30_000
    this.inspect = options.probe ?? probeEditor
    this.current = { status: 'stopped', port: options.port }
  }

  /** The current state, without starting anything. */
  get state(): EditorState {
    return this.current
  }

  /**
   * Refuse to run, with a reason the pane renders verbatim.
   * @param reason - why the editor is unavailable in this deployment.
   */
  disable(reason: string): void {
    this.current = { status: 'disabled', port: this.options.port, reason }
  }

  /**
   * Ensure the editor is running, starting it if this is the first request.
   *
   * A `folder` outside the checkout root is refused rather than passed on: the
   * pane sends a path, and a path from a browser is not a path this pod trusts.
   * @param folder - workspace folder the pane wants opened.
   * @returns the state after the attempt; never throws.
   */
  async ensure(folder?: string): Promise<EditorState> {
    if (this.current.status === 'disabled') return this.current
    const checked = this.checkFolder(folder)
    if (checked.error !== undefined) {
      return this.fail(checked.error)
    }
    if (this.current.status === 'running') {
      if (checked.folder !== undefined && checked.folder !== this.current.folder) {
        // code-server picks the folder from `?folder=` on the running instance;
        // the mount forwards the query, so nothing is respawned here.
        this.current = { ...this.current, folder: checked.folder }
      }
      return this.current
    }
    // A process that is already gone is not "starting": the next open retries.
    if (this.current.status === 'failed') return this.current
    if (this.starting !== undefined) return await this.starting
    this.current = {
      status: 'starting',
      port: this.options.port,
      ...(checked.folder === undefined ? {} : { folder: checked.folder }),
    }
    this.starting = this.start(checked.folder).finally(() => { this.starting = undefined })
    return await this.starting
  }

  /** Stop the child, if any. Called by the gateway's shutdown path. */
  async stop(): Promise<void> {
    const child = this.child
    this.child = undefined
    if (child !== undefined && child.exitCode === null && !child.killed) {
      child.kill('SIGTERM')
      await sleep(250)
      if (child.exitCode === null) child.kill('SIGKILL')
    }
    if (this.current.status !== 'disabled') this.current = { status: 'stopped', port: this.options.port }
  }

  /** Resolve and validate a requested folder. */
  private checkFolder(folder: string | undefined): { folder?: string; error?: string } {
    if (folder === undefined || folder === '') return {}
    const root = resolve(this.options.workspaceDir)
    // An absolute folder is taken as written — the pane sends
    // `/<workspaceDir>/<clone>` — and a relative one is resolved against the
    // root. Re-rooting an absolute path (`/workspace/notes` becoming
    // `/workspace/workspace/notes`) would open a folder that does not exist and
    // show an empty editor, which is the one outcome SPEC §8.1 forbids.
    const full = folder.startsWith('/') ? resolve(folder) : resolve(root, folder)
    if (full !== root && !full.startsWith(`${root}${sep}`)) {
      return { error: `The folder ${folder} is outside ${root}; the editor only opens a clone under the checkout root.` }
    }
    return { folder: full }
  }

  /** Spawn and wait for readiness, recording a reason on every failure. */
  private async start(folder: string | undefined): Promise<EditorState> {
    const { command, port, dataDir } = this.options
    await mkdir(join(dataDir, 'editor', 'user-data'), { recursive: true }).catch(() => {})
    await mkdir(join(dataDir, 'editor', 'extensions'), { recursive: true }).catch(() => {})
    const args = editorArgs({
      port,
      userDataDir: join(dataDir, 'editor', 'user-data'),
      extensionsDir: join(dataDir, 'editor', 'extensions'),
      ...(folder === undefined ? {} : { folder }),
    })
    const spawnFn = this.options.spawn ?? spawn
    this.stderr = []
    let child: ChildProcess
    try {
      child = spawnFn('/bin/sh', ['-lc', `${command} ${args.map(shellQuote).join(' ')}`], {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...(this.options.env ?? process.env) },
      })
    } catch (error) {
      return this.fail(`code-server could not be started: ${(error as Error).message}`)
    }
    this.child = child
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) {
        const trimmed = line.trim()
        if (trimmed === '') continue
        this.stderr.push(trimmed)
        if (this.stderr.length > 20) this.stderr.shift()
      }
    })
    child.on('error', (error: Error) => {
      this.log.warn({
        event: 'editor.spawn_failed',
        message: `editor: code-server could not be spawned: ${error.message}`,
        error,
      })
    })
    child.on('exit', (code, signal) => {
      if (this.child === child) this.child = undefined
      if (this.current.status === 'running' || this.current.status === 'starting') {
        this.log.warn({
          event: 'editor.exited',
          message: `editor: code-server exited (code ${String(code)})`
            + (this.stderr.length === 0 ? '' : `. Last error: ${this.stderr[this.stderr.length - 1] as string}`),
          detail: { code, signal },
        })
        this.fail(
          `code-server exited before it was ready (code ${String(code)})`
          + (this.stderr.length === 0 ? '.' : `. Last error: ${this.stderr[this.stderr.length - 1] as string}`),
        )
      }
    })

    const deadline = Date.now() + this.readyTimeoutMs
    while (Date.now() < deadline) {
      if (child.exitCode !== null || this.child === undefined) {
        // The exit handler already recorded the reason; this is the race where
        // it fired between probes.
        if (this.current.status === 'failed') return this.current
        return this.fail('code-server exited before it was ready.')
      }
      if (await this.inspect(port)) {
        this.current = { status: 'running', port, ...(folder === undefined ? {} : { folder }) }
        this.log.info({
          event: 'editor.ready',
          message: `editor: code-server is running on 127.0.0.1:${port}`
            + (folder === undefined ? '' : ` in ${folder}`),
          detail: { port, folder },
        })
        return this.current
      }
      await sleep(250)
    }
    return this.fail(`code-server did not answer /healthz within ${Math.round(this.readyTimeoutMs / 1000)} seconds.`)
  }

  /** Record a failure with the one sentence the pane shows. */
  private fail(reason: string): EditorState {
    this.current = { status: 'failed', port: this.options.port, reason }
    this.log.warn({ event: 'editor.failed', message: `editor: ${reason}` })
    return this.current
  }
}
