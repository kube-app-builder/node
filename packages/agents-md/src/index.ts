/**
 * The per-workspace `AGENTS.md` managed block, v2 (SPEC §6.6).
 *
 * Every workspace — the manager's and each agent's — carries one block. The
 * block is the contract that makes a prompt portable between pods: the
 * repository index is the only way to add a repository, the primary
 * repository's devserver is supervised and must keep running, only `/data` and
 * `/workspace` survive a restart, approval is disabled and must never be
 * requested, and work is committed and pushed by the agent because no sync loop
 * will ever do it for them.
 *
 * Insertion is idempotent and byte-preserving: the rest of the file is never
 * rewritten, and a second block is refused rather than duplicated. The block is
 * additive to a repository's own `AGENTS.md` and never replaces it.
 * @module @kab/agents-md
 */

import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Shared-code version asserted by both images (SPEC §14.3).
 *
 * Equal to the version constant in `@kab/proxy` and `@kab/supervisor`: the four
 * vendored modules are copied, not published, and this is the only check that
 * the two repositories still agree on them.
 */
export const SHARED_CODE_VERSION = 1

/** Opening delimiter. */
export const BLOCK_BEGIN = '<!-- kube-app-builder:begin -->'

/** Closing delimiter. */
export const BLOCK_END = '<!-- kube-app-builder:end -->'

/** Default marker line identifying the block's owner. */
export const ADOPT_DEFAULT_MARKER = 'kube-app-builder'

/**
 * The exact sentence SPEC §7.4 and §6.6 require verbatim in every workspace.
 *
 * A test greps for it, in this repository and in the agent repository, because
 * a reworded block loses the one instruction that keeps an agent from waiting
 * for a human who is not there.
 */
export const APPROVAL_SENTENCE =
  'Approval is disabled in this pod. Never ask for it. If an action is refused, choose another approach or report the limitation.'

/**
 * What the block says (SPEC §6.6).
 *
 * Kept short and imperative, and deliberately identical for every workspace: a
 * prompt written for one agent must behave the same on the next one, so the
 * text carries no agent name, no port, and no path that could differ.
 */
export const MANAGED_BODY = `## Working in this pod (managed by Kube App Builder)

You are running inside a Kube App Builder v2 pod. Read this before changing anything: the
rules below are what keeps the project working, and a change that breaks them is invisible
until the next restart.

### \`/workspace\`

- \`/workspace/repositories.json\` is the repository index. **It is the only way to add a
  repository.** Clone one yourself and the manager, the preview, and every other agent will
  still not know it exists; register it with \`POST /api/repos\` instead.
- Every repository in the index is cloned at \`/workspace/<name>\`, and every workspace holds
  the same set, so a prompt written for one agent behaves the same on another.
- The repository with \`"primary": true\` is the one the preview serves. Do not create a second
  index, do not edit \`repositories.json\` by hand, and do not invent a repository path.

### What survives a restart

- **Only \`/data\` and \`/workspace\` survive a pod restart.** Anything written elsewhere is
  gone when the pod is replaced.
- Dependencies \`mise\` can describe belong in \`mise.toml\` / \`.tool-versions\`. Everything
  else a repository needs — system packages baked into the image, browser binaries,
  code-server extensions — belongs in \`/opt/agent/bootstrap.d/\`, run in lexical order at boot.
- Boot must stay idempotent: a second run on a warm \`/data\` is a no-op except for version
  changes.

### The preview

- The primary repository's devserver is **supervised and must keep running in the background**
  on \`127.0.0.1\` only. Never leave the project without a devserver; restart it immediately as
  a background job and verify the port answers before doing anything else.
- **The app owns its reload signal.** The gateway does not inject a reloader: a framework
  devserver's HMR socket is proxied through, and a devserver without HMR must watch its own
  sources and reload the page itself.

### Approval is disabled

**${APPROVAL_SENTENCE}** No human is watching for a prompt, and nothing in this product can
deliver one: a request that would ask fails closed, as an ordinary tool error. Work within the
pod's permissions instead of stopping to wait.

### Committing

- **Commit and push your work to the default branch's remote.** Do not leave a change only in
  the working tree: the sync loop fast-forwards the default branch only when the worktree is
  clean, so uncommitted work blocks every later update.
- The sync loop never commits, stashes, resets, or force-pushes on your behalf. It does not
  resolve a conflict and it does not discard your work; if it cannot fast-forward, it reports
  the repository as an error and leaves it alone.
- Leave \`git status\` clean when you finish a task, and say which commit you pushed.
`

