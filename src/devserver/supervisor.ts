/**
 * Preview devserver supervision (SPEC v2 §6.4).
 *
 * One supervisor owns exactly one child: the primary repository's preview
 * command (`agents.devserver.command`, `KAB_DEVSERVER_COMMAND`), run in the
 * primary clone with `PORT` and `HOST=127.0.0.1` in its environment. It probes
 * the loopback port until it answers, keeps a bounded log ring, restarts the
 * child with the shared backoff, and reports a crash loop instead of restarting
 * forever.
 *
 * Phase 1 rule: **nothing is started unless it is configured.** The entrypoint
 * only configures the devserver when the workspace holds a `mise.toml` (or the
 * phase-2 sync loop has a primary clone), so an empty `/workspace` on first boot
 * is a normal, healthy pod — and the gateway keeps answering `503` with the
 * command and the last error line for the preview pane.
 *
 * The crash-isolation and readiness logic is lifted from v1
 * `packages/supervisor/src/app.ts`; the registry, port allocation, and the
 * multi-app reconciliation are gone because v2 pods have one app.
 * @module @kab/agent/devserver/supervisor
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { access, stat } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { DEFAULT_BACKOFF, RestartTracker, type BackoffPolicy } from '../../packages/supervisor/src/backoff.ts'
import { LogRing } from '../../packages/supervisor/src/ring.ts'
import { pidOnPort, probeHttp, probePort } from '../../packages/supervisor/src/ports.ts'
import type { SinkLogger } from '../log.ts'

/** Lifecycle of the preview child. */
export type DevserverStatus =
  | 'unconfigured'
  | 'stopped'
  | 'starting'
  | 'ready'
  | 'failed'
  | 'crash_loop'

/** Everything the supervisor needs to run the preview. */
export interface DevserverConfig {
  /** Shell command, run with `sh -lc` in `cwd`. */
  command: string
  /** Loopback port the devserver must bind. */
  port: number
  /** Working directory: the primary repository's clone. */
  cwd: string
  /** Extra environment for the child. */
  env?: Record<string, string>
  /** Readiness/health path, default `/`. */
  healthPath?: string
  /** Deadline for the first successful probe, default 60s. */
  readyTimeoutMs?: number
}

/** A point-in-time view for the gateway and the tests. */
export interface DevserverSnapshot {
  status: DevserverStatus
  command: string
  port: number
  cwd: string
  /** True only while a child is alive and the port answered. */
  ready: boolean
  /** Process id while a child is alive. */
  pid?: number
  /** Milliseconds since the current run started. */
  uptimeMs: number
  /** Restarts since the supervisor was created. */
  restarts: number
  /** Last captured error line, or the lifecycle reason. */
  lastError?: string
  /** Exit code of the last run, when it exited. */
  exitCode?: number | null
  /** When the current status began. */
  since: string
}

/** Options for {@link DevserverSupervisor}. */
export interface DevserverSupervisorOptions {
  /** Omit to start nothing at all (phase 1 default on an empty workspace). */
  config?: DevserverConfig
  logger: SinkLogger
  backoff?: BackoffPolicy
  /** Delay between readiness probes. */
  probeIntervalMs?: number
  /** Period of the post-readiness health probe. */
  healthIntervalMs?: number
  /** Consecutive health failures that force a restart. */
  restartAfter?: number
  /** Environment inherited by the child (defaults to `process.env`). */
  baseEnv?: NodeJS.ProcessEnv
  /** Clock override for tests. */
  now?: () => number
}

/** Bound on the captured log tail returned to the gateway. */
const MAX_TAIL_LINES = 200

/** One supervision slot. */
interface Slot {
  config?: DevserverConfig
  status: DevserverStatus
  since: number
  restarts: number
  lastError?: string
  exitCode?: number | null
  child?: ChildProcess
  startedAt?: number
  stopRequested: boolean
  healthFailures: number
  timers: Set<NodeJS.Timeout>
  generation: number
  ring: LogRing
  tracker: RestartTracker
}

