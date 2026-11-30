// Issue 761: the Agent Service's idle CPU. An open Chats window refreshes every 15 s, and each refresh lists every
// agent. Unchanged chats must not cost a transcript read each, and unchanged queues must not be walked again.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { projectProfileSessions, TRANSCRIPT_FACTS_TTL_MS } from '../server/agents-http.mjs'
import { DurableRunQueue } from '../server/run-queue.mjs'

const status = (state, ask) => `[WIZARD_STATUS_V1]${JSON.stringify({ state, ask })}[/WIZARD_STATUS_V1]`
function routedAgent(rows) {
  const transcripts = new Map(rows.map(row => [row.id, [
    { id: 1, role: 'user', content: 'Please check the invoice', timestamp: row.last_active - 20 },
    { id: 2, role: 'assistant', content: `Checked.\n${status('needs_you', `Approve ${row.id}?`)}`, timestamp: row.last_active - 10 },
  ]]))
  const reads = []
  const ctx = {
    registry: { fetchAgent: async (_agent, path) => {
      const id = decodeURIComponent(path.split('/')[3] || '')
      if (path.includes('/messages')) reads.push(id)
      return new Response(JSON.stringify(path.includes('/messages') ? { data: transcripts.get(id) ?? [] } : {}), { headers: { 'Content-Type': 'application/json' } })
    } },
    projectOpenAsk: (_agent, row, replies, lastUserAt) => ({ ...row, replies: replies.length, last_user_at: lastUserAt }),
  }
  return { ctx, reads, transcripts }
}

test('a routed Chats refresh reads a chat transcript only when its listing row changed', async () => {
  const now = Math.floor(Date.now() / 1000)
  const rows = Array.from({ length: 40 }, (_, i) => ({ id: `wizard_idle_${i}`, title: `Chat ${i}`, last_active: now - i * 60, message_count: 2 }))
  const { ctx, reads, transcripts } = routedAgent(rows)
  const agent = { id: 'helper' }
  const first = await projectProfileSessions(ctx, agent, rows.map(row => ({ ...row })), new Headers(), [])
  assert.equal(reads.length, 40, 'the first refresh reads every transcript once')
  assert.equal(first[3].wizard_attention.state, 'needs_you')
  assert.equal(first[3].replies, 1)

  // Nine more idle refreshes (a window left open for over two minutes): no transcript reads, same rows.
  for (let i = 0; i < 9; i++) {
    const again = await projectProfileSessions(ctx, agent, rows.map(row => ({ ...row })), new Headers(), [])
    assert.deepEqual(again, first)
  }
  assert.equal(reads.length, 40, 'unchanged chats are not read again')

  // A new reply moves that chat's listing row: only that chat is read again, and the row shows the new status.
  transcripts.get('wizard_idle_5').push({ id: 3, role: 'assistant', content: `All done.\n${status('done', 'Invoice paid')}`, timestamp: now + 5 })
  const moved = rows.map(row => row.id === 'wizard_idle_5' ? { ...row, last_active: now + 5, message_count: 3 } : { ...row })
  const after = await projectProfileSessions(ctx, agent, moved, new Headers(), [])
  assert.deepEqual(reads.slice(40), ['wizard_idle_5'])
  assert.equal(after[5].wizard_attention.state, 'done')
  assert.equal(after[5].replies, 2)
  assert.deepEqual(after.filter(row => row.id !== 'wizard_idle_5'), first.filter(row => row.id !== 'wizard_idle_5'))

  // A reader that changes the status object it was handed never changes what the next refresh sees.
  after[3].wizard_attention.state = 'changed by a caller'
  const third = await projectProfileSessions(ctx, agent, moved, new Headers(), [])
  assert.equal(third[3].wizard_attention.state, 'needs_you')

  // The same chat id under another agent is a different transcript.
  await projectProfileSessions(ctx, { id: 'other' }, rows.slice(0, 1).map(row => ({ ...row })), new Headers(), [])
  assert.deepEqual(reads.slice(41), ['wizard_idle_0'])
})

