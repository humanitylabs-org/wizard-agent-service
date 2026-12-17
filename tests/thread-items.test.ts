// Thread tracker (owner tweak, off by default): item ledger, counts, seen marks, and quote-reply expansion.
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scene, post, owner, kinds } from '../qa/agent-parity/fixture.mjs'
import { trackerChecks } from '../qa/agent-parity/tracker-checks.mjs'
import { parseStatus, projectStatusMarkers } from '../server/thread-status.mjs'
import { ThreadItemStore, countItems, normalizeItems, trackerEnabled, parseReplyTo, expandReplyTo, expandReplyToInput, ITEMS_INSTRUCTIONS, TRACKER_TWEAK } from '../server/thread-items.mjs'

const dirs: string[] = []
const api = (s: any, path: string, init: any = {}) => fetch(`${s.origin()}${path}`, { ...init, headers: { ...owner, ...init.headers } })
afterEach(() => { dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })) })
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'thread-items-')); dirs.push(d); return d }
const tag = (o: object) => `[WIZARD_STATUS_V1]${JSON.stringify(o)}[/WIZARD_STATUS_V1]`
const item = (id: string, state: string, title = id) => ({ id, title, state })

const runs = async (tracker: boolean | undefined) => {
  const d = tmp()
  const s: any = await scene('main', { threadItemsStatePath: join(d, 'items.json'), ...(tracker === undefined ? {} : { threadTracker: tracker }) })
  s.sessions.set('t1', { id: 't1', source: 'wizard-mobile', title: 'T', created_at: Date.now() / 1000 - 60, messages: [] })
  return { s, d }
}

describe('items in the status line', () => {
  it('are parsed, normalised and capped; malformed ones are dropped without losing the status', () => {
    const status = parseStatus(`Done.\n${tag({ state: 'done', ask: 'x', items: [item('Voice Notes', 'Done', 'Voice notes stuck at bottom'), { id: '', title: 'x', state: 'done' }, 5, null, item('ok', 'nonsense'), item('t', 'needs you'), { id: 'long', title: 'y'.repeat(90), state: 'running' }] })}`)
    expect(status.state).toBe('done')
    expect(status.items).toEqual([
      { id: 'voice-notes', title: 'Voice notes stuck at bottom', state: 'done' },
      { id: 't', title: 't', state: 'needs_you' },
      { id: 'long', title: `${'y'.repeat(39)}…`, state: 'running' },
    ])
    expect(parseStatus(tag({ state: 'done', ask: 'x', items: 'nope' })).items).toBeUndefined()
    expect(parseStatus(tag({ state: 'done', ask: 'x' }))).toEqual({ state: 'done', ask: 'x' }) // no items key at all
    const many = Array.from({ length: 30 }, (_, i) => item(`a${i}`, 'done'))
    expect(normalizeItems(many)).toEqual(many.slice(0, 16))
    expect(parseStatus(tag({ state: 'done', ask: 'x', items: many }))?.items).toEqual(many.slice(0, 16))
  })
  it('never show in message history', () => {
    const out = projectStatusMarkers(Buffer.from(JSON.stringify({ data: [{ role: 'assistant', content: `Hi\n${tag({ state: 'done', ask: 'x', items: [item('a', 'done')] })}` }] }))).toString()
    expect(out).not.toContain('items')
  })
})

