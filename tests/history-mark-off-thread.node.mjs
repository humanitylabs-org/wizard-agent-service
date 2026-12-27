// Issue 1039: opening a chat's history walked every message of the chat and its child sessions in Hermes' state.db on
// the HTTP thread (57 s on a large, cold file), and the background-results scan read the saved helper receipts there
// too. Both reads now run in a worker, and a slow one never holds a history read up.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHistoryMarks } from '../server/history-mark.mjs'
import { historyMemoStats } from '../server/history-memo.mjs'
import { createListEvidenceLane } from '../server/list-evidence-lane.mjs'
import { createWizardServer, listen } from '../server/service.mjs'

const close = (s) => new Promise((r) => { s.closeAllConnections?.(); s.close(r) })
const LONG = 'wizard_long', OWED = 'wizard_owed'

function stateDb(root) {
  const path = join(root, 'state.db'), db = new DatabaseSync(path), old = Date.now() / 1000 - 90_000
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL, message_count INTEGER, parent_session_id TEXT, end_reason TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, tool_calls TEXT, timestamp REAL, finish_reason TEXT,
      active INTEGER DEFAULT 1, compacted INTEGER DEFAULT 0, display_kind TEXT, display_metadata TEXT, display_order INTEGER);
    CREATE INDEX idx_messages_session ON messages(session_id, timestamp); CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);
    CREATE TABLE session_turn_leases (conversation_id TEXT, expires_at REAL);
    CREATE TABLE async_delegations (delegation_id TEXT PRIMARY KEY, origin_session_id TEXT, state TEXT, delivery_state TEXT, dispatched_at REAL, completed_at REAL, result_json TEXT, task_json TEXT);`)
  const session = db.prepare('INSERT INTO sessions (id, source, started_at, message_count, parent_session_id, end_reason) VALUES (?, \'api_server\', ?, 0, ?, ?)')
  const insert = db.prepare('INSERT INTO messages (session_id, role, content, timestamp, finish_reason) VALUES (?, ?, ?, ?, \'stop\')')
  db.exec('BEGIN')
  session.run(LONG, old, null, 'compression'); session.run('child_1', old, LONG, 'compression'); session.run('child_2', old, 'child_1', null); session.run(OWED, old, null, null)
  for (const id of [LONG, 'child_1', 'child_2']) for (let i = 0; i < 3000; i++) insert.run(id, i % 2 ? 'assistant' : 'user', `Synthetic ${id} ${i}`, old + i)
  insert.run(OWED, 'user', 'Synthetic request', old); insert.run(OWED, 'assistant', 'Synthetic: a helper is on it', old + 1)
  db.prepare("INSERT INTO async_delegations VALUES ('deleg_1', ?, 'completed', 'pending', ?, ?, ?, '{}')")
    .run(OWED, old + 1, old + 60, JSON.stringify({ results: [{ task_index: 0, status: 'completed', summary: 'Synthetic finding' }] }))
  db.exec('COMMIT')
  return { path, db }
}

test('a long chat\'s mark and the saved helper receipts are never read on the HTTP thread', { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'history-mark-')), servers = []
  const prepare = DatabaseSync.prototype.prepare
  t.after(async () => { DatabaseSync.prototype.prepare = prepare; for (const s of servers.reverse()) await close(s); rmSync(root, { recursive: true, force: true }) })
  const { path, db } = stateDb(root)
  let pages = 0
  const up = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json')
    const url = new URL(req.url, 'http://fixture'), thread = url.pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/)?.[1]
    if (thread) {
      if (thread === LONG) pages++
      const data = db.prepare('SELECT id, session_id, role, content, timestamp, finish_reason FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT 100').all(thread).reverse()
      res.end(JSON.stringify({ object: 'list', session_id: thread, data })); return
    }
    res.end(JSON.stringify({ data: url.pathname === '/api/sessions' ? db.prepare('SELECT * FROM sessions WHERE parent_session_id IS NULL').all() : [], has_more: false }))
  }); servers.push(up); const u = await listen(up)
  // Every statement this thread prepares; the workers have their own prototype.
  const here = []
  DatabaseSync.prototype.prepare = function (sql, ...rest) { here.push(String(sql)); return prepare.call(this, sql, ...rest) }
  mkdirSync(join(root, 'a'))
  const server = createWizardServer({ upstreamOrigin: `http://127.0.0.1:${u.port}`, hermesKey: 'synthetic-api-key', requireAccess: false, agents: false, agentBridge: false,
    followThrough: false, joinedDelegation: 'off', hermesStatePath: path, archivedSessionReader: () => [], pendingFirstSendReader: () => [], runQueuePollIntervalMs: 0,
    activeSessionReader: async () => [], dispatchHealthReader: () => false, canonicalSessionReader: () => [], wizardOsHome: join(root, 'a'), runQueueStatePath: join(root, 'a', 'queue.sqlite3'),
    backgroundResultsRefreshMs: 0, historyMarkWaitMs: 30_000 })
  servers.push(server)
  const base = `http://127.0.0.1:${(await listen(server)).port}`
  const read = async () => (await fetch(`${base}/wizard/hermes/api/sessions/${LONG}/messages?view=wizard&limit=100`)).text()

  const walksBefore = historyMemoStats.mark_walks
  await read(); await read()
  assert.equal(historyMemoStats.mark_walks - walksBefore, 1, 'the chat was walked once')
  assert.equal(pages, 1, 'and its mark stands for the page: the unchanged chat is served without asking Hermes')
  db.prepare("UPDATE messages SET display_kind = 'hidden' WHERE session_id = 'child_2' AND content LIKE '% 7'").run()
  await read()
  assert.equal(pages, 2, 'an edit two compressions down still moves the mark')

  let results = []
  for (let i = 0; i < 100 && !results.length; i++) {
    results = (await (await fetch(`${base}/wizard/background-results`)).json()).results
    if (!results.length) await new Promise((r) => setTimeout(r, 20))
  }
  assert.deepEqual(results.map((row) => row.session_id), [OWED], 'the saved helper result still shows')

  assert.deepEqual(here.filter((sql) => /octet_length/.test(sql)), [], 'no mark walk on the HTTP thread')
  assert.deepEqual(here.filter((sql) => /result_json/.test(sql)), [], 'no receipt read on the HTTP thread')
  db.close()
})

