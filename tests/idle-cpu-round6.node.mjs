// Issue 761, round 6: a chat whose own turn is still running (the chats people watch: the shell re-reads them every
// 3.5 s per window) was rebuilt on every read whenever anything else in the run queue moved: another chat's turn, a
// running turn's 30 s heartbeat. On a busy box that is every few seconds, so every Working chat was rebuilt on every
// read. The kept answer now holds while the chat's OWN queue rows are as they were, and any change to them shows.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHistoryMemo, historyMemoStats } from '../server/history-memo.mjs'
import { DurableRunQueue } from '../server/run-queue.mjs'
import { createWizardServer, listen } from '../server/service.mjs'

const temp = () => mkdtempSync(join(tmpdir(), 'idle-cpu-round6-'))
const close = (s) => new Promise((r) => { s.closeAllConnections?.(); s.close(r) })
const runId = (n) => `wizardq_${String(n).padStart(32, '0')}`

test('the history memo keeps a running chat\'s answer while its own queue rows are unchanged', () => {
  const memo = createHistoryMemo()
  let mark = 'm1', stamp = 's1'
  const turns = [{ publicRunId: 'r1', status: 'running', terminalAt: null }]
  const queue = { mark: () => mark, turns: () => turns, stamp: () => stamp }
  const page = Buffer.from('{"data":[1]}'), body = Buffer.from('{"data":["one"]}')
  memo.set('k', page, body, { queue })
  mark = 'm2'
  assert.equal(memo.get('k', page, { queue })?.body, body, 'another thread moved the queue: kept')
  stamp = 's2'; mark = 'm3'
  assert.equal(memo.get('k', page, { queue }), null, 'this thread\'s own rows moved: built again')
  // Without a stamp (a queue double that has none) a running turn is never kept across a queue change, as before.
  const bare = { mark: () => mark, turns: () => turns }
  memo.set('b', page, body, { queue: bare })
  mark = 'm4'
  assert.equal(memo.get('b', page, { queue: bare }), null)
  // A turn still going never skips asking Hermes for the page (peek), stamp or not.
  memo.set('p', page, body, { queue, threadMark: 't1' })
  assert.equal(memo.peek('p', { queue, threadMark: 't1' }), null)
})

