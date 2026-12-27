// Issue 761, round 4 (live box still at 23-46% of a core with a phone and a desktop open): the open-chat history read
// (~160 a minute live, ~100 ms each) re-ran every history projection over an unchanged page, and the Schedules memo
// never held because every refresh wrote the same values back. These pin the fixes, and that answers stay the same.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHistoryMemo, etagMatches, historyMemoStats } from '../server/history-memo.mjs'
import { DatabaseSync } from 'node:sqlite'
import { DurableRunQueue } from '../server/run-queue.mjs'
import { Scheduler } from '../server/scheduler.mjs'
import { createWizardServer, listen } from '../server/service.mjs'

const temp = () => mkdtempSync(join(tmpdir(), 'idle-cpu-round4-'))
const close = (s) => new Promise((r) => { s.closeAllConnections?.(); s.close(r) })

test('the history memo keeps an answer only while its page, its thread\'s queue state and its extras are the same', () => {
  let wall = 1_000_000
  const memo = createHistoryMemo({ now: () => wall, ttlMs: 30_000 })
  let mark = 'm1', turns = [{ publicRunId: 'r1', status: 'completed', terminalAt: 5 }]
  const queue = { mark: () => mark, turns: () => turns }
  const page = Buffer.from('{"data":[1]}'), body = Buffer.from('{"data":["one"]}')
  assert.equal(memo.get('k', page, { queue }), null)
  const kept = memo.set('k', page, body, { queue, extra: 'x' })
  assert.match(kept.etag, /^"h[\w-]+"$/)
  assert.equal(memo.get('k', page, { queue, extra: 'x' }).body, body)
  assert.equal(memo.get('k', Buffer.from('{"data":[1,2]}'), { queue, extra: 'x' }), null, 'a new message upstream is a new answer')
  assert.equal(memo.get('k', page, { queue, extra: 'y' }), null, 'a changed switch or sweep card is a new answer')
  assert.equal(memo.get('other', page, { queue, extra: 'x' }), null)
  // Another thread's run moved the queue: this thread's turns are all finished and unchanged, so the answer holds.
  mark = 'm2'
  assert.equal(memo.get('k', page, { queue, extra: 'x' }).body, body)
  // This thread got a new turn (still queued): projected afresh, and again while it is unfinished and the queue moves.
  mark = 'm3'; turns = [...turns, { publicRunId: 'r2', status: 'queued', terminalAt: null }]
  assert.equal(memo.get('k', page, { queue, extra: 'x' }), null)
  memo.set('k', page, body, { queue, extra: 'x' })
  assert.ok(memo.get('k', page, { queue, extra: 'x' }), 'nothing moved since: kept')
  mark = 'm4'
  assert.equal(memo.get('k', page, { queue, extra: 'x' }), null, 'an unfinished turn never rides on another thread\'s queue change')
  // Without the page: only when the thread's state.db rows are unchanged too, and none of its turns is still going.
  mark = 'm5'; turns = turns.map(turn => ({ ...turn, terminalAt: 9 }))
  memo.set('k', page, body, { queue, extra: 'x', threadMark: 't1' })
  assert.equal(memo.peek('k', { queue, extra: 'x', threadMark: 't1' }).body, body)
  assert.equal(memo.peek('k', { queue, extra: 'x', threadMark: 't2' }), null, 'a new row in the thread: Hermes is asked')
  assert.equal(memo.peek('k', { queue, extra: 'x', threadMark: '' }), null, 'no state.db mark (no file, a turn running): Hermes is asked')
  assert.equal(memo.get('k', page, { queue, extra: 'x', threadMark: 't2' }).body, body, 'the same page under a new mark')
  assert.ok(memo.peek('k', { queue, extra: 'x', threadMark: 't2' }), 'and that mark stands for it from then on')
  turns = [...turns, { publicRunId: 'r3', status: 'running', terminalAt: null }]
  // Round 7: a turn still going skips Hermes too, but only within 15 s of Hermes last answering the same page.
  assert.ok(memo.peek('k', { queue, extra: 'x', threadMark: 't2' }), 'a turn still going, Hermes answered just now')
  wall += 15_001
  assert.equal(memo.peek('k', { queue, extra: 'x', threadMark: 't2' }), null, 'a turn still going: Hermes is asked again after 15 s')
  assert.ok(memo.get('k', page, { queue, extra: 'x', threadMark: 't2' }), 'Hermes answered the same page')
  assert.ok(memo.peek('k', { queue, extra: 'x', threadMark: 't2' }), 'and the next 15 s are served again')
  turns = turns.slice(0, 2)
  // A Hermes turn lease counts as a turn going: the same 15 s.
  wall += 10_000
  assert.ok(memo.peek('k', { queue, extra: 'x', threadMark: 't2', live: true }), 'a Hermes lease, checked 10 s ago')
  wall += 5_001
  assert.equal(memo.peek('k', { queue, extra: 'x', threadMark: 't2', live: true }), null, 'a Hermes lease: asked again after 15 s')
  // Anything read from disk along the way is looked at again after the TTL.
  mark = 'm3'; turns = turns.slice(0, 2); memo.set('k', page, body, { queue, extra: 'x' })
  wall += 30_001
  assert.equal(memo.get('k', page, { queue, extra: 'x' }), null)
  assert.equal(etagMatches({ headers: { 'if-none-match': `W/${kept.etag}, "other"` } }, kept.etag), true)
  assert.equal(etagMatches({ headers: {} }, kept.etag), false)
})

