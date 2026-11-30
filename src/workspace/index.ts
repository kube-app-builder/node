/**
 * The repository index, `repositories.json` (SPEC §5.2).
 *
 * One document lists every repository the project holds. The manager validates
 * it before use, keeps the last valid copy in `/data/state`, and surfaces an
 * invalid index as a status error rather than as an empty workspace — an agent
 * that sees no repositories must be told why, not left to guess.
 *
 * Phase 1 owns parse, validate, load, and the atomic write. The git sync loop
 * that consumes the index arrives in Phase 2; nothing here clones anything.
 * @module @kab/manager/workspace
 */

import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize } from 'node:path'
import { randomBytes } from 'node:crypto'

/** One repository entry. */
export interface RepositoryEntry {
  name: string
  url: string
  defaultBranch: string
  /** Path under `/workspace`; one segment or nested, never absolute. */
  path: string
  primary: boolean
}

/** A validated index. */
export interface RepositoryIndex {
  version: 1
  repositories: RepositoryEntry[]
}

/** One validation failure, addressed by JSON path inside the document. */
export interface ValidationError {
  /** Where the problem is: `version`, `repositories[0].name`, … */
  path: string
  message: string
}

/** Result of parsing a candidate document. */
export type ParseResult =
  | { ok: true; index: RepositoryIndex }
  | { ok: false; errors: ValidationError[] }

/** Where {@link loadIndex} found the index it returned. */
export type IndexSource = 'workspace' | 'last-known-good' | 'bootstrap' | 'empty'

/** What {@link loadIndex} returns. */
export interface LoadedIndex {
  index: RepositoryIndex
  source: IndexSource
  /** Validation errors from every candidate that was tried, newest first. */
  errors: ValidationError[]
  /** Source that produced an error, when the selected index is not the workspace one. */
  rejectedSource?: IndexSource
}

/** The empty index: no repository, nothing primary. */
export const EMPTY_INDEX: RepositoryIndex = { version: 1, repositories: [] }

/**
 * A git ref that is legal enough for `defaultBranch`.
 *
 * Deliberately conservative: it refuses everything `git check-ref-format`
 * refuses for a branch name *and* the shapes that are merely dangerous here —
 * a leading `-` would be parsed as an option by the fetch loop, and `..`,
 * `~`, `^`, `:`, `?`, `*`, `[`, `\` are revision syntax.
 */
export function isLegalBranchName(value: string): boolean {
  if (value === '' || value.length > 255) return false
  if (value.startsWith('-') || value.startsWith('/') || value.startsWith('.')) return false
  if (value.endsWith('/') || value.endsWith('.') || value.endsWith('.lock')) return false
  if (/\s/.test(value)) return false
  if (/[~^:?*[\\\u0000-\u001f\u007f]/.test(value)) return false
  if (value.includes('..') || value.includes('@{') || value.includes('//')) return false
  return true
}

/**
 * Why only `https://` URLs are accepted (SPEC §5.2).
 *
 * Git credentials come from the injected secret through a credential helper or
 * `GIT_ASKPASS` written at boot, so an `https` remote authenticates without the
 * image holding a key. `ssh://` and `git@host:…` would need a private key, a
 * `known_hosts`, and a non-interactive host-key policy the image does not own;
 * accepting them would either fail every clone or push a human into approving
 * a host key — and v2 has no approval path anywhere (SPEC §7.4). A plain
 * `http://` remote would send the credential in the clear.
 */
export function isHttpsUrl(value: string): boolean {
  if (!value.startsWith('https://')) return false
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  return url.protocol === 'https:' && url.hostname !== '' && url.username === '' && url.password === ''
}

/** A repository path under `/workspace`: relative, no `..`, no absolute. */
export function isLegalRepoPath(value: string): boolean {
  if (value === '' || value.startsWith('/') || isAbsolute(value)) return false
  if (/[\u0000-\u001f]/.test(value)) return false
  const segments = value.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) return false
  // Reject Windows-style separators and trailing whitespace, which `git` would
  // treat as part of the name and which a shell would not.
  if (value.includes('\\') || value.trim() !== value) return false
  return normalize(value) === value
}

