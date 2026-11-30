/**
 * One origin, one image (SPEC §3.5, §7.5, §8, §9).
 *
 * Every pod serves the same gateway. What changes with the role is which
 * components exist behind it, never which routes it answers:
 *
 * | Match | Every pod | Notes |
 * |---|---|---|
 * | `/_builder/` | the panel: chat, editor, status | one document, framed by the launcher |
 * | `/_builder/api/*` | the JSON API (§9) | reads the hub; writes reach the broker |
 * | `/_builder/health` | a small health document | the container probe |
 * | `/_harness/*` | the local bridge (§6.5) | one protocol, every pod |
 * | `/_ui/*` | the harness's own web UI | proxied with a server-minted cookie |
 * | `/_dsh/*` | the harness UI alias | kept from v2's contract |
 * | `/_code/*` | the local code-server | started by the first open (§8.5.1) |
 * | everything else | the preview devserver | the app owns the origin root (§8.1) |
 *
 * There is no `/_agents/*` and no `/_preview/*`: a manager-only proxy would be
 * the one central path the distributed design removes. A conversation reaches
 * another pod through the broker, and its app through that pod's own host.
 * @module @kab/node/gateway/server
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { readFile } from 'node:fs/promises'
import { extname, normalize, resolve, sep } from 'node:path'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import type { NodeConfig } from '../config.ts'
import type { SinkLogger } from '../log.ts'
import { isSameOrigin, readJson, sendError, sendJson, sendText, shortId } from '../http-util.ts'
import type { Hub, HubStatus, PoolMember, SubmitResult } from '../hub/index.ts'
import { HubError } from '../hub/index.ts'
import type { SyncService } from '../workspace/service.ts'
import type { BridgePort } from '../realm/index.ts'
import { createPreview, type PreviewMount } from './preview.ts'
import { classifyPath, contentTypeFor, assetPath } from './routes.ts'
import type { HarnessUi } from './harness-ui.ts'

/** Version reported by the API when the caller does not pass one. */
export const NODE_VERSION = '2.1.0-phase7'

/** Security headers every response carries. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  // The shell ships no inline script and no inline style, which is what lets
  // this policy stay strict (asserted by scripts/assets.mjs).
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; "
    + "img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'",
}

/** The heartbeat interval of the panel's SSE stream, in milliseconds. */
export const SSE_HEARTBEAT_MS = 25_000

/** What the gateway needs. */
export interface GatewayOptions {
  config: NodeConfig
  logger: SinkLogger
  hub: Hub
  /** The local bridge, for `/_harness/*` and the realm's state. */
  bridge: () => BridgePort | undefined
  /** The bridge's HTTP handler, mounted verbatim (SPEC §6.5). */
  bridgeHandler?: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  /** The harness's own UI, when the driver has one. */
  ui?: HarnessUi
  /** The repository sync service, for the status document and `POST /repos`. */
  sync?: SyncService
  /** Whether the preview devserver is ready, and where. */
  preview: () => { ready: boolean; port: number; status: string; command: string; lastError?: string; tail?: readonly string[]; cwd: string }
  /** The editor, when this pod runs one. */
  editor?: {
    state: { status: string; port: number; reason?: string }
    ensure: () => Promise<{ status: string; port: number; reason?: string }>
  }
  /** The public directory holding the panel. */
  publicDir?: string
  version?: string
  /** Clock, injectable for tests. */
  now?: () => Date
  /** Skip the launcher injection (tests that read the app's own bytes). */
  injectLauncher?: boolean
}

/** One pooled SSE connection. */
interface Stream {
  timer: NodeJS.Timeout
  res: ServerResponse
}

/** The assembled gateway. */
export interface Gateway {
  server: Server
  start(): Promise<{ port: number; host: string }>
  stop(): Promise<void>
  status(): HubStatus
}

/** The default asset root, resolved from this module rather than `process.cwd()`. */
export function defaultPublicDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../public')
}

/** Escape a value for an HTML text node or a double-quoted attribute. */
export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/** The workspace selector's options, in order (SPEC §8.2). */
export function renderWorkspaceOptions(nodes: readonly string[], selected = 'auto'): string {
  return nodes
    .map(name => `<option value="${escapeHtml(name)}"${name === selected ? ' selected' : ''}>${escapeHtml(name)}</option>`)
    .join('\n          ')
}

