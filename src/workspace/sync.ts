/**
 * The repository sync loop (SPEC §5.2, AC-9, AC-10).
 *
 * The loop is split in two so the interesting half has no child process:
 *
 * * {@link decideSync} is a pure function of the facts `git` reports (does the
 *   clone exist, which branch is checked out, is the worktree clean, how far
 *   ahead and behind is the remote) and returns exactly one action. Every
 *   branch of "what may the manager do to a user's checkout" is here, and every
 *   branch is unit-tested without git.
 * * {@link syncRepository} observes the facts, calls the decision, and executes
 *   the action. It never forces, resets, stashes, or commits: a dirty worktree,
 *   a diverged branch, and a missing branch are all reported and left alone
 *   (AC-10). A failure is recorded for that repository and the next repository
 *   still syncs, because one broken remote must not stop the project (SPEC
 *   §11).
 * @module @kab/manager/workspace/sync
 */

import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { SinkLogger } from '../log.ts'
import { resolve } from 'node:path'
import type { RepositoryEntry, RepositoryIndex } from './index.ts'
import { loadIndex, writeIndexAtomic } from './index.ts'
import type { GitResult, GitRunner } from './git.ts'
import { gitFailureSummary, redactRemote } from './git.ts'

/** What the sync loop decided to do for one repository. */
export type SyncAction =
  | 'clone'
  | 'fetch'
  | 'fast-forward'
  | 'up-to-date'
  | 'diverged'
  | 'dirty'
  | 'missing-branch'

/** The facts {@link decideSync} needs, all observed from git. */
export interface SyncFacts {
  /** The clone directory exists and holds a `.git`. */
  exists: boolean
  /** The branch checked out in the worktree; `undefined` when detached. */
  branch?: string | undefined
  /** `git status --porcelain` printed nothing. */
  clean: boolean
  /** Commits the worktree has that the remote does not. */
  ahead: number
  /** Commits the remote has that the worktree does not. */
  behind: number
  /** The default branch from the index. */
  defaultBranch: string
  /**
   * Whether the remote answered at all. A fetch that could not reach the remote
   * reports no ahead/behind, and that is not the same as "nothing to do".
   */
  remoteReachable?: boolean
}

/**
 * Decide what to do for one repository (SPEC §5.2, AC-10).
 *
 * The order of the tests *is* the policy:
 *
 * 1. no clone → `clone`;
 * 2. the remote is unreachable → `fetch`, so the caller reports the failure
 *    instead of pretending the clone is current;
 * 3. the checked-out branch is not the default branch (or the worktree is
 *    detached) → `missing-branch`: the manager will not switch a branch under a
 *    user who checked a different one out;
 * 4. a dirty worktree → `dirty`: never fast-forward a checkout with local
 *    changes, because a fast-forward would have to keep or discard them and the
 *    manager is allowed to do neither;
 * 5. ahead and behind both non-zero → `diverged`: a fast-forward is impossible
 *    and a merge or rebase would rewrite the user's work;
 * 6. ahead only → `up-to-date` for the remote: there is nothing to pull, and
 *    the local commits are the agent's to push;
 * 7. behind → `fast-forward`;
 * 8. otherwise → `up-to-date`.
 *
 * `fetch` is returned only for the unreachable case because a reachable remote
 * has already been fetched by the time these facts exist: the three-way
 * ahead/behind answer is only meaningful after a fetch.
 * @param facts - observed repository state.
 * @returns the one action the manager may take.
 */
export function decideSync(facts: SyncFacts): SyncAction {
  if (!facts.exists) return 'clone'
  if (facts.remoteReachable === false) return 'fetch'
  if (facts.branch === undefined || facts.branch !== facts.defaultBranch) return 'missing-branch'
  if (!facts.clean) return 'dirty'
  if (facts.ahead > 0 && facts.behind > 0) return 'diverged'
  if (facts.ahead > 0) return 'up-to-date'
  if (facts.behind > 0) return 'fast-forward'
  return 'up-to-date'
}

/** One repository's sync outcome, as `/api/status` reports it. */
export interface RepoSyncResult {
  name: string
  /** `cloned` is the state after a clone or a fast-forward; `error` after a refusal. */
  sync: 'cloned' | 'error' | 'unknown'
  action: SyncAction
  /** One line when the action is a refusal or a failure. */
  error?: string
  /** Commits moved by a fast-forward; `0` otherwise. */
  advanced?: number
  at: string
}

/** What a sync pass did, in index order. */
export interface SyncPassResult {
  results: RepoSyncResult[]
  /** The index the pass used (it re-reads the workspace copy, so an edit lands). */
  index: RepositoryIndex
  source: 'workspace' | 'last-known-good' | 'bootstrap' | 'empty'
  startedAt: string
  finishedAt: string
}

/** Options for {@link syncRepository}. */
export interface SyncRepositoryOptions {
  entry: RepositoryEntry
  workspaceDir: string
  git: GitRunner
  now?: () => Date
}

