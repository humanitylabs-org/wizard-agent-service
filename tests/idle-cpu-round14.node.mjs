// Issue 761, round 14: the shell reads a long chat in pages of 500, oldest first (wizard-ux live.js messages()), so one
// re-read of a 2,000-row Working chat is four history reads within a few milliseconds. Each one walked every row of the
// chat (and its compression children) in Hermes' state.db again to build the same thread mark. The walk is now kept
// while state.db has no new commit (PRAGMA data_version), and any write Hermes makes still shows on the next read.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { historyMemoStats } from '../server/history-memo.mjs'
import { DurableRunQueue } from '../server/run-queue.mjs'
import { createWizardServer, listen } from '../server/service.mjs'

const close = (s) => new Promise((r) => { s.closeAllConnections?.(); s.close(r) })
const runId = (n) => `wizardq_${String(n).padStart(32, '0')}`

test('the pages of one chat re-read share one walk of its rows, and every write still shows', { timeout: 30000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'idle-cpu-round14-')); const servers = []
  t.after(async () => { for (const s of servers.reverse()) await close(s); rmSync(root, { recursive: true, force: true }) })
  const state = join(root, 'state.db'), db = new DatabaseSync(state)
  db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL, message_count INTEGER, parent_session_id TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, tool_calls TEXT, timestamp REAL, active INTEGER DEFAULT 1,
      compacted INTEGER DEFAULT 0, display_kind TEXT, display_metadata TEXT, display_order INTEGER);
    CREATE INDEX idx_messages_session ON messages(session_id, timestamp); CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);
    CREATE TABLE session_turn_leases (conversation_id TEXT, expires_at REAL);
    INSERT INTO sessions (id, source, started_at, message_count) VALUES ('wizard_long', 'api_server', 1800000000, 0);`)
  let clock = 0
  const add = (role, content) => db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run('wizard_long', role, content, 1_800_000_000 + ++clock)
  for (let i = 0; i < 40; i++) add(i % 2 ? 'assistant' : 'user', `Synthetic ${i} words`)
  const LIMIT = 10
  const up = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json'); const url = new URL(req.url, 'http://fixture')
    if (url.pathname === '/api/sessions/wizard_long/messages') {
      // Like Hermes: oldest first, in pages.
      const offset = Number(url.searchParams.get('offset') || 0), limit = Number(url.searchParams.get('limit') || 500)
      const data = db.prepare('SELECT id, session_id, role, content, timestamp, display_kind FROM messages WHERE active = 1 AND session_id = ? ORDER BY id LIMIT ? OFFSET ?').all('wizard_long', limit, offset)
      res.end(JSON.stringify({ object: 'list', session_id: 'wizard_long', data, pagination: { limit, offset, order: 'oldest', returned: data.length } })); return
    }
    res.end(JSON.stringify({ data: [], has_more: false }))
  }); servers.push(up); const u = await listen(up)
  mkdirSync(join(root, 'a'))
  const queue = new DurableRunQueue({ statePath: join(root, 'a', 'queue.sqlite3'), pollIntervalMs: 0, launch: async () => { throw Error('no dispatch') }, lookup: async () => ({}) })
  queue.database.prepare(`INSERT INTO wizard_run_queue (public_run_id, runtime, session_id, idempotency_key, request_hash, body, status, upstream_run_id, created_at, updated_at, agent_id)
    VALUES (?, 'direct', 'wizard_long', 'key_1', 'hash', ?, 'running', 'run_up_1', 1800000050, 1800000050, 'hermes')`).run(runId(1), JSON.stringify({ input: 'Synthetic running request' }))
  queue.close()
  const server = createWizardServer({ upstreamOrigin: `http://127.0.0.1:${u.port}`, hermesKey: 'synthetic-api-key', requireAccess: false, agents: false, agentBridge: false,
    followThrough: false, joinedDelegation: 'off', hermesStatePath: state, historyMarkWaitMs: 10_000, archivedSessionReader: () => [], pendingFirstSendReader: () => [], runQueuePollIntervalMs: 0,
    activeSessionReader: async () => [], dispatchHealthReader: () => false, canonicalSessionReader: () => [], wizardOsHome: join(root, 'a'), runQueueStatePath: join(root, 'a', 'queue.sqlite3') })
  servers.push(server)
  const s = await listen(server)
  // The shell's read: every page of 500 (here LIMIT) until a short one.
  const readAll = async () => {
    const rows = []
    for (let offset = 0; ; offset += LIMIT) {
      const body = await (await fetch(`http://127.0.0.1:${s.port}/wizard/hermes/api/sessions/wizard_long/messages?order=oldest&limit=${LIMIT}&offset=${offset}&include_compacted=true&view=wizard`)).json()
      const page = body.data || body.messages || []
      rows.push(...page)
      if (page.length < LIMIT) return rows
    }
  }
  const walks = async (fn) => { const before = historyMemoStats.mark_walks; const out = await fn(); return { out, walks: historyMemoStats.mark_walks - before } }
  let r = await walks(readAll)
  assert.ok(r.out.length >= 40, 'every page read')
  assert.equal(r.walks, 1, 'five page reads with no write to state.db between them: one walk of the chat\'s rows')
  r = await walks(readAll)
  assert.equal(r.walks, 0, 'nothing written since: the walk is reused')
  // Hermes writes a new message: the next read walks again and shows it.
  add('assistant', 'Synthetic progress after the walk')
  r = await walks(readAll)
  assert.equal(r.walks, 1)
  assert.ok(r.out.some((row) => JSON.stringify(row).includes('Synthetic progress after the walk')), 'the new message shows on the next read')
  // Hermes edits an old row in place (on the first page): it shows on the next read too.
  db.prepare("UPDATE messages SET content = 'Synthetic 3 words, edited by Hermes' WHERE id = 4").run()
  r = await walks(readAll)
  assert.equal(r.walks, 1)
  assert.ok(r.out.some((row) => JSON.stringify(row).includes('edited by Hermes')), 'the edit shows on the next read')
  db.close()
})
