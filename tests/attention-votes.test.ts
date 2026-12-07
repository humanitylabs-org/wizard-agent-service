// Issue 746: attention votes. The owner's one-tap "Didn't need me" (Inbox) / "Should've notified me" (Sent) at the end
// of a thread is stored per (thread, turn), read back on every device, and fed to the result reader as labelled
// examples. A vote changes nothing else: not the thread, its attention state, its Ready entry, the Sent log or routes.
import { afterEach, describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentInboxStore } from '../server/agent-inbox.mjs'
import { latestVotes, readerExamplesFrom, readerWindow, saidBefore, voteInput, voteSnapshot } from '../server/attention-votes.mjs'
import { createWizardServer, listen } from '../server/service.mjs'
import { scene, kinds, owner } from '../qa/agent-parity/fixture.mjs'

const dirs: string[] = [], servers: any[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise<void>(r => { s.closeAllConnections?.(); s.close(() => r()) })))
  dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true }))
})
const home = () => { const d = mkdtempSync(join(tmpdir(), 'attention-votes-')); dirs.push(d); return d }
const clock = (start = Date.parse('2026-11-29T10:00:00Z')) => { const c = { at: start, now: () => c.at }; return c }

describe('vote input', () => {
  it('takes a turn, a vote and where it was shown; anything else is a 400', () => {
    expect(voteInput({ turn: 'm-2', vote: 'not_needed', shown_in: 'inbox' })).toEqual({ turn: 'm-2', vote: 'not_needed', shown_in: 'inbox' })
    expect(voteInput({ turn: 42, vote: 'needed' })).toEqual({ turn: '42', vote: 'needed', shown_in: 'sent' })
    for (const bad of [{ turn: 'm', vote: 'maybe' }, { turn: 'm', vote: 'needed', shown_in: 'chats' }, { vote: 'needed' }, { turn: 'a b', vote: 'needed' }, { turn: 'x'.repeat(129), vote: 'needed' }])
      expect(() => voteInput(bad)).toThrow(expect.objectContaining({ status: 400 }))
  })
  it('the snapshot keeps the thread status as it was', () => {
    expect(voteSnapshot({ attention: { state: 'needs_you', ask: 'Pick a date', subject: 'Trips', title: 'Lisbon' }, title: 'Plan Lisbon' }))
      .toEqual({ attention_state: 'needs_you', subject: 'Trips', title: 'Plan Lisbon', ask: 'Pick a date' })
    expect(voteSnapshot({})).toEqual({ attention_state: 'none', subject: '', title: '', ask: '' })
  })
})

describe('the vote store', () => {
  it('one vote per (thread, turn): put, replace, list, take back; it survives a restart', () => {
    const d = home(), path = join(d, 'agent-inbox.json'), c = clock()
    const store = new AgentInboxStore(path, { now: c.now })
    store.putAttentionVote('', 'wizard_t1', { turn: 'm-2', vote: 'not_needed', shown_in: 'inbox' }, { attention_state: 'done', title: 'Weekend' })
    c.at += 1000
    store.putAttentionVote('', 'wizard_t1', { turn: 'm-2', vote: 'needed', shown_in: 'sent' }, { attention_state: 'done', title: 'Weekend' })
    store.putAttentionVote('', 'wizard_t1', { turn: 'm-4', vote: 'not_needed', shown_in: 'inbox' }, {})
    store.putAttentionVote('', 'wizard_t2', { turn: 'm-1', vote: 'needed', shown_in: 'sent' }, {})
    expect(store.attentionVotes('', 'wizard_t1').map(v => [v.turn_id, v.vote])).toEqual([['m-4', 'not_needed'], ['m-2', 'needed']])
    const again = new AgentInboxStore(path, { now: c.now })
    expect(again.attentionVotes().length).toBe(3)
    expect(again.deleteAttentionVote('', 'wizard_t1', 'm-2')).toBe(true)
    expect(again.deleteAttentionVote('', 'wizard_t1', 'm-2')).toBe(false)
    expect(again.attentionVotes('', 'wizard_t1').map(v => v.turn_id)).toEqual(['m-4'])
  })

  it('a vote write changes no record (no archive pruning either)', () => {
    const d = home(), path = join(d, 'agent-inbox.json'), c = clock()
    const store = new AgentInboxStore(path, { now: c.now })
    const { record } = store.capture({ thread_id: 'wizard_t1', ask: 'Book the dentist' }, { ready: true })
    store.patch(record.id, { action: 'archive' })
    c.at += 400 * 86400_000 // long past the archive keep window: an ordinary save would drop it
    const before = JSON.parse(readFileSync(path, 'utf8')).records
    store.putAttentionVote('', 'wizard_t1', { turn: 'm-2', vote: 'not_needed', shown_in: 'inbox' }, {})
    store.deleteAttentionVote('', 'wizard_t1', 'm-2')
    expect(JSON.parse(readFileSync(path, 'utf8')).records).toEqual(before)
  })
})

