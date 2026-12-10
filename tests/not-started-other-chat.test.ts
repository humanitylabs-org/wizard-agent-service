import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import * as RQ from '../server/run-queue.mjs'
const { DurableRunQueue, queueRequestHash, WAITING_OTHER_CHAT } = RQ as any

// wizard-os issue 1514: a reply (text + photo) sent while another chat's turn held the agent was stopped upstream by
// the never-started rescue after ~60 s, resent three times and then shown "Not sent · message saved / Needs retry".
// Hermes only held it queued until the other chat finished: it must stay queued, say so, and start once.
const dirs: string[] = [], queues: any[] = []
afterEach(async () => { for (const q of queues.splice(0)) q.close(); for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }) })
const photo = [{ role: 'user', content: [{ type: 'text', text: '??' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }] }]
const request = (id: string) => {
  const body = JSON.stringify({ session_id: id, input: photo })
  return { runtime: 'direct', sessionId: id, idempotencyKey: `send-${id}`, body, requestHash: queueRequestHash('direct', body) }
}
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'wizard-otherchat-')); dirs.push(dir)
  const launches: string[] = [], stops: string[] = []
  const hermes = new Map<string, string>()
  const state = { otherBusy: true, n: 0 }
  const q: any = new (DurableRunQueue as any)({ statePath: join(dir, 'q.sqlite3'), maxActive: 8, reservedInteractive: 1, pollIntervalMs: 0, canDispatch: () => true, notStartedSeconds: 5,
    launch: async () => { const id = `run_${++state.n}`; launches.push(id); hermes.set(id, 'queued'); return { upstreamRunId: id, status: 'running', payload: { status: 'queued', run_id: id } } },
    lookup: async (r: any) => ({ payload: { status: hermes.get(r.upstreamRunId) || 'queued', run_id: r.upstreamRunId } }),
    // Thread "other" has a live turn in Hermes (state.db); this thread has none.
    activeSessionIds: async () => (state.otherBusy ? ['other'] : []),
    leaseHeld: async (r: any) => r.sessionId === 'other' && state.otherBusy,
    cancelUpstream: async (r: any) => { stops.push(r.upstreamRunId); q.markOwnerStop(r.upstreamRunId); hermes.set(r.upstreamRunId, 'cancelled'); return true } })
  queues.push(q); await q.initialize()
  const age = (seconds: number) => {
    for (const [k, v] of q.notStartedSince) q.notStartedSince.set(k, v - seconds)
    for (const [k, v] of q.stalledSince) q.stalledSince.set(k, v - seconds)
  }
  return { q, launches, stops, hermes, state, age }
}

it('keeps a reply queued behind another chat: no stop, no resend, no failure, and it says why', async () => {
  const s = await setup()
  await s.q.admit(request('thread'))
  await s.q.tick(true)
  for (let i = 0; i < 6; i++) { s.age(120); await s.q.tick(true) } // 12 minutes behind the other chat
  expect(s.stops).toEqual([])
  expect(s.launches).toEqual(['run_1'])
  const [row] = s.q.queuedForSession('direct', 'thread')
  expect(row.status).toBe('running')
  // Every projection the Chats list and the open thread read says it waits for another chat.
  expect(s.q.projections().find((p: any) => p.sessionId === 'thread').queueReason).toBe(WAITING_OTHER_CHAT)
  expect(s.q.latestProjections(['thread'])[0].queueReason).toBe(WAITING_OTHER_CHAT)
  // Cached lists and open threads re-read when the wait starts and ends (it is not a database write).
  expect(s.q.listRevision()).toContain('other_chat')
  expect(s.q.sessionStamp('direct', 'thread')).toContain('other_chat')
  expect(s.q.sessionStamps().get('thread')).toContain('other_chat')
  expect((await s.q.summary()).replies_not_started).toBe(0) // waiting its turn is not a stall
  // The other chat finishes and Hermes starts this reply: sent once, with the original words and photo.
  s.state.otherBusy = false
  s.hermes.set('run_1', 'running'); await s.q.tick(true)
  expect(s.q.latestProjections(['thread'])[0].queueReason).toBe('')
  expect(s.q.listRevision()).not.toContain('other_chat')
  expect(s.q.sessionStamp('direct', 'thread')).not.toContain('other_chat')
  s.hermes.set('run_1', 'completed'); await s.q.tick(true)
  const rows = s.q.queuedForSession('direct', 'thread')
  expect(rows.map((r: any) => r.status)).toEqual(['completed'])
  expect(JSON.parse(rows[0].body).input).toEqual(photo)
  expect(s.launches).toEqual(['run_1'])
})

it('a reply sent behind another chat is still rescued when it never starts after that chat finished', async () => {
  const s = await setup()
  await s.q.admit(request('thread'))
  await s.q.tick(true)
  s.age(300); await s.q.tick(true)
  expect(s.stops).toEqual([])
  s.state.otherBusy = false
  await s.q.tick(true) // the agent just became free: the 5 s wait starts now, not at the send
  expect(s.stops).toEqual([])
  s.age(10); await s.q.tick(true)
  expect(s.stops).toEqual(['run_1'])
  expect(s.launches).toEqual(['run_1', 'run_2'])
})

it("another never-started reply is not \"another chat working\": two stuck replies are still rescued", async () => {
  const s = await setup()
  s.state.otherBusy = false
  await s.q.admit(request('a')); await s.q.admit(request('b'))
  await s.q.tick(true)
  s.age(10); await s.q.tick(true)
  expect(s.stops.sort()).toEqual(['run_1', 'run_2'])
})

it('the photo reply in a chat whose own turn is running keeps waiting (unchanged)', async () => {
  const s = await setup()
  await s.q.admit(request('other'))
  await s.q.tick(true)
  s.age(120); await s.q.tick(true)
  expect(s.stops).toEqual([])
  expect(s.q.latestProjections(['other'])[0].queueReason).not.toBe(WAITING_OTHER_CHAT)
})
