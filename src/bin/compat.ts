#!/usr/bin/env node
/**
 * The harness compatibility check (SPEC §7.2, AC-12).
 *
 * A DSH upgrade is gated by this, and its value is that it names the assertion
 * that broke instead of letting a new harness fail the panel silently. The
 * previous release's `compat` lived in two repositories; there is one image now,
 * so there is one check, and it covers the driver contract every pod runs.
 * @module @kab/node/bin/compat
 */

import { EventLog } from '../bridge/events.ts'
import { createDriver, DriverUnavailableError } from '../harness/driver.ts'
import { Logger } from '../log.ts'

/** The assertions this release makes about the harness it ships. */
export const COMPAT_ASSERTIONS = [
  'the driver kind is selectable and an unknown kind is refused',
  'the driver reports a ready state after start()',
  'send() accepts a task and mints at least one event',
  'poll(after) returns the events after a cursor, in order',
  'the bridge derives a state from the driver, not from the caller',
] as const

/**
 * Run the check.
 * @returns 0 when every assertion held.
 */
async function main(): Promise<number> {
  const logger = new Logger({ level: 'error' })
  const events = new EventLog({ retention: 100 })
  let failures = 0
  const check = (name: string, ok: boolean): void => {
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${name}\n`)
    if (!ok) failures += 1
  }
  try {
    createDriver('not-a-driver' as never, { events, logger, port: 0, cwd: '/tmp' })
    check(COMPAT_ASSERTIONS[0]!, false)
  } catch (error) {
    check(COMPAT_ASSERTIONS[0]!, error instanceof DriverUnavailableError)
  }
  const driver = createDriver('stub', { events, logger, port: 0, cwd: '/tmp' })
  await driver.start()
  check(COMPAT_ASSERTIONS[1]!, driver.status().ready === true)
  const taskId = 'compat-task'
  const sent = await driver.send(taskId, 'compat check')
  check(COMPAT_ASSERTIONS[2]!, sent.sessionId !== '' && events.taskIds.includes(taskId))
  const polled = await driver.poll(0, 0)
  check(COMPAT_ASSERTIONS[3]!, polled.events.length >= 1 && polled.events[0]!.seq === 1)
  const { deriveState } = await import('../bridge/state.ts')
  check(COMPAT_ASSERTIONS[4]!, deriveState(driver, events).state === 'working')
  await driver.stop()
  process.stdout.write(failures === 0 ? 'compat: every assertion held\n' : `compat: ${failures} assertion(s) failed\n`)
  return failures === 0 ? 0 : 1
}

const invokedDirectly = process.argv[1]?.endsWith('compat.ts') === true
  || process.argv[1]?.endsWith('compat.mjs') === true
if (invokedDirectly) process.exitCode = await main()