test('an unchanged open-chat read is answered from the memo, the same as a fresh build, and a change always shows', { timeout: 30000 }, async (t) => {
  const root = temp(); const servers = []
  t.after(async () => { for (const s of servers.reverse()) await close(s); rmSync(root, { recursive: true, force: true }) })
  const rows = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, session_id: 'wizard_open', role: i % 2 ? 'assistant' : 'user', content: `Synthetic ${i} words`, timestamp: 1_800_000_000 + i }))
  const up = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json'); const url = new URL(req.url, 'http://fixture')
    if (url.pathname === '/api/sessions/wizard_open/messages') { res.end(JSON.stringify({ object: 'list', data: rows, has_more: false, pagination: { limit: 500, offset: 0, order: 'oldest', returned: rows.length } })); return }
    if (url.pathname === '/api/sessions') { res.end(JSON.stringify({ data: [], has_more: false })); return }
    res.end('{}')
  }); servers.push(up); const u = await listen(up)
  const base = { upstreamOrigin: `http://127.0.0.1:${u.port}`, hermesKey: 'synthetic-api-key', requireAccess: false, agents: false, agentBridge: false, followThrough: false,
    joinedDelegation: 'off', archivedSessionReader: () => [], pendingFirstSendReader: () => [], runQueuePollIntervalMs: 0, activeSessionReader: async () => [], dispatchHealthReader: () => false }
  mkdirSync(join(root, 'a')); mkdirSync(join(root, 'b'))
  const kept = createWizardServer({ ...base, wizardOsHome: join(root, 'a'), runQueueStatePath: join(root, 'a', 'queue.sqlite3') }); servers.push(kept)
  const fresh = createWizardServer({ ...base, wizardOsHome: join(root, 'b'), runQueueStatePath: join(root, 'b', 'queue.sqlite3'), historyMemo: false }); servers.push(fresh)
  const [a, b] = [await listen(kept), await listen(fresh)]
  const path = '/wizard/hermes/api/sessions/wizard_open/messages?order=oldest&limit=500&offset=0&include_compacted=true&view=wizard'
  const read = async (port, headers = {}) => { const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers }); return { status: r.status, etag: r.headers.get('etag'), text: await r.text() } }
  const first = await read(a.port)
  assert.equal(first.status, 200)
  assert.ok(first.etag)
  const before = { ...historyMemoStats }
  const second = await read(a.port)
  assert.equal(historyMemoStats.hits - before.hits, 1, 'the second read is served from the memo')
  assert.equal(second.text, first.text)
  assert.equal(second.text, (await read(b.port)).text, 'the kept answer is what a fresh build answers')
  const conditional = await read(a.port, { 'If-None-Match': first.etag })
  assert.equal(conditional.status, 304)
  assert.equal(conditional.text, '')
  // A new reply lands: the next read shows it.
  rows.push({ id: 41, session_id: 'wizard_open', role: 'assistant', content: 'A brand new synthetic reply', timestamp: 1_800_000_100 })
  const third = await read(a.port, { 'If-None-Match': first.etag })
  assert.equal(third.status, 200)
  assert.match(third.text, /A brand new synthetic reply/)
  assert.notEqual(third.etag, first.etag)
  assert.equal(third.text, (await read(b.port)).text)
  // The owner's next message waits in the queue (another connection writes it): it shows at once in the thread.
  const waitingAt = Date.now() / 1000
  for (const dir of ['a', 'b']) {
    const queue = new DurableRunQueue({ statePath: join(root, dir, 'queue.sqlite3'), pollIntervalMs: 0, launch: async () => { throw Error('no dispatch') }, lookup: async () => ({}) })
    queue.database.prepare(`INSERT INTO wizard_run_queue (public_run_id, runtime, session_id, idempotency_key, request_hash, body, status, upstream_run_id, created_at, updated_at, agent_id)
      VALUES ('wizardq_${'0'.repeat(31)}1', 'direct', 'wizard_open', 'wizard_send_waiting', 'hash', ?, 'queued', '', ?, ?, 'hermes')`).run(JSON.stringify({ input: 'Synthetic waiting words' }), waitingAt, waitingAt)
    queue.close()
  }
  const fourth = await read(a.port)
  assert.match(fourth.text, /Synthetic waiting words/)
  assert.equal(fourth.text, (await read(b.port)).text)
})

