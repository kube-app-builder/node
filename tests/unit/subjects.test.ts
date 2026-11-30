/**
 * The subject layout (SPEC §7.5).
 *
 * Subjects are the addressing scheme, so a mistake here is a message that is
 * silently never received. The tests pin the layout, the refusal of a name that
 * would change the hierarchy, and the `all`/`auto` rank helpers the routing uses.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  allRecipients,
  assertToken,
  isFirstRank,
  rankOf,
  Subjects,
} from '../../src/broker/subjects.ts'

test('every subject starts with the project and the documented layout', () => {
  const subjects = new Subjects('notes')
  assert.equal(subjects.base, 'kab.notes')
  assert.equal(subjects.message('dev1'), 'kab.notes.message.dev1')
  assert.equal(subjects.message('auto'), 'kab.notes.message.auto')
  assert.equal(subjects.message('all'), 'kab.notes.message.all')
  assert.equal(subjects.task('dev1'), 'kab.notes.task.dev1')
  assert.equal(subjects.event('dev1'), 'kab.notes.event.dev1')
  assert.equal(subjects.presence('manager'), 'kab.notes.presence.manager')
  assert.equal(subjects.announce, 'kab.notes.announce')
})

test('two projects never share a subject', () => {
  const left = new Subjects('notes')
  const right = new Subjects('journal')
  assert.notEqual(left.message('auto'), right.message('auto'))
  assert.equal(left.message('auto').startsWith('kab.notes.'), true)
})

test('a name that would change the hierarchy is refused', () => {
  for (const bad of ['', 'dev1.prod', 'dev*', 'dev>1', 'two words']) {
    assert.throws(() => assertToken(bad), /not a safe subject token/, `${JSON.stringify(bad)} must be refused`)
  }
  assert.equal(assertToken('dev1'), 'dev1')
})

test('bucket names are project-scoped and filesystem-safe', () => {
  const subjects = new Subjects('notes')
  assert.equal(subjects.presenceBucket, 'kab_notes_presence')
  assert.equal(subjects.projectBucket, 'kab_notes_project')
  assert.equal(subjects.nodeBucket('dev1'), 'kab_notes_node_dev1')
  for (const name of [subjects.presenceBucket, subjects.projectBucket, subjects.nodeBucket('dev1')]) {
    assert.match(name, /^[A-Za-z0-9_-]+$/)
  }
})

test('the all order is manager first, then the chart order', () => {
  assert.deepEqual(allRecipients(true, ['dev2', 'dev1']), ['manager', 'dev2', 'dev1'])
  assert.deepEqual(allRecipients(false, ['dev1']), ['dev1'])
})

test('a rank encodes the position and the node, and only the first is first', () => {
  const order = allRecipients(true, ['dev1', 'dev2'])
  assert.equal(rankOf(order, 'manager'), '0000:manager')
  assert.equal(rankOf(order, 'dev2'), '0002:dev2')
  assert.equal(rankOf(order, 'dev9'), undefined)
  assert.equal(isFirstRank(rankOf(order, 'manager')!), true)
  assert.equal(isFirstRank(rankOf(order, 'dev1')!), false)
  // Lexicographic order agrees with numeric order for every index up to 9999,
  // which is what makes a rank comparable on the wire.
  const ranks = order.map(node => rankOf(order, node)!)
  assert.deepEqual([...ranks].sort(), ranks)
})
