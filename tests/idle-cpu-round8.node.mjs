// Issue 761, round 8 (live box flat at ~15% of a core): the Chats list build blocked 1.7 s in the first-post restore's
// queue read (admittedForSessions) and 0.27 s in the per-thread queue stamps (sessionStamps). A scheduled chat keeps
// every run, and both reads walked every row of the queue again after any write anywhere (a running turn's heartbeat).
// These pin the fix: an unchanged thread costs a revision check, a changed one re-reads only its changed rows, and
// every answer is exactly what a fresh read of the same file returns.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DurableRunQueue } from '../server/run-queue.mjs'

const temp = () => mkdtempSync(join(tmpdir(), 'idle-cpu-round8-'))
const open = (path, keepOwnerTurns = true) => new DurableRunQueue({ statePath: path, pollIntervalMs: 0, keepOwnerTurns,
  launch: async () => { throw Error('no dispatch') }, lookup: async () => ({}) })
const ownerBody = (text) => JSON.stringify({ input: [{ type: 'input_text', text }] })

function seed(queue, scheduled = 2000) {
  const insert = queue.database.prepare(`INSERT INTO wizard_run_queue (public_run_id, runtime, session_id, idempotency_key, request_hash, body,
    status, upstream_run_id, payload_json, created_at, updated_at, terminal_at, agent_id) VALUES (?, 'direct', ?, ?, 'hash', ?, ?, ?, ?, ?, ?, ?, 'hermes')`)
  queue.database.exec('BEGIN')
  const schedule = JSON.stringify({ input: '[Wizard schedule] run\nSynthetic scheduled prompt.' })
  for (let i = 0; i < scheduled; i++) insert.run(`wizardq_s${String(i).padStart(30, '0')}`, 'wizard_schedule_r8', `schedule:r8:${i}`, schedule,
    'completed', `up_s${i}`, JSON.stringify({ created_at: i, status: 'completed' }), i, i, i + 1)
  for (let t = 0; t < 30; t++) for (let i = 0; i < 4; i++) insert.run(`wizardq_t${t}_${i}`, `wizard_t${t}`, `key_${t}_${i}`, ownerBody(`hello ${t} ${i}`),
    i === 3 ? 'queued' : 'completed', i === 3 ? '' : `up_${t}_${i}`, JSON.stringify({ created_at: 1e5 + t, admission_id: `adm_${t}_${i}` }), 1e5 + t * 10 + i, 1e5, i === 3 ? null : 1e5 + 1)
  queue.database.exec('COMMIT')
}

const ids = ['wizard_schedule_r8', ...Array.from({ length: 30 }, (_, t) => `wizard_t${t}`)]
function sameAsFresh(queue, path, label) {
  const fresh = open(path, queue.keepOwnerTurns)
  try {
    const batch = queue.admittedForSessions('direct', ids), clean = fresh.admittedForSessions('direct', ids)
    for (const id of ids) {
      assert.deepEqual(batch.get(id), clean.get(id), `${label}: ${id} batch`)
      assert.deepEqual(queue.admittedForSession('direct', id), fresh.admittedForSession('direct', id), `${label}: ${id} single`)
    }
    assert.deepEqual(queue.sessionStamps(), fresh.sessionStamps(), `${label}: stamps`)
  } finally { fresh.close() }
}

