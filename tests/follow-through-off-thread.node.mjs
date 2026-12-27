// Issue 1041: the follow-through tick walked every Wizard thread's newest message in Hermes' state.db on the HTTP thread
// (7-12 s on a large, cold file, every 15 minutes), and the saved-results scan asked it for every thread's turn lease
// there. Both, the owner's Continue and each re-check now read in the workers; what gets followed up is unchanged.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { startDelegationFollowThrough } from '../server/delegation-follow-through.mjs'
import { createListEvidenceLane } from '../server/list-evidence-lane.mjs'
import { createWizardServer, listen } from '../server/service.mjs'

const THREADS = 3000
const close = (s) => new Promise((r) => { s.closeAllConnections?.(); s.close(r) })
const until = async (what, done, ms = 30_000, every = 25) => {
  for (const end = Date.now() + ms; Date.now() < end;) { const got = await done(); if (got) return got; await new Promise((r) => setTimeout(r, every)) }
  assert.fail(`timed out: ${what}`)
}
const id = (n) => `wizard_t${String(n).padStart(5, '0')}`
const DONE = id(5), RECEIPT = id(6), BUSY = id(7), GATED = id(8), SAVED = id(9), TAPPED = id(10), SAVED_BUSY = id(11)

function stateDb(root) {
  const path = join(realpathSync(root), 'state.db'), db = new DatabaseSync(path), now = Date.now() / 1000, old = now - 90_000
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL, message_count INTEGER, parent_session_id TEXT, end_reason TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, tool_calls TEXT, timestamp REAL, finish_reason TEXT,
      active INTEGER DEFAULT 1, compacted INTEGER DEFAULT 0, display_kind TEXT, display_metadata TEXT);
    CREATE INDEX idx_messages_session ON messages(session_id, timestamp); CREATE INDEX idx_messages_session_id ON messages(session_id, id);
    CREATE TABLE session_turn_leases (conversation_id TEXT PRIMARY KEY, expires_at REAL);
    CREATE TABLE async_delegations (delegation_id TEXT PRIMARY KEY, origin_session_id TEXT, state TEXT, delivery_state TEXT, dispatched_at REAL, completed_at REAL, result_json TEXT, task_json TEXT);`)
  const session = db.prepare("INSERT INTO sessions (id, source, started_at, message_count) VALUES (?, 'api_server', ?, 2)")
  const insert = db.prepare("INSERT INTO messages (session_id, role, content, timestamp, finish_reason) VALUES (?, ?, ?, ?, 'stop')")
  const receipt = (name, thread, at) => db.prepare("INSERT INTO async_delegations VALUES (?, ?, 'completed', 'pending', ?, ?, ?, '{}')")
    .run(name, thread, at - 60, at, JSON.stringify({ results: [{ task_index: 0, status: 'completed', summary: `Synthetic finding ${name}` }] }))
  const lease = (thread) => db.prepare('INSERT INTO session_turn_leases VALUES (?, ?)').run(thread, now + 3600)
  db.exec('BEGIN')
  for (let i = 0; i < THREADS; i++) { session.run(id(i), old); insert.run(id(i), 'user', 'Synthetic request', old); insert.run(id(i), 'assistant', 'Synthetic: a helper is on it', old + 1) }
  const completion = (thread) => insert.run(thread, 'user', '[ASYNC DELEGATION BATCH COMPLETE] Synthetic results', now - 60)
  completion(DONE); completion(BUSY); lease(BUSY); receipt('deleg_fresh', RECEIPT, now - 60)
  insert.run(GATED, 'assistant', 'Synthetic question\n[WIZARD_STATUS_V1]{"state":"needs_you","ask":"Pick one"}[/WIZARD_STATUS_V1]', now - 90); completion(GATED)
  receipt('deleg_saved', SAVED, old + 60); receipt('deleg_saved_busy', SAVED_BUSY, old + 60); lease(SAVED_BUSY)
  db.exec('COMMIT')
  return { path, db, receipt }
}

test('no tick, saved-results scan or Continue reads state.db on the HTTP thread, with thousands of threads', { timeout: 90_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'follow-through-')), servers = []
  const prepare = DatabaseSync.prototype.prepare
  t.after(async () => { DatabaseSync.prototype.prepare = prepare; for (const s of servers.reverse()) await close(s); rmSync(root, { recursive: true, force: true }) })
  const { path, db, receipt } = stateDb(root), runs = []
  const up = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk
    res.setHeader('Content-Type', 'application/json')
    const url = new URL(req.url, 'http://fixture'), thread = url.pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/)?.[1]
    if (req.method === 'POST' && url.pathname === '/v1/runs') { runs.push(JSON.parse(raw)); res.end(JSON.stringify({ run_id: `run_${runs.length}`, status: 'completed' })); return }
    if (thread) { res.end(JSON.stringify({ data: db.prepare('SELECT id, session_id, role, content, timestamp, finish_reason FROM messages WHERE session_id = ? ORDER BY id').all(thread) })); return }
    if (url.pathname === '/api/sessions') { res.end(JSON.stringify({ data: db.prepare('SELECT * FROM sessions ORDER BY id LIMIT ? OFFSET ?').all(Number(url.searchParams.get('limit')), Number(url.searchParams.get('offset') ?? 0)) })); return }
    res.end(JSON.stringify({ status: 'completed', data: [] }))
  }); servers.push(up); const u = await listen(up)
  // Every state.db statement this thread prepares over messages, helper results or turn leases, but for this test's own
  // handle; the workers have their own prototype. (Sending any run still looks up its one `sessions` row by id.)
  const here = []
  DatabaseSync.prototype.prepare = function (sql, ...rest) { if (this !== db && this.location() === path && /\b(messages|async_delegations|session_turn_leases)\b/.test(sql)) here.push(String(sql)); return prepare.call(this, sql, ...rest) }
  mkdirSync(join(root, 'a'))
  const server = createWizardServer({ upstreamOrigin: `http://127.0.0.1:${u.port}`, hermesKey: 'synthetic-api-key', requireAccess: false, agents: false, agentBridge: false,
    ownedOpenWork: false, joinedDelegation: 'off', hermesStatePath: path, archivedSessionReader: () => [], pendingFirstSendReader: () => [], runQueuePollIntervalMs: 20,
    activeSessionReader: async () => [], dispatchHealthReader: () => true, canonicalSessionReader: () => [], wizardOsHome: join(root, 'a'), runQueueStatePath: join(root, 'a', 'queue.sqlite3'),
    backgroundResultsRefreshMs: 0 })
  servers.push(server)
  const base = `http://127.0.0.1:${(await listen(server)).port}`
  const started = (thread) => runs.filter((run) => run.session_id === thread).length

  // The tick: the answered completion and the saved receipt go out once each, never the busy or the waiting thread.
  await until('both follow-ups', () => started(DONE) && started(RECEIPT))
  assert.match(String(runs.find((run) => run.session_id === RECEIPT).input), /Synthetic finding deleg_fresh/)
  assert.deepEqual([started(DONE), started(RECEIPT), started(BUSY), started(GATED)], [1, 1, 0, 0])

  // The scan: the old saved result shows, the one whose thread a turn holds does not.
  const listed = await until('the saved-results scan', async () => { const got = await (await fetch(`${base}/wizard/background-results`)).json(); return got.scan_complete && got }, 60_000, 1)
  assert.deepEqual(listed.results.map((row) => row.session_id), [SAVED])

  // The owner's Continue, tapped twice at once, starts one run.
  receipt('deleg_tapped', TAPPED, Date.now() / 1000 - 600)
  const tap = () => fetch(`${base}/wizard/helper-continue`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: TAPPED }) })
  assert.deepEqual((await Promise.all([tap(), tap()])).map((r) => r.status), [202, 202])
  await until('the tapped follow-up', () => started(TAPPED))
  assert.equal((await fetch(`${base}/wizard/helper-continue`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: GATED }) })).status, 409)
  assert.equal(started(TAPPED), 1)

  assert.deepEqual([...new Set(here)], [], 'no such statement on the HTTP thread')
  const { slow_reads: slow, state_reads: state } = await (await fetch(`${base}/wizard/list-cache`)).json()
  assert.ok(slow.kinds['helper-work'] > 0 && state.kinds.held > 0)
  assert.deepEqual([slow.fallbacks, state.fallbacks], [0, 0])
})

