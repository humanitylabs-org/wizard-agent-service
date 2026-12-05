// Issue 761, round 9: after round 8 the Chats list's first-post restore still parsed every saved request of each listed
// thread on every build (restoreOwnerTurns: ~20 ms a build for a scheduled chat with 30,000 runs, whose first post is
// decided again after each new report). The queue hands out the same read-only record while its row is unchanged, so
// the parse is kept per record. These pin it: a second restore over unchanged rows parses no saved request, a changed
// row is parsed again, and every answer is exactly what a fresh queue gives.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DurableRunQueue } from '../server/run-queue.mjs'
import { restoreOwnerTurns } from '../server/service.mjs'

const open = (path) => new DurableRunQueue({ statePath: path, pollIntervalMs: 0, keepOwnerTurns: true,
  launch: async () => { throw Error('no dispatch') }, lookup: async () => ({}) })
const ownerBody = (text) => JSON.stringify({ input: [{ type: 'input_text', text }] })
const SID = 'wizard_r9_owner', SCHED = 'wizard_r9_schedule'

function seed(queue, scheduled = 3000) {
  const insert = queue.database.prepare(`INSERT INTO wizard_run_queue (public_run_id, runtime, session_id, idempotency_key, request_hash, body,
    status, upstream_run_id, payload_json, created_at, updated_at, terminal_at, agent_id) VALUES (?, 'direct', ?, ?, 'hash', ?, ?, ?, ?, ?, ?, ?, 'hermes')`)
  queue.database.exec('BEGIN')
  const schedule = JSON.stringify({ input: '[Wizard schedule] run\nSynthetic scheduled prompt.' })
  for (let i = 0; i < scheduled; i++) insert.run(`wizardq_s${String(i).padStart(30, '0')}`, SCHED, `schedule:r9:${i}`, schedule,
    'completed', `up_s${i}`, JSON.stringify({ created_at: i, status: 'completed' }), i, i, i + 1)
  insert.run('wizardq_owner_1', SID, 'key_owner_1', ownerBody('Synthetic owner words'), 'completed', 'up_owner_1',
    JSON.stringify({ created_at: 1000, admission_id: 'adm-owner-1' }), 1000, 1000, 1001)
  queue.database.exec('COMMIT')
}

// The history page Hermes gives: the owner's turn stamped internal_notification (the case the restore exists for),
// without its admission id, so it matches by words and time.
const page = (sessionId, content) => Buffer.from(JSON.stringify({ object: 'list', session_id: sessionId, data: [
  { id: 1, session_id: sessionId, role: 'user', display_kind: 'internal_notification', timestamp: 1000.2, content },
  { id: 2, session_id: sessionId, role: 'assistant', content: 'Synthetic reply', timestamp: 1001 },
] }))
const restored = (queue, sessionId, content, options) => JSON.parse(restoreOwnerTurns(page(sessionId, content), queue, sessionId, null, options).toString()).data

function countingParses(bodies, work) {
  const parse = JSON.parse
  let n = 0
  JSON.parse = function (text, ...rest) { if (bodies.has(text)) n++; return parse.call(this, text, ...rest) }
  try { work() } finally { JSON.parse = parse }
  return n
}

test('owner-turn restore: unchanged queue rows are parsed once, not on every Chats list build', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idle-cpu-round9-'))
  try {
    const path = join(dir, 'queue.sqlite3'), queue = open(path)
    seed(queue)
    const bodies = new Set(queue.database.prepare('SELECT body FROM wizard_run_queue').all().map((row) => row.body))
    // A scheduled chat (every send a machine message): its first post is decided again after each new report.
    const cold = countingParses(bodies, () => restored(queue, SCHED, '[Wizard schedule] run'))
    assert.equal(cold, 3000, 'the first build parses each saved request once')
    for (const screenshots of [false, true]) countingParses(bodies, () => restored(queue, SCHED, '[Wizard schedule] run', { screenshots }))
    const warm = countingParses(bodies, () => {
      for (let i = 0; i < 5; i++) for (const screenshots of [false, true]) restored(queue, SCHED, '[Wizard schedule] run', { screenshots })
    })
    assert.equal(warm, 0, 'later builds over unchanged rows parse nothing')

    // The owner's own turn is still put back as his bubble, from the kept parse too.
    for (let i = 0; i < 2; i++) {
      const out = restored(queue, SID, 'Synthetic owner words')
      assert.equal(out[0].display_kind, undefined, `owner turn restored (pass ${i})`)
    }

    // A changed row (its revision moves) is parsed again and its new words count.
    queue.database.prepare('UPDATE wizard_run_queue SET body = ? WHERE public_run_id = ?').run(ownerBody('Edited synthetic words'), 'wizardq_owner_1')
    bodies.add(ownerBody('Edited synthetic words'))
    let out
    const changed = countingParses(bodies, () => { out = restored(queue, SID, 'Edited synthetic words') })
    assert.equal(changed, 1, 'only the changed row is parsed again')
    assert.equal(out[0].display_kind, undefined, 'the edited words match')

    // Same answers as a fresh queue over the same file.
    const fresh = open(path)
    try {
      for (const [sid, words] of [[SID, 'Edited synthetic words'], [SCHED, '[Wizard schedule] run']]) {
        for (const screenshots of [false, true]) assert.deepEqual(restored(queue, sid, words, { screenshots }), restored(fresh, sid, words, { screenshots }))
      }
    } finally { fresh.close() }
    queue.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('owner-turn restore: a record object whose saved request is replaced is read again', () => {
  const first = ownerBody('First synthetic words'), second = ownerBody('Second synthetic words')
  const record = { body: first, payload: { admission_id: 'adm-owner-1', created_at: 1000 }, createdAt: 1000, status: 'completed', publicRunId: 'wizardq_x' }
  const view = { admittedForSession: (runtime, sid) => runtime === 'direct' && sid === SID ? [record] : [] }
  const bodies = new Set([first, second])
  assert.equal(countingParses(bodies, () => assert.equal(restored(view, SID, 'First synthetic words')[0].display_kind, undefined)), 1)
  assert.equal(countingParses(bodies, () => restored(view, SID, 'First synthetic words')), 0, 'kept while unchanged')
  record.body = second
  assert.equal(countingParses(bodies, () => assert.equal(restored(view, SID, 'Second synthetic words')[0].display_kind, undefined)), 1, 'a replaced request is parsed again')
})
