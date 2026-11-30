/**
 * Port probing for loopback children.
 *
 * Lifted from v1 `packages/supervisor/src/ports.ts`, with the v1
 * `PortBindingsStore` dropped: v2 has no registry and therefore no persisted
 * port bindings — the chart owns the devserver port
 * (`agents.devserver.port`, SPEC §4.2) and the pod owns the harness and editor
 * ports. The probe helpers are what the supervisor and the gateway need.
 *
 * SPEC v2 §6.4: the devserver MUST bind `127.0.0.1:4100`; the supervisor probes
 * that port before and after spawning, and the readiness loop retries until it
 * answers or the deadline passes.
 * @module @kab/supervisor/ports
 */

import { createServer } from 'node:net'

/** Result of probing one port. */
export type PortProbe =
  | { free: true }
  | { free: false; reason: 'in_use'; pid?: number }

/**
 * Probe whether a loopback port can be bound.
 *
 * A bind attempt is the only reliable test that also catches a process bound to
 * `0.0.0.0`. It deliberately closes the listener immediately; the supervisor
 * spawns the real process right after.
 * @param port - TCP port to test.
 * @param host - bind address, loopback by default.
 * @returns free, or in-use.
 */
export async function probePort(port: number, host = '127.0.0.1'): Promise<PortProbe> {
  return await new Promise<PortProbe>((resolve) => {
    const server = createServer()
    server.unref()
    server.once('error', () => {
      server.close()
      resolve({ free: false, reason: 'in_use' })
    })
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => { resolve({ free: true }) })
    })
  })
}

/**
 * Wait until a port is free or the deadline passes.
 * @param port - port to poll.
 * @param timeoutMs - total wait budget.
 * @param intervalMs - poll interval.
 * @returns the last probe.
 */
export async function waitForFreePort(port: number, timeoutMs: number, intervalMs = 250): Promise<PortProbe> {
  const deadline = Date.now() + timeoutMs
  let last = await probePort(port)
  while (!last.free && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, intervalMs))
    last = await probePort(port)
  }
  return last
}

/**
 * Best-effort PID currently listening on a port, for a readable
 * "port occupied" status line. Never throws.
 * @param port - port to resolve.
 * @returns the pid, or undefined when it cannot be resolved.
 */
export async function pidOnPort(port: number): Promise<number | undefined> {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const run = promisify(execFile)
  const candidates: [string, string[]][] = [
    ['ss', ['-ltnp', `sport = :${port}`]],
    ['lsof', ['-ti', `tcp:${port}`]],
  ]
  for (const [program, args] of candidates) {
    try {
      const { stdout } = await run(program, args, { timeout: 2000 })
      const match = /pid=(\d+)/.exec(stdout) ?? /^(\d+)/m.exec(stdout)
      if (match !== null) return Number(match[1])
    } catch {
      continue
    }
  }
  return undefined
}

/**
 * Probe a loopback HTTP endpoint.
 * @param port - port to hit.
 * @param path - request path.
 * @param timeoutMs - per-attempt timeout.
 * @returns true when the response status is below 500.
 */
export async function probeHttp(port: number, path: string, timeoutMs: number): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      signal: controller.signal,
      redirect: 'manual',
      headers: { 'user-agent': 'kab-agent/health' },
    })
    // Drain so the socket is released even when we ignore the body.
    await response.body?.cancel()
    return response.status < 500
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/** Wait until a port answers or is free, used by shutdown tests. */
export async function waitForPortFree(port: number, timeoutMs = 7000): Promise<boolean> {
  const result = await waitForFreePort(port, timeoutMs)
  return result.free
}