describe('the ledger', () => {
  it('keeps action text, acknowledges any amber ask and reopens only its next version', () => {
    expect(ITEMS_INSTRUCTIONS).toContain('one specific thing for the owner to do')
    expect(ITEMS_INSTRUCTIONS).toContain('optional follow-ups are done')
    // Red is only for work stuck outside both owner and agent; a "reply X and I'll retry" is the owner's move.
    expect(ITEMS_INSTRUCTIONS).toContain('blocked only when the work is stuck on something outside both the owner and you')
    expect(ITEMS_INSTRUCTIONS).toContain("Reply <word> and I'll retry")
    expect(ITEMS_INSTRUCTIONS).toContain('is needs_you, never blocked')
    // Running means something is still doing it; a turn never ends with an unstarted ask left running (James, 7 Nov 2026).
    expect(ITEMS_INSTRUCTIONS).toContain('running (only while something is actually still doing it: a helper you started, a job you submitted, a scheduled run, or this very turn)')
    expect(ITEMS_INSTRUCTIONS).toContain('At the end of your turn, any ask that no started helper, submitted job or scheduled run is still doing must be needs_you')
    expect(ITEMS_INSTRUCTIONS).toContain("naming the word to reply")
    expect(ITEMS_INSTRUCTIONS).toContain('or done, never running')
    expect(ITEMS_INSTRUCTIONS).not.toContain('or as running if it is still waiting')
    expect(normalizeItems([{ ...item('a', 'needs_you'), ask: 'Reply resend to send it' }])[0]).toMatchObject({ ask: 'Reply resend to send it' })
    const store = new ThreadItemStore('', { now: () => 1_700_000_150_000 })
    store.ingest('hermes', 't', { items: [{ ...item('a', 'needs_you'), ask: 'Reply resend to send it' }], at: 1_700_000_100 })
    expect(store.markSeen('hermes', 't', [{ id: 'a', updated_at: 1_700_000_100_000 }], { versioned: true })).toEqual([{ id: 'a', status: 'acknowledged' }])
    expect(store.counts('hermes', 't')).toMatchObject({ needs_you: 0, acknowledged: 1 })
    store.ingest('hermes', 't', { items: [{ ...item('a', 'needs_you'), ask: 'Approve the second send' }], at: 1_700_000_200 })
    expect(store.list('hermes', 't')[0]).toMatchObject({ ask: 'Approve the second send', seen: false })
    expect(store.counts('hermes', 't')).toMatchObject({ needs_you: 1, acknowledged: 0 })
  })
  it('evicts seen done asks before unseen done, preserving all open states across quick answers and restart', () => {
    const path = join(tmp(), 'retention.json')
    const store = new ThreadItemStore(path, { now: () => 1_700_001_000_000 })
    const put = (id: string, state: string, at: number) => store.ingest('hermes', 't', { items: [item(id, state)], at })
    put('running', 'running', 1_700_000_001)
    put('waiting', 'needs_you', 1_700_000_002)
    put('blocked', 'blocked', 1_700_000_003)
    for (let i = 0; i < 37; i++) put(`question-${i}`, 'done', 1_700_000_010 + i)
    // Seen open asks are still open; only done items are disposable.
    store.markSeen('hermes', 't', ['running', 'waiting', 'blocked', 'question-36'])
    put('question-37', 'done', 1_700_000_100)
    let ids = store.list('hermes', 't').map(i => i.id)
    expect(ids).toHaveLength(40)
    expect(ids).not.toContain('question-36')
    expect(ids).toContain('question-0') // older but still unseen
    for (let i = 38; i < 80; i++) put(`question-${i}`, 'done', 1_700_000_100 + i)
    ids = new ThreadItemStore(path).list('hermes', 't').map(i => i.id)
    expect(ids).toHaveLength(40)
    expect(ids).toEqual(expect.arrayContaining(['running', 'waiting', 'blocked', 'question-79']))
    expect(ids).not.toContain('question-0') // oldest unseen done is next to go
  })
  it('never brings evicted asks back unseen when history is read again (issue 486)', () => {
    const path = join(tmp(), 'evicted.json')
    const store = new ThreadItemStore(path, { now: () => 1_700_001_000_000 })
    const old = (i: number) => store.ingest('hermes', 't', { items: [item(`ask-${i}`, 'done')], at: 1_700_000_000 + i, messageId: `m${i}` })
    for (let i = 0; i < 38; i++) old(i)
    store.markSeen('hermes', 't', Array.from({ length: 16 }, (_, i) => `ask-${i}`))
    expect(store.counts('hermes', 't')).toMatchObject({ acknowledged: 16, done_unseen: 22 })
    for (let i = 0; i < 5; i++) store.ingest('hermes', 't', { items: [item(`new-${i}`, 'done')], at: 1_700_000_100 + i, messageId: `n${i}` })
    expect(store.counts('hermes', 't')).toMatchObject({ acknowledged: 13, done_unseen: 27, total: 40 })
    // A history re-read ingests every old reply again, oldest first; then again after a restart.
    for (let i = 0; i < 38; i++) old(i)
    expect(store.counts('hermes', 't')).toMatchObject({ acknowledged: 13, done_unseen: 27, total: 40 })
    const reread = new ThreadItemStore(path, { now: () => 1_700_002_000_000 })
    for (let i = 0; i < 38; i++) reread.ingest('hermes', 't', { items: [item(`ask-${i}`, 'done')], at: 1_700_000_000 + i, messageId: `m${i}` })
    expect(reread.counts('hermes', 't')).toMatchObject({ acknowledged: 13, done_unseen: 27, total: 40 })
    const kept = reread.list('hermes', 't').map(i => i.id)
    for (const id of ['ask-0', 'ask-1', 'ask-2']) expect(kept).not.toContain(id)
    // A later reply restating an evicted ask unchanged is not an update either...
    reread.ingest('hermes', 't', { items: [item('ask-0', 'done')], at: 1_700_000_300 })
    expect(reread.list('hermes', 't').map(i => i.id)).not.toContain('ask-0')
    // ...but a real change does bring it back, as new work.
    reread.ingest('hermes', 't', { items: [item('ask-0', 'needs_you')], at: 1_700_000_301 })
    expect(reread.list('hermes', 't').find(i => i.id === 'ask-0')).toMatchObject({ state: 'needs_you', seen: false })
  })
  it('folds old eviction marks into a floor so the ledger stays small', () => {
    const store: any = new ThreadItemStore('')
    for (let i = 0; i < 500; i++) store.ingest('hermes', 't', { items: [item(`q-${i}`, 'done')], at: 1_000 + i })
    const record = store.data.threads['hermes/t']
    expect(Object.keys(record.items)).toHaveLength(40)
    expect(Object.keys(record.evicted)).toHaveLength(400)
    expect(record.evicted_floor).toBe(1_059_000)
    store.ingest('hermes', 't', { items: [item('q-3', 'done')], at: 1_003 })
    store.ingest('hermes', 't', { items: [item('never-seen-before', 'done')], at: 1_010 })
    const kept = store.list('hermes', 't').map((i: any) => i.id)
    expect(kept).not.toContain('q-3')
    expect(kept).not.toContain('never-seen-before')
  })
  it('treats the retention limit as soft when every ask is still open', () => {
    const store = new ThreadItemStore()
    for (let i = 0; i < 45; i++) store.ingest('hermes', 't', { items: [item(`open-${i}`, 'running')], at: 100 + i })
    expect(store.list('hermes', 't')).toHaveLength(45)
    store.ingest('hermes', 't', { items: [item('question', 'done')], at: 200 })
    expect(store.list('hermes', 't')).toHaveLength(45)
    expect(store.list('hermes', 't').every(i => i.state === 'running')).toBe(true)
  })
  it('counts current reply anchors, keeps per-ask custody, and moves changed asks into their new reply', () => {
    let clock = 1_700_000_500_000
    const store: any = new ThreadItemStore('', { now: () => clock })
    store.ingest('hermes', 'group', { items: [item('a', 'done'), item('b', 'needs_you'), item('c', 'blocked')], at: 1_700_000_100, messageId: 'reply-1' })
    expect(store.list('hermes', 'group')).toHaveLength(3)
    expect(store.counts('hermes', 'group')).toEqual({ total: 1, blocked: 1, needs_you: 0, running: 0, done_unseen: 0, acknowledged: 0 })
    expect(store.allCounts()['hermes/group']).toEqual(store.counts('hermes', 'group'))
    store.markSeen('hermes', 'group', ['a', 'b'])
    expect(store.counts('hermes', 'group')).toMatchObject({ total: 1, blocked: 1, acknowledged: 0 })
    store.markSeen('hermes', 'group', ['a', 'b', 'c'])
    expect(store.counts('hermes', 'group')).toMatchObject({ total: 1, acknowledged: 1, blocked: 0 })
    clock += 1_000_000
    store.ingest('hermes', 'group', { items: [item('c', 'needs_you')], at: 1_700_001_000, messageId: 'reply-2' })
    expect(store.counts('hermes', 'group')).toMatchObject({ total: 2, needs_you: 1, acknowledged: 1 })
    expect(store.list('hermes', 'group').find((i: any) => i.id === 'c')).toMatchObject({ message_id: 'reply-2', seen: false })
  })
  it('uses blocked > needs-you > running > finished-unseen > acknowledged and never groups unknown anchors', () => {
    const base = { seen_at: 0, updated_at: 10, message_id: 'm' }
    for (const [states, kind] of [
      [['done', 'running', 'needs_you', 'blocked'], 'blocked'],
      [['done', 'running', 'needs_you'], 'needs_you'],
      [['done', 'running'], 'running'], [['done', 'done'], 'done_unseen'],
    ] as const) expect(countItems(states.map((state, n) => ({ ...base, id: `a${n}`, state })))).toMatchObject({ total: 1, [kind]: 1 })
    const bad = [null, undefined, '', ' ', {}, [], true]
    expect(countItems(bad.map((message_id, n) => ({ ...base, id: `b${n}`, state: 'done', message_id })))).toMatchObject({ total: bad.length, done_unseen: bad.length })
    expect(countItems([{ ...base, state: 'done', message_id: 42 }, { ...base, state: 'running', message_id: '42' }])).toMatchObject({ total: 1, running: 1 })
  })
  it('keeps the latest state per id, anchors on the latest reply, ignores older or repeated replies', () => {
    const store = new ThreadItemStore('', { now: () => 5_000_000 })
    expect(store.ingest('hermes', 't1', { items: [item('a', 'running', 'Fix voice'), item('b', 'needs_you', 'Pick colour')], at: 100, messageId: '11' })).toBe(true)
    expect(store.ingest('hermes', 't1', { items: [item('a', 'done', 'Fix voice')], at: 200, messageId: '12' })).toBe(true)
    expect(store.ingest('hermes', 't1', { items: [item('a', 'running')], at: 150, messageId: '99' })).toBe(false) // older
    const by = Object.fromEntries(store.list('hermes', 't1').map((i: any) => [i.id, i]))
    expect(by.a).toMatchObject({ state: 'done', message_id: '12', created_at: 100_000, updated_at: 200_000 })
    expect(by.b).toMatchObject({ state: 'needs_you', message_id: '11' })
    // a restatement with no change keeps its anchor and its Seen mark
    store.markSeen('hermes', 't1', ['a'])
    expect(store.ingest('hermes', 't1', { items: [item('a', 'done', 'Fix voice')], at: 300, messageId: '13' })).toBe(false)
    expect(store.list('hermes', 't1').find((i: any) => i.id === 'a')).toMatchObject({ message_id: '12', seen: true })
    // an unseen anchor id fills in when the same reply is read again with its message id
    store.ingest('hermes', 't2', { items: [item('x', 'done')], at: 10 })
    expect(store.list('hermes', 't2')[0].message_id).toBeNull()
    store.ingest('hermes', 't2', { items: [item('x', 'done')], at: 10, messageId: '7' })
    expect(store.list('hermes', 't2')[0].message_id).toBe('7')
  })
  it('Seen acknowledges both try-it and plain needs-you asks', () => {
    const store = new ThreadItemStore('', { now: () => 1_700_000_500_000 })
    store.ingest('hermes', 'try', { items: [item('a', 'needs_you'), item('b', 'needs_you')], at: 1_700_000_100, tryIt: true })
    store.ingest('hermes', 'try', { items: [item('c', 'needs_you')], at: 1_700_000_101 })
    expect(store.counts('hermes', 'try')).toMatchObject({ needs_you: 3, acknowledged: 0 })
    store.markSeen('hermes', 'try', ['a', 'c'])
    expect(store.counts('hermes', 'try')).toMatchObject({ needs_you: 1, acknowledged: 2 })
  })
  it('counts needs-you, running, finished-unseen and acknowledged, per thread and for every thread', () => {
    let clock = 1_700_000_150_000
    const store = new ThreadItemStore('', { now: () => clock })
    store.ingest('hermes', 't', { items: [item('a', 'running'), item('b', 'needs_you'), item('c', 'needs_you'), item('d', 'done'), item('e', 'done'), item('f', 'blocked')], at: 1_700_000_100 })
    expect(store.counts('hermes', 't')).toEqual({ needs_you: 2, running: 1, done_unseen: 2, blocked: 1, acknowledged: 0, total: 6 })
    expect(store.markSeen('hermes', 't', ['d', 'nope', 'a'])).toBe(true)
    expect(store.counts('hermes', 't')).toMatchObject({ done_unseen: 1, acknowledged: 1 })
    expect(store.markSeen('hermes', 't', ['d'])).toBe(false)
    // a later update to a seen ask is unseen again
    clock = 1_700_000_900_000
    store.ingest('hermes', 't', { items: [item('d', 'running')], at: 1_700_000_200 })
    store.ingest('hermes', 't', { items: [item('d', 'done')], at: 1_700_000_300 })
    expect(store.list('hermes', 't').find((i: any) => i.id === 'd').seen).toBe(false)
    expect(store.list('hermes', 't').find((i: any) => i.id === 'e').seen).toBe(false)
    expect(store.list('hermes', 't').find((i: any) => i.id === 'd').seen).toBe(false)
    expect(Object.keys(store.allCounts())).toEqual(['hermes/t'])
  })
  it('survives a restart, an unreadable file, and rejects hostile thread ids', () => {
    const path = join(tmp(), 'items.json')
    const a = new ThreadItemStore(path, { now: () => 1 })
    a.ingest('hermes', 't', { items: [item('a', 'done')], at: 5, messageId: 'm' })
    a.markSeen('hermes', 't', ['a'])
    expect(new ThreadItemStore(path).list('hermes', 't')[0]).toMatchObject({ id: 'a', seen: true, message_id: 'm' })
    expect(a.ingest('hermes', '../x', { items: [item('a', 'done')], at: 5 })).toBe(false)
    expect(a.ingest('Bad Agent', 't', { items: [item('a', 'done')], at: 5 })).toBe(false)
    expect(JSON.parse(readFileSync(path, 'utf8')).schema).toBe(1)
  })
})