/**
 * Supervises the single preview devserver.
 *
 * `apply(config)` is the only mutator the entrypoint needs; it starts, stops, or
 * restarts the child exactly when the launch inputs changed. `start()` is an
 * alias for `apply(this.config)` when the config came from the constructor.
 */
export class DevserverSupervisor {
  private readonly options: DevserverSupervisorOptions
  private readonly log: SinkLogger
  private readonly probeIntervalMs: number
  private readonly healthIntervalMs: number
  private readonly restartAfter: number
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly now: () => number
  private readonly slot: Slot
  private shuttingDown = false
  private chain: Promise<void> = Promise.resolve()

  constructor(options: DevserverSupervisorOptions) {
    this.options = options
    this.log = options.logger
    this.probeIntervalMs = options.probeIntervalMs ?? 250
    this.healthIntervalMs = options.healthIntervalMs ?? 10_000
    this.restartAfter = options.restartAfter ?? 10
    this.baseEnv = options.baseEnv ?? process.env
    this.now = options.now ?? (() => Date.now())
    const config = options.config
    this.slot = {
      ...(config === undefined ? {} : { config }),
      status: config === undefined ? 'unconfigured' : 'stopped',
      since: this.now(),
      restarts: 0,
      stopRequested: false,
      healthFailures: 0,
      timers: new Set(),
      generation: 0,
      ring: new LogRing(),
      tracker: new RestartTracker(options.backoff ?? DEFAULT_BACKOFF, this.now),
    }
  }

  /** The configured command, even when the child never started. */
  get command(): string {
    return this.slot.config?.command ?? ''
  }

  /** The configured port, even when the child never started. */
  get port(): number {
    return this.slot.config?.port ?? 0
  }

  /** Point-in-time status for the gateway's `503` page and the status API. */
  snapshot(): DevserverSnapshot {
    const slot = this.slot
    const snapshot: DevserverSnapshot = {
      status: slot.status,
      command: slot.config?.command ?? '',
      port: slot.config?.port ?? 0,
      cwd: slot.config?.cwd ?? '',
      ready: slot.status === 'ready',
      uptimeMs: slot.startedAt === undefined ? 0 : Math.max(0, this.now() - slot.startedAt),
      restarts: slot.restarts,
      since: new Date(slot.since).toISOString(),
    }
    if (slot.child?.pid !== undefined) snapshot.pid = slot.child.pid
    if (slot.lastError !== undefined) snapshot.lastError = slot.lastError
    if (slot.exitCode !== undefined) snapshot.exitCode = slot.exitCode
    return snapshot
  }

  /** Captured stdout/stderr tail, newest last. */
  tail(lines = MAX_TAIL_LINES): string[] {
    return this.slot.ring.tailText(lines)
  }

  /** The last error line captured from the child, if any. */
  lastErrorLine(): string | undefined {
    return this.slot.ring.lastErrorLine() ?? this.slot.lastError
  }

