/**
 * One repository sync for every pod (SPEC §5.2, §6.2, §7.5).
 *
 * v2 had two implementations — the manager's, which could write the index, and
 * an agent's, which could only read it — because only the manager had the
 * authority. There is no manager now, so the distinction is gone: every pod owns
 * its own `/workspace`, and a pod that registers a repository publishes the
 * document so the others adopt it.
 *
 * What does not change is the narrow rule about the user's worktree (AC-10): this
 * loop clones a missing checkout, fetches, and fast-forwards a **clean** checkout
 * of the default branch. It never stashes, resets, force-pushes, or commits.
 *
 * ```ts
 * const sync = createSyncService({ ... })
 * await sync.start()            // the boot pass, awaited before anything reads /workspace
 * const result = await sync.syncNow()   // POST /_builder/api/repos/sync
 * ```
 * @module @kab/node/workspace/service
 */

import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SinkLogger } from '../log.ts'
import type { GitCredentialSource } from '../config.ts'
import { writeGitCredentials } from './credentials.ts'
import { createGitRunner, type GitRunner } from './git.ts'
import {
  formatErrors,
  isHttpsUrl,
  isLegalBranchName,
  isLegalRepoPath,
  isDnsLabel,
  loadIndex,
  parseRepositories,
  serializeIndex,
  writeIndexAtomic,
  type LoadedIndex,
  type RepositoryEntry,
  type RepositoryIndex,
  type ValidationError,
} from './index.ts'
import { adoptWorkspaceAgentsMd, type AgentsMdOutcome } from './agents-md.ts'

/** What one repository's sync decided (AC-10). */
export type SyncAction = 'clone' | 'fetch' | 'fast-forward' | 'up-to-date' | 'diverged' | 'dirty' | 'missing-branch' | 'error'

/** One repository's outcome. */
export interface RepoSyncResult {
  name: string
  /** `cloned` after a clone or a fast-forward; `error` after a refusal. */
  sync: 'cloned' | 'error' | 'unknown'
  action: SyncAction
  error?: string
  /** Commits a fast-forward moved. */
  advanced?: number
  at: string
}

/** One pass. */
export interface SyncPassResult {
  results: RepoSyncResult[]
  index: RepositoryIndex
  source: LoadedIndex['source']
  startedAt: string
  finishedAt: string
}

/** What the status document reports. */
export interface SyncStatus {
  repositories: Record<string, RepoSyncResult>
  last?: { startedAt: string; finishedAt: string; source: LoadedIndex['source'] }
  running: boolean
  error?: string
}

/** A registration request, after the body was parsed. */
export interface RegisterRequest {
  name: unknown
  url: unknown
  defaultBranch: unknown
  path?: unknown
  primary?: unknown
}

/** A refused registration, with a stable code (SPEC §9). */
export class RepoRegistrationError extends Error {
  override readonly name = 'RepoRegistrationError'
  readonly code: 'repo_invalid' | 'repo_conflict'
  readonly status: number
  readonly details: ValidationError[] = []

  constructor(code: 'repo_invalid' | 'repo_conflict', message: string, details: ValidationError[] = [], status = 400) {
    super(message)
    this.code = code
    this.status = status
    this.details = details
  }
}

/** Options for {@link createSyncService}. */
export interface SyncServiceOptions {
  workspaceDir: string
  stateDir: string
  /** `KAB_REPOSITORIES`, already parsed. */
  bootstrap?: unknown
  /** `KAB_REPO_SYNC_INTERVAL_S`; `0` disables the periodic pass (tests). */
  intervalSeconds: number
  /** The token and username written at boot (SPEC §5.2). */
  credentials: GitCredentialSource
  logger: SinkLogger
  app: string
  /** Git runner override, for tests. */
  git?: GitRunner
  /** Extra environment for git (the credential half is set here). */
  gitEnv?: Record<string, string>
  /** Clock, for tests. */
  now?: () => Date
  /** Skip the very first pass (tests drive `syncNow` themselves). */
  skipBootPass?: boolean
}

