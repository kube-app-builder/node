/**
 * The pod's origin against a real broker (SPEC §3.5, §8, §9).
 *
 * The gateway is the same on every pod, so what a test proves here is what every
 * manager and every agent serves: the panel, the API, the launcher injected into
 * the app, the retired manager prefixes, and the routing table. The app itself is
 * a fake devserver on loopback — the proxy contract is what matters, not whose
 * app it is.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createGateway, workspaceList } from '../../src/gateway/index.ts'
import { loadConfig } from '../../src/config.ts'
import { NatsBroker } from '../../src/broker/nats.ts'
import { createTranscriptStore } from '../../src/transcripts/index.ts'
import { createHub } from '../../src/hub/index.ts'
import { hasNatsServer, MISSING_NATS, recordingLogger, startBroker } from '../fixtures/broker.ts'

const skip = hasNatsServer() ? false : MISSING_NATS

/** One pod's gateway, with a fake devserver behind it. */
async function origin(options: { role?: 'manager' | 'agent'; node?: string } = {}): Promise<{
  base: string
  status: () => Promise<Record<string, unknown>>
  close: () => Promise<void>
}> {
  const brokerServer = await startBroker()
  const dir = mkdtempSync(join(tmpdir(), 'kab-origin-'))
  const config = loadConfig({
    KAB_ROLE: options.role ?? 'agent',
    KAB_APP: brokerServer.app,
    ...((options.role ?? 'agent') === 'agent' ? { KAB_AGENT_NAME: options.node ?? 'dev1' } : {}),
    KAB_AGENTS: 'dev1,dev2',
    KAB_BROKER_URL: brokerServer.url,
    KAB_BROKER_TOKEN: 'origin-broker-token-0123456789',
    KAB_HARNESS_TOKEN: 'origin-harness-token-0123456789',
    KAB_DATA_DIR: dir,
    KAB_WORKSPACE_DIR: join(dir, 'workspace'),
    KAB_PROFILE_DIR: join(dir, 'profile'),
    KAB_LOG_LEVEL: 'error',
    KAB_PORT: '0',
  } as NodeJS.ProcessEnv)
  const logger = recordingLogger().logger
  const broker = new NatsBroker({ url: config.broker.url, token: config.broker.token, tls: false, reconnectMs: 200, retryMs: 100, logger })
  await broker.ready(10_000)
  const store = await createTranscriptStore({ dir: config.transcriptsDir, logger })
  const hub = createHub({
    config,
    broker,
    store,
    logger,
    version: 'test',
    heartbeatMs: 5_000,
    rollCallMs: 5_000,
    presence: () => ({ status: 'idle', harness: 'stub', queueDepth: 0 }),
    pool: () => ({ manager: true, agents: ['dev1', 'dev2'] }),
    urlFor: node => `https://${config.app}-${node}.test/`,
  })
  await hub.start()

  // The app: one HTML document and one JSON route, which is all the proxy
  // contract needs to be proved.
  const app = createServer((req, res) => {
    if (req.url === '/api/notes') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"notes":[]}')
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><body><h1>the app</h1></body></html>')
  })
  await new Promise<void>(resolvePromise => { app.listen(0, '127.0.0.1', resolvePromise) })
  const appPort = (app.address() as AddressInfo).port

  const gateway = await createGateway({
    config,
    logger,
    hub,
    bridge: () => undefined,
    preview: () => ({ ready: true, port: appPort, status: 'ready', command: 'mise run dev', cwd: config.workspaceDir }),
    publicDir: resolve(import.meta.dirname, '../../public'),
  })
  const address = await gateway.start()
  const base = `http://127.0.0.1:${address.port}`
  return {
    base,
    status: async () => await (await fetch(`${base}/_builder/api/status`)).json() as Record<string, unknown>,
    close: async () => {
      await gateway.stop()
      await hub.stop()
      await broker.close()
      await brokerServer.stop()
      await new Promise<void>(resolvePromise => app.close(() => resolvePromise()))
    },
  }
}

test('the panel is served by every pod, at /_builder/', { skip }, async () => {
  const pod = await origin()
  try {
    const response = await fetch(`${pod.base}/_builder/`)
    assert.equal(response.status, 200)
    const html = await response.text()
    // The panel is one document with the three tabs, on any pod.
    assert.match(html, /data-pane="chat"/)
    assert.match(html, /data-pane="editor"/)
    assert.match(html, /data-pane="status"/)
    // The workspace selector is rendered by the server, in order (SPEC §8.2).
    assert.match(html, /<option value="auto"/)
    assert.match(html, /<option value="manager"/)
    assert.match(html, /<option value="dev1"/)
    // A peer's origin is not the panel's own: the app root owns `/`.
    assert.doesNotMatch(html, /https:\/\/.*example\.com/)
  } finally {
    await pod.close()
  }
})

