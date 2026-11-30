/**
 * A real broker for the integration tests (SPEC §7.5).
 *
 * The distributed contract is not provable against a mock: presence, retained
 * replay, compare-and-set and redelivery are the broker's behaviour, and a fake
 * would pass a test the real one fails. This helper starts a real `nats-server`
 * with JetStream when one is on `PATH` and hands every test its own port, store
 * directory, and project name, so the suites cannot see each other's subjects.
 *
 * A build without `nats-server` skips the broker-backed tests with a message
 * naming the binary, rather than passing them against a stub.
 * @module tests/fixtures/broker
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { LogFields, SinkLogger } from '../../src/log.ts'

/** A running broker. */
export interface TestBroker {
  url: string
  /** A project name no other test uses. */
  app: string
  stop(): Promise<void>
}

/** Whether a `nats-server` binary is available. */
export function hasNatsServer(): boolean {
  const result = spawnSync('nats-server', ['--version'], { encoding: 'utf8' })
  return result.status === 0
}

/** The skip message a broker test prints when the binary is missing. */
export const MISSING_NATS = 'nats-server is not on PATH: the broker-backed tests need a real NATS server with JetStream'

/** Find a free TCP port by binding and releasing one. */
export async function freePort(): Promise<number> {
  const { createServer } = await import('node:net')
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        reject(new Error('could not allocate a port'))
        return
      }
      const port = address.port
      server.close(() => { resolve(port) })
    })
  })
}

/**
 * Start one broker for one test.
 * @param app - the project name (default: a random one).
 * @returns the broker, ready to accept connections.
 */
export async function startBroker(app = `t${Math.random().toString(36).slice(2, 10)}`): Promise<TestBroker> {
  const port = await freePort()
  const dir = mkdtempSync(join(tmpdir(), 'kab-nats-'))
  const child: ChildProcess = spawn('nats-server', ['-js', '-p', String(port), '-sd', dir, '-a', '127.0.0.1'], {
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
  // Wait for the listener rather than sleeping blind: the first test that ran
  // before the server was up cost ten seconds of retries every time.
  const deadline = Date.now() + 10_000
  for (;;) {
    if (Date.now() > deadline) {
      child.kill('SIGKILL')
      throw new Error(`nats-server did not start in 10 s: ${stderr}`)
    }
    const result = spawnSync('bash', ['-c', `exec 3<>/dev/tcp/127.0.0.1/${port}`], { timeout: 500 })
    if (result.status === 0) break
    if (child.exitCode !== null) throw new Error(`nats-server exited: ${stderr}`)
    await sleep(50)
  }
  return {
    url: `nats://127.0.0.1:${port}`,
    app,
    async stop() {
      child.kill('SIGTERM')
      await new Promise<void>(resolve => {
        if (child.exitCode !== null) { resolve(); return }
        child.once('exit', () => resolve())
        setTimeout(() => { child.kill('SIGKILL'); resolve() }, 2_000)
      })
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** A logger that keeps every line, for assertions about what was said. */
export function recordingLogger(): { logger: SinkLogger; lines: LogFields[] } {
  const lines: LogFields[] = []
  const push = (fields: LogFields): void => { lines.push(fields) }
  return { logger: { debug: push, info: push, warn: push, error: push }, lines }
}