test('a slow mark is not waited for, not asked twice at once, and its chat rests', async () => {
  let clock = 0, finish
  const asked = [], stats = {}
  const marks = createHistoryMarks({ waitMs: 20, now: () => clock, stats, read: (thread) => { asked.push(thread); return new Promise((r) => { finish = r }) } })
  assert.deepEqual(await marks.mark('a'), { mark: '', live: false }, 'the read goes on without a mark')
  assert.equal((await marks.mark('a')).mark, ''); assert.equal((await marks.mark('b')).mark, '')
  assert.deepEqual(asked, ['a'], 'nothing piles up behind a late walk')
  finish({ mark: 'late', live: false, walked: true, ms: 30_000 })
  await new Promise((r) => setTimeout(r, 0))
  assert.equal((await marks.mark('a')).mark, '', 'the chat with the slow walk rests')
  const b = marks.mark('b'); await new Promise((r) => setTimeout(r, 0)); finish({ mark: 'm', live: true, walked: true, ms: 1 })
  assert.deepEqual(await b, { mark: 'm', live: true }, 'other chats go on')
  clock = 300_001
  const a = marks.mark('a'); await new Promise((r) => setTimeout(r, 0)); finish({ mark: 'n', live: false, walked: true, ms: 1 })
  assert.equal((await a).mark, 'n', 'after ten times its walk it is tried again')
  assert.deepEqual(stats, { marks_late: 4, mark_walks: 3 })
  const broken = createHistoryMarks({ read: async () => { throw new Error('no worker') } })
  assert.deepEqual(await broken.mark('a'), { mark: '', live: false })
})

test('reads of open chats at the same moment ask the worker one at a time', async () => {
  let running = 0, most = 0
  const asked = []
  const marks = createHistoryMarks({ waitMs: 5000, read: async (thread) => {
    asked.push(thread); most = Math.max(most, ++running); await new Promise((r) => setTimeout(r, 2)); running--
    return { mark: `m-${thread}`, live: false, walked: true, ms: thread === 'slow' ? 2000 : 2 }
  } })
  const got = await Promise.all(['a', 'b', 'a', 'slow', 'slow', 'slow', 'c'].map((thread) => marks.mark(thread)))
  assert.equal(most, 1)
  assert.deepEqual(asked, ['a', 'b', 'a', 'slow', 'c'], 'a chat found slow is not walked again by the reads behind it')
  assert.deepEqual(got.map((entry) => entry.mark), ['m-a', 'm-b', 'm-a', 'm-slow', '', '', 'm-c'])
  // Those whose wait ran out while another read was slow are never asked for.
  const hung = [], blocked = createHistoryMarks({ waitMs: 20, read: (thread) => { hung.push(thread); return new Promise(() => {}) } })
  await Promise.all(Array.from({ length: 20 }, () => blocked.mark('a')))
  assert.deepEqual(hung, ['a'])
})

test('slow reads are refused, never read in-thread, while their worker is down, and it starts again', { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'history-mark-lane-'))
  const { path, db } = stateDb(root); db.close()
  let clock = 0
  const urls = ['./fixtures/no-such-list-worker.mjs', '../server/list-evidence-worker.mjs'].map((file) => new URL(file, import.meta.url))
  const options = { hermesStatePath: path, label: 'slow-reads', restartMs: 1000, now: () => clock, log: () => {}, workerUrl: urls[0] }
  const lane = createListEvidenceLane(options)
  t.after(async () => { await lane.close(); rmSync(root, { recursive: true, force: true }) })
  await assert.rejects(lane.read({ kind: 'history-mark', ids: [LONG] }))
  await assert.rejects(lane.read({ kind: 'history-mark', ids: [LONG] }))
  assert.equal(lane.stats().fallbacks, 0); assert.equal(lane.stats().failed, true)
  urls[0].href = urls[1].href; clock = 1000
  const got = await lane.read({ kind: 'history-mark', ids: [LONG] })
  assert.ok(got.value.mark && got.value.walked); assert.equal(lane.stats().failed, false)
})