/** DNS-1123 label, the rule for a repository name and an agent name. */
export function isDnsLabel(value: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value)
}

/**
 * Parse and validate one `repositories.json` document.
 * @param text - document text (file contents or the `KAB_REPOSITORIES` value).
 * @returns the validated index, or every error found.
 */
export function parseRepositories(text: string): ParseResult {
  const errors: ValidationError[] = []
  let candidate: unknown
  try {
    candidate = JSON.parse(text) as unknown
  } catch {
    return { ok: false, errors: [{ path: '$', message: 'the document is not valid JSON' }] }
  }
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    return { ok: false, errors: [{ path: '$', message: 'the document must be an object' }] }
  }
  const record = candidate as Record<string, unknown>
  if (record.version !== 1) {
    errors.push({ path: 'version', message: `must be 1 (got ${JSON.stringify(record.version)})` })
  }
  const rawList = record.repositories
  if (!Array.isArray(rawList)) {
    errors.push({ path: 'repositories', message: 'must be an array' })
    return { ok: false, errors }
  }
  if (rawList.length === 0) {
    // An empty index is legal (a project may be scaffolded empty), but it must
    // be an explicit empty array rather than a missing one.
    return errors.length === 0
      ? { ok: true, index: { version: 1, repositories: [] } }
      : { ok: false, errors }
  }

  const names = new Map<string, number>()
  const urls = new Map<string, number>()
  const paths = new Map<string, number>()
  let primaries = 0
  const repositories: RepositoryEntry[] = []

  rawList.forEach((entry, index) => {
    const at = `repositories[${index}]`
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      errors.push({ path: at, message: 'must be an object' })
      return
    }
    const fields = entry as Record<string, unknown>

    const name = fields.name
    if (typeof name !== 'string') {
      errors.push({ path: `${at}.name`, message: 'must be a string' })
    } else if (!isDnsLabel(name)) {
      errors.push({ path: `${at}.name`, message: `must be a DNS-1123 label (got ${JSON.stringify(name)})` })
    } else if (names.has(name)) {
      errors.push({ path: `${at}.name`, message: `duplicate name ${JSON.stringify(name)} (first at repositories[${names.get(name)}])` })
    } else {
      names.set(name, index)
    }

    const url = fields.url
    if (typeof url !== 'string') {
      errors.push({ path: `${at}.url`, message: 'must be a string' })
    } else if (!isHttpsUrl(url)) {
      errors.push({
        path: `${at}.url`,
        message: `must be an https:// URL with no embedded credentials (got ${JSON.stringify(redactUrl(url))})`,
      })
    } else if (urls.has(url)) {
      errors.push({ path: `${at}.url`, message: `duplicate url (first at repositories[${urls.get(url)}])` })
    } else {
      urls.set(url, index)
    }

    const branch = fields.defaultBranch
    if (typeof branch !== 'string') {
      errors.push({ path: `${at}.defaultBranch`, message: 'must be a string' })
    } else if (!isLegalBranchName(branch)) {
      errors.push({ path: `${at}.defaultBranch`, message: `must be a legal git branch name (got ${JSON.stringify(branch)})` })
    }

    const path = fields.path
    if (typeof path !== 'string') {
      errors.push({ path: `${at}.path`, message: 'must be a string' })
    } else if (!isLegalRepoPath(path)) {
      errors.push({ path: `${at}.path`, message: `must be a relative path under /workspace without ".." (got ${JSON.stringify(path)})` })
    } else if (paths.has(path)) {
      errors.push({ path: `${at}.path`, message: `duplicate path (first at repositories[${paths.get(path)}])` })
    } else {
      paths.set(path, index)
    }

    const primary = fields.primary
    if (typeof primary !== 'boolean') {
      errors.push({ path: `${at}.primary`, message: 'must be true or false' })
    } else if (primary) {
      primaries += 1
    }

    repositories.push({
      name: typeof name === 'string' ? name : '',
      url: typeof url === 'string' ? url : '',
      defaultBranch: typeof branch === 'string' ? branch : '',
      path: typeof path === 'string' ? path : '',
      primary: primary === true,
    })
  })

  if (primaries === 0) {
    errors.push({ path: 'repositories', message: 'exactly one repository must be primary: true (found none)' })
  } else if (primaries > 1) {
    errors.push({ path: 'repositories', message: `exactly one repository must be primary: true (found ${primaries})` })
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, index: { version: 1, repositories } }
}