/** Result of one adopt run. */
export type AdoptResult =
  | { changed: false; reason: 'already-current' }
  | { changed: false; reason: 'duplicate-block'; blocks: number }
  | { changed: true; action: 'created' | 'inserted' | 'replaced'; path: string }

/** Options for {@link adoptAgentsMd}. */
export interface AdoptOptions {
  /** Workspace root. */
  root: string
  /** Marker used to label the block; must be stable per project. */
  marker?: string
  /** Project title, recorded in the block as a comment. */
  title?: string
  /** File name, default `AGENTS.md`. */
  fileName?: string
  /** Write the file when it does not exist. */
  create?: boolean
}

/** The exact text a block body should have for these options. */
export function managedBlock(options: { marker?: string; title?: string } = {}): string {
  const marker = options.marker ?? ADOPT_DEFAULT_MARKER
  return `${BLOCK_BEGIN}\n${MANAGED_BODY.trim()}\n<!-- owner: ${marker} -->${options.title === undefined ? '' : `\n<!-- project: ${options.title} -->`}\n${BLOCK_END}\n`
}

/**
 * Count delimited blocks in a document.
 * @param text - file text.
 * @returns the number of complete begin/end pairs (a lone marker counts as one).
 */
export function countBlocks(text: string): number {
  const begins = text.split(BLOCK_BEGIN).length - 1
  const ends = text.split(BLOCK_END).length - 1
  return Math.max(begins, ends, 0)
}

/**
 * Apply the managed block to one document.
 *
 * - No block: inserted at the end, separated by one blank line.
 * - Exactly one current block: unchanged.
 * - Exactly one outdated block: replaced in place.
 * - Two or more: refused, so a human can resolve it.
 * @param original - existing file text (empty when creating).
 * @param options - marker and title.
 * @returns the new text and what changed.
 */
export function applyManagedBlock(
  original: string,
  options: { marker?: string; title?: string } = {},
): { text: string; action: 'unchanged' | 'inserted' | 'replaced' | 'duplicate' } {
  const block = managedBlock(options)
  const blocks = countBlocks(original)
  if (blocks === 0) {
    const separator = original === '' || original.endsWith('\n\n')
      ? ''
      : original.endsWith('\n') ? '\n' : '\n\n'
    return { text: `${original}${separator}${block}`, action: 'inserted' }
  }
  if (blocks > 1) return { text: original, action: 'duplicate' }
  const begin = original.indexOf(BLOCK_BEGIN)
  const end = original.indexOf(BLOCK_END)
  if (begin === -1 || end === -1 || end < begin) return { text: original, action: 'duplicate' }
  const existing = original.slice(begin, end + BLOCK_END.length)
  if (existing === block.trim()) return { text: original, action: 'unchanged' }
  const text = `${original.slice(0, begin)}${block.trim()}${original.slice(end + BLOCK_END.length)}`
  return { text, action: 'replaced' }
}

/**
 * Adopt one workspace: create or update its `AGENTS.md` managed block.
 * @param options - root, marker, title, file name.
 * @returns what happened; never throws for a duplicate block.
 */
export async function adoptAgentsMd(options: AdoptOptions): Promise<AdoptResult> {
  const fileName = options.fileName ?? 'AGENTS.md'
  const path = join(options.root, fileName)
  let original = ''
  let exists = true
  try {
    const info = await stat(path)
    if (!info.isFile()) return { changed: false, reason: 'already-current' }
    original = await readFile(path, 'utf8')
  } catch {
    exists = false
    if (options.create === false) return { changed: false, reason: 'already-current' }
  }
  const applied = applyManagedBlock(original, {
    ...(options.marker === undefined ? {} : { marker: options.marker }),
    ...(options.title === undefined ? {} : { title: options.title }),
  })
  if (applied.action === 'duplicate') {
    return { changed: false, reason: 'duplicate-block', blocks: countBlocks(original) }
  }
  if (applied.action === 'unchanged') return { changed: false, reason: 'already-current' }
  await writeFile(path, applied.text, 'utf8')
  return { changed: true, action: exists ? (applied.action === 'inserted' ? 'inserted' : 'replaced') : 'created', path }
}

/**
 * Whether a document already carries a current managed block.
 * @param text - file text.
 * @param options - marker and title.
 * @returns true when the block is present and current.
 */
export function hasCurrentBlock(text: string, options: { marker?: string; title?: string } = {}): boolean {
  return text.includes(managedBlock(options).trim())
}