/** Run git and throw a one-line error on a non-zero exit. */
async function gitOrThrow(
  git: GitRunner,
  args: readonly string[],
  options: { cwd?: string } = {},
): Promise<GitResult> {
  const result = await git(args, options)
  if (result.code !== 0) {
    throw new Error(`${args[0] ?? 'git'} failed: ${redactRemote(gitFailureSummary(result))}`)
  }
  return result
}

/** Whether a directory holds a git clone. */
async function isClone(path: string): Promise<boolean> {
  try {
    const info = await stat(join(path, '.git'))
    return info.isDirectory() || info.isFile()
  } catch {
    return false
  }
}

/** Read the facts a decision needs from one clone. */
export async function observeRepository(
  path: string,
  defaultBranch: string,
  git: GitRunner,
): Promise<SyncFacts> {
  const exists = await isClone(path)
  if (!exists) return { exists: false, clean: true, ahead: 0, behind: 0, defaultBranch }
  // `symbolic-ref --short HEAD` prints the branch name and fails when detached.
  const head = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: path })
  const branch = head.code === 0 ? head.stdout.trim() : undefined
  const status = await git(['status', '--porcelain'], { cwd: path })
  const clean = status.code === 0 && status.stdout.trim() === ''
  // The remote ref is what a fast-forward would land on. `rev-list --count`
  // with `a...b` counts both sides in one call.
  const remoteRef = `refs/remotes/origin/${defaultBranch}`
  const counts = await git(['rev-list', '--left-right', '--count', `HEAD...${remoteRef}`], { cwd: path })
  let ahead = 0
  let behind = 0
  if (counts.code === 0) {
    const [left, right] = counts.stdout.trim().split(/\s+/)
    ahead = Number.parseInt(left ?? '0', 10) || 0
    behind = Number.parseInt(right ?? '0', 10) || 0
  }
  return {
    exists,
    ...(branch === undefined ? {} : { branch }),
    clean,
    ahead,
    behind,
    defaultBranch,
    // A failed rev-list means the remote-tracking ref is missing, which a fetch
    // will create; the caller fetches before observing, so this stays true.
    remoteReachable: true,
  }
}

/**
 * Sync one repository: observe, decide, act (SPEC §5.2, AC-10).
 *
 * A refusal (`dirty`, `diverged`, `missing-branch`) is an **error** for the
 * status document — the repository is not current and the user must know why —
 * but it is not a failure of the loop, and it never mutates the checkout.
 * @param options - entry, workspace, and git runner.
 * @returns the outcome, always resolved (a failure is a result, not a throw).
 */
export async function syncRepository(options: SyncRepositoryOptions): Promise<RepoSyncResult> {
  const git = options.git
  const now = options.now ?? (() => new Date())
  const at = now().toISOString()
  const path = join(options.workspaceDir, options.entry.path)
  const base = { name: options.entry.name, at, sync: 'unknown' as const }

  try {
    if (!(await isClone(path))) {
      // Clone into a temporary name and rename on success, so a failed clone
      // never leaves a half-written directory the next pass would treat as a
      // clone and try to fast-forward.
      const staging = `${path}.partial`
      await rmrf(staging)
      const clone = await git(
        ['clone', '--quiet', '--branch', options.entry.defaultBranch, '--single-branch', options.entry.url, staging],
        { cwd: options.workspaceDir },
      )
      if (clone.code !== 0) {
        await rmrf(staging)
        return {
          ...base,
          sync: 'error',
          action: 'clone',
          error: `clone failed: ${redactRemote(gitFailureSummary(clone))}`,
        }
      }
      // `rename` would fail across a mount; the staging directory is a sibling,
      // so this is the same filesystem and the rename is atomic.
      await renameStaging(staging, path)
      return { ...base, sync: 'cloned', action: 'clone', advanced: 0 }
    }

    // Fetch first: ahead/behind is only meaningful against an up-to-date remote
    // ref. `--prune` keeps a deleted remote branch from lingering; it never
    // touches the worktree.
    const fetch = await git(
      ['fetch', '--quiet', '--prune', 'origin', `+refs/heads/${options.entry.defaultBranch}:refs/remotes/origin/${options.entry.defaultBranch}`],
      { cwd: path },
    )
    const facts = await observeRepository(path, options.entry.defaultBranch, git)
    if (fetch.code !== 0) {
      return {
        ...base,
        sync: 'error',
        action: decideSync({ ...facts, remoteReachable: false }),
        error: `fetch failed: ${redactRemote(gitFailureSummary(fetch))}`,
      }
    }

    const action = decideSync(facts)
    switch (action) {
      case 'fast-forward': {
        // `merge --ff-only` is the only command here that moves HEAD, and it
        // moves it without a merge commit: a fast-forward is the remote's
        // commits and nothing else. A dirty worktree never reaches this branch.
        const merge = await git(['merge', '--ff-only', '--quiet', `origin/${options.entry.defaultBranch}`], { cwd: path })
        if (merge.code !== 0) {
          return { ...base, sync: 'error', action, error: redactRemote(gitFailureSummary(merge)) }
        }
        return { ...base, sync: 'cloned', action, advanced: facts.behind }
      }
      case 'up-to-date':
        return { ...base, sync: 'cloned', action, advanced: 0 }
      case 'dirty':
        return {
          ...base,
          sync: 'error',
          action,
          error: 'the worktree has local changes; the manager never resets or stashes them (SPEC §5.2, AC-10)',
        }
      case 'diverged':
        return {
          ...base,
          sync: 'error',
          action,
          error: `diverged: ${facts.ahead} local commit(s) and ${facts.behind} remote commit(s); push or reconcile by hand`,
        }
      case 'missing-branch':
        return {
          ...base,
          sync: 'error',
          action,
          error: facts.branch === undefined
            ? `the worktree is detached; expected ${JSON.stringify(options.entry.defaultBranch)}`
            : `the worktree has ${JSON.stringify(facts.branch)} checked out; expected ${JSON.stringify(options.entry.defaultBranch)}`,
        }
      case 'clone':
      case 'fetch':
        return { ...base, sync: 'error', action, error: 'unexpected action for an existing clone' }
    }
  } catch (error) {
    return { ...base, sync: 'error', action: 'fetch', error: redactRemote((error as Error).message) }
  }
}

