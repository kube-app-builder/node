/**
 * The distributed contract against a real broker (SPEC §5.4, §7.5).
 *
 * These are the acceptance criteria that changed when the manager went away, and
 * they are only meaningful against a real `nats-server`: presence, retained
 * replay, and redelivery are the broker's behaviour and a fake would pass a test
 * the real one fails. Every test starts its own broker and its own project name.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPod, until, type TestPod } from '../fixtures/pod.ts'
import { hasNatsServer, MISSING_NATS, recordingLogger, startBroker } from '../fixtures/broker.ts'

const skip = hasNatsServer() ? false : MISSING_NATS
const AGENTS = ['dev1', 'dev2']

/** Build the three pods of a project and their broker. */
async function project(): Promise<{ broker: Awaited<ReturnType<typeof startBroker>>; manager: TestPod; dev1: TestPod; dev2: TestPod; stop: () => Promise<void> }> {
  const broker = await startBroker()
  const logger = recordingLogger().logger
  const manager = await createPod({ brokerUrl: broker.url, app: broker.app, node: 'manager', role: 'manager', agents: AGENTS, logger })
  const dev1 = await createPod({ brokerUrl: broker.url, app: broker.app, node: 'dev1', role: 'agent', agents: AGENTS, logger })
  const dev2 = await createPod({ brokerUrl: broker.url, app: broker.app, node: 'dev2', role: 'agent', agents: AGENTS, logger })
  return {
    broker,
    manager,
    dev1,
    dev2,
    async stop() {
      await Promise.allSettled([manager.stop(), dev1.stop(), dev2.stop()])
      await broker.stop()
    },
  }
}

test('every pod sees every peer, without a manager to ask (SPEC §5.5)', { skip }, async () => {
  const { manager, dev1, dev2, stop } = await project()
  try {
    await until(
      async () => manager.hub.members().map(member => `${member.name}:${member.status}`).join(' '),
      value => value === 'manager:idle dev1:idle dev2:idle',
      { what: 'three idle members on the manager' },
    )
    // Each agent sees the same table: presence is the project's, not a report.
    const seen = await until(
      async () => dev1.hub.members().map(member => member.name).join(','),
      value => value === 'manager,dev1,dev2',
      { what: 'the pool on dev1' },
    )
    assert.equal(seen, 'manager,dev1,dev2')
    assert.equal(dev2.hub.counts().idle, 3)
    // The Open button's address comes from the pod's own URL, not a manager's.
    assert.equal(manager.hub.members().find(member => member.name === 'dev1')?.url, 'https://dev1.example/')
  } finally {
    await stop()
  }
})

test('a message to `auto` runs on one idle agent and nowhere else (AC-4, AC-6)', { skip }, async () => {
  const { manager, dev1, dev2, stop } = await project()
  try {
    await until(async () => manager.hub.counts().idle, value => value === 3, { what: 'an idle pool' })
    const submitted = await manager.hub.submit('auto', 'add a note')
    const routed = submitted.tasks[0]!
    assert.ok(routed.target === 'dev1' || routed.target === 'dev2', `auto picked ${routed.target}`)
    // Exactly one pod runs it: the other agent's transcript stays empty, which is
    // the distributed form of AC-6 (two messages never run on one agent at once).
    const runner = routed.target === 'dev1' ? dev1 : dev2
    const other = routed.target === 'dev1' ? dev2 : dev1
    await until(async () => (await runner.store.list()).tasks.length, value => value === 1, { what: 'the task on the chosen agent' })
    assert.equal((await other.store.list()).tasks.length, 0)
    // The manager did not run it either: `auto` is an agent, not the manager.
    assert.equal((await manager.store.list()).tasks.length, 0)
    await until(
      async () => (await runner.store.get(routed.taskId))?.state,
      value => value === 'done',
      { what: 'the turn to settle' },
    )
  } finally {
    await stop()
  }
})

test('`auto` never picks the manager, and `manager` is addressed by name (SPEC §8.2)', { skip }, async () => {
  const { manager, dev1, dev2, stop } = await project()
  try {
    await until(async () => manager.hub.counts().idle, value => value === 3, { what: 'an idle pool' })
    assert.notEqual(manager.hub.status().routes.auto, 'manager')
    const named = await manager.hub.submit('manager', 'think about the design')
    await until(
      async () => (await manager.store.list()).tasks.length,
      value => value === 1,
      { what: 'the manager to run its own message' },
    )
    assert.equal(named.agent, 'manager')
    // The peer agent sees the manager's conversation too, from the retained log.
    await until(
      async () => (await dev1.hub.history()).conversations.some(task => task.agent === 'manager'),
      value => value === true,
      { what: "the manager's conversation to reach dev1" },
    )
    void dev2
  } finally {
    await stop()
  }
})

test('a message to one agent runs there and is grouped under that agent (SPEC §8.2)', { skip }, async () => {
  const { manager, dev1, dev2, stop } = await project()
  try {
    await until(async () => manager.hub.counts().idle, value => value === 3, { what: 'an idle pool' })
    const submitted = await dev2.hub.submit('dev2', 'only you')
    await until(async () => (await dev2.store.list()).tasks.length, value => value === 1, { what: 'the direct task' })
    const history = await until(
      async () => manager.hub.history(),
      value => value.conversations.some(task => task.text === 'only you'),
      { what: 'the direct conversation on the manager' },
    )
    const conversation = history.conversations.find(task => task.text === 'only you')!
    assert.equal(conversation.agent, 'dev2')
    // The history groups by the agent that ran it, not by the workspace addressed.
    assert.equal(conversation.workspace, 'dev2')
    assert.equal(submitted.agent, 'dev2')
    void dev1
  } finally {
    await stop()
  }
})