describe('latest vote per thread (wizard-ux issue 2182)', () => {
  it('one row per (agent, thread), its newest vote, newest first, only what the lists need, capped', () => {
    const rows = [
      { agent: '', thread_id: 't1', turn_id: 'm1', vote: 'not_needed', shown_in: 'inbox', title: 'older vote title', at: 10 },
      { agent: '', thread_id: 't1', turn_id: 'm3', vote: 'needed', shown_in: 'sent', at: 30 },
      { agent: 'ops', thread_id: 't1', turn_id: 'x', vote: 'not_needed', shown_in: 'inbox', at: 20 },
      { agent: '', thread_id: 't2', turn_id: 'm2', vote: 'not_needed', shown_in: 'inbox', at: 25 },
    ]
    expect(latestVotes(rows)).toEqual([
      { thread_id: 't1', turn: 'm3', vote: 'needed', at: 30 },
      { thread_id: 't2', turn: 'm2', vote: 'not_needed', at: 25 },
      { agent: 'ops', thread_id: 't1', turn: 'x', vote: 'not_needed', at: 20 },
    ])
    expect(latestVotes(rows, 1)).toHaveLength(1)
    expect(latestVotes([])).toEqual([])
  })

  // wizard-ux issue 2340: Smart inbox learns from the votes, so the list says what each voted thread was (its title
  // when he voted, his newest words in it up to the vote from the Sent log), also after the thread left the lists.
  // wizard-ux issue 2524: and the reply he voted on (the status line's ask), so it learns the kind of reply too.
  it('carries the voted thread\'s title, the reply\'s ask and his words in it up to the vote, per agent', () => {
    const rows = [
      { agent: '', thread_id: 't1', turn_id: 'm1', vote: 'not_needed', shown_in: 'inbox', title: '  Lisbon   weather ', ask: ' Sunny,  18 °C. ', at: 100 },
      { agent: 'ops', thread_id: 't1', turn_id: 'x', vote: 'needed', shown_in: 'sent', title: '', at: 90 },
      { agent: '', thread_id: 't2', turn_id: 'm2', vote: 'not_needed', shown_in: 'inbox', at: 80 },
      { agent: 'ops', thread_id: 't3', turn_id: 'y', vote: 'not_needed', shown_in: 'inbox', at: 75 },
      { agent: '', thread_id: 't3', turn_id: 'z', vote: 'not_needed', shown_in: 'inbox', at: 70 },
    ]
    const sent = [
      { agent: 'hermes', thread_id: 't1', text: 'What is the weather in Lisbon tomorrow?', at: 50 },
      { agent: 'hermes', thread_id: 't1', text: 'and on Sunday? (sent after the vote)', at: 150 },
      { agent: 'hermes', thread_id: 't1', text: 'first words', at: 10 },
      { agent: 'ops', thread_id: 't1', text: 'Deploy status?', at: 60 },
      // A privately routed send: agent main, agent_id where it went. It is the ops thread's, never main's t3.
      { agent: 'hermes', agent_id: 'ops', thread_id: 't3', text: 'Restart the staging box', at: 65 },
      { agent: 'hermes', thread_id: 't2', text: '   ', at: 70 },
    ]
    expect(latestVotes(rows, undefined, { said: saidBefore(sent, 'hermes') })).toEqual([
      { thread_id: 't1', turn: 'm1', vote: 'not_needed', at: 100, title: 'Lisbon weather', ask: 'Sunny, 18 °C.', said: 'What is the weather in Lisbon tomorrow?' },
      { agent: 'ops', thread_id: 't1', turn: 'x', vote: 'needed', at: 90, said: 'Deploy status?' },
      { thread_id: 't2', turn: 'm2', vote: 'not_needed', at: 80 },
      { agent: 'ops', thread_id: 't3', turn: 'y', vote: 'not_needed', at: 75, said: 'Restart the staging box' },
      { thread_id: 't3', turn: 'z', vote: 'not_needed', at: 70 },
    ])
    // Only sends after the vote: none of them is what he voted on.
    expect(saidBefore([{ agent: 'hermes', thread_id: 't9', text: 'later', at: 200 }])({ agent: '', thread_id: 't9', at: 100 })).toBe('')
  })
})