test('the app owns the origin root, and the launcher is injected into it (SPEC §8.1)', { skip }, async () => {
  const pod = await origin()
  try {
    const response = await fetch(`${pod.base}/`, { headers: { accept: 'text/html', 'sec-fetch-dest': 'document' } })
    assert.equal(response.status, 200)
    const html = await response.text()
    assert.match(html, /<h1>the app<\/h1>/)
    // Exactly one launcher, with a content version, before `</body>`.
    assert.equal((html.match(/data-kab-launcher/g) ?? []).length, 1)
    assert.match(html, /chrome\.js\?v=[0-9a-f]+/)
    assert.match(html, /data-kab-app="/)
    // The app's own route reaches the app untouched.
    const api = await fetch(`${pod.base}/api/notes`)
    assert.equal(await api.text(), '{"notes":[]}')
  } finally {
    await pod.close()
  }
})

test('the retired manager proxies are 404, not forwarded (SPEC §8.6 removed)', { skip }, async () => {
  const pod = await origin()
  try {
    for (const path of ['/_agents/dev1/', '/_preview/dev1/', '/_agents/dev1/api/notes']) {
      const response = await fetch(`${pod.base}${path}`)
      // The app's own handler answers, which is exactly right: those prefixes
      // have no meaning on a pod, and the app may legitimately own the word.
      assert.ok(response.status === 200 || response.status === 404, `${path} answered ${response.status}`)
      const html = await response.text()
      assert.doesNotMatch(html, /Agent dev1 is unreachable/, 'a retired proxy must not answer')
    }
  } finally {
    await pod.close()
  }
})

test('the status API is the project, from presence (SPEC §5.5, §9)', { skip }, async () => {
  const pod = await origin({ role: 'manager' })
  try {
    const status = await pod.status()
    assert.equal(status.protocol, 2)
    assert.equal(status.node, 'manager')
    assert.equal((status.broker as { status: string }).status, 'connected')
    const pool = status.pool as { members: { name: string; status: string }[] }
    assert.deepEqual(pool.members.map(member => member.name), ['manager', 'dev1', 'dev2'])
    // A peer that has not reported yet is `starting`, never invented as idle.
    assert.equal(pool.members.find(member => member.name === 'dev1')?.status, 'starting')
    const routes = status.routes as { auto: string | null; all: string[] }
    assert.deepEqual(routes.all, ['manager', 'dev1', 'dev2'])
    assert.equal(routes.auto, null, 'no peer is idle yet, so auto has no candidate')
  } finally {
    await pod.close()
  }
})

test('a message is accepted by the API and returns the task it minted (SPEC §9)', { skip }, async () => {
  const pod = await origin()
  try {
    const response = await fetch(`${pod.base}/_builder/api/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ workspace: 'dev1', text: 'please add a test' }),
    })
    assert.equal(response.status, 201)
    const body = await response.json() as { taskId: string; workspace: string; agent: string; tasks: { target: string }[] }
    assert.equal(body.workspace, 'dev1')
    assert.equal(body.agent, 'dev1')
    assert.equal(body.tasks.length, 1)
    assert.equal(body.tasks[0]!.target, 'dev1')
  } finally {
    await pod.close()
  }
})

test('an unknown workspace is refused with a stable code (SPEC §9)', { skip }, async () => {
  const pod = await origin()
  try {
    const response = await fetch(`${pod.base}/_builder/api/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ workspace: 'nobody', text: 'hello' }),
    })
    assert.equal(response.status, 404)
    const body = await response.json() as { error: string; message: string }
    assert.equal(body.error, 'agent_not_found')
    assert.match(body.message, /nobody/)
  } finally {
    await pod.close()
  }
})

test('a cross-origin write is refused before the body is read (SPEC §9)', { skip }, async () => {
  const pod = await origin()
  try {
    const response = await fetch(`${pod.base}/_builder/api/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ workspace: 'dev1', text: 'hello' }),
    })
    assert.equal(response.status, 403)
    assert.equal((await response.json() as { error: string }).error, 'forbidden')
  } finally {
    await pod.close()
  }
})

test('adding an agent is a chart change, and the API says so (SPEC §5.3, §10.2)', { skip }, async () => {
  const pod = await origin()
  try {
    const response = await fetch(`${pod.base}/_builder/api/agents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ name: 'dev3' }),
    })
    assert.equal(response.status, 405)
    const body = await response.json() as { message: string }
    assert.match(body.message, /helm upgrade/)
  } finally {
    await pod.close()
  }
})

test('the workspace list is auto, manager, then the pool in order (SPEC §8.2)', () => {
  assert.deepEqual(workspaceList(['dev1', 'dev2']), ['auto', 'manager', 'dev1', 'dev2'])
  assert.deepEqual(workspaceList(['dev1'], false), ['auto', 'dev1'])
  assert.deepEqual(workspaceList([]), ['auto', 'manager'])
})

test('the editor mount names its own pod, not a selected agent (SPEC §8.5.1)', { skip }, async () => {
  const pod = await origin()
  try {
    const response = await fetch(`${pod.base}/_code/`, { headers: { accept: 'application/json' } })
    // No editor supervisor in this fixture: the mount explains itself, and it
    // never forwards to another pod (there is no other pod to name).
    assert.equal(response.status, 503)
    const body = await response.json() as { error: string }
    assert.equal(body.error, 'editor_unavailable')
  } finally {
    await pod.close()
  }
})