  /**
   * Replace the launch configuration and converge.
   *
   * Passing `undefined` stops the child and leaves the supervisor unconfigured,
   * which is what an empty workspace does on first boot.
   * @param config - new configuration, or undefined.
   */
  apply(config: DevserverConfig | undefined): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.shuttingDown) return
      const changed = launchInputsChanged(this.slot.config, config)
      if (!changed) return
      if (this.slot.config !== undefined) await this.stopSlot('configuration changed')
      this.slot.config = config
      if (config === undefined) {
        this.setStatus('unconfigured', 'no preview command configured')
        return
      }
      this.slot.tracker.reset()
      this.setStatus('stopped', 'configured, not started')
      await this.startSlot()
    }
    const chained = this.chain.then(run, run)
    this.chain = chained.catch(() => {})
    return chained
  }

  /** Start the configured child; a no-op when unconfigured or already running. */
  async start(): Promise<void> {
    if (this.slot.config === undefined) {
      this.setStatus('unconfigured', 'no preview command configured')
      return
    }
    if (this.slot.child !== undefined || this.slot.status === 'ready' || this.slot.status === 'starting') return
    await this.startSlot()
  }

  /** Stop then start the child (the status page's restart action, from phase 2). */
  async restart(): Promise<void> {
    if (this.slot.config === undefined) return
    await this.stopSlot('restart requested')
    this.slot.tracker.reset()
    this.slot.restarts += 1
    await this.startSlot()
  }

  /** Stop the child and suppress restarts. */
  async stop(): Promise<void> {
    this.shuttingDown = true
    await this.chain.catch(() => {})
    await this.stopSlot('supervisor stopped')
  }

  private setStatus(to: DevserverStatus, reason: string): void {
    const slot = this.slot
    const from = slot.status
    if (from === to && reason === slot.lastError && to !== 'failed' && to !== 'crash_loop') return
    slot.status = to
    slot.since = this.now()
    if (to === 'failed' || to === 'crash_loop') slot.lastError = reason
    if (from === to) return
    const level = to === 'failed' || to === 'crash_loop' ? 'error' : 'info'
    this.log[level]({
      event: 'devserver.transition',
      message: `devserver: ${from} -> ${to} (${reason})`,
      detail: { from, to, reason, port: slot.config?.port },
    })
  }

  private clearTimers(): void {
    for (const timer of this.slot.timers) clearTimeout(timer)
    this.slot.timers.clear()
  }

  private later(delayMs: number, run: () => void): void {
    const timer = setTimeout(() => {
      this.slot.timers.delete(timer)
      run()
    }, delayMs)
    timer.unref?.()
    this.slot.timers.add(timer)
  }

  /** Validate the launch inputs; returns a reason when they cannot work. */
  private async validate(config: DevserverConfig): Promise<string | undefined> {
    if (config.command.trim() === '') return 'the preview command is empty'
    if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
      return `port ${String(config.port)} is not a valid TCP port`
    }
    try {
      const info = await stat(config.cwd)
      if (!info.isDirectory()) return `working directory ${config.cwd} is not a directory`
    } catch {
      return `working directory ${config.cwd} does not exist`
    }
    try {
      await access(config.cwd, fsConstants.R_OK | fsConstants.X_OK)
    } catch {
      return `working directory ${config.cwd} is not readable`
    }
    return undefined
  }

  private async startSlot(): Promise<void> {
    const slot = this.slot
    const config = slot.config
    if (config === undefined || this.shuttingDown) return
    slot.stopRequested = false
    slot.generation += 1
    const generation = slot.generation

    const invalid = await this.validate(config)
    if (invalid !== undefined) {
      this.setStatus('failed', invalid)
      this.log.error({ event: 'devserver.invalid', message: `devserver not started: ${invalid}` })
      return
    }

    const probe = await probePort(config.port)
    if (!probe.free) {
      const pid = await pidOnPort(config.port)
      const reason = pid === undefined
        ? `port ${config.port} is already in use`
        : `port ${config.port} is already in use by pid ${pid}`
      this.setStatus('failed', reason)
      return
    }

    this.setStatus('starting', 'spawning the preview devserver')
    const env = this.childEnv(config)
    let child: ChildProcess
    try {
      child = spawn('/bin/sh', ['-lc', config.command], {
        cwd: config.cwd,
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      this.setStatus('failed', `spawn failed: ${(error as Error).message}`)
      return
    }
    slot.child = child
    slot.startedAt = this.now()
    slot.exitCode = undefined
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => { slot.ring.push('out', chunk) })
    child.stderr?.on('data', (chunk: string) => { slot.ring.push('err', chunk) })

    child.once('error', (error: Error) => {
      if (slot.generation !== generation) return
      slot.ring.push('err', `spawn error: ${error.message}`)
      this.setStatus('failed', `spawn error: ${error.message}`)
    })

    child.once('exit', (code, signal) => {
      slot.ring.flush()
      if (slot.generation !== generation) return
      this.onExit(code, signal)
    })

    await this.waitReady(generation)
  }

  private childEnv(config: DevserverConfig): NodeJS.ProcessEnv {
    return {
      ...this.baseEnv,
      // The chart owns the port and the address (SPEC §6.4).
      PORT: String(config.port),
      HOST: '127.0.0.1',
      ...config.env,
    }
  }

  private async waitReady(generation: number): Promise<void> {
    const slot = this.slot
    const config = slot.config
    if (config === undefined) return
    const timeoutMs = config.readyTimeoutMs ?? 60_000
    const healthPath = config.healthPath ?? '/'
    const deadline = this.now() + timeoutMs
    while (this.now() < deadline) {
      if (slot.generation !== generation || slot.child === undefined || slot.stopRequested) return
      if (slot.child.exitCode !== null || slot.child.signalCode !== null) return
      const ok = await probeHttp(config.port, healthPath, 1500)
      if (ok) {
        if (slot.generation !== generation) return
        slot.healthFailures = 0
        this.setStatus('ready', `listening on 127.0.0.1:${config.port}`)
        this.startHealthLoop(generation)
        return
      }
      await sleep(this.probeIntervalMs)
    }
    if (slot.generation !== generation) return
    const error = slot.ring.lastErrorLine()
    this.setStatus('failed', `ready timeout after ${timeoutMs}ms${error === undefined ? '' : `: ${error}`}`)
    await this.terminate()
  }

  private startHealthLoop(generation: number): void {
    const tick = async (): Promise<void> => {
      const slot = this.slot
      if (slot.generation !== generation || slot.stopRequested || this.shuttingDown) return
      if (slot.status !== 'ready') return
      const ok = await probeHttp(slot.config?.port ?? 0, slot.config?.healthPath ?? '/', 2000)
      if (slot.generation !== generation) return
      if (ok) {
        slot.healthFailures = 0
      } else {
        slot.healthFailures += 1
        if (slot.healthFailures >= this.restartAfter) {
          this.setStatus('failed', `${slot.healthFailures} consecutive health probe failures; restarting`)
          await this.terminate()
          // terminate() clears the child; the exit handler schedules the restart.
          return
        }
      }
      this.later(this.healthIntervalMs, () => { void tick() })
    }
    this.later(this.healthIntervalMs, () => { void tick() })
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    const slot = this.slot
    slot.child = undefined
    slot.exitCode = code
    slot.startedAt = undefined
    this.clearTimers()
    if (slot.stopRequested || this.shuttingDown) {
      this.setStatus('stopped', 'stopped by the supervisor')
      return
    }
    const error = slot.ring.lastErrorLine()
    const summary = `exited with code ${code === null ? `signal ${String(signal)}` : String(code)}`
    const detail = error === undefined ? summary : `${summary}: ${error}`
    const decision = slot.tracker.decide()
    if (decision.action === 'crash_loop') {
      this.setStatus('crash_loop', `crash loop: ${decision.restarts} restarts inside the window; ${detail}`)
      return
    }
    this.setStatus('failed', detail)
    this.log.warn({
      event: 'devserver.restart',
      message: `devserver: restarting in ${decision.delayMs}ms (attempt ${decision.attempt})`,
      detail: { delayMs: decision.delayMs, attempt: decision.attempt },
    })
    slot.tracker.record()
    slot.restarts += 1
    this.later(decision.delayMs, () => {
      if (slot.stopRequested || this.shuttingDown) return
      void this.startSlot()
    })
  }

  private async terminate(): Promise<void> {
    const child = this.slot.child
    if (child === undefined || child.pid === undefined) return
    const exited = new Promise<void>((resolve) => {
      child.once('exit', () => { resolve() })
    })
    try {
      // Negative pid targets the whole process group, so `mise run dev` children
      // die with the shell we spawned.
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      try { child.kill('SIGTERM') } catch { /* already gone */ }
    }
    const timer = setTimeout(() => {
      try { process.kill(-child.pid!, 'SIGKILL') } catch { /* already gone */ }
    }, 5000)
    timer.unref?.()
    await Promise.race([exited, sleep(7000)])
    clearTimeout(timer)
  }

  private async stopSlot(reason: string): Promise<void> {
    this.slot.stopRequested = true
    this.slot.generation += 1
    this.clearTimers()
    await this.terminate()
    this.slot.child = undefined
    this.slot.tracker.reset()
    const status = this.slot.config === undefined ? 'unconfigured' : 'stopped'
    this.setStatus(status, reason)
  }
}