describe('reader examples', () => {
  const vote = (at: number, v: string, title = `T${at}`) => ({ thread_id: 't', turn_id: `m${at}`, vote: v, shown_in: v === 'needed' ? 'sent' : 'inbox', attention_state: v === 'needed' ? 'done' : 'needs_you', subject: '', title, ask: '', at })
  it('uses the two lines from the item', () => {
    expect(readerExamplesFrom({ votes: [vote(2, 'needed', 'Rent is due'), vote(1, 'not_needed', 'Newsletter')] }).map(e => e.text)).toEqual([
      '"Rent is due" stayed out of Inbox (done); the owner said it should have notified him.',
      '"Newsletter" was put in Inbox (needs_you); the owner said it didn\'t need him.',
    ])
  })
  it('a needed vote stays in after 10 newer not_needed votes; the newest 3 needed are kept', () => {
    const votes = [vote(1, 'needed', 'Rent is due'), ...Array.from({ length: 10 }, (_, i) => vote(100 + i, 'not_needed'))]
    const lines = readerExamplesFrom({ votes }).map(e => e.text)
    expect(lines).toHaveLength(8)
    expect(lines).toContain('"Rent is due" stayed out of Inbox (done); the owner said it should have notified him.')
    expect(lines.at(-1)).toContain('Rent is due') // shown in time order: it is the oldest
    const many = [vote(1, 'needed', 'N1'), vote(2, 'needed', 'N2'), vote(3, 'needed', 'N3'), vote(4, 'needed', 'N4'), ...Array.from({ length: 10 }, (_, i) => vote(100 + i, 'not_needed'))]
    const kept = readerExamplesFrom({ votes: many }).map(e => e.text)
    expect(['N2', 'N3', 'N4'].every(t => kept.some(l => l.includes(`"${t}"`)))).toBe(true)
    expect(kept.some(l => l.includes('"N1"'))).toBe(false)
    expect(kept.filter(l => l.includes('didn\'t need him'))).toHaveLength(5)
  })
  it('with no votes the window is exactly the old one (newest 8 across alert and route corrections)', () => {
    const alertExamples = { not_urgent: Array.from({ length: 6 }, (_, i) => ({ at: i * 2, title: `A${i}` })), should_alert: [{ at: 5, sender: 'Bank' }] }
    const routeExamples = Array.from({ length: 6 }, (_, i) => ({ at: i * 2 + 1, utterance: `U${i}`, wanted: i % 2 ? 'agent' : 'dump' }))
    const all = [
      ...alertExamples.not_urgent.map(e => ({ at: e.at, text: `"${e.title}" was filed as an alert; the owner said it was not urgent.` })),
      ...alertExamples.should_alert.map(e => ({ at: e.at, text: `"${e.sender}" waited for the sweep; the owner said it should have alerted.` })),
      ...routeExamples.map(e => ({ at: e.at, text: e.wanted === 'agent' ? `"${e.utterance}" went to the background; the owner opened it, he wanted to see it now.` : `"${e.utterance}" was shown in Chats; the owner sent it to the inbox, it could wait.` })),
    ]
    expect(readerExamplesFrom({ alertExamples, routeExamples })).toEqual(all.sort((a, b) => b.at - a.at).slice(0, 8))
    expect(readerWindow([])).toEqual([])
  })
})