test('admitted turns: a write elsewhere costs no re-read, and a changed thread reads only its changed rows', () => {
  const dir = temp()
  try {
    const path = join(dir, 'queue.sqlite3'), queue = open(path)
    seed(queue)
    const reads = { full: 0, rows: 0 }
    const prepare = queue.database.prepare.bind(queue.database)
    queue.database.prepare = sql => {
      if (/SELECT public_run_id, runtime, session_id, agent_id/.test(sql) && /FROM wizard_run_queue INDEXED BY wizard_run_queue_session_latest/.test(sql)) reads.full++
      if (/SELECT public_run_id, runtime, session_id, agent_id/.test(sql) && /public_run_id IN \(/.test(sql)) reads.rows++
      return prepare(sql)
    }
    const first = queue.admittedForSessions('direct', ids)
    assert.equal(first.get('wizard_schedule_r8').length, 2000)
    assert.equal(first.get('wizard_t0').length, 3, 'the queued (not admitted) send is left out')
    const cold = { ...reads }
    // A running turn's heartbeat in another thread: before round 8 every listed thread was read again.
    queue.database.prepare("UPDATE wizard_run_queue SET updated_at = updated_at + 30 WHERE public_run_id = 'wizardq_t5_1'").run()
    const again = queue.admittedForSessions('direct', ids)
    assert.deepEqual(again.get('wizard_schedule_r8'), first.get('wizard_schedule_r8'))
    assert.deepEqual({ ...reads }, { full: cold.full, rows: cold.rows + 1 }, 'only the one changed row is read again')
    // A new scheduled run reads that one row, not the 2,000 before it.
    queue.database.prepare(`INSERT INTO wizard_run_queue (public_run_id, runtime, session_id, idempotency_key, request_hash, body, status,
      upstream_run_id, created_at, updated_at, agent_id) VALUES ('wizardq_snew', 'direct', 'wizard_schedule_r8', 'schedule:r8:new', 'hash', '{}', 'running', 'up_new', 5000, 5000, 'hermes')`).run()
    const after = queue.admittedForSessions('direct', ['wizard_schedule_r8']).get('wizard_schedule_r8')
    assert.equal(after.length, 2001)
    assert.equal(after.at(-1).publicRunId, 'wizardq_snew')
    assert.deepEqual({ ...reads }, { full: cold.full, rows: cold.rows + 2 })
    queue.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('admitted turns and stamps follow every kind of write exactly, also writes that leave updated_at alone', () => {
  for (const keepOwnerTurns of [true, false]) {
    const dir = temp()
    try {
      const path = join(dir, 'queue.sqlite3'), queue = open(path, keepOwnerTurns)
      seed(queue, 300)
      sameAsFresh(queue, path, 'seeded')
      const write = (sql, label) => { queue.database.prepare(sql).run(); sameAsFresh(queue, path, label) }
      // Each of these moves no updated_at: the old whole-queue mark caught them, the row revision must too.
      write("UPDATE wizard_run_queue SET status = 'failed' WHERE public_run_id = 'wizardq_t1_0'", 'status only')
      write(`UPDATE wizard_run_queue SET body = '${ownerBody('edited words')}' WHERE public_run_id = 'wizardq_t1_1'`, 'body only')
      write("UPDATE wizard_run_queue SET merged_into = 'wizardq_t1_2' WHERE public_run_id = 'wizardq_t1_1'", 'merged_into only')
      write("UPDATE wizard_run_queue SET fold_body = '{\"input\":\"x\"}' WHERE public_run_id = 'wizardq_t1_2'", 'fold_body only')
      write("UPDATE wizard_run_queue SET payload_json = '{\"created_at\":7,\"admission_id\":\"moved\"}' WHERE public_run_id = 'wizardq_t2_0'", 'payload only')
      write("UPDATE wizard_run_queue SET upstream_run_id = 'up_late' WHERE public_run_id = 'wizardq_t2_3'", 'admitted late')
      write("UPDATE wizard_run_queue SET retry_source_id = 'wizardq_t2_0', retry_order_at = 3 WHERE public_run_id = 'wizardq_t2_1'", 'retry link')
      write("DELETE FROM wizard_run_queue WHERE public_run_id = 'wizardq_t3_0'", 'delete')
      // A row deleted and written again under the same id, same count: the revision still moves.
      write("DELETE FROM wizard_run_queue WHERE public_run_id = 'wizardq_t4_0'", 'delete before re-insert')
      write(`INSERT INTO wizard_run_queue (public_run_id, runtime, session_id, idempotency_key, request_hash, body, status, upstream_run_id,
        created_at, updated_at, agent_id) VALUES ('wizardq_t4_0', 'direct', 'wizard_t4', 'key_again', 'hash', '${ownerBody('again')}', 'completed', 'up_again', 1, 1e5, 'hermes')`, 're-insert')
      write("UPDATE wizard_run_queue SET session_id = 'wizard_t6' WHERE public_run_id = 'wizardq_t5_0'", 'moved thread')
      // Retention: a pruned owner turn moves into the ledger; the thread shows it from there.
      if (keepOwnerTurns) {
        queue.database.prepare("UPDATE wizard_run_queue SET terminal_at = 1 WHERE public_run_id IN ('wizardq_t7_0', 'wizardq_t7_1')").run()
        queue.database.prepare("UPDATE wizard_run_queue SET terminal_at = 2 WHERE session_id <> 'wizard_t7' AND terminal_at IS NOT NULL").run()
        const kept = queue.admittedForSession('direct', 'wizard_t7')
        queue._pruneTerminal(true)
        sameAsFresh(queue, path, 'pruned into the ledger')
        assert.deepEqual(queue.admittedForSession('direct', 'wizard_t7').map(record => record.publicRunId), kept.map(record => record.publicRunId))
        write("DELETE FROM wizard_owner_turn_ledger WHERE public_run_id = 'wizardq_t7_0'", 'ledger eviction')
      }
      // Another connection's write (a second process on the same file).
      const other = new DatabaseSync(path)
      other.prepare("UPDATE wizard_run_queue SET status = 'cancelled' WHERE public_run_id = 'wizardq_t8_0'").run()
      other.close()
      sameAsFresh(queue, path, 'other connection')
      queue.close()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
})

test('stamps: one aggregate per thread, kept until a write, and a queue from before round 8 gets its revisions', () => {
  const dir = temp()
  try {
    const path = join(dir, 'queue.sqlite3')
    let queue = open(path)
    seed(queue, 50)
    queue.close()
    // An older build's file: no revision table or triggers.
    const old = new DatabaseSync(path)
    old.exec(`DROP TRIGGER wizard_run_queue_rev_insert; DROP TRIGGER wizard_run_queue_rev_update; DROP TRIGGER wizard_run_queue_rev_delete;
      DROP TABLE wizard_run_queue_rev; DROP TABLE wizard_run_queue_rev_seq;`)
    old.prepare("UPDATE wizard_run_queue SET status = 'failed' WHERE public_run_id = 'wizardq_t0_0'").run()
    old.close()
    queue = open(path)
    const stamps = queue.sessionStamps()
    assert.equal(stamps.size, 31)
    assert.equal(stamps.get('wizard_schedule_r8').split(':')[0], '50')
    assert.equal(queue.admittedForSession('direct', 'wizard_t0')[0].status, 'failed')
    const plan = queue.database.prepare(`EXPLAIN QUERY PLAN SELECT session_id, count(*) AS n, max(rev) AS top FROM wizard_run_queue_rev
      INDEXED BY wizard_run_queue_rev_session GROUP BY session_id`).all().map(row => row.detail).join(' | ')
    assert.match(plan, /COVERING INDEX wizard_run_queue_rev_session/)
    assert.doesNotMatch(plan, /TEMP B-TREE/)
    const before = queue.sessionStamps().get('wizard_t1')
    queue.database.prepare("UPDATE wizard_run_queue SET updated_at = updated_at WHERE public_run_id = 'wizardq_t1_0'").run()
    assert.notEqual(queue.sessionStamps().get('wizard_t1'), before, 'any write to a row moves its thread stamp')
    assert.equal(queue.sessionStamps().get('wizard_t2'), stamps.get('wizard_t2'), 'other threads keep theirs')
    queue.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
