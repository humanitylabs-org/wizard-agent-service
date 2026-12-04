// Issue 761, round 5: a turn waiting in the run queue (behind a busy thread, a full Wizard, a busy or unreachable
// Hermes) had its waiting reason written back on every queue tick (1.5 s), also when it had not changed. Each write
// rewrote the whole row (saved request included), moved its updated_at and moved the queue's change mark, so every
// answer kept against that mark (the open chat's history, Sent, the Chats list's queue stamps) was rebuilt on every
// read for as long as any turn waited. A tick that changes nothing must write nothing.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { DurableRunQueue, queueRequestHash } from '../server/run-queue.mjs'

const dirs: string[] = [], queues: any[] = []
afterEach(async () => { for (const q of queues.splice(0)) q.close(); for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }) })
const request = (id: string, text = 'Synthetic owner message') => {
  const body = JSON.stringify({ session_id: id, input: text })
  return { runtime: 'direct', sessionId: id, idempotencyKey: `key-${id}-${text}`, body, requestHash: queueRequestHash('direct', body) }
}

async function setup(state: { healthy: boolean, active: string[] | null }, maxActive = 1) {
  const dir = await mkdtemp(join(tmpdir(), 'wizard-761-waiting-')); dirs.push(dir)
  const q = new DurableRunQueue({
    statePath: join(dir, 'q.sqlite3'), maxActive, pollIntervalMs: 0,
    canDispatch: () => state.healthy,
    activeSessionIds: async () => { if (state.active === null) throw new Error('state.db unreadable'); return state.active },
    launch: async (r: any) => ({ upstreamRunId: `run-${r.sessionId}`, status: 'running', payload: { status: 'running' } }),
    lookup: async () => ({ payload: { status: 'running' } }),
  })
  queues.push(q); await q.initialize()
  return q
}

const waitingRow = (q: any, id: string) => q.database.prepare("SELECT waiting_reason, updated_at FROM wizard_run_queue WHERE session_id = ? AND status = 'queued'").get(id)

// capacity: the owner's next message in a thread whose turn still runs (a free slot elsewhere, so it is the thread that
// is busy); system_busy / liveness_unavailable: Hermes cannot take work or its state cannot be read.
for (const [reason, thread, change] of [
  ['capacity', 'busy', (_s: any) => {}],
  ['system_busy', 'waiting', (s: any) => { s.healthy = false }],
  ['liveness_unavailable', 'waiting', (s: any) => { s.active = null }],
] as const) {
  it(`a turn waiting for ${reason} is not written again on every tick`, async () => {
    const state = { healthy: true, active: [] as string[] | null }
    const q = await setup(state, reason === 'capacity' ? 2 : 1)
    await q.admit(request('busy'))
    expect(q.latestForSession('busy').status).toBe('running')
    await q.admit(request(thread, 'Synthetic follow-up'))
    change(state)
    await q.tick(true)
    const before = waitingRow(q, thread), mark = q.changeMark()
    expect(before.waiting_reason).toBe(reason)
    for (let i = 0; i < 3; i++) await q.tick(true)
    const after = waitingRow(q, thread)
    expect(after).toEqual(before)
    expect(q.changeMark()).toBe(mark)
  })
}

it('a waiting reason that changes is still written', async () => {
  const state = { healthy: true, active: [] as string[] | null }
  const q = await setup(state)
  await q.admit(request('busy'))
  await q.admit(request('waiting'))
  await q.tick(true)
  expect(waitingRow(q, 'waiting').waiting_reason).toBe('capacity')
  state.healthy = false
  await q.tick(true)
  expect(waitingRow(q, 'waiting').waiting_reason).toBe('system_busy')
  state.active = null
  await q.tick(true)
  expect(waitingRow(q, 'waiting').waiting_reason).toBe('liveness_unavailable')
})
