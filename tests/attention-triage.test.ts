// Attention triage (issue 771, switch wizard/attention-triage): the ranking rules, the owner's day, the batch ping, the
// interrupt budget, presence, votes, the feed and the phone-note gate, over synthetic list rows and a fake clock.
import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { activeHour, batchNote, clipWhy, createAttentionTriage, dueTime, inOwnerDay, nextBatchAt, rankAttention, todayKind } from '../server/attention-triage.mjs'

const T = (iso: string) => Date.parse(iso)
const line = (v: object) => `Synthetic\n[WIZARD_STATUS_V1]${JSON.stringify(v)}[/WIZARD_STATUS_V1]`
// A list row as the Chats list serves it (projected): the agent spoke last at `at`, the owner asked `userAgo` before.
const row = (id: string, { state = 'done', ask = `Synthetic ${id}`, at, userAgo = 2 * 3600_000, user = true, status = '', extra = {} }: any) => ({
  id, title: `Chat ${id}`, status: status || undefined,
  wizard_last_assistant_at: at / 1000, ...(user ? { wizard_last_user_at: (at - userAgo) / 1000 } : {}),
  latest_message: { role: 'assistant', content: line({ state, ask }), timestamp: at / 1000 },
  ...(state ? { wizard_attention: { state, ask } } : {}), ...extra,
})