/**
 * Mask the userinfo of a URL so a validation message can quote it safely.
 *
 * A string replace rather than a `URL` round-trip: `URL` percent-encodes the
 * replacement (`[redacted]` becomes `%5Bredacted%5D`), which reads as a bug in a
 * startup message. The credential is what matters, and it is gone either way.
 */
function redactUrl(value: string): string {
  const masked = value.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, '$1[redacted]@')
  return masked.length > 120 ? `${masked.slice(0, 120)}…` : masked
}

/** Format validation errors as one line, with their paths (SPEC §11 `repo_invalid`). */
export function formatErrors(errors: readonly ValidationError[]): string {
  return errors.map(error => `${error.path}: ${error.message}`).join('; ')
}

/** Serialize an index the way it is committed: field order, 2-space indent, trailing newline. */
export function serializeIndex(index: RepositoryIndex): string {
  const ordered = {
    version: 1,
    repositories: index.repositories.map(entry => ({
      name: entry.name,
      url: entry.url,
      defaultBranch: entry.defaultBranch,
      path: entry.path,
      primary: entry.primary,
    })),
  }
  return `${JSON.stringify(ordered, null, 2)}\n`
}

/**
 * Write one file atomically: a temp file in the same directory, `fsync`, rename,
 * then `fsync` the directory so the rename itself is durable.
 *
 * A reader therefore always sees either the whole old file or the whole new one.
 * A crash between the write and the rename leaves a `.tmp` file behind and the
 * target untouched, which is exactly what {@link loadIndex} is allowed to find.
 * @param path - destination.
 * @param text - exact bytes to persist.
 * @param options - `durable: false` skips both fsyncs (tests only).
 */
