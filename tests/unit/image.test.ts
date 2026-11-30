/**
 * The image contract (SPEC §14.3, §6.3, §7.4).
 *
 * A container cannot be built from the unit suite, so this asserts the structure
 * the build depends on: one image, a pinned toolchain, a non-root user, the boot
 * order, the `never` permission pair, and — the point of the merge — that the
 * same image carries both the panel and the toolchain, with no Kubernetes client
 * anywhere.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../..')

/** The Dockerfile text. */
async function dockerfile(): Promise<string> {
  return await readFile(join(ROOT, 'Dockerfile'), 'utf8')
}

test('there is exactly one image, and it runs both roles from one tree', async () => {
  const text = await dockerfile()
  // The same image, both halves: the panel and the toolchain.
  assert.match(text, /COPY --chown=10001:10001 public \.\/public/)
  assert.match(text, /COPY --chown=10001:10001 src \.\/src/)
  assert.match(text, /unminimize/)
  assert.match(text, /code-server/)
  // One entrypoint, selected by KAB_ROLE rather than by a second build.
  assert.match(text, /ENTRYPOINT \["\/usr\/bin\/tini", "--", "\/opt\/node\/entrypoint\.sh"\]/)
  assert.match(text, /ENV KAB_ROLE=agent/)
})

test('the image carries no Kubernetes client (SPEC §10.2)', async () => {
  const text = await dockerfile()
  assert.doesNotMatch(text, /kubernetes\/client-node/)
  const manifest = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }
  // There are no runtime dependencies at all: the broker client and the gateway
  // are this repository's own code.
  assert.deepEqual(manifest.dependencies ?? {}, {})
  assert.deepEqual(Object.keys(manifest.devDependencies ?? {}).sort(), ['@types/node', 'typescript'])
})

test('every executable is pinned and the version is asserted', async () => {
  const text = await dockerfile()
  assert.match(text, /FROM ubuntu:24\.04/)
  assert.match(text, /FROM node:22\.\d+\.\d+-bookworm-slim AS node/)
  assert.match(text, /ARG CODE_SERVER_VERSION=4\.108\.2/)
  assert.match(text, /ARG CODE_SERVER_SHA256=0ef733848473519c77b16085ea9f3477374db162b24f6b12edf820b3e9478fa8/)
  assert.match(text, /sha256sum -c -/)
  assert.match(text, /ARG MISE_VERSION=2025\.\d+\.\d+/)
  assert.match(text, /jdx\/mise\/releases\/download\/v\$\{MISE_VERSION\}/)
  assert.match(text, /ARG DSH_VERSION=0\.2\.\d+(-rc\.\d+)?/)
  assert.match(text, /@deepseek-ai\/dsh@\$\{DSH_VERSION\}/)
})

test('the container is non-root, read-only, and writes only under /data and /workspace', async () => {
  const text = await dockerfile()
  assert.match(text, /USER 10001:10001/)
  assert.match(text, /VOLUME \["\/data", "\/workspace"\]/)
  // The binaries the children need are on PATH; the only writable roots are the
  // two the chart mounts.
  for (const variable of ['KAB_DATA_DIR=/data', 'KAB_WORKSPACE_DIR=/workspace']) {
    assert.ok(text.includes(variable), `the image sets ${variable}`)
  }
  assert.match(text, /HEALTHCHECK/)
})

test('the boot order is the contract (SPEC §6.3)', async () => {
  const entrypoint = await readFile(join(ROOT, 'opt/node/entrypoint.sh'), 'utf8')
  const mise = entrypoint.indexOf('mise install')
  const bootstrap = entrypoint.indexOf('bootstrap.d:')
  const gateway = entrypoint.indexOf('exec node')
  assert.ok(mise > -1, 'the entrypoint provisions the toolchain')
  assert.ok(bootstrap > mise, 'bootstrap.d runs after mise')
  assert.ok(gateway > bootstrap, 'the gateway starts after bootstrap.d')
  // A bootstrap failure is fatal: that is the only way a broken extension is seen.
  assert.match(entrypoint, /refusing to start/)
})

test('approval is never, in the image and in the profile (SPEC §7.4, AC-13)', async () => {
  const text = await dockerfile()
  assert.match(text, /DSH_PERMISSION_MODE=danger-full-access/)
  assert.doesNotMatch(text, /DSH_PERMISSION_MODE=ask/)
  const permission = JSON.parse(await readFile(join(ROOT, 'opt/node/profile/permission.json'), 'utf8')) as {
    sandbox: string
    approval: string
  }
  assert.deepEqual(permission, { sandbox: 'danger-full-access', approval: 'never' })
})

test('no shipped source imports a Kubernetes client or a reconciler', async () => {
  const skip = new Set(['node_modules', '.git', 'tests', 'public'])
  async function* walk(dir: string): AsyncGenerator<string> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) yield* walk(path)
      else yield path
    }
  }
  const offenders: string[] = []
  for await (const file of walk(ROOT)) {
    if (!/\.(ts|mjs|js|json)$/.test(file)) continue
    const body = await readFile(file, 'utf8')
    for (const pattern of [/@kubernetes\/client-node/, /from ['"]k8s/, /kubernetes-client/, /reconcileStatefulSet/]) {
      if (pattern.test(body)) offenders.push(`${file}: ${pattern}`)
    }
  }
  assert.deepEqual(offenders, [])
})