describe('rules', () => {
  it('owner day, batch slots and the clipped why', () => {
    expect(inOwnerDay(T('2026-12-01T02:59:00Z'), 'UTC')).toBe(true)
    expect(inOwnerDay(T('2026-12-01T03:00:00Z'), 'UTC')).toBe(false)
    expect(inOwnerDay(T('2026-12-01T08:29:00Z'), 'UTC')).toBe(false)
    expect(inOwnerDay(T('2026-12-01T08:30:00Z'), 'UTC')).toBe(true)
    expect(new Date(nextBatchAt(T('2026-12-01T02:10:00Z'), 'UTC')).toISOString()).toBe('2026-12-01T09:00:00.000Z')
    expect(new Date(nextBatchAt(T('2026-12-01T10:59:00Z'), 'UTC')).toISOString()).toBe('2026-12-01T11:00:00.000Z')
    // Owner time, not box time: 09:30 in Bangkok is 02:30 UTC.
    expect(inOwnerDay(T('2026-12-01T02:30:00Z'), 'Asia/Bangkok')).toBe(true)
    expect(inOwnerDay(T('2026-12-01T21:00:00Z'), 'Asia/Bangkok')).toBe(false)
    expect(clipWhy('x'.repeat(200)).length).toBe(80)
  })
  it('due times and today kinds', () => {
    const at = T('2026-12-01T09:00:00Z')
    expect(new Date(dueTime('The call is at 9:50. Confirm it', at, 'UTC')).toISOString()).toBe('2026-12-01T09:50:00.000Z')
    expect(new Date(dueTime('Send it by 4pm', at, 'UTC')).toISOString()).toBe('2026-12-01T16:00:00.000Z')
    expect(new Date(dueTime('Reply in 30 minutes', at, 'UTC')).toISOString()).toBe('2026-12-01T09:30:00.000Z')
    expect(Number.isNaN(dueTime('Pick 3 of them', at, 'UTC'))).toBe(true)
    expect(todayKind('Rent payment failed')).toBe('Money')
    expect(todayKind('The pharmacy needs the prescription')).toBe('Health')
    expect(todayKind('Fraud alert on the card')).toBe('Safety')
    expect(todayKind('Sam is waiting for you')).toBe('Person')
    expect(todayKind('Draft written')).toBe('')
  })
  it('ranks by tier, newest first inside a tier, and leaves out archived, snoozed, running and other agents', () => {
    const now = T('2026-12-01T09:20:00Z')
    const rows = [
      row('a', { state: 'done', at: now - 50 * 60_000 }),
      row('b', { state: 'needs_you', ask: 'Pick A or B', at: now - 40 * 60_000 }),
      row('c', { state: 'check', ask: 'New layout is live', at: now - 30 * 60_000 }),
      row('d', { state: 'needs_you', ask: 'Rent payment failed. Retry it', at: now - 20 * 60_000 }),
      row('e', { state: 'needs_you', ask: 'Call is at 9:50. Confirm it', at: now - 10 * 60_000 }),
      row('f', { state: 'done', at: now - 5 * 60_000, status: 'failed', extra: { wizard_safe_error: 'Provider down' } }),
      row('g', { state: 'done', at: now - 60_000, userAgo: 5 * 60_000 }), // he sent 5 min ago: in this chat now
      row('h', { state: 'needs_you', at: now - 1000, extra: { archived: true } }),
      row('i', { state: 'needs_you', at: now - 1000, status: 'running' }),
      row('j', { state: 'needs_you', at: now - 1000, extra: { agent: 'helper-agent' } }),
      row('k', { state: 'needs_you', at: now - 1000 }), // snoozed
      row('l', { state: 'needs_you', ask: 'Pick one', at: now - 30_000 }), // newer needs_you
    ]
    const { items } = rankAttention(rows, { now, tz: 'UTC', snoozed: (id: string) => id === 'k' })
    expect(items.map((i: any) => [i.thread, i.tier])).toEqual([['g', 1], ['f', 2], ['e', 3], ['d', 4], ['l', 5], ['b', 5], ['a', 6], ['c', 7]])
    expect(items.map((i: any) => i.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(items.every((i: any) => i.why.length <= 80)).toBe(true)
  })
  it('presence and votes move a thread; a quiet result and Smart inbox agent-started results go to the feed', () => {
    const now = T('2026-12-01T09:20:00Z')
    const rows = [row('a', { at: now - 50 * 60_000 }), row('b', { at: now - 40 * 60_000 }), row('c', { at: now - 30 * 60_000 }),
      row('q', { at: now - 20 * 60_000, extra: { wizard_quiet_reply: true } }), row('w', { at: now - 10 * 60_000, user: false })]
    const votes: any = { a: { vote: 'needed', at: now }, b: { vote: 'not_needed', at: now } }
    const off = rankAttention(rows, { now, tz: 'UTC', presence: { thread: 'c', at: now - 60_000 }, vote: (id: string) => votes[id] ?? null })
    expect(off.items.map((i: any) => [i.thread, i.tier])).toEqual([['c', 1], ['a', 1], ['w', 8]])
    expect(off.feed.map((f: any) => f.thread)).toEqual(['q', 'b'])
    // Smart inbox on: a result nobody asked for here is Sent, so it is the feed.
    const smart = rankAttention(rows, { now, tz: 'UTC', smart: true })
    expect(smart.items.map((i: any) => i.thread)).toEqual(['c', 'b', 'a'])
    expect(smart.feed.map((f: any) => f.thread)).toEqual(['w', 'q'])
    // A vote older than the newest answer no longer counts.
    const stale = rankAttention([row('a', { at: now - 60_000 })], { now, tz: 'UTC', vote: () => ({ vote: 'not_needed', at: now - 3600_000 }) })
    expect(stale.items.map((i: any) => i.thread)).toEqual(['a'])
  })
  it('the break line needs typing in every quarter of the hour', () => {
    const top = T('2026-12-01T11:00:00Z')
    expect(activeHour([top - 55 * 60_000, top - 40 * 60_000, top - 25 * 60_000, top - 5 * 60_000], top)).toBe(true)
    expect(activeHour([top - 55 * 60_000, top - 40 * 60_000, top - 5 * 60_000], top)).toBe(false)
    expect(batchNote(1).title).toBe('1 thing needs your attention')
    expect(batchNote(4, { breakLine: true }).message).toBe('4 things need your attention. Good moment for a 5-minute break.')
  })
})

describe('engine', () => {
  const setup = (opts: any = {}) => {
    const clock = { at: T('2026-12-01T09:20:00Z') }
    const sent: any[] = []
    let rows: any[] = opts.rows ?? []
    const state = { on: opts.on ?? true }
    const dir = mkdtempSync(join(tmpdir(), 'attention-771-'))
    const triage = createAttentionTriage({ statePath: join(dir, 'attention-triage.json'), on: () => state.on, loadRows: async () => rows, tz: () => 'UTC', now: () => clock.at,
      notifier: { available: () => true, send: async (n: any) => { sent.push({ at: clock.at, ...n }) } }, shellUrl: () => 'https://box.example.ts.net/wizard-os-home/' })
    return { clock, sent, triage, state, dir, set: (r: any[]) => { rows = r } }
  }
  it('a tick during a running step gets a fresh step after it, at the clock it was called at (issue 1012)', async () => {
    const clock = { at: T('2026-12-01T10:30:00Z') }
    const sent: any[] = []
    let rows: any[] = [row('a', { at: clock.at - 3600_000 })], hold: (() => void) | null = null
    const triage = createAttentionTriage({ on: () => true, tz: () => 'UTC', now: () => clock.at,
      loadRows: async () => { if (hold === null) await new Promise<void>(r => { hold = r }); return rows },
      notifier: { available: () => true, send: async (n: any) => { sent.push(n) } } })
    const background = triage.tick() // the poke's step, still loading the list at 10:30
    while (!hold) await new Promise(r => setTimeout(r, 1))
    clock.at = T('2026-12-01T11:00:20Z'); rows = [...rows, row('b', { at: T('2026-12-01T10:45:00Z') })]
    const asked = triage.tick()
    ;(hold as () => void)()
    expect((await background).batch).toBe(false)
    expect((await asked).batch).toBe(true)
    expect(sent.map(n => n.title)).toEqual(['2 things need your attention'])
  })
  it('switch off: nothing ranked, nothing sent, phone notes untouched', async () => {
    const { triage, sent, set, clock } = setup({ on: false })
    set([row('a', { state: 'needs_you', ask: 'Fraud alert on the card', at: clock.at })])
    expect((await triage.tick()).ran).toBe(false)
    clock.at = T('2026-12-01T10:00:30Z'); await triage.tick()
    expect(sent).toEqual([])
    for (let k = 0; k < 5; k++) expect(triage.allowInterrupt({ thread: 'a' })).toBeTruthy()
  })
  it('the pile at switch-on never interrupts; a new urgent one does, at most 2 an hour; the batch carries the rest', async () => {
    const { triage, sent, set, clock } = setup()
    const pile = [row('p1', { state: 'needs_you', ask: 'Rent payment failed', at: clock.at - 3600_000 })]
    set(pile); await triage.tick()
    expect(sent).toEqual([])
    const urgent = (k: number) => row(`u${k}`, { state: 'needs_you', ask: `Card charge ${k} failed`, at: clock.at })
    const added: any[] = []
    for (const k of [0, 1, 2]) { clock.at += 5 * 60_000; added.push(urgent(k)); set([...pile, ...added]); await triage.tick() }
    expect(sent.map(n => n.message)).toEqual(['Money today: Card charge 0 failed', 'Money today: Card charge 1 failed'])
    expect(sent[0].link).toBe('https://box.example.ts.net/wizard-os-home/?session=u0')
    sent.length = 0
    clock.at = T('2026-12-01T10:00:30Z'); await triage.tick()
    expect(sent.map(n => [n.title, n.link])).toEqual([['4 things need your attention', 'https://box.example.ts.net/wizard-os-home/?view=chats']])
  })
  it('an unopened ping is never stacked; once opened, the next change pings; the break line after an active hour', async () => {
    const { triage, sent, set, clock } = setup()
    set([]); await triage.tick()
    clock.at = T('2026-12-01T09:40:00Z'); set([row('a', { at: clock.at })]); await triage.tick()
    clock.at = T('2026-12-01T10:00:20Z'); await triage.tick()
    expect(sent.length).toBe(1)
    clock.at = T('2026-12-01T10:30:00Z'); set([row('a', { at: T('2026-12-01T09:40:00Z') }), row('b', { at: clock.at })]); await triage.tick()
    clock.at = T('2026-12-01T11:00:20Z'); await triage.tick()
    expect(sent.length).toBe(1) // still unopened: held
    await triage.list() // a background read is not looking
    clock.at = T('2026-12-01T11:00:40Z'); await triage.tick()
    expect(sent.length).toBe(1)
    await triage.list({ opened: true }) // he looked
    for (const m of [5, 20, 35, 50]) { clock.at = T('2026-12-01T11:00:00Z') + m * 60_000; triage.notePresence({ thread: '', typed_at: clock.at }) }
    clock.at = T('2026-12-01T12:00:20Z'); await triage.tick()
    expect(sent.length).toBe(2)
    expect(sent[1].message).toBe('2 things need your attention. Good moment for a 5-minute break.')
    clock.at = T('2026-12-01T13:00:20Z'); await triage.tick()
    expect(sent.length).toBe(2) // no change
  })
  it('night: nothing at all; the phone note gate holds over budget and at night', async () => {
    const { triage, sent, set, clock, dir } = setup()
    set([]); await triage.tick()
    const x: any = triage.allowInterrupt({ thread: 'x' })
    expect(x).toBeTruthy()
    x.release() // the send failed: the slot comes back
    expect(triage.allowInterrupt({ thread: 'x' })).toBeTruthy()
    expect(triage.allowInterrupt({ thread: 'y' })).toBeTruthy()
    expect(triage.allowInterrupt({ thread: 'z' })).toBe(false) // budget spent this hour
    clock.at = T('2026-12-02T03:30:00Z')
    expect(triage.allowInterrupt({ thread: 'z' })).toBe(false)
    set([row('n', { state: 'needs_you', ask: 'Fraud alert on the card', at: clock.at })]); await triage.tick()
    clock.at = T('2026-12-02T04:00:30Z'); await triage.tick()
    expect(sent).toEqual([])
    clock.at = T('2026-12-02T09:00:30Z'); await triage.tick()
    expect(sent.map(n => n.title)).toEqual(['1 thing needs your attention'])
    // A reply the phone note already told him about is not sent again.
    clock.at = T('2026-12-02T09:30:00Z')
    expect(triage.allowInterrupt({ thread: 'r' })).toBeTruthy()
    set([row('n', { state: 'needs_you', ask: 'Fraud alert on the card', at: T('2026-12-02T03:30:00Z') }), row('r', { at: clock.at - 1000, userAgo: 60_000 })]); await triage.tick()
    expect(sent.length).toBe(1)
    expect(JSON.parse(readFileSync(join(dir, 'attention-triage.json'), 'utf8')).version).toBe(1)
  })
  it('an older answer seen for the first time never interrupts; a deadline that comes close does, once', async () => {
    const { triage, sent, set, clock } = setup()
    set([]); await triage.tick()
    clock.at = T('2026-12-01T09:30:00Z')
    // Unarchived (or listed late): money today, but answered an hour ago.
    const old = row('o', { state: 'needs_you', ask: 'Rent payment failed', at: clock.at - 3600_000 })
    const call = row('c', { state: 'needs_you', ask: 'The call is at 11:30. Confirm it', at: clock.at - 60_000 })
    set([old, call]); await triage.tick()
    expect(sent).toEqual([])
    clock.at = T('2026-12-01T10:40:00Z'); await triage.tick() // next batch 11:00, the call is after it: not yet
    expect(sent).toEqual([])
    clock.at = T('2026-12-01T11:05:00Z'); await triage.tick() // 11:30 is before the 12:00 batch now
    expect(sent.filter(n => n.message.startsWith('Due 11:30')).length).toBe(1)
    clock.at = T('2026-12-01T11:10:00Z'); await triage.tick()
    expect(sent.filter(n => n.message.startsWith('Due 11:30')).length).toBe(1)
  })
  it('a later request that fails before any new reply is a new failure', async () => {
    const { triage, sent, set, clock } = setup()
    const ans = clock.at - 30 * 60_000
    set([row('f', { state: 'done', ask: 'Draft written', at: ans, status: 'failed', extra: { wizard_safe_error: 'Provider down' } })]); await triage.tick() // pile
    clock.at += 10 * 60_000
    // He asks again; that run fails too: the last agent reply is unchanged, his newer request is not.
    set([row('f', { state: 'done', ask: 'Draft written', at: ans, status: 'failed', extra: { wizard_safe_error: 'Provider down', wizard_last_user_at: (clock.at - 30_000) / 1000 } })]); await triage.tick()
    expect(sent.map(n => n.message)).toEqual(['Something you\'re waiting on failed: Provider down'])
  })
  it('the list shape and presence', async () => {
    const { triage, set, clock } = setup()
    set(Array.from({ length: 12 }, (_, i) => row(`t${String(i).padStart(2, '0')}`, { at: clock.at - (i + 1) * 60_000 })))
    const l = await triage.list()
    expect([l.top.length, l.waiting.length, l.count, l.next_batch_at]).toEqual([3, 9, 12, '2026-12-01T10:00:00.000Z'])
    expect(Object.keys(l.top[0])).toEqual(expect.arrayContaining(['thread', 'rank', 'tier', 'why']))
    triage.notePresence({ thread: 't11', typed_at: clock.at })
    expect((await triage.list()).top[0].thread).toBe('t11')
    expect(() => triage.notePresence({ thread: '../x' })).toThrow()
    expect(() => triage.notePresence({ typed_at: 'soon' })).toThrow()
  })
})