describe('the gate', () => {
  // James, 9 Nov 2026: the tracker is the main builder agent's only; every other kind is checked scoped out.
  for (const kind of kinds) it(`delivers the mandatory every-ask contract only when enabled, to the main agent only / ${kind}`, async () => {
    const s = await scene(kind, { threadTracker: true })
    try { await trackerChecks['thread-tracker'](s) }
    finally { await s.close() }
  }, 30_000)
  it('reads the synced Look file: only an explicit ON counts', () => {
    expect(TRACKER_TWEAK).toBe('wizard/thread-tracker')
    expect(trackerEnabled(JSON.stringify({ version: 1, tweaks: { [TRACKER_TWEAK]: { on: true, at: 3 } } }))).toBe(true)
    expect(trackerEnabled(JSON.stringify({ version: 1, tweaks: { [TRACKER_TWEAK]: { on: false, at: 3 } } }))).toBe(false)
    for (const bad of ['', 'not json', '{}', JSON.stringify({ version: 2, tweaks: { [TRACKER_TWEAK]: { on: true } } }), undefined, null]) expect(trackerEnabled(bad as any)).toBe(false)
  })
  it('adds the agent instruction and the current asks only when the tweak is on', async () => {
    for (const on of [false, undefined]) {
      const { s } = await runs(on)
      try {
        expect((await s.request('/v1/runs', post({ session_id: 't1', input: 'hello' }))).status).toBe(202)
        const sent = s.seen.filter((r: any) => r.method === 'POST' && r.path.endsWith('/v1/runs')).at(-1)
        expect(sent.body.instructions).not.toContain('Thread tracker')
        expect(sent.body.instructions).not.toContain('"items"')
      } finally { await s.close() }
    }
    const { s } = await runs(true)
    try {
      expect((await s.request('/v1/runs', post({ session_id: 't1', input: 'hello' }))).status).toBe(202)
      const sent = s.seen.filter((r: any) => r.method === 'POST' && r.path.endsWith('/v1/runs')).at(-1)
      expect(sent.body.instructions).toContain(ITEMS_INSTRUCTIONS)
    } finally { await s.close() }
  }, 30_000)
})

