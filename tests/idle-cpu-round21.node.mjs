// Issue 761, round 21: on the live box ~66 reads a minute came for runs that had finished long ago (a meeting helper
// polling its asks). Each read noted the run in the agent inbox again, and that note asked the attention list
// (issue 771) to re-rank "now that a run finished": with that switch on, one full Chats list rebuild per read, none of
// it inside a request. A run now asks once per state. And each speed window splits its CPU by thread, so CPU the
// main-thread profile cannot see (the list workers) is named, with the list builds and background work that ran.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createWizardServer, listen } from '../server/service.mjs'
import { DurableRunQueue } from '../server/run-queue.mjs'
import { createListEvidenceLane } from '../server/list-evidence-lane.mjs'
import { takeWorkTotals, threadCpuMs, trackWork, windowSplit } from '../server/speed-meter.mjs'

const close = (s) => new Promise((r) => { s.closeAllConnections?.(); s.close(r) })

test('re-reading a finished run asks the attention list to re-rank once, not on every read', { timeout: 60000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'idle-cpu-round21-')); const servers = []
  t.after(async () => { for (const s of servers.reverse()) await close(s); rmSync(root, { recursive: true, force: true }) })
  mkdirSync(join(root, 'a'))
  const queuePath = join(root, 'a', 'queue.sqlite3')
  const seed = new DurableRunQueue({ statePath: queuePath, pollIntervalMs: 0, launch: async () => { throw new Error('not launched') }, lookup: async () => ({}) })
  const now = Date.now() / 1000
  const runs = ['a', 'b'].map((c) => `wizardq_${c.repeat(32)}`)
  const put = seed.database.prepare(`INSERT INTO wizard_run_queue (public_run_id, runtime, session_id, idempotency_key, request_hash, body, status,
    upstream_run_id, payload_json, created_at, updated_at, terminal_at) VALUES (?, 'direct', 'wizard_meeting_asks', ?, 'hash', ?, 'completed', ?, ?, ?, ?, ?)`)
  runs.forEach((id, i) => put.run(id, `synthetic-ask-${i}`, JSON.stringify({ session_id: 'wizard_meeting_asks', input: 'Synthetic ask' }), `run_up_${i}`,
    JSON.stringify({ status: 'completed', output: `Synthetic answer ${i}.`, created_at: now - 3600 }), now - 3600, now - 3500, now - 3500))
  seed.close()
  const up = createServer((req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ data: [], has_more: false })) })
  servers.push(up); const u = await listen(up)
  const server = createWizardServer({ upstreamOrigin: `http://127.0.0.1:${u.port}`, hermesKey: 'synthetic-api-key', requireAccess: false, agents: false, agentBridge: false,
    followThrough: false, joinedDelegation: 'off', attentionTriage: true, archivedSessionReader: () => [], pendingFirstSendReader: () => [], runQueuePollIntervalMs: 0,
    activeSessionReader: async () => [], dispatchHealthReader: () => false, canonicalSessionReader: () => [], wizardOsHome: join(root, 'a'), runQueueStatePath: queuePath })
  servers.push(server)
  const s = await listen(server)
  assert.ok(server.attentionTriage, 'the attention list is on in this test')
  let pokes = 0
  server.attentionTriage.poke = () => { pokes++ }
  const read = async (id) => { const r = await fetch(`http://127.0.0.1:${s.port}/wizard/hermes/v1/runs/${id}`); return { status: r.status, body: await r.json() } }

  const first = await read(runs[0])
  assert.equal(first.status, 200)
  assert.equal(first.body.status, 'completed')
  assert.equal(pokes, 1, 'the first read of a finished run re-ranks the list, as before')
  // The helper's poll: the same finished run, again and again.
  for (let i = 0; i < 20; i++) assert.equal((await read(runs[0])).body.status, 'completed')
  assert.equal(pokes, 1, 'later reads of the same finished run never re-rank again')
  // Another run that finished still re-ranks once.
  await read(runs[1]); await read(runs[1])
  assert.equal(pokes, 2)
})

test('a speed window splits its CPU by thread and names list builds and background work', async () => {
  const split = windowSplit({ totalMs: 5500, mainMs: 2000, parts: { list_worker: 2300, state_worker: 150 }, partsBefore: { list_worker: 300, state_worker: 50 },
    counters: { list_builds: 30, list_build_ms: 9000, triage_pokes: 4 }, countersBefore: { list_builds: 2, list_build_ms: 1000, triage_pokes: 4 },
    work: [{ name: 'run-queue tick', count: 40, ms: 400 }, { name: 'attention-triage tick', count: 28, ms: 8000 }] })
  assert.deepEqual(split.cpu_ms, { main: 2000, list_worker: 2000, state_worker: 100, other: 1400 })
  assert.deepEqual(split.counts, { list_builds: 28, list_build_ms: 8000 }, 'only what moved in the window')
  assert.equal(split.work[0].name, 'attention-triage tick', 'background work, busiest first')
  // A restarted worker reports from zero again: its new reading counts, never a negative share.
  assert.equal(windowSplit({ totalMs: 100, parts: { list_worker: 20 }, partsBefore: { list_worker: 900 } }).cpu_ms.list_worker, 20)
  // Background work is totalled per name between windows.
  takeWorkTotals()
  await trackWork('synthetic tick', () => new Promise((r) => setTimeout(r, 5)))
  trackWork('synthetic tick', () => 1)
  const work = takeWorkTotals()
  assert.equal(work.find((w) => w.name === 'synthetic tick')?.count, 2)
  assert.deepEqual(takeWorkTotals(), [], 'each window starts empty')
  assert.equal(typeof threadCpuMs(), 'number', 'this Node reports per-thread CPU')
})

test('the list worker reports its own thread CPU with each read', { timeout: 30000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'idle-cpu-round21-lane-'))
  const state = join(root, 'state.db'), db = new DatabaseSync(state)
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL, message_count INTEGER, parent_session_id TEXT, hidden INTEGER DEFAULT 0,
    last_activity_at REAL, last_activity_description TEXT); CREATE TABLE session_turn_leases (conversation_id TEXT, expires_at REAL);`)
  db.close()
  const lane = createListEvidenceLane({ hermesStatePath: state, historyMarkWaitMs: 10_000, label: 'state' })
  t.after(async () => { await lane.close(); rmSync(root, { recursive: true, force: true }) })
  assert.equal(lane.cpuMs(), 0)
  for (let i = 0; i < 5; i++) assert.deepEqual(await lane.read({ kind: 'active', now: Date.now() }), { value: [] })
  assert.ok(lane.cpuMs() > 0, 'the worker thread reported CPU')
  assert.ok(lane.stats().worker_cpu_ms >= 0)
})