/**
 * Whether two configurations need a different process.
 * @param previous - current configuration, if any.
 * @param next - candidate configuration, if any.
 * @returns true when the child must be restarted.
 */
export function launchInputsChanged(
  previous: DevserverConfig | undefined,
  next: DevserverConfig | undefined,
): boolean {
  if (previous === undefined && next === undefined) return false
  if (previous === undefined || next === undefined) return true
  if (previous.command !== next.command) return true
  if (previous.port !== next.port) return true
  if (previous.cwd !== next.cwd) return true
  if ((previous.healthPath ?? '/') !== (next.healthPath ?? '/')) return true
  if ((previous.readyTimeoutMs ?? 60_000) !== (next.readyTimeoutMs ?? 60_000)) return true
  const previousEnv = previous.env ?? {}
  const nextEnv = next.env ?? {}
  const keys = new Set([...Object.keys(previousEnv), ...Object.keys(nextEnv)])
  for (const key of keys) {
    if (previousEnv[key] !== nextEnv[key]) return true
  }
  return false
}

/** What the workspace says about the preview, before anything is started. */
export interface DevserverPlan {
  /** The configuration to run, or undefined when the workspace has none. */
  config?: DevserverConfig
  /** Why there is no preview, for the startup log and the `503` page. */
  reason: string
}