test('a routed transcript is read again after the safety window, and a failed read is never kept', async t => {
  const now = Math.floor(Date.now() / 1000)
  const rows = [{ id: 'wizard_idle_safety', title: 'Safety', last_active: now, message_count: 2 }]
  const { ctx, reads } = routedAgent(rows)
  const agent = { id: 'helper' }
  let clock = Date.now()
  t.mock.method(Date, 'now', () => clock)
  await projectProfileSessions(ctx, agent, rows, new Headers(), [])
  clock += TRANSCRIPT_FACTS_TTL_MS - 1000
  await projectProfileSessions(ctx, agent, rows, new Headers(), [])
  assert.equal(reads.length, 1)
  clock += 2000
  await projectProfileSessions(ctx, agent, rows, new Headers(), [])
  assert.equal(reads.length, 2, 'read again once the 10-minute safety window has passed')

  // An agent that cannot answer: the row keeps its run-only projection and the next refresh asks again.
  const failing = { ...ctx, registry: { fetchAgent: async () => { reads.push('failed'); return new Response('{}', { status: 503 }) } } }
  const other = [{ id: 'wizard_idle_down', title: 'Down', last_active: now, message_count: 2 }]
  const down = await projectProfileSessions(failing, agent, other, new Headers(), [])
  await projectProfileSessions(failing, agent, other, new Headers(), [])
  assert.equal(reads.filter(read => read === 'failed').length, 2)
  assert.equal(down[0].wizard_attention, undefined)
})

test('an unchanged run queue is not walked again for the Chats list, and any write is seen at once', t => {
  const dir = mkdtempSync(join(tmpdir(), 'idle-cpu-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'queue.sqlite3')
  const q = new DurableRunQueue({ statePath: path, pollIntervalMs: 0, launch: async () => { throw Error('no dispatch') }, lookup: async () => ({}) })
  t.after(() => q.close())
  const insert = q.database.prepare(`INSERT INTO wizard_run_queue
    (public_run_id,runtime,session_id,idempotency_key,request_hash,body,status,created_at,updated_at,terminal_at,agent_id)
    VALUES (?,'direct',?,?,'hash','{}',?,?,?,?,'hermes')`)
  for (let i = 0; i < 500; i++) insert.run(`run_${i}`, `wizard_s${i % 50}`, `key_${i}`, 'completed', 100 + i, 100 + i, 100 + i)
  const walks = { stamps: 0, revision: 0 }
  const stamps = q._sessionStamps.bind(q), revision = q._listRevision.bind(q)
  q._sessionStamps = () => { walks.stamps++; return stamps() }
  q._listRevision = () => { walks.revision++; return revision() }

  const firstStamps = q.sessionStamps(), firstRevision = q.listRevision()
  for (let i = 0; i < 20; i++) { assert.deepEqual(q.sessionStamps(), firstStamps); assert.equal(q.listRevision(), firstRevision) }
  assert.deepEqual(walks, { stamps: 1, revision: 1 })
  // Callers get their own Map.
  q.sessionStamps().set('wizard_s1', 'edited by a caller')
  assert.equal(q.sessionStamps().get('wizard_s1'), firstStamps.get('wizard_s1'))

  // Our own write (even one that keeps the status) is seen on the next read.
  q.database.prepare("UPDATE wizard_run_queue SET updated_at=999 WHERE public_run_id='run_7'").run()
  assert.notEqual(q.sessionStamps().get('wizard_s7'), firstStamps.get('wizard_s7'))
  assert.equal(walks.stamps, 2)
  // A new queued turn moves the list revision.
  insert.run('run_new', 'wizard_new', 'key_new', 'queued', 2000, 2000, null)
  assert.notEqual(q.listRevision(), firstRevision)
  assert(q.sessionStamps().has('wizard_new'))

  // A write by another connection (another process on the same queue file) is seen too.
  const before = q.sessionStamps().get('wizard_s9'), walked = walks.stamps
  const other = new DatabaseSync(path)
  other.prepare("UPDATE wizard_run_queue SET status='failed' WHERE public_run_id='run_9'").run()
  other.close()
  assert.notEqual(q.sessionStamps().get('wizard_s9'), before)
  assert.equal(walks.stamps, walked + 1)
  // Retention pruning a thread's rows drops its stamp.
  q.database.prepare("DELETE FROM wizard_run_queue WHERE session_id='wizard_s3'").run()
  assert(!q.sessionStamps().has('wizard_s3'))
})
