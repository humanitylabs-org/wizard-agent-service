// Issue 761, round 2 (live box): the main agent's Sent, run and message reads loaded every queue row of a thread with
// its saved request bodies. A scheduled thread keeps all its runs, so on a box used for months one Sent refresh read
// hundreds of MB. Thread turn states now come from a covering index; full rows are read only for turns that show.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DurableRunQueue } from '../server/run-queue.mjs'
import { projectInFlightOwnerTurns, queuedOwnerHistory, sessionTurnsOf } from '../server/service.mjs'
import { Scheduler } from '../server/scheduler.mjs'

const pid = (n) => `wizardq_${n.toString(16).padStart(32, '0')}`
const BIG = 'Synthetic run instructions. '.repeat(1000)
function queueWithLongThread(dir, { finished = 300, queued = 1 } = {}) {
  const queue = new DurableRunQueue({ statePath: join(dir, 'queue.sqlite3'), pollIntervalMs: 0, launch: async () => { throw Error('no dispatch') }, lookup: async () => ({}) })
  const insert = queue.database.prepare(`INSERT INTO wizard_run_queue (public_run_id, runtime, session_id, idempotency_key, request_hash, body, status,
    upstream_run_id, created_at, updated_at, terminal_at, agent_id, dispatch_attempted, dispatch_body) VALUES (?, 'direct', ?, ?, 'hash', ?, ?, ?, ?, ?, ?, 'hermes', 1, ?)`)
  const t = Math.floor(Date.now() / 1000) - 86400
  for (let i = 0; i < finished; i++) insert.run(pid(i), 'wizard_long', `schedule:job:${i}`, JSON.stringify({ input: `[Wizard scheduled task ${i}]` }), 'completed', `up_${i}`, t + i, t + i, t + i + 5, BIG)
  for (let i = 0; i < queued; i++) insert.run(pid(100000 + i), 'wizard_long', `wizard_send_${i}`, JSON.stringify({ input: [{ type: 'text', text: `Owner words ${i}` }] }), 'queued', '', t + finished + i, t + finished + i, null, null)
  insert.run(pid(200000), 'wizard_other', 'wizard_send_other', JSON.stringify({ input: 'Other thread' }), 'completed', 'up_other', t, t, t + 1, BIG)
  return queue
}
const counting = (queue) => {
  const calls = { full: 0, byIds: [] }
  const queuedForSession = queue.queuedForSession.bind(queue), recordsByIds = queue.recordsByIds.bind(queue)
  queue.queuedForSession = (...args) => { calls.full++; return queuedForSession(...args) }
  queue.recordsByIds = (ids) => { calls.byIds.push(...ids); return recordsByIds(ids) }
  return calls
}

