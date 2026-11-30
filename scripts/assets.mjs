#!/usr/bin/env node
/**
 * The `assets` step (package.json `check`).
 *
 * v2 has no asset pipeline: the shell, the status page, and their CSS/JS are
 * served as written, there is no minifier in the image, and there is no
 * generated file to commit. The step exists because `check` is the same command
 * in every repository of the project, and it still does two useful things:
 *
 * 1. it fails if a file the gateway serves is missing, so a rename cannot ship
 *    a shell with a dead stylesheet; and
 * 2. it asserts the invariants the CSP depends on — no inline `<script>`, no
 *    `style=` attribute — before a browser ever loads the page.
 *
 * It writes nothing. That is deliberate: a build step that rewrites `public/`
 * would make the committed bytes differ from the served bytes.
 */

import { readFile, readdir } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const publicDir = join(root, 'public')

/**
 * Files the shell and the status page reference; a missing one is a broken page.
 *
 * `markdown.js` and `model.js` are the chat's renderer and state machine, loaded
 * before `app.js` by `index.html`. They are listed here because a rename that
 * forgot the document would leave a shell that loads and then throws on the
 * first message, which is exactly the failure this step exists to catch.
 * `chrome.js` is injected by the gateway rather than named by a document, so it
 * has no `src=` to check and needs this list to be covered at all.
 */
const REQUIRED = [
  'index.html',
  'status.html',
  'app.css',
  'app.js',
  'model.js',
  'markdown.js',
  'status.css',
  'status.js',
  // The launcher injected into the application page. It is not referenced by any
  // document under `public/` (the gateway injects the tag), so a rename that
  // forgot the injector would ship a launcher that never loads — which is exactly
  // the failure this list is here to catch.
  'chrome.js',
]

async function main() {
  const files = await readdir(publicDir).catch(() => [])
  const missing = REQUIRED.filter(name => !files.includes(name))
  if (missing.length > 0) {
    process.stderr.write(`assets: missing from public/: ${missing.join(', ')}\n`)
    process.exitCode = 1
    return
  }

  const problems = []
  // Every *file* a document loads must exist, so a page that references a module
  // nobody wrote fails here rather than in a browser console. A URL with a query
  // (`/_builder/?dock=1`) or a path the gateway serves (`/_builder/api/status`)
  // is not a file and is not checked here: the gateway's own contract tests own
  // those routes.
  for (const name of files.filter(file => file.endsWith('.html'))) {
    const html = await readFile(join(publicDir, name), 'utf8')
    for (const [, referenced] of html.matchAll(/(?:src|href)="\/_builder\/([^"?#]+)"/g)) {
      if (referenced === undefined || referenced === '') continue
      // `api/...` is the gateway's own JSON API, served by the gateway.
      if (referenced.startsWith('api/')) continue
      if (!files.includes(referenced)) problems.push(`${name}: references /_builder/${referenced}, which does not exist`)
    }
  }
  for (const name of files.filter(file => file.endsWith('.html'))) {
    const html = await readFile(join(publicDir, name), 'utf8')
    for (const match of html.matchAll(/<script\b([^>]*)>/gi)) {
      if (!/\bsrc\s*=/i.test(match[1] ?? '')) problems.push(`${name}: inline <script> (CSP script-src 'self')`)
    }
    if (/\sstyle\s*=/i.test(html)) problems.push(`${name}: style= attribute (CSP style-src 'self')`)
  }
  if (problems.length > 0) {
    process.stderr.write(`assets: the CSP forbids these:\n  ${problems.join('\n  ')}\n`)
    process.exitCode = 1
    return
  }

  let bytes = 0
  for (const name of REQUIRED) bytes += (await readFile(join(publicDir, name))).byteLength
  process.stdout.write(`assets: ${REQUIRED.length} files, ${bytes} bytes, nothing to build\n`)
}

await main()