test('while the slow-reads worker is down nothing is followed up; once it is back, each thread is, once', { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'follow-through-lane-'))
  const { path, db } = stateDb(root); db.close()
  let clock = 0
  const urls = ['./fixtures/no-such-list-worker.mjs', '../server/list-evidence-worker.mjs'].map((file) => new URL(file, import.meta.url))
  const lane = createListEvidenceLane({ hermesStatePath: path, label: 'slow-reads', restartMs: 1000, now: () => clock, log: () => {}, workerUrl: urls[0] })
  const admitted = [], logged = []
  const watcher = startDelegationFollowThrough({ sessionDbPath: path, intervalMs: 60_000, enabled: async () => true, log: (line) => logged.push(line),
    read: async (ask) => (await lane.read({ kind: 'helper-work', ask })).value, admit: async (thread, _input, _key, token) => { admitted.push([thread, token.sessionId]) } })
  t.after(async () => { await watcher.stop(); await lane.close(); rmSync(root, { recursive: true, force: true }) })
  await watcher.tick()
  assert.deepEqual(admitted, []); assert.match(logged[0], /scan failed/); assert.equal(lane.stats().fallbacks, 0)
  urls[0].href = urls[1].href; clock = 1000
  await watcher.tick(); await watcher.tick()
  assert.deepEqual(admitted, [[DONE, DONE], [RECEIPT, RECEIPT]])
})
