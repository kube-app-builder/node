/**
 * The workspace's managed `AGENTS.md` block (SPEC §6.6).
 *
 * SPEC §6.6 puts one block in **the workspace**, i.e. `/workspace/AGENTS.md`,
 * not in every clone: a repository's own `AGENTS.md` is the repository's
 * guidance, and the block is additive to it rather than a replacement. The
 * manager applies it at boot, and the agent image applies the same block at boot
 * to its own `/workspace`, so a prompt written for one pod's workspace behaves
 * the same on the next.
 *
 * @kab/agents-md already owns the text and the idempotent insert (a second
 * block is refused, not duplicated, and the rest of the file is preserved byte
 * for byte). This module is the manager's policy around it: where the file
 * lives, what marker it carries, and what the caller should log.
 * @module @kab/manager/workspace/agents-md
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { adoptAgentsMd, hasCurrentBlock, managedBlock } from '#agents-md'

/** What one adoption did. */
export interface AgentsMdOutcome {
  changed: boolean
  action?: 'created' | 'inserted' | 'replaced'
  /** Present when the file could not be updated, for the log. */
  reason?: string
  /** The file the block was applied to. */
  path: string
}

/**
 * Apply the managed block to one workspace root.
 *
 * A duplicate block is a refusal, not an overwrite: a human resolved the same
 * conflict before, and silently rewriting the file would undo their edit. The
 * outcome says so instead of throwing, because a boot must not fail over a
 * documentation file.
 * @param options - workspace root, marker, and title.
 * @returns what happened.
 */
export async function adoptWorkspaceAgentsMd(options: {
  workspaceDir: string
  marker: string
  title?: string
}): Promise<AgentsMdOutcome> {
  const path = join(options.workspaceDir, 'AGENTS.md')
  const result = await adoptAgentsMd({
    root: options.workspaceDir,
    marker: options.marker,
    ...(options.title === undefined ? {} : { title: options.title }),
  })
  if (result.changed) {
    return { changed: true, action: result.action, path }
  }
  return {
    changed: false,
    ...(result.reason === 'duplicate-block' ? { reason: `duplicate block (${result.blocks})` } : { reason: result.reason }),
    path,
  }
}

/**
 * Whether one workspace root already carries a current block.
 *
 * Used by the recovery test and by the status page: a workspace without the
 * block would let an agent write outside `/data` and `/workspace`.
 * @param workspaceDir - the workspace root.
 * @param marker - the marker the block was written with.
 * @returns true when the block is present and current.
 */
export async function hasWorkspaceAgentsBlock(
  workspaceDir: string,
  marker: string,
  title?: string,
): Promise<boolean> {
  try {
    const text = await readFile(join(workspaceDir, 'AGENTS.md'), 'utf8')
    // The block records the project title as a comment, so the comparison must
    // use the same options it was written with or a correct file reads as stale.
    return hasCurrentBlock(text, { marker, ...(title === undefined ? {} : { title }) })
  } catch {
    return false
  }
}

/**
 * The exact text this workspace's block should have.
 *
 * Exposed for the shell/status page and for tests that assert the block's
 * sentence without duplicating it. The text itself is owned by
 * `@kab/agents-md`, which both images vendor at one `SHARED_CODE_VERSION`.
 * @param options - marker and title.
 * @returns the delimited block.
 */
export function expectedBlock(options: { marker: string; title?: string }): string {
  return managedBlock(options)
}
