/**
 * The app origin and the editor mount (SPEC §6.4, §8.1, §8.5.1).
 *
 * Every pod serves its own application at `/` — the primary repository's
 * devserver, exactly as it would run without a gateway: its own routes, its own
 * `/api`, its own assets. The gateway adds one thing to a document: the launcher,
 * which opens the builder panel over the app.
 *
 * The editor mount forwards to this pod's code-server, started by the first open.
 *
 * A pod is not a router: it never forwards one pod's traffic to another. That is
 * the whole difference from v2's manager, and it is why nothing here takes an
 * agent name in the path.
 * @module @kab/node/gateway/preview
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import type { SinkLogger } from '../log.ts'
import { forwardRequest, forwardUpgrade, type PreviewTarget } from './proxy.ts'
import { renderUnavailable } from './page.ts'
import { injectChrome } from './launcher.ts'

/** What the caller knows about the local preview. */
export interface PreviewFacts {
  ready: boolean
  port: number
  status: string
  command: string
  lastError?: string
  tail?: readonly string[]
  cwd: string
}

/** Options for {@link createPreview}. */
export interface PreviewOptions {
  app: string
  logger: SinkLogger
  preview: () => PreviewFacts
  /** Content version appended to the launcher URL, so a CDN cannot pin it. */
  launcherVersion: string
  /** Inject the launcher at all (a test reads the app's own bytes). */
  injectLauncher: boolean
  /** The panel's asset directory, kept for the 503 page's stylesheet reference. */
  publicDir?: string
  connectTimeoutMs?: number
}

/** The mount. */
export interface PreviewMount {
  handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<void>
  upgrade(req: IncomingMessage, socket: Socket, head: Buffer, path: string): Promise<void>
  /** Forward to one explicit loopback target (the editor). */
  forward(req: IncomingMessage, res: ServerResponse, target: { host: string; port: number }): Promise<void>
  forwardUpgrade(req: IncomingMessage, socket: Socket, head: Buffer, target: { host: string; port: number }): Promise<void>
}

/**
 * Build the mount.
 * @param options - the supervisor's facts and the launcher's version.
 * @returns the mount.
 */
export function createPreview(options: PreviewOptions): PreviewMount {
  const { logger } = options

  /** The upstream for one request, when the devserver is ready. */
  function target(path: string): { upstream: PreviewTarget; context: Parameters<typeof forwardRequest>[3] } | undefined {
    const facts = options.preview()
    if (!facts.ready || facts.port === 0) return undefined
    return {
      upstream: { host: '127.0.0.1', port: facts.port },
      context: {
        externalOrigin: `http://127.0.0.1:${facts.port}`,
        upstreamAuthority: `127.0.0.1:${facts.port}`,
        externalProto: 'http',
        logger,
        ...(options.connectTimeoutMs === undefined ? {} : { connectTimeoutMs: options.connectTimeoutMs }),
        ...(path === '' || path === '/' ? {} : { pathOverride: path }),
      },
    }
  }

  /** External origin, as the browser and any reverse proxy present it. */
  function external(req: IncomingMessage): { origin: string; proto: string; host: string } {
    const proto = header(req, 'x-forwarded-proto') ?? 'http'
    const host = header(req, 'x-forwarded-host') ?? header(req, 'host') ?? '127.0.0.1'
    return { origin: `${proto}://${host}`, proto, host }
  }

  const mount: PreviewMount = {
    async handle(req, res, path) {
      const resolved = target(path)
      if (resolved === undefined) {
        const facts = options.preview()
        const snapshot = {
          status: facts.status as never,
          command: facts.command,
          port: facts.port,
          cwd: facts.cwd,
          ready: false,
          uptimeMs: 0,
          restarts: 0,
          since: new Date().toISOString(),
        }
        res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'retry-after': '5', 'cache-control': 'no-store' })
        res.end(renderUnavailable({
          snapshot,
          ...(facts.lastError === undefined ? {} : { lastError: facts.lastError }),
          tail: facts.tail ?? [],
        }))
        return
      }
      const { origin, proto } = external(req)
      const facts = options.preview()
      await forwardRequest(req, res, resolved.upstream, {
        ...resolved.context,
        externalOrigin: origin,
        externalProto: proto,
        // The launcher is the only thing this gateway adds to a document. It is
        // appended to the upstream's own HTML, after the body is buffered, so a
        // strict `style-src` on the app's page is untouched (SPEC §8.1).
        ...(options.injectLauncher ? { documentTransform: (html: string) => injectChrome(html, options.app, options.launcherVersion) } : {}),
      })
      void facts
    },

    async upgrade(req, socket, head, path) {
      const resolved = target(path)
      if (resolved === undefined) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n')
        return
      }
      forwardUpgrade(req, socket, head, resolved.upstream)
    },

    async forward(req, res, loopback) {
      const { origin, proto } = external(req)
      await forwardRequest(req, res, { host: loopback.host, port: loopback.port }, {
        externalOrigin: origin,
        upstreamAuthority: `${loopback.host}:${loopback.port}`,
        externalProto: proto,
        logger,
        ...(options.connectTimeoutMs === undefined ? {} : { connectTimeoutMs: options.connectTimeoutMs }),
      })
    },

    async forwardUpgrade(req, socket, head, loopback) {
      forwardUpgrade(req, socket, head, { host: loopback.host, port: loopback.port })
    },
  }
  return mount
}

/** Read one header as a string. */
function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name]
  if (Array.isArray(value)) return value[0]
  return value
}