/** `rm -rf` one path, tolerating absence. */
async function rmrf(path: string): Promise<void> {
  const { rm } = await import('node:fs/promises')
  await rm(path, { recursive: true, force: true })
}

/** Move a finished clone into place. */
async function renameStaging(staging: string, path: string): Promise<void> {
  const { rename, mkdir } = await import('node:fs/promises')
  await mkdir(resolve(path, '..'), { recursive: true })
  try {
    await rename(staging, path)
  } catch {
    // A previous pass left the target in place between the check and this call;
    // the staging clone is complete, so keep the target it just fetched from.
    await rmrf(staging)
  }
}

/** The workspace directory names the manager created, for diagnostics. */
export async function listClones(workspaceDir: string): Promise<string[]> {
  try {
    const entries = await readdir(workspaceDir, { withFileTypes: true })
    const out: string[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('.')) continue
      if (await isClone(join(workspaceDir, entry.name))) out.push(entry.name)
    }
    return out.sort()
  } catch {
    return []
  }
}

/** Options for {@link runSyncPass}. */
export interface SyncPassOptions {
  workspaceDir: string
  stateDir: string
  /** `KAB_REPOSITORIES`, already parsed. */
  bootstrap?: unknown
  git: GitRunner
  logger: SinkLogger
  app: string
  now?: () => Date
}

/**
 * Sync every repository in the index (SPEC §5.2).
 *
 * The index is re-read at the start of every pass, so an entry added through
 * `POST /api/repos` (or by editing the file) is picked up by the next pass
 * without a restart — that is what AC-9 depends on. One repository's failure is
 * logged and recorded; the loop always continues, and the valid index is
 * re-persisted as the last-known-good copy.
 * @param options - directories, bootstrap, git runner, logger.
 * @returns one result per entry, in index order.
 */
export async function runSyncPass(options: SyncPassOptions): Promise<SyncPassResult> {
  const now = options.now ?? (() => new Date())
  const startedAt = now().toISOString()
  const loaded = await loadIndex({
    workspaceDir: options.workspaceDir,
    stateDir: options.stateDir,
    ...(options.bootstrap === undefined ? {} : { bootstrap: options.bootstrap }),
  })
  const results: RepoSyncResult[] = []
  for (const entry of loaded.index.repositories) {
    const result = await syncRepository({
      entry,
      workspaceDir: options.workspaceDir,
      git: options.git,
      ...(options.now === undefined ? {} : { now: options.now }),
    })
    results.push(result)
    const fields = {
      event: 'repositories.sync',
      app: options.app,
      message: result.sync === 'error'
        ? `${entry.name}: ${result.action} refused — ${result.error ?? 'no detail'}`
        : `${entry.name}: ${result.action}${result.advanced === undefined || result.advanced === 0 ? '' : ` (${result.advanced} commit(s))`}`,
      detail: { name: entry.name, path: entry.path, action: result.action, sync: result.sync },
    }
    if (result.sync === 'error') options.logger.warn(fields)
    else options.logger.info(fields)
  }
  // Persist the index the pass used, so a manager that loses /workspace still
  // serves the same list (SPEC §5.2, §11).
  try {
    await writeIndexAtomic(resolve(options.stateDir, 'repositories.json'), loaded.index)
  } catch (error) {
    options.logger.warn({
      event: 'repositories.persist',
      app: options.app,
      message: 'could not persist the repository index as last-known-good',
      error,
    })
  }
  return {
    results,
    index: loaded.index,
    source: loaded.source,
    startedAt,
    finishedAt: now().toISOString(),
  }
}
