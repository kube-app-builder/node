/**
 * The wire contract (SPEC §7.5).
 *
 * A broker is a shared bus, so the recipient is the security boundary: every
 * payload is validated rather than trusted, and a message from another project,
 * an older protocol, or a hostile shape is refused with a reason. These tests
 * pin the refusals, because a validator that accepts everything is
 * indistinguishable from no validator until something goes wrong.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_CHAT_BYTES,
  PROTOCOL_VERSION,
  isId,
  isLabel,
  isText,
  isTimestamp,
  parseAnnounce,
  parseChat,
  parseEvent,
  parsePresence,
  parseTask,
} from '../../src/broker/wire.ts'

const APP = 'notes'
const AT = '2026-11-30T20:00:00.000Z'

/** A valid chat envelope, with overrides. */
function chat(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    protocol: PROTOCOL_VERSION,
    kind: 'chat',
    app: APP,
    at: AT,
    id: 'c-1',
    to: 'dev1',
    from: 'manager',
    text: 'hello',
    ...overrides,
  })
}

test('a valid chat envelope is accepted verbatim', () => {
  const parsed = parseChat(chat(), APP)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.value.to, 'dev1')
  assert.equal(parsed.value.text, 'hello')
})

test('a payload for another project is refused, never half-applied', () => {
  const parsed = parseChat(chat({ app: 'someone-else' }), APP)
  assert.equal(parsed.ok, false)
  if (parsed.ok) return
  assert.match(parsed.error, /is not notes/)
})

test('a payload from another protocol version is refused and named', () => {
  const parsed = parseChat(chat({ protocol: 1 }), APP)
  assert.equal(parsed.ok, false)
  if (parsed.ok) return
  assert.match(parsed.error, /protocol 1 is not 2/)
})

test('a chat message cannot be addressed to something that is not a workspace name', () => {
  for (const to of ['', '../etc', 'kab.*', 'a b', 42]) {
    const parsed = parseChat(chat({ to }), APP)
    assert.equal(parsed.ok, false, `${JSON.stringify(to)} must be refused`)
  }
})

test('a chat message has a byte budget and an empty body is refused', () => {
  assert.equal(parseChat(chat({ text: '' }), APP).ok, false)
  const huge = 'x'.repeat(MAX_CHAT_BYTES + 1)
  assert.equal(parseChat(chat({ text: huge }), APP).ok, false)
  // A message just inside the budget is accepted: the cap is a byte budget, not
  // a character count, and a multibyte text must not be refused for its length
  // in characters.
  const boundary = 'é'.repeat(Math.floor(MAX_CHAT_BYTES / 2))
  assert.equal(parseChat(chat({ text: boundary }), APP).ok, true)
})

test('a task record must carry a real state and a real timestamp', () => {
  const task = (overrides: Record<string, unknown>) => JSON.stringify({
    protocol: PROTOCOL_VERSION,
    kind: 'task',
    app: APP,
    at: AT,
    taskId: 't-1',
    workspace: 'auto',
    agent: 'dev1',
    origin: 'c-1',
    state: 'running',
    text: 'do it',
    createdAt: AT,
    ...overrides,
  })
  assert.equal(parseTask(task({}), APP).ok, true)
  for (const state of ['queued', 'running', 'done', 'failed', 'cancelled']) {
    assert.equal(parseTask(task({ state }), APP).ok, true, `${state} must be a task state`)
  }
  assert.equal(parseTask(task({ state: 'pending' }), APP).ok, false)
  assert.equal(parseTask(task({ createdAt: 'yesterday' }), APP).ok, false)
  assert.equal(parseTask(task({ settledAt: 'later' }), APP).ok, false)
})

test('a transcript event needs a positive sequence and a known kind', () => {
  const event = (overrides: Record<string, unknown>) => JSON.stringify({
    protocol: PROTOCOL_VERSION,
    kind: 'event',
    app: APP,
    at: AT,
    taskId: 't-1',
    seq: 3,
    kindOf: 'assistant',
    text: 'answer',
    from: 'dev1',
    ...overrides,
  })
  assert.equal(parseEvent(event({}), APP).ok, true)
  assert.equal(parseEvent(event({ seq: 0 }), APP).ok, false)
  assert.equal(parseEvent(event({ seq: 1.5 }), APP).ok, false)
  assert.equal(parseEvent(event({ kindOf: 'thinking' }), APP).ok, false)
  // An empty assistant text is legal: a tool call may carry no words.
  assert.equal(parseEvent(event({ text: '' }), APP).ok, true)
})

test('a presence record needs a known status and a non-negative depth', () => {
  const presence = (overrides: Record<string, unknown>) => JSON.stringify({
    protocol: PROTOCOL_VERSION,
    kind: 'presence',
    app: APP,
    at: AT,
    node: 'dev1',
    role: 'agent',
    status: 'idle',
    harness: 'dsh',
    queueDepth: 0,
    since: AT,
    seenAt: AT,
    rank: '0001:dev1',
    version: '2.1.0',
    ...overrides,
  })
  assert.equal(parsePresence(presence({}), APP).ok, true)
  assert.equal(parsePresence(presence({ status: 'busy' }), APP).ok, false)
  assert.equal(parsePresence(presence({ queueDepth: -1 }), APP).ok, false)
  assert.equal(parsePresence(presence({ role: 'worker' }), APP).ok, false)
})

test('an announcement must say why it was sent', () => {
  const announce = (overrides: Record<string, unknown>) => JSON.stringify({
    protocol: PROTOCOL_VERSION,
    kind: 'announce',
    app: APP,
    at: AT,
    reason: 'boot',
    node: 'dev1',
    role: 'agent',
    ...overrides,
  })
  assert.equal(parseAnnounce(announce({}), APP).ok, true)
  assert.equal(parseAnnounce(announce({ reason: 'because' }), APP).ok, false)
})

test('a payload that is not JSON, or not an object, is refused by shape', () => {
  assert.equal(parseChat('not json', APP).ok, false)
  assert.equal(parseChat('[1,2,3]', APP).ok, false)
  assert.equal(parseChat(new Uint8Array([0xff, 0xfe]), APP).ok, false)
})

test('the primitives agree with the documented bounds', () => {
  assert.equal(isLabel('dev1'), true)
  assert.equal(isLabel('dev_1'), false)
  assert.equal(isLabel('a'.repeat(64)), false)
  assert.equal(isId('a b'), false)
  assert.equal(isId('x'.repeat(201)), false)
  assert.equal(isText('ok'), true)
  assert.equal(isText(''), false)
  assert.equal(isTimestamp(AT), true)
  assert.equal(isTimestamp('2026-11-30'), false)
  assert.equal(isTimestamp('2026-13-45T99:99:99Z'), false)
})