test('a thread\'s turn states come from the session turns index, in queue order, without the saved requests', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idle-cpu-main-'))
  try {
    const queue = queueWithLongThread(dir, { finished: 50, queued: 2 })
    const full = queue.queuedForSession('direct', 'wizard_long'), light = queue.sessionTurns('direct', 'wizard_long')
    assert.equal(light.length, 52)
    assert.deepEqual(light.map(r => [r.publicRunId, r.status, r.terminalAt, r.upstreamRunId, r.retrySourceId, r.idempotencyKey, r.createdAt]),
      full.map(r => [r.publicRunId, r.status, r.terminalAt, r.upstreamRunId, r.retrySourceId, r.idempotencyKey, r.createdAt]))
    assert.equal(light.some(r => 'body' in r || 'dispatchBody' in r), false)
    const plan = queue.database.prepare(`EXPLAIN QUERY PLAN SELECT public_run_id, session_id, status, terminal_at, upstream_run_id, retry_source_id, idempotency_key, created_at
      FROM wizard_run_queue INDEXED BY wizard_run_queue_session_turns WHERE session_id = ? AND runtime = ? ORDER BY created_at, public_run_id`).all('wizard_long', 'direct')
    assert.match(plan.map(row => row.detail).join(' | '), /COVERING INDEX wizard_run_queue_session_turns/)
    assert.deepEqual(queue.sessionTurns('direct', ''), [])
    assert.deepEqual(sessionTurnsOf(null, 'wizard_long'), [])
    assert.equal(sessionTurnsOf(queue, 'wizard_long').length, 52)
    // A queue without the light read (a test double) still answers with its full rows.
    assert.equal(sessionTurnsOf({ queuedForSession: () => full }, 'wizard_long').length, 52)
    // Kept until the queue changes: a repeat read is the same answer in a new array; a status move or a new row shows.
    const again = queue.sessionTurns('direct', 'wizard_long')
    assert.notEqual(again, light)
    assert.deepEqual(again, light)
    again.pop()
    assert.equal(queue.sessionTurns('direct', 'wizard_long').length, 52, 'a caller changing its array never changes the next answer')
    queue.database.prepare("UPDATE wizard_run_queue SET status = 'running' WHERE public_run_id = ?").run(pid(100001))
    assert.equal(queue.sessionTurns('direct', 'wizard_long').at(-1).status, 'running')
    const before = queue.admittedForSession('direct', 'wizard_long').length
    queue.database.prepare(`INSERT INTO wizard_run_queue (public_run_id, runtime, session_id, idempotency_key, request_hash, body, status, upstream_run_id, created_at, updated_at, agent_id)
      VALUES (?, 'direct', 'wizard_long', 'wizard_send_new', 'hash', '{}', 'running', 'up_new', ?, ?, 'hermes')`).run(pid(300000), 9e9, 9e9)
    assert.equal(queue.sessionTurns('direct', 'wizard_long').length, 53)
    assert.equal(queue.admittedForSession('direct', 'wizard_long').length, before + 1)
    queue.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('history reads leave the saved dispatch requests out; the launch path still has them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idle-cpu-main-'))
  try {
    const queue = queueWithLongThread(dir, { finished: 5, queued: 0 })
    const admitted = queue.admittedForSession('direct', 'wizard_long')
    assert.equal(admitted.length, 5)
    assert.equal(admitted.every(r => r.dispatchBody === null && r.workerDispatchBody === null), true)
    assert.equal(admitted[0].body, JSON.stringify({ input: '[Wizard scheduled task 0]' }))
    assert.equal(admitted[0].upstreamRunId, 'up_0')
    assert.equal(queue.admittedForSessions('direct', ['wizard_long']).get('wizard_long').length, 5)
    assert.equal(queue.get(pid(0)).dispatchBody, BIG)
    queue.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a message read of a long thread loads only the turns that can show, and still shows the waiting send', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idle-cpu-main-'))
  try {
    const queue = queueWithLongThread(dir, { finished: 300, queued: 1 })
    const calls = counting(queue)
    const page = Buffer.from(JSON.stringify({ object: 'list', data: [{ id: 1, role: 'assistant', content: 'Earlier answer', timestamp: 1 }], pagination: { limit: 500, offset: 0, order: 'oldest', returned: 1 } }))
    const out = JSON.parse(projectInFlightOwnerTurns(page, queue, 'wizard_long').toString('utf8'))
    const shown = out.data.find(row => row.id === `queue-${pid(100000)}`)
    assert.ok(shown, 'the waiting owner send is in the thread')
    assert.equal(shown.content, 'Owner words 0')
    assert.equal(shown.wizard_queue.status, 'queued')
    assert.equal(calls.full, 0, 'no full read of the thread')
    assert.deepEqual(calls.byIds, [pid(100000)])

    // A finished thread (nothing waiting) loads no saved request at all, and has no queued history.
    const other = projectInFlightOwnerTurns(page, queue, 'wizard_other')
    assert.equal(other, page)
    assert.equal(queuedOwnerHistory(queue, 'wizard_other'), null)
    assert.equal(calls.full, 0)
    assert.deepEqual(calls.byIds, [pid(100000)])
    // A thread with a send still waiting keeps its queued history (the 404 case of a brand-new thread).
    const queued = JSON.parse(queuedOwnerHistory(queue, 'wizard_long').toString('utf8'))
    assert.equal(queued.data.at(-1).content, 'Owner words 0')
    queue.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('one kind of schedule is read without parsing every job', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idle-cpu-main-'))
  try {
    const scheduler = new Scheduler({ statePath: join(dir, 'schedules.sqlite3'), deliver: async () => ({}) })
    for (let i = 0; i < 5; i++) scheduler.create({ name: `Job ${i}`, when: { cron: '0 7 * * *' }, prompt: 'Synthetic prompt' })
    for (let i = 0; i < 3; i++) scheduler.create({ name: `Snooze ${i}`, kind: 'return', when: { once: new Date(Date.now() + 3600_000).toISOString() }, thread: `wizard_t${i}` })
    // A job saved before kinds existed has none: it is a run.
    scheduler.db.prepare('INSERT INTO schedules (id, data) VALUES (?, ?)').run('legacy', JSON.stringify({ ...scheduler.list()[0], id: 'legacy', kind: undefined }))
    assert.deepEqual(scheduler.listKind('return').map(job => job.name).sort(), ['Snooze 0', 'Snooze 1', 'Snooze 2'])
    assert.equal(scheduler.listKind('run').length, 6)
    assert.deepEqual(scheduler.listKind('return'), scheduler.list().filter(job => (job.kind ?? 'run') === 'return'))
    scheduler.db.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