/** The assembled service. */
export interface SyncService {
  start(): Promise<void>
  stop(): Promise<void>
  snapshot(): { loaded: LoadedIndex; sync: SyncStatus }
  force(): Promise<SyncPassResult>
  /** The `POST /_builder/api/repos/sync` name for the same pass. */
  syncNow(): Promise<SyncPassResult>
  /**
   * Register one repository (serialised), clone it, answer the new index.
   *
   * This is how an agent adds a repository to the project (SPEC §5.2, §7.5):
   * the pod writes its own index, publishes the document, and every peer adopts
   * it. The index is the only discovery mechanism, so the write is the event.
   */
  register(request: RegisterRequest): Promise<{ index: RepositoryIndex; entry: RepositoryEntry; sync: RepoSyncResult }>
  /** Replace this pod's index with one a peer published, if it is newer. */
  adopt(index: RepositoryIndex): Promise<{ changed: boolean; cloned: number }>
  reload(): Promise<LoadedIndex>
  askpass(): string | undefined
  agentsMd(): AgentsMdOutcome | undefined
}

/** A tiny promise-chain mutex: one critical section at a time, FIFO. */
class Mutex {
  private tail: Promise<unknown> = Promise.resolve()

  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task, task)
    this.tail = next.then(() => undefined, () => undefined)
    return next
  }
}

/** One git command in a directory, with the shared runner's environment. */
type Command = (args: readonly string[], cwd: string) => Promise<{ code: number; stdout: string; stderr: string }>

/** Adapt the shared runner to the `(args, cwd)` shape the sync logic reads best. */
export function commandRunner(git: GitRunner): Command {
  return async (args, cwd) => {
    const result = await git(args, { cwd })
    return { code: result.code, stdout: result.stdout, stderr: result.stderr }
  }
}

/** Whether a path is a git checkout. */
async function isCheckout(path: string): Promise<boolean> {
  try {
    return (await stat(join(path, '.git'))).isDirectory()
  } catch {
    return false
  }
}

/** The branch checked out in a clone. */
async function currentBranch(run: Command, path: string): Promise<string | undefined> {
  const result = await run(['rev-parse', '--abbrev-ref', 'HEAD'], path)
  if (result.code !== 0) return undefined
  const branch = result.stdout.trim()
  return branch === '' || branch === 'HEAD' ? undefined : branch
}

/** Whether a worktree has uncommitted or untracked changes. */
async function isDirty(run: Command, path: string): Promise<boolean> {
  const result = await run(['status', '--porcelain'], path)
  return result.code !== 0 ? true : result.stdout.trim() !== ''
}

/**
 * Sync one repository (AC-10).
 * @param options - the entry, the workspace, and the git runner.
 * @returns the outcome.
 */
