// Issue 761, round 3 (live box still at 33-38% of a core with a phone and a desktop open): every periodic tick and
// every list or schedules poll still re-read work that had not changed, and each cost grew with the box's history
// (threads, kept runs, kept schedule occurrences). These pin the fixes: each read now costs what changed since the
// last one, and answers exactly as before.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { findPendingFollowThroughs, followThroughReadStats, FOLLOW_THROUGH_PREFIX } from '../server/delegation-follow-through.mjs'
import { DurableRunQueue, NOT_QUEUED_OR_FINISHED } from '../server/run-queue.mjs'
import { Scheduler, handleSchedulesApi, projectFollowUpsPayload } from '../server/scheduler.mjs'
import { selectWindow } from '../server/session-list-window.mjs'

const temp = () => mkdtempSync(join(tmpdir(), 'idle-cpu-round3-'))

function stateDb(path, threads) {
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, parent_session_id TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, active INTEGER DEFAULT 1);
    CREATE INDEX idx_messages_session_id ON messages(session_id, id);
    CREATE TABLE session_turn_leases (conversation_id TEXT, expires_at REAL);`)
  const insert = db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)')
  const at = Date.now() / 1000 - 600
  db.exec('BEGIN')
  for (let i = 0; i < threads; i++) {
    db.prepare('INSERT INTO sessions (id, source) VALUES (?, ?)').run(`wizard_t${i}`, 'api_server')
    insert.run(`wizard_t${i}`, 'user', `Synthetic question ${i}`, at)
    insert.run(`wizard_t${i}`, 'assistant', `Synthetic answer ${i}`, at + 1)
  }
  db.exec('COMMIT')
  return db
}

test('the follow-through watcher reads only threads with new messages after its first walk, and finds the same rows', () => {
  const dir = temp()
  try {
    const path = join(dir, 'state.db'), db = stateDb(path, 400)
    const now = Date.now()
    const before = { ...followThroughReadStats }
    assert.deepEqual(findPendingFollowThroughs(path, { now }), [])
    assert.equal(followThroughReadStats.walks - before.walks, 1)
    assert.equal(followThroughReadStats.seeks - before.seeks, 400, 'the first tick walks every thread once')

    // Nothing new: the next tick seeks no thread at all (before: 400 seeks every 5 s).
    const quiet = { ...followThroughReadStats }
    assert.deepEqual(findPendingFollowThroughs(path, { now: now + 5000 }), [])
    assert.deepEqual({ ...followThroughReadStats }, quiet)

    // A helper result lands in one thread: only that thread is read, and it is found.
    db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run('wizard_t7', 'user', `${FOLLOW_THROUGH_PREFIX}] synthetic findings`, now / 1000)
    const landed = { ...followThroughReadStats }
    const found = findPendingFollowThroughs(path, { now: now + 10_000 })
    assert.deepEqual(found.map(row => row.sessionId), ['wizard_t7'])
    assert.equal(followThroughReadStats.walks, landed.walks)
    assert.equal(followThroughReadStats.seeks - landed.seeks, 1)
    // Still waiting on the next tick (only the waiting thread is re-checked).
    assert.deepEqual(findPendingFollowThroughs(path, { now: now + 15_000 }).map(row => row.sessionId), ['wizard_t7'])

    // A running turn hides it, as before; the agent's reply ends it.
    db.prepare('INSERT INTO session_turn_leases VALUES (?, ?)').run('wizard_t7', now / 1000 + 60)
    assert.deepEqual(findPendingFollowThroughs(path, { now: now + 20_000 }), [])
    db.exec('DELETE FROM session_turn_leases')
    db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run('wizard_t7', 'assistant', 'Synthetic finished answer', now / 1000 + 1)
    assert.deepEqual(findPendingFollowThroughs(path, { now: now + 25_000 }), [])

    // Threads outside the Wizard prefixes never count, and a full walk still runs every 15 minutes.
    db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run('cron_x', 'user', `${FOLLOW_THROUGH_PREFIX}] cron`, now / 1000 + 2)
    assert.deepEqual(findPendingFollowThroughs(path, { now: now + 30_000 }), [])
    const late = { ...followThroughReadStats }
    findPendingFollowThroughs(path, { now: now + 16 * 60_000 })
    assert.equal(followThroughReadStats.walks - late.walks, 1)

    // A wider age window than the last one walks once, so the older rows it admits are found at once.
    db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run('wizard_t9', 'user', `${FOLLOW_THROUGH_PREFIX}] older findings`, now / 1000 - 3 * 3600)
    const later = now + 17 * 60_000
    assert.deepEqual(findPendingFollowThroughs(path, { now: later, maxAgeSeconds: 60 }), [])
    assert.deepEqual(findPendingFollowThroughs(path, { now: later, maxAgeSeconds: 6 * 3600 }).map(row => row.sessionId), ['wizard_t9'])
    db.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the run-queue tick finds its unfinished runs with index seeks, the same rows as NOT IN', () => {
  const dir = temp()
  try {
    const queue = new DurableRunQueue({ statePath: join(dir, 'queue.sqlite3'), pollIntervalMs: 0, launch: async () => { throw Error('no dispatch') }, lookup: async () => ({}) })
    const statuses = ['queued', 'launching', 'running', 'waiting_for_approval', 'stopping', 'unknown', 'completed', 'failed', 'cancelled', 'interrupted', 'submitting']
    const insert = queue.database.prepare(`INSERT INTO wizard_run_queue (public_run_id, runtime, session_id, idempotency_key, request_hash, body, status,
      upstream_run_id, created_at, updated_at, agent_id) VALUES (?, 'direct', 'wizard_q', ?, 'hash', '{}', ?, 'up', ?, ?, 'hermes')`)
    statuses.forEach((status, i) => insert.run(`wizardq_${String(i).padStart(32, '0')}`, `key_${i}`, status, i, i))
    const ids = where => queue.database.prepare(`SELECT public_run_id FROM wizard_run_queue INDEXED BY wizard_run_queue_fifo WHERE ${where} ORDER BY public_run_id`).all().map(row => row.public_run_id)
    assert.deepEqual(ids(NOT_QUEUED_OR_FINISHED), ids("status NOT IN ('queued','completed','failed','cancelled','interrupted')"))
    assert.equal(ids(NOT_QUEUED_OR_FINISHED).length, 6)
    const plan = queue.database.prepare(`EXPLAIN QUERY PLAN SELECT public_run_id FROM wizard_run_queue INDEXED BY wizard_run_queue_fifo WHERE ${NOT_QUEUED_OR_FINISHED}`).all()
    const steps = plan.map(row => row.detail).join(' | ')
    assert.doesNotMatch(steps, /\bSCAN\b/, steps)
    queue.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a Sent page of many threads is answered from the per-thread memo, and admittedForSessions shares it', () => {
  const dir = temp()
  try {
    const queue = new DurableRunQueue({ statePath: join(dir, 'queue.sqlite3'), pollIntervalMs: 0, launch: async () => { throw Error('no dispatch') }, lookup: async () => ({}) })
    const insert = queue.database.prepare(`INSERT INTO wizard_run_queue (public_run_id, runtime, session_id, idempotency_key, request_hash, body, status,
      upstream_run_id, created_at, updated_at, terminal_at, agent_id) VALUES (?, 'direct', ?, ?, 'hash', '{}', 'completed', ?, ?, ?, ?, 'hermes')`)
    for (let i = 0; i < 300; i++) insert.run(`wizardq_${String(i).padStart(32, '0')}`, `wizard_s${i % 150}`, `key_${i}`, `up_${i}`, i, i, i + 1)
    const reads = { turns: 0, latest: 0 }
    const prepare = queue.database.prepare.bind(queue.database)
    queue.database.prepare = sql => {
      if (sql.includes('wizard_run_queue_session_turns')) reads.turns++
      // Issue 761 round 8: a thread's admitted records are read by session or by changed row ids.
      if (sql.includes('SELECT public_run_id, runtime, session_id, agent_id')) reads.latest++
      return prepare(sql)
    }
    const threads = Array.from({ length: 150 }, (_, i) => `wizard_s${i}`)
    const first = threads.map(id => queue.sessionTurns('direct', id))
    assert.equal(reads.turns, 150)
    // Before: 64 threads were kept, so a refresh over 150 threads read every one of them again.
    assert.deepEqual(threads.map(id => queue.sessionTurns('direct', id)), first)
    assert.equal(reads.turns, 150)

    const one = queue.admittedForSession('direct', 'wizard_s3')
    reads.latest = 0
    const batch = queue.admittedForSessions('direct', ['wizard_s3', 'wizard_s4'])
    assert.equal(reads.latest, 1, 'one batched read for the thread the memo did not hold')
    assert.deepEqual(batch.get('wizard_s3'), one)
    assert.equal(batch.get('wizard_s4').length, 2)
    queue.admittedForSessions('direct', ['wizard_s3', 'wizard_s4'])
    assert.equal(reads.latest, 1, 'both threads now come from the memo')
    // A queue write is seen at once.
    insert.run(`wizardq_${'9'.repeat(32)}`, 'wizard_s4', 'key_new', 'up_new', 999, 999, 1000)
    assert.equal(queue.admittedForSessions('direct', ['wizard_s4']).get('wizard_s4').length, 3)
    assert.equal(queue.sessionTurns('direct', 'wizard_s4').length, 3)
    queue.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('schedules: unfinished runs come from a partial index, and an unchanged poll is answered without re-reading', async () => {
  const dir = temp()
  try {
    const scheduler = new Scheduler({ statePath: join(dir, 'schedules.sqlite3'), deliver: async () => ({}) })
    const plan = scheduler.db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM schedule_occurrences WHERE admitted=1 AND finished_at IS NULL
      AND (json_extract(data,'$.kind')='watch' OR instant > ?)`).all(0).map(row => row.detail).join(' | ')
    assert.match(plan, /schedule_unfinished/)
    for (let i = 0; i < 4; i++) scheduler.create({ name: `Job ${i}`, when: { cron: '0 7 * * *' }, prompt: 'Synthetic prompt' })
    // Round 10: the read projects from kept jobs (each with its revision), so count projections, not whole-list parses.
    let lists = 0
    const project = scheduler.project.bind(scheduler)
    scheduler.project = job => { lists++; return project(job) }
    const get = async (headers = {}) => {
      const sent = []
      const response = { writeHead: (status, h) => sent.push({ status, h }), end: () => {} }
      await handleSchedulesApi({ method: 'GET', headers }, response, new URL('http://x/wizard/v1/schedules'), {
        scheduler, readBody: async () => ({}), sendJson: (_response, status, value, h) => sent.push({ status, value, h }) })
      return sent[0]
    }
    const first = await get()
    assert.equal(first.status, 200)
    assert.equal(first.value.schedules.length, 4)
    assert.equal(lists, 4)
    const second = await get()
    assert.deepEqual(second.value, first.value)
    assert.equal(second.h.ETag, first.h.ETag)
    assert.equal(lists, 4, 'an unchanged list is not parsed and projected again')
    assert.equal((await get({ 'if-none-match': first.h.ETag })).status, 304)
    // A change shows on the next poll.
    scheduler.update(first.value.schedules[0].id, { name: 'Renamed job' })
    const third = await get()
    assert.equal(lists, 5, 'only the renamed job is projected again')
    assert.ok(third.value.schedules.some(job => job.name === 'Renamed job'))
    assert.notEqual(third.h.ETag, first.h.ETag)

    // Follow-ups on list rows: the same fields as before, kept until a schedule changes, gone once stopped.
    const watch = scheduler.create({ name: 'Watch the build', kind: 'watch', when: { every: 30 }, thread: 'wizard_w1', prompt: 'Synthetic check', agent: 'main' })
    const rows = { data: [{ id: 'wizard_w1' }, { id: 'wizard_other' }] }
    projectFollowUpsPayload(rows, scheduler, { agent: 'main' })
    assert.equal(rows.data[0].wizard_follow_up.count, 1)
    assert.deepEqual(rows.data[0].wizard_follow_up.names, ['Watch the build'])
    assert.equal(rows.data[1].wizard_follow_up, undefined)
    const parses = lists
    projectFollowUpsPayload({ data: [{ id: 'wizard_w1' }] }, scheduler, { agent: 'main' })
    assert.equal(lists, parses)
    scheduler.delete(watch.id)
    const after = { data: [{ id: 'wizard_w1' }] }
    projectFollowUpsPayload(after, scheduler, { agent: 'main' })
    assert.equal(after.data[0].wizard_follow_up, undefined)
    scheduler.db.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a list window over the same shared rows gives each request its own dispositions', () => {
  const now = Date.now()
  const rows = Array.from({ length: 5 }, (_, i) => ({ id: `s${i}`, title: `Chat ${i}`, last_active: (now - i * 60_000) / 1000 }))
  const reuseNormalized = true
  selectWindow(rows, { now, dispositions: { 'direct:s1': { deferred: true } }, reuseNormalized })
  // The next selection reuses the normalized rows but not the other request's dispositions or overrides.
  const again = selectWindow(rows, { now, overrides: { s2: { archived: true } }, reuseNormalized })
  assert.equal(again.archive_total, 1)
  assert.deepEqual(selectWindow(rows, { now, reuseNormalized }), selectWindow(rows, { now }))
  assert.deepEqual(Object.keys(rows[1]).sort(), ['id', 'last_active', 'title'], 'the shared row itself is never changed')
})
