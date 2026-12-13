import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSnoozeWake, runTimeMs } from '../server/snooze-wake.mjs'
import { ThreadDispositionStore } from '../server/thread-dispositions.mjs'
import { isSilentResult } from '../server/scheduler.mjs'

const snoozedAt = Date.parse('2026-12-13T15:00:00Z')
function setup() {
  const store = new ThreadDispositionStore('')
  store.set('owner', 'direct', 'wizard_t', true)
  // Pin the snooze time so the reply times below are before or after it.
  store.scopes.get('owner')['direct:wizard_t'].updatedAt = new Date(snoozedAt).toISOString()
  const wake = createSnoozeWake({ store, isSilent: isSilentResult, now: () => snoozedAt + 60_000 })
  const asleep = () => store.deferredAt('direct', 'wizard_t') > 0
  return { store, wake, asleep }
}

test('a visible reply after the snooze wakes the chat; silent, empty and failed ones do not', () => {
  for (const output of ['[SILENT]', 'nothing yet [SILENT]', '', '   ']) {
    const { wake, asleep } = setup()
    assert.equal(wake('hermes', 'wizard_t', { status: 'completed', output }, 'r1'), false)
    assert.equal(asleep(), true)
  }
  const failed = setup()
  assert.equal(failed.wake('hermes', 'wizard_t', { status: 'failed', output: 'It broke.' }, 'r1'), false)
  assert.equal(failed.asleep(), true)
  const { wake, asleep } = setup()
  assert.equal(wake('hermes', 'wizard_t', { status: 'completed', output: 'It is live.' }, 'r1'), true)
  assert.equal(asleep(), false)
})

test('a reply the owner already had when he snoozed never wakes it, nor does the same reply twice', () => {
  const before = setup()
  assert.equal(before.wake('hermes', 'wizard_t', { status: 'completed', output: 'Old answer.', updated_at: snoozedAt / 1000 - 30 }, 'r0'), false)
  assert.equal(before.wake('hermes', 'wizard_t', { status: 'completed', output: 'Old answer.' }, 'r0', snoozedAt / 1000 - 30), false)
  // The queue may see a run finish after the snooze although Hermes finished it before: Hermes's time wins.
  assert.equal(before.wake('hermes', 'wizard_t', { status: 'completed', output: 'Old answer.', completed_at: snoozedAt / 1000 - 5 }, 'r2', snoozedAt / 1000 + 5), false)
  assert.equal(before.asleep(), true)
  const { store, wake, asleep } = setup()
  assert.equal(wake('hermes', 'wizard_t', { status: 'completed', output: 'New answer.' }, 'r1'), true)
  store.set('owner', 'direct', 'wizard_t', true) // snoozed again; the clock (real) is now later than the pinned reply time
  assert.equal(wake('hermes', 'wizard_t', { status: 'completed', output: 'New answer.' }, 'r1'), false)
  assert.equal(asleep(), true)
})

test('another agent\'s snooze is woken under its own name only', () => {
  const store = new ThreadDispositionStore('')
  store.set('owner', 'direct', 'wizard_t', true, 'helper-agent')
  const wake = createSnoozeWake({ store, isSilent: isSilentResult, now: () => Date.now() + 1000 })
  assert.equal(wake('hermes', 'wizard_t', { status: 'completed', output: 'Hi.' }, 'r1'), false)
  assert.equal(wake('helper-agent', 'wizard_t', { status: 'completed', output: 'Hi.' }, 'r1'), true)
  assert.equal(store.deferredAt('direct', 'wizard_t', 'helper-agent'), 0)
})

test('run times read seconds, ms and ISO', () => {
  assert.equal(runTimeMs(1_800_000_000), 1_800_000_000_000)
  assert.equal(runTimeMs(1_800_000_000_000), 1_800_000_000_000)
  assert.equal(runTimeMs('2026-12-13T15:00:00Z'), snoozedAt)
  assert.equal(runTimeMs(null), 0)
  assert.equal(runTimeMs('nope'), 0)
})