/**
 * Decide whether the workspace has a preview at all (SPEC §6.3, phase 1).
 *
 * The chart always sets a command (`mise run dev` by default), so the command
 * alone cannot be the signal: a fresh pod with `agents.persistence.enabled:
 * false` and an empty `/workspace` would try to run `mise run dev` in a
 * directory with no `mise.toml` and crash-loop on every boot. The honest gate is
 * the toolchain marker the entrypoint also acts on: a workspace with a
 * `mise.toml` or a `.tool-versions` file has something to run, and one without
 * them is a normal first boot with no preview yet.
 *
 * The check is injected so the tests can prove the decision without a disk.
 * @param options - command, port, primary checkout, and an existence probe.
 * @returns the configuration to run, or a reason there is none.
 */
export async function planDevserver(options: {
  /** `KAB_DEVSERVER_COMMAND`. */
  command: string
  /** `KAB_DEVSERVER_PORT`. */
  port: number
  /** Working directory for the command (the primary clone, or the workspace). */
  cwd: string
  /** Extra environment (none by default). */
  env?: Record<string, string>
  /** Existence probe, usually `fs.access`. */
  exists: (path: string) => Promise<boolean>
}): Promise<DevserverPlan> {
  const hasMise = await options.exists(`${options.cwd}/mise.toml`)
  const hasToolVersions = await options.exists(`${options.cwd}/.tool-versions`)
  if (!hasMise && !hasToolVersions) {
    return {
      reason: `no mise.toml or .tool-versions in ${options.cwd}; the preview is configured but the workspace has no toolchain yet`,
    }
  }
  return {
    config: {
      command: options.command,
      port: options.port,
      cwd: options.cwd,
      ...(options.env === undefined ? {} : { env: options.env }),
    },
    reason: hasMise ? `mise.toml found in ${options.cwd}` : `.tool-versions found in ${options.cwd}`,
  }
}

/**
 * `fs.access`-based existence probe for {@link planDevserver}.
 * @param path - absolute path to test.
 * @returns true when the path exists.
 */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.F_OK)
    return true
  } catch {
    return false
  }
}
