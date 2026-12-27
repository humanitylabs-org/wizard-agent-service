// Issue 761, round 20: on the live box ~61 history reads a minute came without view=wizard (a meeting helper's ask
// follow-up, polling the chat it asked in every 5 s with ?limit=200&order=latest). The open-chat memo only covered
// view=wizard reads, so each of those fetched the page from Hermes again and ran every projection over it. Any history
// read of the main agent is now kept the same way: an unchanged chat is answered from memory (no Hermes fetch, ETag/304),
// and a new or edited message still shows on the very next read.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { historyMemoStats } from '../server/history-memo.mjs'
import { createWizardServer, listen } from '../server/service.mjs'

const close = (s) => new Promise((r) => { s.closeAllConnections?.(); s.close(r) })

test('a plain history read (no view=wizard) of an unchanged chat is answered from memory, and every write still shows', { timeout: 60000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'idle-cpu-round20-')); const servers = []
  t.after(async () => { for (const s of servers.reverse()) await close(s); rmSync(root, { recursive: true, force: true }) })
  const state = join(root, 'state.db'), db = new DatabaseSync(state)
  db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL, message_count INTEGER, parent_session_id TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, tool_calls TEXT, timestamp REAL, active INTEGER DEFAULT 1,
      compacted INTEGER DEFAULT 0, display_kind TEXT, display_metadata TEXT, display_order INTEGER);
    CREATE INDEX idx_messages_session ON messages(session_id, timestamp); CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);
    CREATE TABLE session_turn_leases (conversation_id TEXT, expires_at REAL);
    INSERT INTO sessions (id, source, started_at, message_count) VALUES ('wizard_asks', 'api_server', 1800000000, 0);`)
  let clock = 0
  const add = (role, content) => db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run('wizard_asks', role, content, 1_800_000_000 + ++clock)
  for (let i = 0; i < 200; i++) add(i % 2 ? 'assistant' : 'user', i % 2
    ? `Synthetic answer ${i}. ${'A longer synthetic paragraph with **markdown** and a list:\n- one\n- two\n'.repeat(6)}\n[WIZARD_STATUS_V1] {"state":"done","summary":"Synthetic ${i}"}`
    : `Synthetic ask ${i} from the meeting screen`)
  let fetches = 0
  const up = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json'); const url = new URL(req.url, 'http://fixture')
    if (url.pathname === '/api/sessions/wizard_asks/messages') {
      fetches++
      const limit = Number(url.searchParams.get('limit') || 500), latest = url.searchParams.get('order') === 'latest'
      const data = db.prepare(`SELECT id, session_id, role, content, timestamp, display_kind FROM messages WHERE active = 1 AND session_id = ? ORDER BY id ${latest ? 'DESC' : ''} LIMIT ?`).all('wizard_asks', limit)
      if (latest) data.reverse()
      res.end(JSON.stringify({ object: 'list', session_id: 'wizard_asks', data, pagination: { limit, offset: 0, order: latest ? 'latest' : 'oldest', returned: data.length } })); return
    }
    res.end(JSON.stringify({ data: [], has_more: false }))
  }); servers.push(up); const u = await listen(up)
  mkdirSync(join(root, 'a'))
  const server = createWizardServer({ upstreamOrigin: `http://127.0.0.1:${u.port}`, hermesKey: 'synthetic-api-key', requireAccess: false, agents: false, agentBridge: false,
    followThrough: false, joinedDelegation: 'off', hermesStatePath: state, historyMarkWaitMs: 10_000, archivedSessionReader: () => [], pendingFirstSendReader: () => [], runQueuePollIntervalMs: 0,
    activeSessionReader: async () => [], dispatchHealthReader: () => false, canonicalSessionReader: () => [], wizardOsHome: join(root, 'a'), runQueueStatePath: join(root, 'a', 'queue.sqlite3') })
  servers.push(server)
  const s = await listen(server)
  // The meeting helper's read: the latest 200 messages, no view.
  const path = `http://127.0.0.1:${s.port}/wizard/hermes/api/sessions/wizard_asks/messages?limit=200&order=latest`
  const read = async (headers = {}) => { const r = await fetch(path, { headers }); return { status: r.status, etag: r.headers.get('etag'), text: await r.text() } }

  const first = await read()
  assert.equal(first.status, 200)
  assert.match(first.text, /Synthetic ask 198 from the meeting screen/)
  assert.ok(first.etag, 'a plain history read carries an ETag')
  const before = { ...historyMemoStats }, fetched = fetches
  const cpu = process.cpuUsage()
  const N = 60
  for (let i = 0; i < N; i++) assert.equal((await read()).text, first.text, 'an unchanged chat reads the same')
  const used = process.cpuUsage(cpu)
  console.log(`# ${N} plain re-reads of a 200-message chat: ${((used.user + used.system) / 1000).toFixed(0)} ms CPU (test + Service), ${fetches - fetched} Hermes fetches`)
  assert.equal(fetches - fetched, 0, 'an unchanged chat is not fetched from Hermes again')
  assert.equal(historyMemoStats.unchanged - before.unchanged, N, 'every re-read was answered from memory')
  assert.equal(historyMemoStats.plain - before.plain, 0, 'no plain read is left uncovered')
  assert.equal(historyMemoStats.bare - before.bare, N, 'the reads without view=wizard are counted as bare')
  const again = await read({ 'If-None-Match': first.etag })
  assert.equal(again.status, 304)

  // A new message: the next read (even with the old ETag) shows it.
  add('assistant', 'Synthetic brand new answer to the ask')
  const third = await read({ 'If-None-Match': first.etag })
  assert.equal(third.status, 200)
  assert.match(third.text, /Synthetic brand new answer to the ask/)
  assert.notEqual(third.etag, first.etag)
  // Hermes edits a row in place: it shows on the next read.
  db.prepare("UPDATE messages SET content = 'Synthetic ask 198, edited by Hermes' WHERE id = 199").run()
  assert.match((await read()).text, /Synthetic ask 198, edited by Hermes/)

  // The open chat's own read (view=wizard) is kept apart and still reads its own projection.
  const wizard = await (await fetch(`${path}&view=wizard`)).text()
  assert.notEqual(wizard, (await read()).text)
  assert.match(wizard, /Synthetic ask 198, edited by Hermes/)
  db.close()
})