describe('attention votes over HTTP', () => {
  const STATUS = '[WIZARD_STATUS_V1]{"state":"needs_you","ask":"Pick a weekend","subject":"Trips","title":"Lisbon trip"}[/WIZARD_STATUS_V1]'
  async function start(d: string, extra: any = {}) {
    const calls: string[] = []
    const session = { id: 'wizard_t1', title: 'Plan the Lisbon trip', source: 'wizard-mobile', updated_at: '2026-11-29T09:00:00Z', message_count: 2 }
    const messages = [
      { id: 'm-1', role: 'user', content: 'Plan a weekend in Lisbon', created_at: '2026-11-29T08:59:00Z' },
      { id: 'm-2', role: 'assistant', content: `Two weekends work. Which one?\n${STATUS}`, created_at: '2026-11-29T09:00:00Z' },
    ]
    const upstream = createServer((req, res) => {
      calls.push(`${req.method} ${req.url}`)
      req.resume()
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json')
        const path = String(req.url).split('?')[0]
        if (req.method === 'GET' && path === '/api/sessions') { res.end(JSON.stringify({ data: [session] })); return }
        if (req.method === 'GET' && path === '/api/sessions/wizard_t1') { res.end(JSON.stringify({ session })); return }
        if (req.method === 'GET' && path === '/api/sessions/wizard_t1/messages') { res.end(JSON.stringify({ data: messages })); return }
        res.statusCode = 404; res.end('{"error":"not_found"}')
      })
    })
    await new Promise<void>(r => upstream.listen(0, '127.0.0.1', () => r()))
    servers.push(upstream)
    const port = (upstream.address() as any).port
    writeFileSync(join(d, 'settings.json'), '{}')
    const s = createWizardServer({ wizardOsHome: d, settingsPath: join(d, 'settings.json'), requireAccess: false, hermesKey: 'hermes-key-746-only', agentBridge: false, followThrough: false,
      upstreamOrigin: `http://127.0.0.1:${port}`, runQueueStatePath: join(d, 'q.db'), runQueuePollIntervalMs: 0, agentInboxStatePath: join(d, 'agent-inbox.json'), ...extra })
    servers.push(s); const a: any = await listen(s)
    return { base: `http://127.0.0.1:${a.port}`, calls }
  }
  const put = (base: string, thread: string, body: any) => fetch(`${base}/wizard/v1/attention-votes/${thread}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

  it('PUT then GET round-trips; a second PUT replaces it; DELETE removes it; the snapshot is the thread status', async () => {
    const d = home(), { base } = await start(d)
    const first = await put(base, 'wizard_t1', { turn: 'm-2', vote: 'not_needed', shown_in: 'inbox' })
    expect(first.status).toBe(200)
    expect((await first.json()).vote).toMatchObject({ thread_id: 'wizard_t1', turn: 'm-2', vote: 'not_needed', shown_in: 'inbox', attention_state: 'needs_you', subject: 'Trips', title: 'Plan the Lisbon trip', ask: 'Pick a weekend' })
    expect((await put(base, 'wizard_t1', { turn: 'm-2', vote: 'needed', shown_in: 'sent' })).status).toBe(200)
    const listed = await (await fetch(`${base}/wizard/v1/attention-votes/wizard_t1`)).json()
    expect(listed.votes.map((v: any) => [v.turn, v.vote, v.shown_in])).toEqual([['m-2', 'needed', 'sent']])
    const removed = await fetch(`${base}/wizard/v1/attention-votes/wizard_t1?turn=m-2`, { method: 'DELETE' })
    expect(await removed.json()).toEqual({ thread_id: 'wizard_t1', turn: 'm-2', removed: true })
    expect((await (await fetch(`${base}/wizard/v1/attention-votes/wizard_t1`)).json()).votes).toEqual([])
    // Stored in the agent-inbox file as its own list.
    expect(JSON.parse(readFileSync(join(d, 'agent-inbox.json'), 'utf8')).attention_votes).toEqual([])
  })

  it('GET with no thread lists the newest vote of every thread (wizard-ux issue 2182); a take-back drops it; GET only', async () => {
    const d = home(), { base, calls } = await start(d)
    expect((await (await fetch(`${base}/wizard/v1/attention-votes`)).json())).toEqual({ votes: [] })
    expect((await put(base, 'wizard_t1', { turn: 'm-1', vote: 'needed', shown_in: 'sent' })).status).toBe(200)
    expect((await put(base, 'wizard_t1', { turn: 'm-2', vote: 'not_needed', shown_in: 'inbox' })).status).toBe(200)
    const listed = await fetch(`${base}/wizard/v1/attention-votes`)
    expect(listed.headers.get('cache-control')).toBe('no-store')
    const { votes } = await listed.json()
    expect(votes.map((v: any) => [v.thread_id, v.turn, v.vote])).toEqual([['wizard_t1', 'm-2', 'not_needed']])
    expect(typeof votes[0].at).toBe('number')
    expect((await fetch(`${base}/wizard/v1/attention-votes/wizard_t1?turn=m-2`, { method: 'DELETE' })).status).toBe(200)
    expect((await (await fetch(`${base}/wizard/v1/attention-votes`)).json()).votes.map((v: any) => v.turn)).toEqual(['m-1'])
    const writes = calls.filter(c => !c.startsWith('GET ')).length
    expect((await fetch(`${base}/wizard/v1/attention-votes`, { method: 'POST' })).status).toBe(405)
    expect((await fetch(`${base}/wizard/v1/attention-votes`, { method: 'DELETE' })).status).toBe(405)
    expect(calls.filter(c => !c.startsWith('GET ')).length).toBe(writes)
  })

  // wizard-ux issue 2340: Smart inbox learns from the votes, so the list says what each voted thread was: the title the
  // thread had when he voted and his newest words in it (the box's Sent log), also once the thread left the lists.
  it('GET with no thread carries the voted thread\'s title and his words in it (wizard-ux issue 2340)', async () => {
    const d = home()
    writeFileSync(join(d, 'sent-log.json'), JSON.stringify({ schema: 1, check: null, rows: [
      { id: 'sent_' + 'a'.repeat(24), at: Date.now() - 60e3, source: 'typed', agent: 'hermes', text: 'Plan a weekend in Lisbon', route: 'agent', decided_by: 'owner_words', thread_id: 'wizard_t1', record_id: null, tags: [], urgent: false },
    ] }))
    const { base } = await start(d)
    expect((await put(base, 'wizard_t1', { turn: 'm-2', vote: 'not_needed', shown_in: 'inbox' })).status).toBe(200)
    const { votes } = await (await fetch(`${base}/wizard/v1/attention-votes`)).json()
    expect(votes).toEqual([{ thread_id: 'wizard_t1', turn: 'm-2', vote: 'not_needed', at: expect.any(Number), title: 'Plan the Lisbon trip', ask: 'Pick a weekend', said: 'Plan a weekend in Lisbon' }])
  })

  it('unknown thread 404, bad vote 400, bad turn 400, other methods 405', async () => {
    const d = home(), { base } = await start(d)
    expect((await put(base, 'wizard_nope', { turn: 'm-2', vote: 'needed' })).status).toBe(404)
    expect((await fetch(`${base}/wizard/v1/attention-votes/wizard_nope`)).status).toBe(404)
    const bad = await put(base, 'wizard_t1', { turn: 'm-2', vote: 'maybe' })
    expect([bad.status, (await bad.json()).error]).toEqual([400, 'invalid_vote'])
    expect((await fetch(`${base}/wizard/v1/attention-votes/wizard_t1`, { method: 'DELETE' })).status).toBe(400)
    expect((await fetch(`${base}/wizard/v1/attention-votes/wizard_t1`, { method: 'POST' })).status).toBe(405)
  })

  it('owner auth is required like the other /wizard/v1 owner routes; agent inbox off: 404', async () => {
    const d = home(), { base } = await start(d, { requireAccess: true, accessVerifier: async () => false })
    expect((await put(base, 'wizard_t1', { turn: 'm-2', vote: 'needed' })).status).toBe(403)
    expect((await fetch(`${base}/wizard/v1/attention-votes/wizard_t1`)).status).toBe(403)
    expect((await fetch(`${base}/wizard/v1/attention-votes`)).status).toBe(403)
    const off = await start(home(), { agentInbox: false })
    expect((await put(off.base, 'wizard_t1', { turn: 'm-2', vote: 'needed' })).status).toBe(404)
    expect((await fetch(`${off.base}/wizard/v1/attention-votes`)).status).toBe(404)
  })

  it('a vote changes nothing else: the session, its Ready entry, the Sent log and the inbox records are equal before and after PUT and DELETE', async () => {
    const d = home(), { base, calls } = await start(d)
    const captured = await fetch(`${base}/wizard/v1/agent-inbox`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ thread_id: 'wizard_t1', ask: 'Pick a weekend', title: 'Lisbon trip', kind: 'needs_you' }) })
    expect(captured.status).toBeLessThan(300)
    const read = async (path: string) => { const r = await fetch(`${base}${path}`); return { status: r.status, body: await r.json() } }
    const snapshot = async () => ({
      sessions: await read('/wizard/hermes/api/sessions'),
      list: await read('/wizard/hermes/api/sessions?view=list'),
      session: await read('/wizard/hermes/api/sessions/wizard_t1'),
      ready: await read('/wizard/v1/agent-inbox'),
      sent: await read('/wizard/v1/sent'),
      records: JSON.parse(readFileSync(join(d, 'agent-inbox.json'), 'utf8')).records,
      routes: JSON.parse(readFileSync(join(d, 'agent-inbox.json'), 'utf8')).route_examples ?? null,
    })
    const before = await snapshot()
    expect(before.sessions.body.data[0].wizard_attention).toMatchObject({ state: 'needs_you' })
    const writesBefore = calls.filter(c => !c.startsWith('GET ')).length
    expect((await put(base, 'wizard_t1', { turn: 'm-2', vote: 'not_needed', shown_in: 'inbox' })).status).toBe(200)
    expect(await snapshot()).toEqual(before)
    expect((await fetch(`${base}/wizard/v1/attention-votes/wizard_t1?turn=m-2`, { method: 'DELETE' })).status).toBe(200)
    expect(await snapshot()).toEqual(before)
    // Nothing was sent to Hermes but reads: no message, no run, no PATCH of the session (archive / hidden).
    expect(calls.filter(c => !c.startsWith('GET ')).length).toBe(writesBefore)
  })
})

describe('attention votes on every agent kind', () => {
  const STATUS = '[WIZARD_STATUS_V1]{"state":"done","ask":"Booked the table"}[/WIZARD_STATUS_V1]'
  const runs = (s: any) => s.seen.filter((r: any) => r.method !== 'GET')
  for (const kind of kinds) it(`a vote on this agent's thread round-trips and starts nothing / ${kind}`, async () => {
    const s: any = await scene(kind)
    try {
      const agent = kind === 'main' ? '' : s.id, id = 'wizard_votes_746'
      const q = (extra = '') => `?${[agent ? `agent=${agent}` : '', extra].filter(Boolean).join('&')}`
      const created = await s.request('/api/sessions', { method: 'POST', headers: { ...owner, 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify({ id, source: 'cron', hidden: false }) })
      expect(created.status).toBe(201)
      s.sessions.get(id).messages.push({ id: 701, role: 'assistant', content: `Booked for 8pm.\n${STATUS}`, timestamp: Date.now() / 1000 - 60 })
      const before = runs(s).length
      const put = await s.raw(`/wizard/v1/attention-votes/${id}${q()}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ turn: '701', vote: 'needed', shown_in: 'sent' }) })
      expect(put.status).toBe(200)
      expect((await put.json()).vote).toMatchObject({ thread_id: id, turn: '701', vote: 'needed', attention_state: 'done', ask: 'Booked the table', ...(agent ? { agent } : {}) })
      expect((await (await s.raw(`/wizard/v1/attention-votes/${id}${q()}`)).json()).votes.map((v: any) => v.vote)).toEqual(['needed'])
      // wizard-ux issue 2182: the no-thread list names this thread once, with its agent on a routed kind.
      const all = (await (await s.raw('/wizard/v1/attention-votes')).json()).votes.filter((v: any) => v.thread_id === id)
      expect(all.map((v: any) => [v.agent ?? '', v.turn, v.vote])).toEqual([[agent, '701', 'needed']])
      // wizard-ux issue 2524: with the reply he voted on (the status line's ask), on every kind.
      expect(all[0].ask).toBe('Booked the table')
      expect((await (await s.raw(`/wizard/v1/attention-votes/${id}${q('turn=701')}`, { method: 'DELETE' })).json()).removed).toBe(true)
      expect((await (await s.raw('/wizard/v1/attention-votes')).json()).votes.filter((v: any) => v.thread_id === id)).toEqual([])
      expect((await s.raw(`/wizard/v1/attention-votes/wizard_unknown_746${q()}`)).status).toBe(404)
      // Only reads reached the agent: no message, no run, no session change.
      expect(runs(s).length).toBe(before)
    } finally { await s.close() }
  }, 60_000)
})