test('a thread\'s queue stamp moves with its own rows and steers only', () => {
  const root = temp()
  try {
    const queue = new DurableRunQueue({ statePath: join(root, 'queue.sqlite3'), pollIntervalMs: 0, keepOwnerTurns: true, launch: async () => { throw Error('no dispatch') }, lookup: async () => ({}) })
    const put = (n, session, status) => queue.database.prepare(`INSERT INTO wizard_run_queue (public_run_id, runtime, session_id, idempotency_key, request_hash, body, status, upstream_run_id, created_at, updated_at, agent_id)
      VALUES (?, 'direct', ?, ?, 'hash', ?, ?, 'run_up', ?, ?, 'hermes')`).run(runId(n), session, `key_${n}`, JSON.stringify({ input: `Synthetic ${n}` }), status, 1_800_000_000 + n, 1_800_000_000 + n)
    put(1, 'wizard_a', 'running'); put(2, 'wizard_b', 'running')
    const a1 = queue.sessionStamp('direct', 'wizard_a')
    assert.ok(a1)
    assert.equal(queue.sessionStamp('direct', 'wizard_a'), a1, 'nothing moved')
    // Another thread's turn heartbeats (a write to its row): this thread's stamp is the same.
    queue._update(runId(2), { waitingReason: '' })
    assert.equal(queue.sessionStamp('direct', 'wizard_a'), a1)
    // What this thread shows changes (its turn's status payload, a new turn, guidance, a reason, a steer): each moves it.
    const seen = new Set([a1])
    const moved = (label) => { const s = queue.sessionStamp('direct', 'wizard_a'); assert.ok(!seen.has(s), label); seen.add(s) }
    // This thread's running turn heartbeats (same state, only updated_at): the same too.
    queue._update(runId(1), { updatedAt: 1_800_000_400 })
    assert.equal(queue.sessionStamp('direct', 'wizard_a'), a1, 'a heartbeat changes nothing shown')
    queue._update(runId(1), { payload: { status: 'running', created_at: 1_800_000_001 } }); moved('status payload')
    put(3, 'wizard_a', 'queued'); moved('new turn')
    queue._update(runId(3), { body: JSON.stringify({ input: 'Synthetic 3 plus guidance' }) }); moved('guidance added to the waiting turn')
    queue._update(runId(3), { waitingReason: 'capacity' }); moved('reason')
    queue.database.prepare('INSERT INTO wizard_accepted_steers(session_id, public_run_id, text, at) VALUES(?, ?, ?, ?)').run('wizard_a', runId(1), 'Synthetic steer', Date.now() / 1000); moved('steer')
    // A pruned owner turn of this thread kept in the ledger (or evicted from it once the ledger is full): moves it too.
    const ledger = queue.database.prepare(`INSERT INTO wizard_owner_turn_ledger (public_run_id, runtime, session_id, body, status, upstream_run_id, admitted_at, created_at)
      VALUES (?, 'direct', 'wizard_a', '{}', 'completed', 'run_old', 1_700_000_000, 1_700_000_000)`)
    ledger.run(runId(9)); moved('ledger row kept')
    const kept = queue.sessionStamp('direct', 'wizard_a')
    queue.database.prepare('DELETE FROM wizard_owner_turn_ledger WHERE public_run_id = ?').run(runId(9))
    assert.notEqual(queue.sessionStamp('direct', 'wizard_a'), kept, 'ledger row evicted')
    queue.close()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a running chat read while other chats\' turns move is served from the memo, the same as a fresh build', { timeout: 30000 }, async (t) => {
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
  const queues = {}
  const write = (dir, fn) => { const queue = new DurableRunQueue({ statePath: join(root, dir, 'queue.sqlite3'), pollIntervalMs: 0, launch: async () => { throw Error('no dispatch') }, lookup: async () => ({}) }); try { fn(queue) } finally { queue.close() } }
  const put = (queue, n, session, status, input) => queue.database.prepare(`INSERT INTO wizard_run_queue (public_run_id, runtime, session_id, idempotency_key, request_hash, body, status, upstream_run_id, created_at, updated_at, agent_id)
    VALUES (?, 'direct', ?, ?, 'hash', ?, ?, ?, ?, ?, 'hermes')`).run(runId(n), session, `key_${n}`, JSON.stringify({ input }), status, status === 'queued' ? '' : `run_up_${n}`, 1_800_000_050 + n, 1_800_000_050 + n)
  for (const dir of ['a', 'b']) {
    mkdirSync(join(root, dir))
    write(dir, (queue) => { put(queue, 1, 'wizard_open', 'running', 'Synthetic running request'); put(queue, 2, 'wizard_other', 'running', 'Synthetic other request') })
  }
  const kept = createWizardServer({ ...base, wizardOsHome: join(root, 'a'), runQueueStatePath: join(root, 'a', 'queue.sqlite3') }); servers.push(kept)
  const fresh = createWizardServer({ ...base, wizardOsHome: join(root, 'b'), runQueueStatePath: join(root, 'b', 'queue.sqlite3'), historyMemo: false }); servers.push(fresh)
  const [a, b] = [await listen(kept), await listen(fresh)]
  const path = '/wizard/hermes/api/sessions/wizard_open/messages?order=oldest&limit=500&offset=0&include_compacted=true&view=wizard'
  const read = async (port) => (await fetch(`http://127.0.0.1:${port}${path}`)).text()
  const first = await read(a.port)
  assert.equal(first, await read(b.port))
  // Another chat's running turn is written (its heartbeat), from another connection: the queue's mark moves.
  for (const dir of ['a', 'b']) write(dir, (queue) => queue.database.prepare('UPDATE wizard_run_queue SET updated_at = updated_at + 30 WHERE public_run_id = ?').run(runId(2)))
  const before = { ...historyMemoStats }
  const second = await read(a.port)
  assert.equal(historyMemoStats.hits - before.hits, 1, 'the running chat is served from the memo')
  assert.equal(second, first)
  assert.equal(second, await read(b.port), 'the kept answer is what a fresh build answers')
  // The owner's next message waits behind the running turn in this chat: it shows on the next read.
  for (const dir of ['a', 'b']) write(dir, (queue) => put(queue, 3, 'wizard_open', 'queued', 'Synthetic waiting words'))
  const third = await read(a.port)
  assert.match(third, /Synthetic waiting words/)
  assert.equal(third, await read(b.port))
  // Its reason changes (another connection, no new row): the next read shows the new reason.
  for (const dir of ['a', 'b']) write(dir, (queue) => queue.database.prepare("UPDATE wizard_run_queue SET waiting_reason = 'provider_access', updated_at = updated_at + 1 WHERE public_run_id = ?").run(runId(3)))
  const fourth = await read(a.port)
  assert.match(fourth, /provider_access/)
  assert.equal(fourth, await read(b.port))
})