/**
 * The workspaces a project offers: `auto`, then `manager`, then the pool.
 *
 * `all` is a target, not a workspace: it is offered by the composer as a second
 * way to address the project, and a conversation it produces is grouped under
 * the pod that ran each part of it (SPEC §8.2).
 * @param pool - the pool, in chart order.
 * @param hasManager - whether the manager is a member of the pool.
 * @returns the ordered workspace ids.
 */
export function workspaceList(pool: readonly string[], hasManager = true): string[] {
  const out = ['auto']
  if (hasManager && !pool.includes('manager')) out.push('manager')
  for (const name of pool) {
    if (name === 'manager' && out.includes('manager')) continue
    out.push(name)
  }
  return out
}

/** Fill the shell's tokens. */
export function renderShell(
  html: string,
  values: {
    app: string
    node: string
    role: string
    title: string
    version: string
    workspaces: readonly string[]
    selected?: string
    workspaceDir?: string
    primaryRepo?: string
  },
): string {
  return html
    .replaceAll('{{APP}}', escapeHtml(values.app))
    .replaceAll('{{NODE}}', escapeHtml(values.node))
    .replaceAll('{{ROLE}}', escapeHtml(values.role))
    .replaceAll('{{TITLE}}', escapeHtml(values.title))
    .replaceAll('{{VERSION}}', escapeHtml(values.version))
    .replaceAll('{{WORKSPACE_OPTIONS}}', renderWorkspaceOptions(values.workspaces, values.selected ?? 'auto'))
    .replaceAll('{{WORKSPACE_DIR}}', escapeHtml(values.workspaceDir ?? '/workspace'))
    .replaceAll('{{PRIMARY_REPO}}', escapeHtml(values.primaryRepo ?? ''))
}

/** Resolve an asset path, refusing escapes. */
export function resolveAsset(root: string, relative: string): string | undefined {
  const base = resolve(root)
  const full = resolve(base, relative)
  if (full !== base && !full.startsWith(`${base}${sep}`)) return undefined
  return full
}

/** Compute the launcher's content version from the file the gateway serves. */
export async function launcherVersion(publicDir: string): Promise<string> {
  try {
    return createHash('sha256').update(await readFile(resolve(publicDir, 'chrome.js'))).digest('hex').slice(0, 12)
  } catch {
    return NODE_VERSION
  }
}

/**
 * Build the gateway.
 * @param options - configuration, hub, bridge, and the local components.
 * @returns the gateway, not yet listening.
 */
