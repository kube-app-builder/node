/**
 * Small filesystem helpers shared by the transcript store and the project
 * indexes (SPEC §3.4: replacing a transcript is an atomic write).
 * @module @kab/node/transcripts/atomic
 */

import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/**
 * Replace a file atomically: write a sibling temp file, then rename it.
 * @param path - the destination.
 * @param text - the complete new contents.
 */
export async function replaceFile(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  await writeFile(temporary, text, 'utf8')
  try {
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}