test('a run still going no longer rewrites its occurrence on every refresh, so the kept Schedules answer holds', async () => {
  const dir = temp()
  try {
    let lookups = 0
    const scheduler = new Scheduler({ statePath: join(dir, 'schedules.sqlite3'), deliver: async () => ({}),
      lookup: async () => { lookups++; return { status: 'running', started_at: 1_800_000_000 } } })
    const job = scheduler.create({ name: 'Synthetic watcher', when: { every: 15 }, prompt: 'Synthetic prompt' })
    const at = Date.now() - 60_000
    scheduler.db.prepare(`INSERT INTO schedule_occurrences(key, job_id, instant, data, admitted, receipt, admitted_at) VALUES (?, ?, ?, ?, 1, ?, ?)`)
      .run(`schedule:${job.id}:${at}`, job.id, at, JSON.stringify({ kind: 'run', agent: 'hermes' }), JSON.stringify({ run_id: 'run_synthetic' }), at)
    await scheduler.refreshRuns()
    assert.equal(scheduler.project(scheduler.get(job.id)).lastRun.outcome, 'running')
    const mark = scheduler.changeMark()
    let reads = 0
    const read = () => scheduler.memoized('synthetic', () => ++reads)
    read()
    for (let i = 0; i < 3; i++) { await scheduler.refreshRuns(); read() }
    assert.equal(lookups, 4)
    assert.equal(scheduler.changeMark(), mark, 'an unchanged run writes nothing')
    assert.equal(reads, 1, 'so the kept answer is reused')
    // The run finishes: written once, and the next read is built again.
    scheduler.lookup = async () => ({ status: 'completed', output: 'Synthetic answer', started_at: 1_800_000_000, finished_at: 1_800_000_060 })
    await scheduler.refreshRuns(); read()
    assert.notEqual(scheduler.changeMark(), mark)
    assert.equal(reads, 2)
    assert.equal(scheduler.project(scheduler.get(job.id)).lastRun.outcome, 'posted')
    scheduler.db.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a logged [event-loop] window names what used the core over the whole window, and the process CPU', async () => {
  const { lagLine, windowHot } = await import('../server/speed-meter.mjs')
  const frame = (id, functionName, url, children = []) => ({ id, callFrame: { functionName, url, lineNumber: 9 }, children })
  // Many short reads (no single long stretch): 30 x 5 ms in a history projection, idle in between.
  const profile = { nodes: [frame(1, '(root)', '', [2, 3]), frame(2, '(idle)', ''), frame(3, 'handle', 'file:///app/server/service.mjs', [4]), frame(4, 'parse', '')],
    samples: [], timeDeltas: [] }
  for (let i = 0; i < 30; i++) { profile.samples.push(4, 2); profile.timeDeltas.push(5000, 20000) }
  const hot = windowHot(profile)
  assert.deepEqual(hot, { self: ['150ms parse (native):10'], under: ['150ms handle service.mjs:10'] })
  const line = lagLine({ window_ms: 60000, delay_p99_ms: 20, delay_max_ms: 1200, utilization: 0.5 }, new Map(), 0, { hot, cpuPct: 31.26 })
  const logged = JSON.parse(line.replace('[event-loop] ', ''))
  assert.equal(logged.cpu_pct, 31.3)
  assert.deepEqual(logged.hot, hot)
  assert.equal(windowHot({ nodes: [], samples: [] }), null)
})

test('with Hermes\' state.db, an unchanged open chat is answered without asking Hermes for the page again', { timeout: 30000 }, async (t) => {
  const root = temp(); const servers = []
  t.after(async () => { for (const s of servers.reverse()) await close(s); rmSync(root, { recursive: true, force: true }) })
  const state = join(root, 'state.db'), db = new DatabaseSync(state)
  db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL, message_count INTEGER);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, active INTEGER DEFAULT 1);
    CREATE INDEX idx_messages_session ON messages(session_id, timestamp); CREATE TABLE session_turn_leases (conversation_id TEXT, expires_at REAL);`)
  const add = (role, content) => db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run('wizard_open', role, content, 1_800_000_000 + Date.now() / 1e6)
  for (let i = 0; i < 20; i++) add(i % 2 ? 'assistant' : 'user', `Synthetic ${i} words`)
  let pages = 0
  const up = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json'); const url = new URL(req.url, 'http://fixture')
    if (url.pathname === '/api/sessions/wizard_open/messages') {
      pages++
      const data = db.prepare('SELECT id, session_id, role, content, timestamp FROM messages WHERE session_id = ? ORDER BY timestamp, id').all('wizard_open')
      res.end(JSON.stringify({ object: 'list', data, has_more: false, pagination: { limit: 500, offset: 0, order: 'oldest', returned: data.length } })); return
    }
    res.end(JSON.stringify({ data: [], has_more: false }))
  }); servers.push(up); const u = await listen(up)
  mkdirSync(join(root, 'os'))
  const server = createWizardServer({ upstreamOrigin: `http://127.0.0.1:${u.port}`, hermesKey: 'synthetic-api-key', requireAccess: false, agents: false, agentBridge: false,
    followThrough: false, joinedDelegation: 'off', wizardOsHome: join(root, 'os'), hermesStatePath: state, historyMarkWaitMs: 10_000, runQueueStatePath: join(root, 'queue.sqlite3'), archivedSessionReader: () => [],
    pendingFirstSendReader: () => [], runQueuePollIntervalMs: 0, activeSessionReader: async () => [], dispatchHealthReader: () => false, canonicalSessionReader: () => [] })
  servers.push(server); const a = await listen(server)
  const path = '/wizard/hermes/api/sessions/wizard_open/messages?order=oldest&limit=500&offset=0&include_compacted=true&view=wizard'
  const read = async (headers = {}) => { const r = await fetch(`http://127.0.0.1:${a.port}${path}`, { headers }); return { status: r.status, etag: r.headers.get('etag'), text: await r.text() } }
  const first = await read(), asked = pages
  const second = await read(), third = await read({ 'If-None-Match': first.etag })
  assert.equal(pages, asked, 'Hermes was not asked again')
  assert.equal(second.text, first.text)
  assert.equal(third.status, 304)
  // A new reply lands in state.db: the next read asks Hermes and shows it.
  add('assistant', 'A brand new synthetic reply')
  const fourth = await read({ 'If-None-Match': first.etag })
  assert.equal(pages, asked + 1)
  assert.equal(fourth.status, 200)
  assert.match(fourth.text, /A brand new synthetic reply/)
  // Hermes holds a turn on this thread (round 7): its page comes from state.db, so it is asked once and the next read
  // within 15 s is served while the rows are as they were.
  db.prepare('INSERT INTO session_turn_leases VALUES (?, ?)').run('wizard_open', Date.now() / 1000 + 60)
  await read(); await read()
  assert.equal(pages, asked + 2)
  // Hermes edits a row in place (no new row): the next read asks Hermes and shows it.
  db.prepare("UPDATE messages SET content = 'Synthetic 3 words, edited in place' WHERE id = 4").run()
  const edited = await read()
  assert.equal(pages, asked + 3)
  assert.match(edited.text, /edited in place/)
  db.close()
})