export async function writeTextAtomic(
  path: string,
  text: string,
  options: { durable?: boolean } = {},
): Promise<void> {
  const directory = dirname(path)
  await mkdir(directory, { recursive: true })
  const temporary = join(directory, `.${randomBytes(6).toString('hex')}.tmp`)
  const handle = await open(temporary, 'wx', 0o644)
  try {
    await handle.writeFile(text, 'utf8')
    if (options.durable !== false) await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
  if (options.durable !== false) {
    // Without this the rename can be lost while the file contents survive.
    const directoryHandle = await open(directory, 'r')
    try {
      await directoryHandle.sync()
    } catch {
      // Some filesystems refuse fsync on a directory; the rename still happened.
    } finally {
      await directoryHandle.close()
    }
  }
}

/**
 * Validate, then atomically replace an index file.
 * @param path - destination.
 * @param index - candidate index (validated again; a caller bug must not write junk).
 * @returns the written index.
 * @throws when validation fails; nothing is written in that case.
 */
export async function writeIndexAtomic(
  path: string,
  index: unknown,
  options: { durable?: boolean } = {},
): Promise<RepositoryIndex> {
  const result = parseRepositories(JSON.stringify(index))
  if (!result.ok) {
    throw new Error(`repositories: refusing to write an invalid index: ${formatErrors(result.errors)}`)
  }
  await writeTextAtomic(path, serializeIndex(result.index), options)
  return result.index
}

/** Read one candidate index file; `undefined` when it does not exist. */
async function readCandidate(path: string): Promise<{ text: string } | undefined | { readError: string }> {
  try {
    return { text: await readFile(path, 'utf8') }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    return { readError: (error as Error).message }
  }
}

/** Options for {@link loadIndex}. */
export interface LoadIndexOptions {
  /** `/workspace` — the live copy the user edits. */
  workspaceDir: string
  /** `/data/state` — where the last known good copy lives. */
  stateDir: string
  /** `KAB_REPOSITORIES`, already parsed (or `undefined`). */
  bootstrap?: unknown
}

/**
 * Load the index from the first source that yields a valid document.
 *
 * Order (SPEC §5.2 and §11): the workspace copy, then the last known good copy
 * in `/data/state`, then the `KAB_REPOSITORIES` bootstrap. Every candidate that
 * was rejected is reported, so an invalid workspace file is visible in
 * `/api/status` even while the manager serves the previous project.
 * @param options - directories and bootstrap document.
 * @returns the selected index, its source, and the rejected candidates' errors.
 */
export async function loadIndex(options: LoadIndexOptions): Promise<LoadedIndex> {
  const errors: ValidationError[] = []
  let rejectedSource: IndexSource | undefined

  const workspacePath = join(options.workspaceDir, 'repositories.json')
  const workspaceCandidate = await readCandidate(workspacePath)
  if (workspaceCandidate !== undefined) {
    if ('text' in workspaceCandidate) {
      const parsed = parseRepositories(workspaceCandidate.text)
      if (parsed.ok) {
        return {
          index: parsed.index,
          source: 'workspace',
          errors,
          ...(rejectedSource === undefined ? {} : { rejectedSource }),
        }
      }
      errors.push(...parsed.errors)
      rejectedSource = 'workspace'
    } else {
      errors.push({ path: '$', message: `the workspace index could not be read: ${workspaceCandidate.readError}` })
      rejectedSource = 'workspace'
    }
  }

  const lkgPath = join(options.stateDir, 'repositories.json')
  const lkgCandidate = await readCandidate(lkgPath)
  if (lkgCandidate !== undefined) {
    if ('text' in lkgCandidate) {
      const parsed = parseRepositories(lkgCandidate.text)
      if (parsed.ok) {
        return {
          index: parsed.index,
          source: 'last-known-good',
          errors,
          ...(rejectedSource === undefined ? {} : { rejectedSource }),
        }
      }
      errors.push(...parsed.errors.map(error => ({ path: `last-known-good:${error.path}`, message: error.message })))
      rejectedSource ??= 'last-known-good'
    } else {
      errors.push({ path: '$', message: `the last known good index could not be read: ${lkgCandidate.readError}` })
      rejectedSource ??= 'last-known-good'
    }
  }

  if (options.bootstrap !== undefined) {
    const parsed = parseRepositories(JSON.stringify(options.bootstrap))
    if (parsed.ok) {
      return {
        index: parsed.index,
        source: parsed.index.repositories.length === 0 ? 'empty' : 'bootstrap',
        errors,
        ...(rejectedSource === undefined ? {} : { rejectedSource }),
      }
    }
    errors.push(...parsed.errors.map(error => ({ path: `bootstrap:${error.path}`, message: error.message })))
    rejectedSource ??= 'bootstrap'
  }

  return {
    index: EMPTY_INDEX,
    source: 'empty',
    errors,
    ...(rejectedSource === undefined ? {} : { rejectedSource }),
  }
}


/**
 * The primary repository of an index.
 * It is the one the preview serves (SPEC §6.4); exactly one entry carries
 * `primary: true`, and an index with none is refused at validation time.
 * @param index - a validated index.
 * @returns the entry, or undefined for an empty index.
 */
export function primaryRepository(index: RepositoryIndex): RepositoryEntry | undefined {
  return index.repositories.find(entry => entry.primary)
}

/**
 * The absolute path of one repository's clone.
 * @param workspaceDir - the checkout root.
 * @param entry - an index entry.
 * @returns `<workspaceDir>/<entry.path>`.
 */
export function repositoryPath(workspaceDir: string, entry: RepositoryEntry): string {
  return join(workspaceDir, entry.path)
}
