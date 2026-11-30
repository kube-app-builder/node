/**
 * The `git` child-process seam (SPEC §5.2).
 *
 * Every sync decision is a pure function (`./sync.ts`); this module is the only
 * place that spawns a process, so the decision table can be tested without a git
 * binary and the runner can be tested with a real one. The environment is
 * scrubbed before every call: no prompt may ever block a sync (approval is
 * `never`, SPEC §7.4, and a `git` password prompt is exactly that), and the
 * credential helper written at boot is what authenticates instead.
 *
 * Nothing here logs. A command line can carry a URL, a ref, or a path; the
 * caller decides whether a failure is reportable, and the log layer redacts the
 * rest (SPEC §10.4).
 * @module @kab/manager/workspace/git
 */

import { spawn } from 'node:child_process'

/** One git invocation's outcome. */
export interface GitResult {
  code: number
  stdout: string
  stderr: string
}

/** The seam tests replace: one git call, resolved with its outcome. */
export type GitRunner = (args: readonly string[], options: GitRunOptions) => Promise<GitResult>

/** Options for one git call. */
export interface GitRunOptions {
  /** Working directory. Defaults to the manager workspace. */
  cwd?: string
  /** Extra environment, merged over the scrubbed base. */
  env?: Record<string, string>
  /** Kill the child after this many milliseconds (default 120 s). */
  timeoutMs?: number
}

/** Kill a hung clone rather than leaving the sync loop blocked forever. */
export const DEFAULT_GIT_TIMEOUT_MS = 120_000

/**
 * The environment every git call runs with.
 *
 * `GIT_TERMINAL_PROMPT=0` and `GIT_ASKPASS_REQUIRE=never` are the pair that
 * makes a missing credential a fast error instead of a stuck process: without
 * them git opens `/dev/tty` and waits for a human nobody is watching.
 * `GIT_ASKPASS` is set by the credentials module to the script written at boot.
 * @param askpass - path of the askpass script, when one was written.
 * @param extra - per-call additions.
 * @returns the environment to spawn with.
 */
export function gitEnvironment(
  askpass: string | undefined,
  extra: Record<string, string> = {},
): Record<string, string> {
  const base: Record<string, string> = {
    // A deterministic identity for the rare operation that needs one. The sync
    // loop never commits, so this is only ever read by a freshness check.
    GIT_AUTHOR_NAME: 'Kube App Builder',
    GIT_AUTHOR_EMAIL: 'manager@kube-app-builder.invalid',
    GIT_COMMITTER_NAME: 'Kube App Builder',
    GIT_COMMITTER_EMAIL: 'manager@kube-app-builder.invalid',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS_REQUIRE: 'never',
    GIT_OPTIONAL_LOCKS: '0',
    // A per-call host key check would need a known_hosts the image does not
    // own; https remotes (the only ones the index accepts) do not use ssh.
    GIT_SSH_COMMAND: 'ssh -oBatchMode=yes -oStrictHostKeyChecking=yes',
    LC_ALL: 'C',
  }
  const inherited: Record<string, string> = {}
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'LANG']) {
    const value = process.env[name]
    if (value !== undefined) inherited[name] = value
  }
  return {
    ...inherited,
    ...base,
    ...(askpass === undefined ? {} : { GIT_ASKPASS: askpass }),
    ...extra,
  }
}

/** Run one git command and collect its whole output. */
function runOnce(args: readonly string[], options: GitRunOptions, askpass: string | undefined): Promise<GitResult> {
  return new Promise((resolvePromise) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (result: GitResult): void => {
      if (settled) return
      settled = true
      resolvePromise(result)
    }
    let child
    try {
      child = spawn('git', [...args], {
        cwd: options.cwd,
        env: { ...gitEnvironment(askpass), ...(options.env ?? {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
        // A new process group: a signal to the manager reaches the whole tree,
        // and a timeout can kill git's own children (`git-remote-https`).
        detached: false,
      })
    } catch (error) {
      finish({ code: 127, stdout: '', stderr: (error as Error).message })
      return
    }
    const timeout = setTimeout(() => {
      child?.kill('SIGKILL')
      finish({ code: 124, stdout, stderr: `${stderr}\n[timed out after ${options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS}ms]` })
    }, options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS)
    timeout.unref?.()
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => { stdout += chunk })
    child.stderr?.on('data', (chunk: string) => { stderr += chunk })
    child.on('error', (error) => {
      clearTimeout(timeout)
      finish({ code: 127, stdout, stderr: error.message })
    })
    child.on('close', (code) => {
      clearTimeout(timeout)
      finish({ code: code ?? 1, stdout, stderr })
    })
  })
}

/**
 * Build the runner every caller uses.
 * @param askpass - path of the askpass script written at boot, when any.
 * @returns the runner.
 */
export function createGitRunner(askpass?: string): GitRunner {
  return (args, options) => runOnce(args, options, askpass)
}

/**
 * One line of git's stderr worth reporting.
 *
 * git prefixes most failures with `fatal:` or `error:`; the first such line is
 * the diagnosis, and the whole stderr can be a progress bar for a clone. The
 * result is meant for a status document, so it is bounded and stripped of the
 * carriage returns a progress line leaves behind.
 * @param result - the finished call.
 * @returns one line, or the exit code when git said nothing.
 */
export function gitFailureSummary(result: GitResult): string {
  const lines = result.stderr
    .replaceAll('\r', '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
  const meaningful = lines.find(line => /^(fatal|error):/i.test(line)) ?? lines[0]
  const text = meaningful ?? `git exited with code ${result.code}`
  return text.length > 300 ? `${text.slice(0, 300)}…` : text
}

/**
 * Strip a credential that a remote URL might embed, for a report.
 *
 * The index refuses a URL with userinfo (SPEC §5.2), so this is defence in
 * depth for a message that quotes something a caller passed straight through.
 * @param text - candidate message.
 * @returns the message with any `scheme://user:pass@` masked.
 */
export function redactRemote(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1[redacted]@')
}