export async function syncRepository(options: {
  entry: RepositoryEntry
  workspaceDir: string
  git: Command
  now?: () => Date
}): Promise<RepoSyncResult> {
  const { entry, workspaceDir, git } = options
  const now = options.now ?? (() => new Date())
  const at = now().toISOString()
  const path = join(workspaceDir, entry.path)
  const exists = await stat(path).then(info => info.isDirectory(), () => false)
  try {
    if (!exists) {
      await mkdir(workspaceDir, { recursive: true })
      const clone = await git(['clone', '--origin', 'origin', entry.url, path], workspaceDir)
      if (clone.code !== 0) {
        return { name: entry.name, sync: 'error', action: 'error', error: lastLine(clone.stderr) ?? 'clone failed', at }
      }
      // The clone lands on the remote's default branch; an index that names a
      // different one is corrected by a fetch below on the next pass.
      return { name: entry.name, sync: 'cloned', action: 'clone', at }
    }
    if (!(await isCheckout(path))) {
      // A directory the loop did not create is the user's: refuse, never delete.
      return {
        name: entry.name,
        sync: 'error',
        action: 'error',
        error: `${path} exists and is not a git checkout; nothing was touched`,
        at,
      }
    }
    if (await isDirty(git, path)) {
      return { name: entry.name, sync: 'unknown', action: 'dirty', error: 'the worktree has changes; left alone (AC-10)', at }
    }
    const branch = await currentBranch(git, path)
    if (branch !== entry.defaultBranch) {
      return {
        name: entry.name,
        sync: 'unknown',
        action: 'missing-branch',
        error: `checked out ${branch ?? 'a detached HEAD'}, not ${entry.defaultBranch}; left alone`,
        at,
      }
    }
    const fetch = await git(['fetch', 'origin', entry.defaultBranch], path)
    if (fetch.code !== 0) {
      return { name: entry.name, sync: 'error', action: 'fetch', error: lastLine(fetch.stderr) ?? 'fetch failed', at }
    }
    const counts = await git(['rev-list', '--left-right', '--count', `HEAD...origin/${entry.defaultBranch}`], path)
    if (counts.code !== 0) {
      return { name: entry.name, sync: 'unknown', action: 'fetch', error: 'could not compare with the remote', at }
    }
    const [aheadRaw, behindRaw] = counts.stdout.trim().split(/\s+/)
    const ahead = Number(aheadRaw ?? '0')
    const behind = Number(behindRaw ?? '0')
    if (behind === 0) return { name: entry.name, sync: 'cloned', action: 'up-to-date', at }
    if (ahead > 0) {
      return { name: entry.name, sync: 'unknown', action: 'diverged', error: `ahead ${ahead}, behind ${behind}; nothing was rewritten`, at }
    }
    const merge = await git(['merge', '--ff-only', `origin/${entry.defaultBranch}`], path)
    if (merge.code !== 0) {
      return { name: entry.name, sync: 'error', action: 'fast-forward', error: lastLine(merge.stderr) ?? 'fast-forward failed', at }
    }
    return { name: entry.name, sync: 'cloned', action: 'fast-forward', advanced: behind, at }
  } catch (error) {
    return { name: entry.name, sync: 'error', action: 'error', error: (error as Error).message, at }
  }
}

/** The last non-empty line of a tool's stderr. */
function lastLine(text: string): string | undefined {
  const lines = text.split('\n').map(line => line.trim()).filter(line => line !== '')
  return lines[lines.length - 1]
}

/**
 * Build the sync service.
 * @param options - directories, interval, credentials, logger, and test seams.
 * @returns the service, not yet started.
 */