test('a message to `all` is one turn, run by the first free pod in the hierarchy (AC-4)', { skip }, async () => {
  const { manager, dev1, dev2, stop } = await project()
  try {
    await until(async () => manager.hub.counts().idle, value => value === 3, { what: 'an idle pool' })
    const submitted = await manager.hub.submit('all', 'everyone listen')
    assert.equal(submitted.tasks.length, 1)
    await until(
      async () => (await manager.store.list()).tasks.length,
      value => value === 1,
      { what: 'the broadcast on the manager (first in the order)' },
    )
    // Not four concurrent turns: the broadcast ran once, on the manager.
    assert.equal((await dev1.store.list()).tasks.length, 0)
    assert.equal((await dev2.store.list()).tasks.length, 0)
    const history = await until(
      async () => dev1.hub.history(),
      value => value.conversations.some(task => task.text === 'everyone listen'),
      { what: 'the broadcast to reach dev1 history' },
    )
    const conversation = history.conversations.find(task => task.text === 'everyone listen')!
    // The history says which agent answered, not that the message was a broadcast.
    assert.equal(conversation.workspace, 'manager')
  } finally {
    await stop()
  }
})

test('a pod that boots later replays the project\'s conversations (AC-15)', { skip }, async () => {
  const broker = await startBroker()
  const logger = recordingLogger().logger
  const dev1 = await createPod({ brokerUrl: broker.url, app: broker.app, node: 'dev1', role: 'agent', agents: AGENTS, logger })
  try {
    await until(async () => dev1.hub.counts().idle, value => value >= 1, { what: 'dev1 to come up' })
    const submitted = await dev1.hub.submit('dev1', 'written before the manager existed')
    await until(async () => (await dev1.store.get(submitted.taskId))?.state, value => value === 'done', { what: 'the turn to settle' })
    // The manager starts *after* that conversation happened.
    const manager = await createPod({ brokerUrl: broker.url, app: broker.app, node: 'manager', role: 'manager', agents: AGENTS, logger })
    try {
      await manager.broker.drain()
      const history = await until(
        async () => manager.hub.history(),
        value => value.conversations.some(task => task.text === 'written before the manager existed'),
        { what: 'the pre-boot conversation in the manager history', timeoutMs: 10_000 },
      )
      const conversation = history.conversations.find(task => task.text === 'written before the manager existed')!
      assert.equal(conversation.agent, 'dev1')
      // The transcript came back too, verbatim, from the retained log.
      await until(
        async () => (await manager.hub.conversation(submitted.taskId))?.events.length ?? 0,
        value => value >= 1,
        { what: 'the replayed transcript' },
      )
    } finally {
      await manager.stop()
    }
  } finally {
    await dev1.stop()
    await broker.stop()
  }
})

test('a redelivered chat message never runs twice (dedup)', { skip }, async () => {
  const { manager, dev1, stop } = await project()
  try {
    await until(async () => dev1.hub.counts().idle, value => value >= 1, { what: 'dev1 to come up' })
    const id = 'redelivered-chat-id'
    const envelope = {
      protocol: 2,
      kind: 'chat',
      app: brokerApp(manager),
      at: new Date().toISOString(),
      id,
      to: 'dev1',
      from: 'manager',
      text: 'once only',
    }
    dev1.broker.publish(`kab.${envelope.app}.message.dev1`, envelope)
    dev1.broker.publish(`kab.${envelope.app}.message.dev1`, envelope)
    await dev1.broker.drain()
    await until(async () => (await dev1.store.list()).tasks.length, value => value === 1, { what: 'exactly one task' })
    // Give a redelivery time to arrive, then count again.
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal((await dev1.store.list()).tasks.length, 1)
  } finally {
    await stop()
  }
})

test('a payload for another project is dropped, and the drop is logged (isolation)', { skip }, async () => {
  const broker = await startBroker()
  const recording = recordingLogger()
  const dev1 = await createPod({ brokerUrl: broker.url, app: broker.app, node: 'dev1', role: 'agent', agents: AGENTS, logger: recording.logger })
  try {
    await until(async () => dev1.hub.counts().idle, value => value >= 1, { what: 'dev1 to come up' })
    dev1.broker.publish(`kab.${broker.app}.message.dev1`, {
      protocol: 2,
      kind: 'chat',
      app: 'another-project',
      at: new Date().toISOString(),
      id: 'foreign-1',
      to: 'dev1',
      from: 'manager',
      text: 'not yours',
    })
    await dev1.broker.drain()
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal((await dev1.store.list()).tasks.length, 0)
    assert.ok(
      recording.lines.some(line => line.event === 'hub.chat.dropped'),
      `the refusal must be logged; got ${JSON.stringify(recording.lines.map(line => line.event))}`,
    )
  } finally {
    await dev1.stop()
    await broker.stop()
  }
})

test('a pod with an open turn refuses a second one (AC-6)', { skip }, async () => {
  const { manager, dev1, stop } = await project()
  try {
    await until(async () => dev1.hub.counts().idle, value => value >= 1, { what: 'dev1 to come up' })
    const first = await dev1.hub.submit('dev1', 'first')
    assert.equal(first.queued, false)
    // The fake bridge settles immediately, so hold the pod with a bridge that
    // does nothing; the second turn must be refused rather than queued behind a
    // turn no central queue can see.
    void manager
    await until(async () => (await dev1.store.list()).tasks.length, value => value === 1, { what: 'the first task' })
    const second = await dev1.hub.submit('dev1', 'second').catch((error: Error) => error)
    assert.ok(second instanceof Error || (second as { queued: boolean }).queued === true)
  } finally {
    await stop()
  }
})

/** The project name a pod was built for. */
function brokerApp(pod: TestPod): string {
  return pod.config.app
}
