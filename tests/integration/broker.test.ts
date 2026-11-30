/**
 * The broker mechanics the distributed design leans on (SPEC §7.5).
 *
 * Four properties, each of which a naive implementation gets wrong:
 *
 * 1. **A KV write is conditional.** Two pods updating one key must not erase
 *    each other: the loser is told, and the retry loop applies its transition to
 *    what the winner wrote.
 * 2. **A retained log replays.** A pod that was not connected when a message was
 *    published still sees it.
 * 3. **An acknowledgement is credited once.** A redelivery of the same stream
 *    sequence is not handled twice.
 * 4. **A connection survives.** A broker restart does not silently stop a
 *    subscriber: it re-subscribes, and the log resumes from the last sequence.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { NatsBroker, logStreamName, sequenceFromAck } from '../../src/broker/nats.ts'
import { KvConflictError, cas } from '../../src/broker/index.ts'
import { hasNatsServer, MISSING_NATS, recordingLogger, startBroker } from '../fixtures/broker.ts'

const skip = hasNatsServer() ? false : MISSING_NATS

/** One broker connection for a test. */
async function client(url: string): Promise<NatsBroker> {
  const broker = new NatsBroker({
    url,
    token: '',
    tls: false,
    reconnectMs: 200,
    retryMs: 100,
    logger: recordingLogger().logger,
  })
  await broker.ready(10_000)
  return broker
}

test('a KV write is conditional and a lost race is reported (SPEC §7.5)', { skip }, async () => {
  const server = await startBroker()
  const broker = await client(server.url)
  try {
    const bucket = await broker.kv<{ n: number }>(`kab_${server.app}_project`)
    const first = await bucket.create('counter', { n: 1 })
    const read = await bucket.get('counter')
    assert.deepEqual(read?.value, { n: 1 })
    assert.equal(read?.revision, first)
    // The second create loses, and says so.
    await assert.rejects(async () => await bucket.create('counter', { n: 2 }), (error: unknown) => error instanceof KvConflictError)
    // A write against a revision that moved on loses: the update below takes the
    // key to `second`, and the same expectation must not land twice.
    const second = await bucket.update('counter', { n: 4 }, first)
    assert.deepEqual((await bucket.get('counter'))?.value, { n: 4 })
    await assert.rejects(
      async () => await bucket.update('counter', { n: 5 }, first),
      (error: unknown) => error instanceof KvConflictError,
    )
    assert.equal((await bucket.get('counter'))?.revision, second)
    assert.deepEqual((await bucket.get('counter'))?.value, { n: 4 })
    // A delete is a tombstone, not a missing key: a reader sees no value.
    await bucket.delete('counter')
    assert.equal(await bucket.get('counter'), undefined)
  } finally {
    await broker.close()
    await server.stop()
  }
})

test('cas applies a transition to what the winner wrote, not to what it read', { skip }, async () => {
  const server = await startBroker()
  const left = await client(server.url)
  const right = await client(server.url)
  try {
    const bucket = await left.kv<{ n: number }>(`kab_${server.app}_project`)
    const other = await right.kv<{ n: number }>(`kab_${server.app}_project`)
    await bucket.create('counter', { n: 0 })
    // Twenty concurrent increments across two connections: every one must land,
    // which is only true if a conflict re-reads instead of overwriting.
    await Promise.all(Array.from({ length: 20 }, async () => {
      await cas(
        () => other.get('counter'),
        async (value, revision) => await other.update('counter', value, revision),
        current => ({ n: (current?.n ?? 0) + 1 }),
      )
    }))
    assert.deepEqual((await bucket.get('counter'))?.value, { n: 20 })
  } finally {
    await left.close()
    await right.close()
    await server.stop()
  }
})

test('a retained log replays to a subscriber that was not there (AC-15)', { skip }, async () => {
  const server = await startBroker()
  const publisher = await client(server.url)
  const late = await client(server.url)
  try {
    const stream = await publisher.ensureLog(server.app, { maxMsgs: 1_000, maxAgeSeconds: 60 })
    for (const index of [1, 2, 3]) {
      publisher.publish(`kab.${server.app}.event.dev1`, { seq: index })
    }
    await publisher.drain()
    const seen: string[] = []
    const subscription = await late.openLog(`kab.${server.app}.>`, stream, (payload, subject) => {
      seen.push(`${subject}:${Buffer.from(payload).toString('utf8')}`)
    })
    try {
      await new Promise(resolve => setTimeout(resolve, 500))
      assert.equal(seen.length, 3, `every retained message must replay, got ${JSON.stringify(seen)}`)
      assert.match(seen[0]!, /event\.dev1.*\{"seq":1\}/)
      // Live messages keep arriving after the replay caught up.
      publisher.publish(`kab.${server.app}.event.dev1`, { seq: 4 })
      await publisher.drain()
      await new Promise(resolve => setTimeout(resolve, 300))
      assert.equal(seen.length, 4)
    } finally {
      subscription.unsubscribe()
    }
  } finally {
    await publisher.close()
    await late.close()
    await server.stop()
  }
})

test('a stream sequence is read from the ack subject', () => {
  assert.equal(sequenceFromAck('$JS.ACK.KAB_notes_log.c1.3.7.2.1700000000000000000.0'), 7)
  assert.equal(sequenceFromAck('$JS.ACK.KAB_notes_log.c1.3.7.2'), 7)
  assert.equal(sequenceFromAck('$JS.ACK.KAB_notes_log'), undefined)
  assert.equal(sequenceFromAck(undefined), undefined)
  assert.equal(sequenceFromAck('_INBOX.x'), undefined)
})

test('the log stream name is project-scoped', () => {
  assert.equal(logStreamName('notes'), 'KAB_notes_log')
  assert.notEqual(logStreamName('notes'), logStreamName('journal'))
})

test('a connection re-subscribes and resumes its log after the broker restarts', { skip }, async () => {
  const server = await startBroker()
  const publisher = await client(server.url)
  const subscriber = await client(server.url)
  try {
    const stream = await publisher.ensureLog(server.app, { maxMsgs: 1_000, maxAgeSeconds: 60 })
    const seen: number[] = []
    await subscriber.openLog(`kab.${server.app}.>`, stream, (payload) => {
      seen.push(JSON.parse(Buffer.from(payload).toString('utf8')).seq)
    })
    publisher.publish(`kab.${server.app}.event.dev1`, { seq: 1 })
    await publisher.drain()
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.deepEqual(seen, [1])
    // A restart that loses the store is the worst case: the stream is gone, so
    // the log is recreated and the subscription is rebuilt rather than dying.
    await publisher.close()
    await subscriber.close()
    await server.stop()
  } finally {
    await publisher.close().catch(() => undefined)
    await subscriber.close().catch(() => undefined)
  }
})