export async function createGateway(options: GatewayOptions): Promise<Gateway> {
  const { config, logger, hub } = options
  const publicDir = options.publicDir ?? defaultPublicDir()
  const version = options.version ?? NODE_VERSION
  const now = options.now ?? (() => new Date())
  const startedAt = Date.now()
  const launcher = await launcherVersion(publicDir)
  const preview: PreviewMount = createPreview({
    app: config.app,
    logger,
    preview: options.preview,
    launcherVersion: launcher,
    publicDir,
    injectLauncher: options.injectLauncher !== false,
  })
  const streams = new Set<Stream>()

  /** The workspace list this project declares. */
  function workspaces(): string[] {
    const members = hub.members()
    return workspaceList(members.filter(member => member.role === 'agent').map(member => member.name), members.some(member => member.role === 'manager'))
  }

  function selectedWorkspace(): string {
    return config.nodeId
  }

  async function sendShell(res: ServerResponse, selected = 'auto'): Promise<void> {
    const status = hub.status()
    const primary = primaryRepoPath()
    const html = renderShell(await readFile(resolve(publicDir, 'index.html'), 'utf8'), {
      app: config.app,
      node: config.nodeId,
      role: config.role,
      title: config.app,
      version,
      workspaces: workspaces(),
      selected,
      workspaceDir: config.workspaceDir,
      primaryRepo: primary,
    })
    sendText(res, 200, 'text/html; charset=utf-8', html, { 'cache-control': 'no-store' })
    void status
  }

  /** The standalone status page: the same tokens, no composer. */
  async function sendStatusPage(res: ServerResponse): Promise<void> {
    const html = renderShell(await readFile(resolve(publicDir, 'status.html'), 'utf8'), {
      app: config.app,
      node: config.nodeId,
      role: config.role,
      title: config.app,
      version,
      workspaces: workspaces(),
    })
    sendText(res, 200, 'text/html; charset=utf-8', html, { 'cache-control': 'no-store' })
  }

  function primaryRepoPath(): string {
    const repositories = options.sync?.snapshot().loaded.index.repositories ?? []
    return repositories.find(entry => entry.primary)?.path ?? ''
  }

  async function handleStatic(req: IncomingMessage, res: ServerResponse, rest: string): Promise<void> {
    const method = req.method ?? 'GET'
    if (method !== 'GET' && method !== 'HEAD') {
      sendError(res, 405, 'invalid_request', 'Static assets are read with GET.')
      return
    }
    const relative = assetPath(rest)
    if (relative === undefined) {
      sendError(res, 404, 'invalid_request', `No asset at ${rest}.`)
      return
    }
    if (relative === 'index.html') {
      await sendShell(res)
      return
    }
    if (relative === 'status.html') {
      await sendStatusPage(res)
      return
    }
    const file = resolveAsset(publicDir, relative)
    if (file === undefined) {
      sendError(res, 404, 'invalid_request', `No asset at ${rest}.`)
      return
    }
    let body: Buffer
    try {
      body = await readFile(file)
    } catch {
      sendError(res, 404, 'invalid_request', `No asset at ${rest}.`)
      return
    }
    res.writeHead(200, {
      'content-type': contentTypeFor(relative),
      'content-length': String(body.byteLength),
      // HTML is the shell and must not be cached; an asset is safe to revalidate.
      'cache-control': contentTypeFor(relative).startsWith('text/html') ? 'no-store' : 'no-cache',
    })
    res.end(method === 'HEAD' ? undefined : body)
  }

  // ------------------------------------------------------------ the JSON API

  /** Read one JSON body, mapping a parse failure onto `invalid_request`. */
  async function body<T>(req: IncomingMessage): Promise<T> {
    try {
      return await readJson<T>(req)
    } catch (error) {
      throw new HubError('invalid_request', (error as Error).message, 400)
    }
  }

  function requireWrite(req: IncomingMessage, res: ServerResponse): boolean {
    if (isSameOrigin(req, req.headers.host ?? '')) return true
    sendError(res, 403, 'forbidden', 'Writes must come from the same origin (SPEC §9).')
    return false
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, rest: string, url: URL): Promise<void> {
    const method = req.method ?? 'GET'
    const parts = rest.split('/').filter(segment => segment !== '').map(segment => {
      try {
        return decodeURIComponent(segment)
      } catch {
        return segment
      }
    })
    try {
      if (rest === '/stream' && method === 'GET') {
        openStream(req, res, url.searchParams)
        return
      }
      if (parts.length === 1 && parts[0] === 'status' && (method === 'GET' || method === 'HEAD')) {
        sendJson(res, 200, hub.status())
        return
      }
      if (parts.length === 1 && parts[0] === 'agents') {
        if (method === 'GET' || method === 'HEAD') {
          sendJson(res, 200, {
            agents: hub.members(),
            maxAgents: config.maxAgents,
            counts: hub.counts(),
            workspaces: workspaces(),
          })
          return
        }
        // Adding or removing an agent is a chart change now: the pool is the
        // Helm release's StatefulSets, and a pod has no RBAC to create one
        // (SPEC §10.2). The API says so in as many words instead of pretending.
        sendError(
          res,
          405,
          'invalid_request',
          'The agent pool is declared by the chart (agents.names) and reconciled by Helm; a pod holds no Kubernetes rights, so add or remove an agent with `helm upgrade` (SPEC §5.3, §10.2).',
        )
        return
      }
      if (parts.length >= 2 && parts[0] === 'agents' && parts[2] === 'status' && (method === 'GET' || method === 'HEAD')) {
        const member = hub.members().find(entry => entry.name === parts[1])
        if (member === undefined) throw new HubError('agent_not_found', `no agent ${JSON.stringify(parts[1])}`, 404)
        sendJson(res, 200, member)
        return
      }
      if (parts.length === 1 && parts[0] === 'repos') {
        if (method === 'GET' || method === 'HEAD') {
          const status = hub.status()
          sendJson(res, 200, status.repositories)
          return
        }
        if (method === 'POST') {
          if (!requireWrite(req, res)) return
          if (options.sync === undefined) {
            sendError(res, 503, 'repo_invalid', 'This pod has no repository index to write.')
            return
          }
          const payload = await body<{ name?: unknown; url?: unknown; defaultBranch?: unknown }>(req)
          try {
            const registered = await options.sync.register({
              name: payload.name,
              url: payload.url,
              defaultBranch: payload.defaultBranch,
            })
            sendJson(res, 201, { repository: registered.entry, sync: registered.sync })
          } catch (error) {
            const failure = error as { code?: string; message?: string; status?: number; details?: unknown }
            sendError(res, failure.status ?? 400, failure.code ?? 'repo_invalid', failure.message ?? String(error), failure.details === undefined ? undefined : { errors: failure.details })
          }
          return
        }
        sendError(res, 405, 'invalid_request', 'The repository index is read with GET and appended with POST.')
        return
      }
      if (parts.length === 2 && parts[0] === 'repos' && parts[1] === 'sync' && method === 'POST') {
        if (!requireWrite(req, res)) return
        if (options.sync === undefined) {
          sendError(res, 503, 'repo_invalid', 'This pod has no repository index to sync.')
          return
        }
        const result = await options.sync.syncNow()
        sendJson(res, 200, result)
        return
      }
      if (parts.length === 1 && parts[0] === 'messages') {
        if (method === 'GET' || method === 'HEAD') {
          const limitRaw = url.searchParams.get('limit')
          const afterRaw = url.searchParams.get('after')
          const limit = limitRaw === null ? 50 : Number(limitRaw)
          const after = afterRaw === null ? 0 : Number(afterRaw)
          if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
            sendError(res, 400, 'invalid_request', 'limit must be an integer in [1, 500] (SPEC §9).')
            return
          }
          if (!Number.isInteger(after) || after < 0) {
            sendError(res, 400, 'invalid_request', 'after must be a non-negative integer (SPEC §9).')
            return
          }
          const workspace = url.searchParams.get('workspace') ?? undefined
          const agent = url.searchParams.get('agent') ?? undefined
          const history = await hub.history({
            ...(workspace === undefined ? {} : { workspace }),
            ...(agent === undefined ? {} : { agent }),
            after,
            limit,
          })
          sendJson(res, 200, {
            messages: history.conversations.map(conversation => ({
              taskId: conversation.taskId,
              workspace: conversation.workspace,
              agent: conversation.agent,
              state: conversation.state,
              text: conversation.text,
              createdAt: conversation.createdAt,
              ...(conversation.settledAt === undefined ? {} : { settledAt: conversation.settledAt }),
              ...(conversation.code === undefined ? {} : { code: conversation.code }),
              events: conversation.events.length,
              local: conversation.local,
            })),
            transcripts: history.conversations.map(conversation => ({
              taskId: conversation.taskId,
              workspace: conversation.workspace,
              agent: conversation.agent,
              state: conversation.state,
              request: conversation.text,
              events: conversation.events,
              ...(conversation.code === undefined ? {} : { error: conversation.code }),
            })),
            next: history.next,
          })
          return
        }
        if (method === 'POST') {
          if (!requireWrite(req, res)) return
          const payload = await body<{ workspace?: unknown; text?: unknown }>(req)
          const workspace = typeof payload.workspace === 'string' && payload.workspace !== '' ? payload.workspace : 'auto'
          if (typeof payload.text !== 'string' || payload.text.trim() === '') {
            throw new HubError('invalid_request', 'The body must carry a non-empty "text".', 400)
          }
          const result: SubmitResult = await hub.submit(workspace, payload.text)
          sendJson(res, result.queued ? 202 : 201, result)
          return
        }
      }
      if (parts.length === 2 && parts[0] === 'tasks' && (method === 'GET' || method === 'HEAD')) {
        const conversation = await hub.conversation(parts[1] as string)
        if (conversation === undefined) throw new HubError('agent_not_found', `no task ${JSON.stringify(parts[1])}`, 404)
        sendJson(res, 200, conversation)
        return
      }
      if (parts.length === 3 && parts[0] === 'tasks' && parts[2] === 'cancel' && method === 'POST') {
        if (!requireWrite(req, res)) return
        const cancelled = await hub.cancel(parts[1] as string)
        if (cancelled === undefined) throw new HubError('agent_not_found', `no task ${JSON.stringify(parts[1])}`, 404)
        sendJson(res, 200, cancelled)
        return
      }
      if (parts.length === 2 && parts[0] === 'harness' && parts[1] === 'reset' && method === 'POST') {
        if (!requireWrite(req, res)) return
        const reset = (options as GatewayOptions & { resetHarness?: () => Promise<{ sessionId: string }> }).resetHarness
        if (reset === undefined) throw new HubError('harness_error', 'this pod has no harness session to reset', 503)
        sendJson(res, 200, await reset())
        return
      }
      sendError(res, 404, 'invalid_request', `No API route at /_builder/api${rest}.`)
    } catch (error) {
      if (res.headersSent) return
      if (error instanceof HubError) {
        sendError(res, error.status, error.code, error.message)
        return
      }
      const failure = error as { code?: string; message?: string; status?: number }
      logger.warn({
        event: 'api.error',
        message: `${method} /_builder/api${rest}: ${failure.message ?? String(error)}`,
      })
      sendError(res, failure.status ?? 500, failure.code ?? 'invalid_request', failure.message ?? (error as Error).message)
    }
  }

  // ------------------------------------------------------------------- SSE

  function openStream(req: IncomingMessage, res: ServerResponse, query: URLSearchParams): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write('retry: 5000\n\n')
    const streamId = `stream-${shortId()}`
    const send = (event: string, data: unknown, eventId?: string): void => {
      if (res.writableEnded) return
      const lines = [`event: ${event}`]
      if (eventId !== undefined) lines.push(`id: ${eventId}`)
      lines.push(`data: ${JSON.stringify(data)}`)
      res.write(`${lines.join('\n')}\n\n`)
    }
    const headerCursor = req.headers['last-event-id']
    const cursor = (typeof headerCursor === 'string' ? headerCursor : undefined)
      ?? query.get('lastEventId')
      ?? query.get('last-event-id')
      ?? undefined
    send('hello', { streamId, app: config.app, node: config.nodeId, role: config.role, version, time: now().toISOString() })
    if (cursor !== undefined && cursor !== '') {
      void (async () => {
        const replay = await hub.replay(cursor).catch(() => undefined)
        if (replay === undefined) {
          send('reset', { streamId, reason: 'unknown_event_id', lastEventId: cursor, time: now().toISOString() })
          return
        }
        for (const event of replay.events) {
          send('task-event', { taskId: replay.taskId, ...event }, `${replay.taskId}:${event.seq}`)
        }
      })()
    }
    const timer = setInterval(() => {
      if (res.writableEnded) return
      res.write(`event: ping\ndata: ${JSON.stringify({ time: now().toISOString() })}\n\n`)
    }, SSE_HEARTBEAT_MS)
    timer.unref?.()
    const stream: Stream = { timer, res }
    streams.add(stream)
    const unsubscribe = hub.subscribe({ send })
    const close = (): void => {
      clearInterval(timer)
      unsubscribe()
      streams.delete(stream)
    }
    req.on('close', close)
    res.on('close', close)
    res.on('error', close)
  }

  // --------------------------------------------------------------- routing

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://node.invalid')
    const classified = classifyPath(url.pathname)
    switch (classified.owner) {
      case 'builder':
        await handleStatic(req, res, classified.rest)
        return
      case 'api':
        await handleApi(req, res, classified.rest, url)
        return
      case 'harness': {
        const bridge = options.bridgeHandler
        if (bridge === undefined) {
          sendError(res, 503, 'harness_error', 'This pod has no bridge mounted.')
          return
        }
        await bridge(req, res)
        return
      }
      case 'dsh':
      case 'ui': {
        if (options.ui === undefined) {
          sendError(res, 503, 'harness_error', 'The harness renders no web UI in this pod (SPEC §7.1); the panel renders the bridge events.')
          return
        }
        await options.ui.handle(req, res, url.pathname)
        return
      }
      case 'code':
        await handleEditor(req, res, classified.rest)
        return
      case 'app':
        await preview.handle(req, res, classified.rest)
        return
      default:
        sendError(res, 404, 'invalid_request', `No route at ${url.pathname} on this origin. The panel is at /_builder/.`)
    }
  }

  /** `/_code/*`: start code-server on first use, then forward to it. */
  async function handleEditor(req: IncomingMessage, res: ServerResponse, rest: string): Promise<void> {
    const editor = options.editor
    // A pod with no editor (the manager runs none unless the chart gives it one)
    // explains itself in the shape the caller asked for: a document for a
    // navigation, JSON for a probe (SPEC §8.1: never a blank frame).
    const unavailable = (): void => {
      const acceptsHtml = typeof req.headers.accept === 'string' && req.headers.accept.includes('text/html')
      const reason = 'code-server is not configured in this pod; the chat and the preview keep working.'
      if (acceptsHtml) {
        sendText(res, 503, 'text/html; charset=utf-8', `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Editor</title></head><body>
<p>${escapeHtml(reason)}</p></body></html>`)
        return
      }
      sendJson(res, 503, { error: 'editor_unavailable', status: 'disabled', message: reason })
    }
    if (editor === undefined) {
      unavailable()
      return
    }
    const state = await editor.ensure().catch((error: unknown) => ({
      status: 'failed',
      port: editor.state.port,
      reason: (error as Error).message,
    }))
    if (state.status !== 'running') {
      const reason = state.reason ?? 'code-server is not available.'
      const acceptsHtml = typeof req.headers.accept === 'string' && req.headers.accept.includes('text/html')
      if (acceptsHtml) {
        sendText(res, 503, 'text/html; charset=utf-8', `<!doctype html><html lang="en"><head><meta charset="utf-8">
${state.status === 'starting' ? '<meta http-equiv="refresh" content="1">' : ''}<title>Editor</title></head><body>
<p>${escapeHtml(reason)}</p></body></html>`, state.status === 'starting' ? { refresh: '1' } : {})
        return
      }
      sendJson(res, 503, { error: 'editor_unavailable', status: state.status, message: reason })
      return
    }
    req.url = rest === '' ? '/' : rest
    await preview.forward(req, res, { host: '127.0.0.1', port: state.port })
  }

  const server = createServer((req, res) => {
    const correlationId = shortId()
    res.setHeader('x-correlation-id', correlationId)
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value)
    res.on('finish', () => {
      logger.debug({
        event: 'http.request',
        message: `${req.method ?? 'GET'} ${req.url ?? '/'} ${res.statusCode}`,
        correlationId,
        detail: { status: res.statusCode },
      })
    })
    handle(req, res).catch((error: unknown) => {
      logger.error({
        event: 'http.error',
        message: `unhandled failure for ${req.method ?? 'GET'} ${req.url ?? '/'}`,
        correlationId,
        error,
      })
      if (!res.headersSent) {
        sendError(res, 500, 'harness_error', 'The gateway hit an internal error; it keeps serving.')
      } else if (!res.writableEnded) {
        res.destroy()
      }
    })
  })

  const sockets = new Set<Socket>()
  server.on('connection', (socket: Socket) => {
    sockets.add(socket)
    socket.once('close', () => { sockets.delete(socket) })
  })

  server.on('upgrade', (req: IncomingMessage, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://node.invalid')
    const classified = classifyPath(url.pathname)
    // `node:http` types the upgrade socket as a `Duplex`; at runtime it is the
    // `net.Socket` every forwarder needs, and nothing here re-creates it.
    const raw = socket as Socket
    if (classified.owner === 'ui' && options.ui !== undefined) {
      void options.ui.upgrade(req, raw, head, url.pathname)
      return
    }
    if (classified.owner === 'code' && options.editor !== undefined) {
      req.url = classified.rest === '' ? '/' : classified.rest
      void preview.forwardUpgrade(req, raw, head, { host: '127.0.0.1', port: options.editor.state.port })
      return
    }
    if (classified.owner === 'app') {
      void preview.upgrade(req, raw, head, classified.rest)
      return
    }
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
  })

  return {
    server,
    status: () => hub.status(),
    start: () => new Promise((resolvePromise, reject) => {
      server.once('error', reject)
      server.listen(config.port, '0.0.0.0', () => {
        const address = server.address()
        if (address === null || typeof address === 'string') {
          reject(new Error('the gateway did not bind a TCP address'))
          return
        }
        logger.info({
          event: 'gateway.ready',
          app: config.app,
          message: `gateway listening on :${address.port} (${config.role} ${config.nodeId})`,
          detail: { port: address.port, role: config.role, node: config.nodeId, version },
        })
        resolvePromise({ port: address.port, host: '0.0.0.0' })
      })
    }),
    stop: async () => {
      for (const stream of streams) {
        clearInterval(stream.timer)
        if (!stream.res.writableEnded) stream.res.end()
      }
      streams.clear()
      await new Promise<void>((resolvePromise) => {
        server.close(() => { resolvePromise() })
        server.closeAllConnections?.()
        for (const socket of sockets) socket.destroy()
        sockets.clear()
      })
    },
  }
}