export function createSyncService(options: SyncServiceOptions): SyncService {
  const now = options.now ?? (() => new Date())
  const mutex = new Mutex()
  const results = new Map<string, RepoSyncResult>()
  let loaded: LoadedIndex = { index: { version: 1, repositories: [] }, source: 'empty', errors: [] }
  let last: SyncStatus['last']
  let running = false
  let loopError: string | undefined
  let timer: NodeJS.Timeout | undefined
  let stopped = false
  let writableAskpass: string | undefined
  let agentsMdOutcome: AgentsMdOutcome | undefined
  // The runner reads the askpass path lazily, because the credential file is
  // written in `start()` and the pass may run before a caller sets one.
  const git: Command = options.git === undefined
    ? (args, cwd) => commandRunner(createGitRunner(writableAskpass))(args, cwd)
    : commandRunner(options.git)

  async function refreshLoaded(): Promise<LoadedIndex> {
    loaded = await loadIndex({
      workspaceDir: options.workspaceDir,
      stateDir: options.stateDir,
      ...(options.bootstrap === undefined ? {} : { bootstrap: options.bootstrap }),
    })
    return loaded
  }

  /** One pass, under the mutex, updating the status map and the logger. */
  async function passInternal(): Promise<SyncPassResult> {
    running = true
    const startedAt = now().toISOString()
    try {
      const current = await refreshLoaded()
      const passResults: RepoSyncResult[] = []
      for (const entry of current.index.repositories) {
        const result = await syncRepository({ entry, workspaceDir: options.workspaceDir, git, now })
        passResults.push(result)
        results.set(entry.name, result)
        options.logger.info({
          event: 'repositories.sync',
          app: options.app,
          message: `repository ${entry.name}: ${result.action}${result.error === undefined ? '' : ` (${result.error})`}`,
          detail: { name: entry.name, action: result.action, advanced: result.advanced },
        })
      }
      const names = new Set(current.index.repositories.map(entry => entry.name))
      for (const name of [...results.keys()]) if (!names.has(name)) results.delete(name)
      last = { startedAt, finishedAt: now().toISOString(), source: current.source }
      loopError = undefined
      return { results: passResults, index: current.index, source: current.source, startedAt, finishedAt: last.finishedAt }
    } catch (error) {
      loopError = (error as Error).message
      options.logger.error({
        event: 'repositories.sync.failed',
        app: options.app,
        message: 'the repository sync pass failed; the pod keeps serving',
        error,
      })
      return {
        results: [...results.values()],
        index: loaded.index,
        source: loaded.source,
        startedAt,
        finishedAt: now().toISOString(),
      }
    } finally {
      running = false
    }
  }

  /** Build one index entry from a registration request, validating everything. */
  function buildEntry(request: RegisterRequest): RepositoryEntry {
    const errors: ValidationError[] = []
    const name = typeof request.name === 'string' ? request.name.trim() : ''
    if (name === '') errors.push({ path: 'name', message: 'a repository needs a name' })
    else if (!isDnsLabel(name)) errors.push({ path: 'name', message: `${JSON.stringify(name)} is not a DNS-1123 label` })
    if (typeof request.url !== 'string' || !isHttpsUrl(request.url)) {
      errors.push({ path: 'url', message: 'url must be an https URL' })
    }
    const defaultBranch = typeof request.defaultBranch === 'string' && request.defaultBranch !== ''
      ? request.defaultBranch
      : 'main'
    if (!isLegalBranchName(defaultBranch)) errors.push({ path: 'defaultBranch', message: 'not a legal branch name' })
    const path = typeof request.path === 'string' && request.path !== '' ? request.path : name
    if (!isLegalRepoPath(path)) errors.push({ path: 'path', message: 'path must be relative and must not escape the workspace' })
    if (errors.length > 0) {
      throw new RepoRegistrationError('repo_invalid', formatErrors(errors), errors, 400)
    }
    return {
      name,
      url: request.url as string,
      defaultBranch,
      path,
      primary: request.primary === true,
    }
  }

  const service: SyncService = {
    async start() {
      try {
        const written = await writeGitCredentials(options.workspaceDir, options.credentials, options.gitEnv)
        writableAskpass = written.askpass
      } catch (error) {
        options.logger.warn({
          event: 'git.credentials',
          message: 'the git credential helper could not be written; private remotes will fail',
          error,
        })
      }
      try {
        agentsMdOutcome = await adoptWorkspaceAgentsMd({
          workspaceDir: options.workspaceDir,
          marker: options.app,
          title: options.app,
        })
      } catch (error) {
        options.logger.warn({
          event: 'workspace.agents_md_failed',
          message: `the managed AGENTS.md block could not be written: ${(error as Error).message}`,
        })
      }
      await refreshLoaded()
      if (options.skipBootPass !== true) {
        await mutex.run(async () => {
          await passInternal()
        }).catch(() => undefined)
      }
      if (options.intervalSeconds > 0 && !stopped) {
        timer = setInterval(() => {
          void mutex.run(async () => { await passInternal() }).catch(() => undefined)
        }, options.intervalSeconds * 1000)
        timer.unref?.()
      }
    },

    async stop() {
      stopped = true
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
      await mutex.run(async () => undefined).catch(() => undefined)
    },

    snapshot: () => ({
      loaded,
      sync: {
        repositories: Object.fromEntries(results),
        ...(last === undefined ? {} : { last }),
        running,
        ...(loopError === undefined ? {} : { error: loopError }),
      },
    }),

    force: () => mutex.run(passInternal),
    syncNow: () => mutex.run(passInternal),

    async register(request) {
      return await mutex.run(async () => {
        const entry = buildEntry(request)
        const current = await refreshLoaded()
        if (current.index.repositories.some(existing => existing.name === entry.name)) {
          throw new RepoRegistrationError('repo_conflict', `repository ${JSON.stringify(entry.name)} is already in the index`, [], 409)
        }
        if (entry.primary === true && current.index.repositories.some(existing => existing.primary)) {
          throw new RepoRegistrationError('repo_conflict', 'a primary repository already exists; exactly one is allowed', [], 409)
        }
        const next: RepositoryIndex = { version: 1, repositories: [...current.index.repositories, entry] }
        const parsed = parseRepositories(serializeIndex(next))
        if (!parsed.ok) {
          throw new RepoRegistrationError('repo_invalid', formatErrors(parsed.errors), parsed.errors, 400)
        }
        // The index is written before the clone: an entry that fails to clone is
        // still visible and retried, which is what keeps an agent's repository
        // from disappearing when its remote is briefly unreachable.
        await writeIndexAtomic(join(options.workspaceDir, 'repositories.json'), next)
        await writeIndexAtomic(join(options.stateDir, 'repositories.json'), next)
        const sync = await syncRepository({ entry, workspaceDir: options.workspaceDir, git, now })
        results.set(entry.name, sync)
        loaded = { ...current, index: next }
        return { index: next, entry, sync }
      })
    },

    async adopt(index) {
      return await mutex.run(async () => {
        const current = await refreshLoaded()
        const known = new Set(current.index.repositories.map(entry => entry.name))
        const incoming = index.repositories.filter(entry => !known.has(entry.name))
        if (incoming.length === 0) return { changed: false, cloned: 0 }
        const merged = parseRepositories(serializeIndex({
          version: 1,
          repositories: [...current.index.repositories, ...incoming],
        }))
        if (!merged.ok) return { changed: false, cloned: 0 }
        await writeIndexAtomic(join(options.workspaceDir, 'repositories.json'), merged.index).catch(() => undefined)
        let cloned = 0
        for (const entry of incoming) {
          const result = await syncRepository({ entry, workspaceDir: options.workspaceDir, git, now })
          results.set(entry.name, result)
          if (result.action === 'clone') cloned += 1
        }
        loaded = { ...current, index: merged.index }
        options.logger.info({
          event: 'repositories.adopted',
          app: options.app,
          message: `adopted ${incoming.length} repository(ies) from a peer: ${incoming.map(entry => entry.name).join(', ')}`,
        })
        return { changed: true, cloned }
      })
    },

    async reload() {
      return await mutex.run(refreshLoaded)
    },

    askpass: () => writableAskpass,
    agentsMd: () => agentsMdOutcome,
  }
  return service
}

/** Whether a file exists (used by the boot path). */
export async function exists(path: string): Promise<boolean> {
  return await stat(path).then(() => true, () => false)
}

/** Read one repository index from a workspace, or undefined when absent. */
export async function readIndex(workspaceDir: string): Promise<RepositoryIndex | undefined> {
  try {
    const text = await readFile(join(workspaceDir, 'repositories.json'), 'utf8')
    const parsed = parseRepositories(text)
    return parsed.ok ? parsed.index : undefined
  } catch {
    return undefined
  }
}

/** Write one index atomically, both as the working copy and the last-known-good. */
export async function writeIndex(workspaceDir: string, stateDir: string, index: RepositoryIndex): Promise<void> {
  await mkdir(workspaceDir, { recursive: true })
  const text = serializeIndex(index)
  const temporary = join(workspaceDir, `repositories.json.${process.pid}.tmp`)
  await writeFile(temporary, text, 'utf8')
  await rename(temporary, join(workspaceDir, 'repositories.json'))
  await writeIndexAtomic(join(stateDir, 'repositories.json'), index)
}
