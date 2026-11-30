/**
 * The git credential material written at boot (SPEC §5.2, §10.4).
 *
 * `/workspace/.gitconfig` carries the clone identity and the credential helper;
 * `/workspace/.git-credentials` and the `GIT_ASKPASS` script carry the token.
 * All three are `0400`, owned by the manager's user, and rewritten on every boot
 * so a rotated secret takes effect without editing a clone.
 *
 * Two mechanisms are written because git offers two and neither alone is enough:
 * a `credential.helper store` file answers https requests without a TTY, and
 * `GIT_ASKPASS` answers the user/`password` prompts git falls back to. Neither
 * puts the token on a command line, in a URL, or in a log line: the token is
 * only ever an argument to a script git itself invokes.
 *
 * A repository's own `.git/config` is never touched. `--local` credentials
 * would be committed into the project's history on the next `git add .`; the
 * global-level config written here lives outside every worktree.
 * @module @kab/manager/workspace/credentials
 */

import { open, rename, unlink, mkdir, chmod } from 'node:fs/promises'
import { join } from 'node:path'
import type { GitCredentialSource } from '../config.ts'

/** Global-level git config file, relative to `/workspace`. */
export const GITCONFIG_NAME = '.gitconfig'

/** Credential store, relative to `/workspace`. 0400. */
export const GIT_CREDENTIALS_NAME = '.git-credentials'

/** Askpass script, relative to `/workspace`. 0400. */
export const ASKPASS_NAME = '.git-askpass'

/**
 * The executable half of the askpass pair.
 *
 * SPEC §5.2 requires the credential script to be `0400`, and an `0400` file
 * cannot be executed — so `GIT_ASKPASS` cannot point at it (verified on the
 * image's git 2.39.5: `fatal: cannot exec '/workspace/.git-askpass': Permission
 * denied`). This stub is `0555`, carries no secret of its own, and runs the
 * private script through `sh`, which needs only read permission.
 */
export const ASKPASS_RUNNER_NAME = '.git-askpass-run'

/** Mode every credential-bearing file gets (SPEC §5.2: `0400`). */
export const CREDENTIAL_MODE = 0o400

/** What {@link writeGitCredentials} produced. */
export interface WrittenCredentials {
  /** Absolute path of the `.gitconfig`. */
  gitconfig: string
  /** Absolute path of the executable askpass runner, when one was written. */
  askpass?: string
  /** Absolute path of the private (0400) script the runner executes. */
  privateAskpass?: string
  /** Absolute path of the credential store, when one was written. */
  store?: string
  /** The variable the token came from; never the token. */
  tokenEnv?: string
  /** Every path written, with its mode, for the boot log (paths only, no values). */
  files: { path: string; mode: number }[]
}

/**
 * Write one credential file atomically.
 *
 * The temp file is created with the final mode, so there is no window in which
 * a credential sits in a world-readable file between `open` and `chmod` — the
 * reason this does not reuse the plain atomic-write helper.
 * @param path - destination.
 * @param text - file contents.
 * @param mode - final permission bits.
 */
/** Mode of the executable askpass runner: readable and executable, no write. */
export const EXECUTABLE_MODE = 0o555

/**
 * Write a file that must be executable but carries no secret.
 *
 * Separate from {@link writePrivate} because the mode is part of the contract:
 * SPEC §5.2 pins the credential file at `0400`, and git needs a program it can
 * exec, so the two cannot be the same file.
 */