describe('the counts, items and seen endpoints', () => {
  it('serve nothing for another agent (e.g. Philosopher) and keep its stored rows untouched', async () => {
    const d = tmp(), path = join(d, 'items.json'), before = new ThreadItemStore(path)
    before.ingest('philosopher', 'p1', { items: [item('q', 'needs_you', 'Pick a reading')], at: 1_700_000_100 })
    before.ingest('hermes', 'm1', { items: [item('b', 'running', 'Build it')], at: 1_700_000_100 })
    const stored = readFileSync(path, 'utf8')
    const s: any = await scene('main', { threadItemsStatePath: path, threadTracker: true })
    try {
      expect(Object.keys((await (await api(s, '/wizard/v1/thread-items/counts')).json()).threads)).toEqual(['hermes/m1'])
      expect((await (await api(s, '/wizard/v1/thread-items?thread=p1&agent=philosopher')).json()).items).toEqual([])
      const seen = await (await api(s, '/wizard/v1/thread-items/seen', post({ thread: 'p1', agent: 'philosopher', ids: ['q'], items: [{ id: 'q', updated_at: 1_700_000_100_000 }] }))).json()
      expect(seen.items).toEqual([])
      expect((await (await api(s, '/wizard/v1/thread-items?thread=m1')).json()).items.map((i: any) => i.id)).toEqual(['b'])
      expect(readFileSync(path, 'utf8')).toBe(stored)
    } finally { await s.close() }
  }, 30_000)
  it('validates the exact loaded version at the write, preserves legacy ids and enforces the tweak gate', async () => {
    const { s, d } = await runs(true)
    try {
      const ingest = async (at: number, title: string) => {
        at = Math.floor(Date.now() / 1000) + at - 1_700_000_000
        s.sessions.get('t1').messages = [{ id: at, role: 'assistant', timestamp: at, content: tag({ state: 'done', ask: 'x', items: [item('a', 'done', title), item('b', 'done', 'Other')] }) }]
        await s.request('/api/sessions/t1/messages?view=wizard&limit=50')
      }
      await ingest(1_700_000_100, 'First')
      const loaded = (await (await api(s, '/wizard/v1/thread-items?thread=t1')).json()).items.find((i: any) => i.id === 'a')
      await ingest(1_700_000_200, 'Newer version another device has not read')
      const stale = await (await api(s, '/wizard/v1/thread-items/seen', post({ thread: 't1', ids: ['a'], items: [{ id: 'a', updated_at: loaded.updated_at }] }))).json()
      expect(stale.results).toEqual([{ id: 'a', status: 'stale' }])
      expect(stale.items.find((i: any) => i.id === 'a').seen).toBe(false)
      expect(JSON.parse(readFileSync(join(d, 'items.json'), 'utf8')).threads['hermes/t1'].items.a.seen_at).toBe(0)
      const current = stale.items.find((i: any) => i.id === 'a')
      const ack = await (await api(s, '/wizard/v1/thread-items/seen', post({ thread: 't1', items: [{ id: 'a', updated_at: current.updated_at }, { id: 'missing', updated_at: 1 }] }))).json()
      expect(ack.results).toEqual([{ id: 'a', status: 'acknowledged' }, { id: 'missing', status: 'stale' }])
      expect(ack.items.find((i: any) => i.id === 'a').seen).toBe(true)
      const legacy = await (await api(s, '/wizard/v1/thread-items/seen', post({ thread: 't1', ids: ['b'] }))).json()
      expect(legacy.items.every((i: any) => i.seen)).toBe(true)
      expect(legacy.results).toBeUndefined()
      await ingest(1_700_000_300, 'Still newer')
      const invalid = await (await api(s, '/wizard/v1/thread-items/seen', post({ thread: 't1', ids: ['a'], items: [{ id: 'a', updated_at: '1700000300000' }] }))).json()
      expect(invalid.results).toEqual([{ id: 'a', status: 'stale' }])
      expect(invalid.items.find((i: any) => i.id === 'a').seen).toBe(false)
    } finally { await s.close() }
    for (const enabled of [false, undefined]) {
      const { s, d } = await runs(enabled)
      try {
        const res = await (await api(s, '/wizard/v1/thread-items/seen', post({ thread: 't1', ids: ['a'], items: [{ id: 'a', updated_at: 1 }] }))).json()
        expect(res.items).toEqual([])
        expect(() => readFileSync(join(d, 'items.json'))).toThrow()
      } finally { await s.close() }
    }
  }, 30_000)
  it('compares and persists mixed version outcomes synchronously in the store write', () => {
    const path = join(tmp(), 'cas.json'), store = new ThreadItemStore(path, { now: () => 1_700_001_000_000 })
    store.ingest('hermes', 't', { items: [item('a', 'done'), item('b', 'done')], at: 1_700_000_100 })
    const results = store.markSeen('hermes', 't', [{ id: 'a', updated_at: 1_700_000_000_000 }, { id: 'b', updated_at: 1_700_000_100_000 }], { versioned: true })
    expect(results).toEqual([{ id: 'a', status: 'stale' }, { id: 'b', status: 'acknowledged' }])
    const saved = new ThreadItemStore(path).list('hermes', 't')
    expect(saved.find((i: any) => i.id === 'a').seen).toBe(false)
    expect(saved.find((i: any) => i.id === 'b').seen).toBe(true)
  })
  it('serve one ledger to every device, read it back from the thread history, and keep Seen', async () => {
    const { s, d } = await runs(true)
    try {
      s.sessions.get('t1').messages = [
        { id: 41, role: 'user', timestamp: 1_700_000_000, content: 'fix a and b' },
        { id: 42, role: 'assistant', timestamp: 1_700_000_100, content: `Both.\n${tag({ state: 'check', ask: 'Try it', items: [item('a', 'needs_you', 'Fix a'), item('b', 'running', 'Fix b')] })}` },
        { id: 43, role: 'assistant', timestamp: 1_700_000_200, content: `A is in.\n${tag({ state: 'done', ask: 'done', items: [item('a', 'done', 'Fix a')] })}` },
      ]
      expect((await s.request('/api/sessions/t1/messages?view=wizard&limit=50')).status).toBe(200)
      const raw = await api(s, '/wizard/v1/thread-items?thread=t1'); const list = await raw.json(); 
      expect(list.items.map((i: any) => [i.id, i.state, i.message_id])).toEqual([['a', 'done', '43'], ['b', 'running', '42']])
      expect(list.counts).toMatchObject({ running: 1, done_unseen: 1, total: 2 })
      expect((await (await api(s, '/wizard/v1/thread-items/counts')).json()).threads['hermes/t1']).toMatchObject({ running: 1, done_unseen: 1 })
      const seen = await (await api(s, '/wizard/v1/thread-items/seen', post({ thread: 't1', ids: ['a'] }))).json()
      expect(seen.counts).toMatchObject({ done_unseen: 0, acknowledged: 1 })
      // a second device sees the same, and so does a restart of the same file
      expect((await (await api(s, '/wizard/v1/thread-items?thread=t1')).json()).items.find((i: any) => i.id === 'a').seen).toBe(true)
      expect(JSON.parse(readFileSync(join(d, 'items.json'), 'utf8')).threads['hermes/t1'].items.a.seen_at).toBeGreaterThan(0)
      expect((await api(s, '/wizard/v1/thread-items?thread=..%2Fx')).status).toBe(400)
      expect((await api(s, '/wizard/v1/thread-items/seen', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status).not.toBe(200)
    } finally { await s.close() }
  }, 30_000)
})

describe('quote reply', () => {
  const block = (o: object) => `[WIZARD_REPLY_TO_V1]${JSON.stringify(o)}[/WIZARD_REPLY_TO_V1]`
  it('parses the marker and ignores malformed ones', () => {
    expect(parseReplyTo(`${block({ message_id: 42, item: 'voice-notes', excerpt: ' It is  fixed ' })}\nthanks`)).toEqual({ message_id: '42', item: 'voice-notes', excerpt: 'It is fixed' })
    expect(parseReplyTo('[WIZARD_REPLY_TO_V1]{nope[/WIZARD_REPLY_TO_V1]')).toBeNull()
    expect(parseReplyTo(block({ item: 'Bad Id!' }))).toBeNull()
    expect(parseReplyTo('plain')).toBeNull()
  })
  it('gives the model a plain sentence with the ask title and excerpt, once', () => {
    const out = expandReplyTo(`${block({ message_id: '42', item: 'voice-notes', excerpt: 'It is "fixed" [now]' })}\nlooks wrong`, id => (id === 'voice-notes' ? 'Voice notes stuck' : ''))
    expect(out).toContain('Replying to an earlier message about “Voice notes stuck”: "It is ”fixed” (now)"')
    expect(out).toContain('\nlooks wrong')
    expect(expandReplyTo(out, () => 'other')).toBe(out)
    expect(expandReplyTo('no marker', () => '')).toBe('no marker')
    expect(expandReplyToInput([{ type: 'text', text: block({ excerpt: 'hi' }) }, { type: 'image' }], () => '')[0].text).toContain('Replying to an earlier message: "hi"')
  })
  it('reaches the model input for a new run and for a mid-turn steer', async () => {
    const { s } = await runs(true)
    try {
      // the ledger knows the ask title
      const store = new ThreadItemStore(join(tmp(), 'x.json'))
      expect(store).toBeTruthy()
      s.sessions.get('t1').messages = [{ id: 1, role: 'assistant', timestamp: 1_700_000_100, content: `ok\n${tag({ state: 'done', ask: 'x', items: [item('voice-notes', 'done', 'Voice notes stuck')] })}` }]
      await s.request('/api/sessions/t1/messages?view=wizard&limit=50')
      const marker = block({ message_id: '1', item: 'voice-notes', excerpt: 'Voice notes work now' })
      expect((await s.request('/v1/runs', post({ session_id: 't1', input: `${marker}\nstill broken` }))).status).toBe(202)
      const sent = s.seen.filter((r: any) => r.method === 'POST' && r.path.endsWith('/v1/runs')).at(-1)
      expect(sent.body.input).toContain('Replying to an earlier message about “Voice notes stuck”: "Voice notes work now"')
      expect(sent.body.input).toContain('still broken')
      // the same quote sent as a mid-turn steer reaches the running agent expanded too
      s.sessions.set('t2', { id: 't2', source: 'wizard-mobile', title: 'T2', created_at: Date.now() / 1000 - 60, messages: s.sessions.get('t1').messages })
      await s.request('/api/sessions/t2/messages?view=wizard&limit=50')
      const started = await (await s.request('/v1/runs', post({ session_id: 't2', input: 'go' }))).json()
      let steered: any
      for (let i = 0; i < 60 && !steered; i++) {
        const res = await s.request(`/v1/runs/${started.run_id}/steer`, post({ input: `${marker}\nand also this` }))
        const reached = s.seen.find((r: any) => /\/steer$/.test(r.path))
        if (res.status < 400 && reached) steered = reached
        else await new Promise(r => setTimeout(r, 50))
      }
      expect(steered?.body.input).toContain('Replying to an earlier message about “Voice notes stuck”: "Voice notes work now"')
      expect(steered.body.input).toContain('and also this')
    } finally { await s.close() }
  }, 30_000)
  it('asks the agent to list every ask, including answered questions (James, 6 Nov: a quick LINE question was never listed)', () => {
    expect(ITEMS_INSTRUCTIONS).not.toMatch(/Optionally add/u)
    expect(ITEMS_INSTRUCTIONS).not.toMatch(/quick answers/u)
    expect(ITEMS_INSTRUCTIONS).toMatch(/a question you answer is an ask in state done/u)
    expect(ITEMS_INSTRUCTIONS).toMatch(/mid-turn additions/u)
    expect(ITEMS_INSTRUCTIONS).toContain('at most 16')
    expect(ITEMS_INSTRUCTIONS).toContain('list the open asks first')
    expect(ITEMS_INSTRUCTIONS).toContain('asks answered earlier need not be repeated')
  })
})

// Issue 983 (James, 17 Dec 2026): old needs_you asks the agent stopped listing kept a thread on Needs you under a done
// "Nothing needed from you" reply. Every run is told which open asks to settle; a done reply after that which lists no
// needs_you and leaves one out closes it.
describe('open asks the agent stops listing (issue 983)', () => {
  const ASK = 'Accept the GitHub invite to open the repo'
  const invite = (id: string, state = 'needs_you') => ({ id, title: `Accept ${id} invite`, state, ask: ASK })
  const opened = (clock: { t: number }) => {
    const store = new ThreadItemStore('', { now: () => clock.t })
    store.ingest('hermes', 't', { items: [invite('korean'), invite('astra')], at: 1_000 })
    return store
  }
  const state = (store: any) => Object.fromEntries(store.list('hermes', 't').map((i: any) => [i.id, i.state]))
  it('names the open asks in the run note and stamps them told; a plain note stamps nothing', () => {
    const clock = { t: 1_500_000 }, store: any = opened(clock)
    expect(store.runNote('hermes', 't')).not.toContain('Open needs_you asks')
    expect(store.toldOpen('hermes', 't')).toBe(0)
    const note = store.runNote('hermes', 't', { tell: true })
    expect(note).toContain('Open needs_you asks in this thread')
    expect(note).toContain('"id":"korean"')
    expect(note).toContain('"id":"astra"')
    expect(store.toldOpen('hermes', 't')).toBe(2)
  })
  it('a later done reply that leaves them out closes them (done and seen); one that re-lists one keeps both open', () => {
    const clock = { t: 1_500_000 }, store: any = opened(clock)
    store.runNote('hermes', 't', { tell: true })
    expect(store.settleUnlisted('hermes', 't', { at: 2_000, status: { state: 'done', ask: 'Nothing needed', items: [item('astra', 'needs_you')] } })).toBe(0)
    expect(store.settleUnlisted('hermes', 't', { at: 2_000, status: { state: 'fyi', ask: 'Still going' } })).toBe(0)
    expect(state(store)).toEqual({ korean: 'needs_you', astra: 'needs_you' })
    expect(store.settleUnlisted('hermes', 't', { at: 2_000, status: { state: 'done', ask: 'Deck search is live', items: [item('deck', 'done')] } })).toBe(2)
    expect(state(store)).toEqual({ korean: 'done', astra: 'done' })
    expect(store.counts('hermes', 't')).toMatchObject({ needs_you: 0, acknowledged: 2 })
    expect(store.list('hermes', 't').every((i: any) => i.settled_at === 2_000_000 && i.seen)).toBe(true)
    // an older reply read again never reopens it; a newer one asking again does
    store.ingest('hermes', 't', { items: [invite('korean')], at: 1_000 })
    expect(state(store).korean).toBe('done')
    store.ingest('hermes', 't', { items: [invite('korean')], at: 3_000 })
    expect(state(store).korean).toBe('needs_you')
  })
  it('leaves an ask the agent was never told about, or raised after the told run, alone', () => {
    const clock = { t: 1_500_000 }, store: any = opened(clock)
    expect(store.settleUnlisted('hermes', 't', { at: 2_000, status: { state: 'done', ask: 'Done' } })).toBe(0)
    clock.t = 2_500_000
    store.runNote('hermes', 't', { tell: true })
    expect(store.settleUnlisted('hermes', 't', { at: 2_000, status: { state: 'done', ask: 'Done' } })).toBe(0)
    store.ingest('hermes', 't', { items: [invite('signal')], at: 2_600 })
    expect(store.settleUnlisted('hermes', 't', { at: 2_700, status: { state: 'done', ask: 'Done' } })).toBe(2)
    expect(state(store)).toEqual({ korean: 'done', astra: 'done', signal: 'needs_you' })
  })
  it('on a box: the run is told, the done reply settles the ledger and the chat row drops its Needs you', async () => {
    const d = tmp(), path = join(d, 'state.db'), db = new DatabaseSync(path)
    db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,started_at REAL,model TEXT,model_config TEXT);
      CREATE TABLE session_turn_leases(conversation_id TEXT,expires_at REAL);
      CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id TEXT,role TEXT,content TEXT,timestamp REAL,active INT DEFAULT 1,display_kind TEXT,tool_calls TEXT,finish_reason TEXT DEFAULT 'stop');`)
    const sid = 'wizard_983_fixture', start = Math.floor(Date.now() / 1000) - 3600, messages: any[] = []
    const add = (role: string, content: string, at: number) => { const id = Number(db.prepare('INSERT INTO messages(session_id,role,content,timestamp) VALUES(?,?,?,?)').run(sid, role, content, at).lastInsertRowid); messages.push({ id, role, content, timestamp: at }) }
    db.prepare('INSERT INTO sessions(id,started_at) VALUES(?,?)').run(sid, start - 60)
    add('user', 'set up the Korean and Astra repos', start)
    add('assistant', `Repos made.\n${tag({ state: 'needs_you', ask: ASK, items: [invite('korean'), invite('astra')] })}`, start + 100)
    const opts = { threadItemsStatePath: join(d, 'items.json'), threadTracker: true, hermesStatePath: path, sessionDbPath: path, followThrough: false, archivedSessionReader: () => [] }
    const open = async () => { const s: any = await scene('main', opts); s.sessions.set(sid, { id: sid, source: 'wizard-mobile', title: 'Language apps', created_at: start - 60, status: 'completed', messages }); return s }
    const attention = async (s: any) => { await s.request(`/api/sessions/${sid}/messages?view=wizard&limit=50`); return ((await (await s.request('/api/sessions?limit=20')).json()).data.find((r: any) => r.id === sid))?.wizard_attention }
    let s = await open()
    try {
      expect((await attention(s))?.state).toBe('needs_you')
      expect((await s.request('/v1/runs', post({ session_id: sid, input: '[Wizard schedule] watch gate wake' }))).status).toBe(202)
      const sent = s.seen.filter((r: any) => r.method === 'POST' && r.path.endsWith('/v1/runs')).at(-1)
      expect(sent.body.instructions).toContain('Open needs_you asks in this thread')
      expect(sent.body.instructions).toContain('"id":"korean"')
    } finally { await s.close() }
    add('assistant', `Deck search is live in Thai.\n\nNothing needed from you.\n${tag({ state: 'done', ask: 'Deck search is live in Thai', items: [item('deck', 'done')] })}`, Math.floor(Date.now() / 1000) + 5)
    s = await open()
    try {
      expect((await attention(s))?.state).not.toBe('needs_you')
      const ledger = JSON.parse(readFileSync(join(d, 'items.json'), 'utf8')).threads[`hermes/${sid}`].items
      expect([ledger.korean.state, ledger.astra.state]).toEqual(['done', 'done'])
    } finally { await s.close(); db.close() }
  }, 60_000)
})
describe('offers stay with offers lapse (issue 983 / 898)', () => {
  it('an open offer is neither named for settling nor settled by a done reply', () => {
    const store: any = new ThreadItemStore('', { now: () => 1_500_000 })
    store.ingest('hermes', 't', { items: [{ id: 'draft', title: 'Want the draft?', state: 'needs_you', origin: 'offer' }], at: 1_000 })
    expect(store.runNote('hermes', 't', { tell: true })).not.toContain('Open needs_you asks')
    expect(store.toldOpen('hermes', 't')).toBe(0)
    expect(store.settleUnlisted('hermes', 't', { at: 2_000, status: { state: 'done', ask: 'Done' } })).toBe(0)
    expect(store.list('hermes', 't')[0].state).toBe('needs_you')
  })
})
describe('only the asks a run is shown are settled (issue 983, Codex)', () => {
  it('names and stamps at most 16 open asks, newest first; the rest are never settled', () => {
    const clock = { t: 9_000_000 }, store: any = new ThreadItemStore('', { now: () => clock.t })
    for (let i = 0; i < 20; i++) store.ingest('hermes', 't', { items: [{ id: `ask-${i}`, title: `Ask ${i}`, state: 'needs_you' }], at: 1_000 + i })
    const note = store.runNote('hermes', 't', { tell: true })
    expect(store.toldOpen('hermes', 't')).toBe(16)
    expect(note).toContain('"id":"ask-19"')
    expect(note.slice(note.indexOf('Open needs_you asks'))).not.toContain('"id":"ask-3"')
    expect(store.settleUnlisted('hermes', 't', { at: 10_000, status: { state: 'done', ask: 'Done' } })).toBe(16)
    expect(store.list('hermes', 't').filter((i: any) => i.state === 'needs_you').map((i: any) => i.id).sort()).toEqual(['ask-0', 'ask-1', 'ask-2', 'ask-3'])
  })
})