async function writeExecutable(path: string, text: string): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`
  const handle = await open(temporary, 'w', EXECUTABLE_MODE)
  try {
    await handle.chmod(EXECUTABLE_MODE)
    await handle.writeFile(text, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temporary, path)
}

async function writePrivate(path: string, text: string, mode: number): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`
  const handle = await open(temporary, 'w', mode)
  try {
    await handle.chmod(mode)
    await handle.writeFile(text, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
  // rename keeps the temp file's mode, but a pre-existing destination could
  // have other bits; assert what SPEC §5.2 requires rather than assume.
  await chmod(path, mode)
}

/** Quote one value for a git config file. */
function configValue(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

/**
 * The `.gitconfig` text for a workspace.
 * @param workspaceDir - the checkout root.
 * @param options - whether a credential store was written.
 * @returns the file contents.
 */
export function renderGitConfig(
  workspaceDir: string,
  options: { hasStore: boolean; username: string },
): string {
  const lines = [
    '# Written by the Kube App Builder manager at boot (SPEC §5.2). Do not edit:',
    '# it is regenerated on every start, and it carries no credential itself.',
    '[user]',
    '\tname = Kube App Builder',
    '\temail = manager@kube-app-builder.invalid',
    '[safe]',
    `\tdirectory = ${configValue(workspaceDir)}`,
    '\t# Every clone under /workspace is operated on by the manager and by an',
    '\t# agent running as the same uid; a ownership warning would abort a fetch.',
    '\tdirectory = *',
    '[init]',
    '\tdefaultBranch = main',
    '[core]',
    '\thooksPath = /dev/null',
    '\t# progress output is noise in a sync log that only reports one line per repo.',
    '\t# A credential helper answers https without a TTY; ASKPASS covers the',
    '\t# user/password fallback. Neither writes a token into a command line.',
    ...(options.hasStore
      ? ['[credential]', '\thelper = "store --file /workspace/.git-credentials"']
      : []),
    '[http]',
    '\tfollowRedirects = true',
    '[url "https://github.com/"]',
    '\tinsteadOf = "gh://"',
  ]
  return `${lines.join('\n')}\n`
}

/**
 * The askpass script: one `#!/bin/sh` that answers the two prompts git asks.
 *
 * The prompt arrives as `$1`, either "Username for 'https://…':" or
 * "Password for 'https://…':". The script prints the username or the token
 * without echoing it, and never writes it anywhere.
 * @param username - the https username.
 * @returns the script text.
 */
export function renderAskpass(username: string): string {
  return [
    '#!/bin/sh',
    '# Written by the Kube App Builder manager at boot (SPEC §5.2). Mode 0400.',
    '# git calls this with the prompt as $1; the answer goes to stdout and nothing',
    '# is logged. The token is read from the credential store next to this file.',
    'case "$1" in',
    `  Username*|username*) printf '%s\\n' ${shellQuote(username)} ;;`,
    '  *)',
    `     hex=$(sed -n 's|^https://[^:]*:\\([^@]*\\)@.*|\\1|p' "$(dirname "$0")/.git-credentials" 2>/dev/null | head -1)`,
    '     if [ -n "$hex" ]; then printf "%s\\n" "$hex"; exit 0; fi',
    '     printf "\\n"; exit 1 ;;',
    'esac',
    '',
  ].join('\n')
}

/**
 * The executable askpass runner: no secret, mode 0555.
 * @returns the script text.
 */
export function renderAskpassRunner(): string {
  return [
    '#!/bin/sh',
    '# Written by the Kube App Builder manager at boot.',
    '#',
    '# GIT_ASKPASS must be executable and the file that holds the answer must be',
    '# 0400 (SPEC §5.2), so the two are separate: this program reads the private',
    '# script through `sh` and forwards its output. It contains no credential.',
    'exec sh "$(dirname "$0")/.git-askpass" "$@"',
    '',
  ].join('\n')
}

/** Single-quote a value for `sh`. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * The credential store line for one token, or a comment when there is none.
 * @param token - the secret.
 * @param username - https username.
 * @returns one line.
 */
export function renderCredentialStore(token: string, username: string): string {
  // A token with a newline would end the line early; the config parser rejects
  // nothing here, so refuse the shape rather than write a second entry.
  const safe = token.replace(/[\r\n]/g, '')
  return `https://${username}:${safe}@github.com\n`
}

/**
 * Write the git credential material into a workspace.
 *
 * Without a token, `.gitconfig` is still written (the clone identity and the
 * safe-directory rule), and a stale credential store from a previous boot is
 * removed: a rotated-away token must not keep working.
 * @param workspaceDir - `/workspace`.
 * @param source - the resolved credential source.
 * @returns the paths written, for a log line that carries no value.
 */
export async function writeGitCredentials(
  workspaceDir: string,
  source: GitCredentialSource,
  _extraEnv: Record<string, string> = {},
): Promise<WrittenCredentials> {
  await mkdir(workspaceDir, { recursive: true })
  const gitconfig = join(workspaceDir, GITCONFIG_NAME)
  const store = join(workspaceDir, GIT_CREDENTIALS_NAME)
  const askpass = join(workspaceDir, ASKPASS_NAME)
  const runner = join(workspaceDir, ASKPASS_RUNNER_NAME)
  const files: { path: string; mode: number }[] = []

  if (source.token === undefined) {
    await unlink(store).catch(() => {})
    await unlink(askpass).catch(() => {})
    await unlink(runner).catch(() => {})
    await writePrivate(gitconfig, renderGitConfig(workspaceDir, { hasStore: false, username: source.username }), CREDENTIAL_MODE)
    files.push({ path: gitconfig, mode: CREDENTIAL_MODE })
    return { gitconfig, files }
  }

  await writePrivate(store, renderCredentialStore(source.token, source.username), CREDENTIAL_MODE)
  await writePrivate(askpass, renderAskpass(source.username), CREDENTIAL_MODE)
  // `GIT_ASKPASS` must be an executable program and SPEC §5.2 pins the file that
  // holds the answer at 0400 — an unexecutable file. So the executable half is a
  // separate stub, mode 0555, that carries nothing secret and runs the private
  // script through `sh`. Verified against the image's git 2.39.5, which execs
  // GIT_ASKPASS directly and reports `Permission denied` on a 0400 file.
  await writeExecutable(runner, renderAskpassRunner())
  await writePrivate(gitconfig, renderGitConfig(workspaceDir, { hasStore: true, username: source.username }), CREDENTIAL_MODE)
  files.push(
    { path: store, mode: CREDENTIAL_MODE },
    { path: askpass, mode: CREDENTIAL_MODE },
    { path: runner, mode: EXECUTABLE_MODE },
    { path: gitconfig, mode: CREDENTIAL_MODE },
  )
  return {
    gitconfig,
    // The runner is what git may execute; the private script stays 0400.
    askpass: runner,
    privateAskpass: askpass,
    store,
    ...(source.tokenEnv === undefined ? {} : { tokenEnv: source.tokenEnv }),
    files,
  }
}

/**
 * The `GIT_ASKPASS` path for a workspace, when the material exists.
 * @param workspaceDir - `/workspace`.
 * @returns the script path.
 */
export function askpassPath(workspaceDir: string): string {
  return join(workspaceDir, ASKPASS_RUNNER_NAME)
}
