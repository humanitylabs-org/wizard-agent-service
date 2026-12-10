// Offers lapse (issue 898, owner switch `wizard/offers-lapse`, off by default): offers the agent raised itself lapse
// once the owner moves on, and no thread stays Needs you on a lapsed offer or an ask the owner marked done.
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scene, post } from '../qa/agent-parity/fixture.mjs'
import { parseStatus } from '../server/thread-status.mjs'
import { ThreadItemStore, ingestHistory, ITEMS_INSTRUCTIONS } from '../server/thread-items.mjs'
import { OFFERS_INSTRUCTIONS, OFFERS_LAPSE_SWITCH, projectClosedAsks } from '../server/offers-lapse.mjs'

const dirs: string[] = []
afterEach(() => { dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })) })
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'offers-lapse-')); dirs.push(d); return d }
const tag = (o: object) => `[WIZARD_STATUS_V1]${JSON.stringify(o)}[/WIZARD_STATUS_V1]`
const GLENN = 'Tap Draft it to get the Glenn invitation here'
const offer = { id: 'glenn-invite', title: 'Draft Glenn invite', state: 'needs_you', ask: GLENN, origin: 'offer' }
const own = { id: 'budget', title: 'Approve the budget', state: 'needs_you', ask: 'Reply yes to approve the budget' }
const ownerTurn = (row: any) => row.role === 'user'
const page = (rows: any[]) => Buffer.from(JSON.stringify({ data: rows }))
const T = 1_700_000_000
const state = (s: ThreadItemStore, id: string) => s.list('hermes', 't1').find(i => i.id === id)

describe('the tracker ledger', () => {
  it('keeps origin "offer" on an item and drops any other origin', () => {
    expect(parseStatus(tag({ state: 'needs_you', ask: GLENN, items: [offer, { ...own, origin: 'owner' }] }))?.items)
      .toEqual([{ id: 'glenn-invite', title: 'Draft Glenn invite', state: 'needs_you', ask: GLENN, origin: 'offer' }, { id: 'budget', title: 'Approve the budget', state: 'needs_you', ask: own.ask }])
  })

  it('lapses an open offer the next reply after an owner message does not list; the owner\'s own ask carries forward', () => {
    const s = new ThreadItemStore('')
    const rows = [
      { id: 1, role: 'user', timestamp: T, content: 'Write up the call' },
      { id: 2, role: 'assistant', timestamp: T + 10, content: `Notes done.\n${tag({ state: 'needs_you', ask: GLENN, items: [offer, own] })}` },
      { id: 3, role: 'user', timestamp: T + 20, content: 'What did Anna say about pricing?' },
      { id: 4, role: 'assistant', timestamp: T + 30, content: `She said 40.\n${tag({ state: 'done', ask: 'Anna said 40', items: [{ id: 'pricing', title: 'Anna on pricing', state: 'done' }] })}` },
    ]
    ingestHistory(s, 'hermes', 't1', page(rows), parseStatus, { offers: true, ownerTurn })
    expect(state(s, 'glenn-invite')).toMatchObject({ state: 'done', origin: 'offer', lapsed_at: (T + 30) * 1000, seen: true })
    expect(state(s, 'budget')?.state).toBe('needs_you')
    expect(s.counts('hermes', 't1').needs_you).toBe(1)
    // An offer the next reply restates unchanged after an owner message on something else lapses the same way.
    const again = new ThreadItemStore('')
    ingestHistory(again, 'hermes', 't1', page([...rows.slice(0, 3), { ...rows[3], content: `She said 40.\n${tag({ state: 'done', ask: 'Anna said 40', items: [offer] })}` }]), parseStatus, { offers: true, ownerTurn })
    expect(state(again, 'glenn-invite')).toMatchObject({ state: 'done', lapsed_at: (T + 30) * 1000 })
    // Read again: nothing moves.
    expect(ingestHistory(s, 'hermes', 't1', page(rows), parseStatus, { offers: true, ownerTurn })).toBe(0)
    // Restated unchanged as needs_you later on: it stays lapsed. Taken up (done) it moves on.
    s.ingest('hermes', 't1', { items: [offer], at: T + 40 })
    expect(state(s, 'glenn-invite')?.state).toBe('done')
    // Taken up by the owner with the same words but no origin: it is his ask now, open and never lapsing.
    const { origin: _o, ...adopted } = offer
    s.ingest('hermes', 't1', { items: [adopted], at: T + 45 })
    expect(state(s, 'glenn-invite')).toMatchObject({ state: 'needs_you' })
    expect(state(s, 'glenn-invite')?.origin).toBeUndefined()
    expect(s.lapseOffers('hermes', 't1', { at: T + 60, ownerAt: T + 55 })).toBe(0)
    s.ingest('hermes', 't1', { items: [{ ...offer, state: 'running' }], at: T + 50 })
    expect(state(s, 'glenn-invite')?.state).toBe('running')
  })

  it('keeps an ask the owner marked done closed when a later reply restates it unchanged (switch on only)', () => {
    const rows = [
      { id: 2, role: 'assistant', timestamp: T + 10, content: `Notes.\n${tag({ state: 'needs_you', ask: own.ask, items: [own] })}` },
    ]
    const later = [...rows, { id: 3, role: 'user', timestamp: T + 30, content: 'Thanks' }, { id: 4, role: 'assistant', timestamp: T + 40, content: `Anytime.\n${tag({ state: 'done', ask: 'All set', items: [own] })}` }]
    for (const offers of [true, false]) {
      let now = (T + 20) * 1000
      const s = new ThreadItemStore('', { now: () => now })
      ingestHistory(s, 'hermes', 't1', page(rows), parseStatus, { offers, ownerTurn })
      s.ownerDone('hermes', 't1', 'budget'); now = (T + 50) * 1000
      ingestHistory(s, 'hermes', 't1', page(later), parseStatus, { offers, ownerTurn })
      expect(state(s, 'budget')?.state).toBe(offers ? 'done' : 'needs_you')
    }
  })

  it('keeps an offer open with no owner message in between, when the reply moves it on, and with the switch off', () => {
    const first = { id: 2, role: 'assistant', timestamp: T + 10, content: `Notes.\n${tag({ state: 'needs_you', ask: GLENN, items: [offer] })}` }
    const quiet = { id: 3, role: 'assistant', timestamp: T + 30, content: `Background result.\n${tag({ state: 'fyi', ask: 'Sync finished' })}` }
    const listed = { id: 5, role: 'assistant', timestamp: T + 30, content: `Here is a first line for it.\n${tag({ state: 'needs_you', ask: 'Reply send to send the Glenn draft', items: [{ ...offer, ask: 'Reply send to send the Glenn draft' }] })}` }
    const user = { id: 4, role: 'user', timestamp: T + 20, content: 'Anything else?' }
    for (const [rows, opts] of [[[first, quiet], { offers: true, ownerTurn }], [[first, user, listed], { offers: true, ownerTurn }], [[first, user, quiet], {}]] as const) {
      const s = new ThreadItemStore('')
      ingestHistory(s, 'hermes', 't1', page(rows as any), parseStatus, opts as any)
      expect(state(s, 'glenn-invite')?.state).toBe('needs_you')
    }
  })
})

describe('the row attention (thread header, Ready list)', () => {
  const lapsed = { ...offer, state: 'done', lapsed_at: 1 }
  it('drops a needs_you on a lapsed offer, moves to the next open ask, and strips closed items from done/fyi', () => {
    expect(projectClosedAsks({ id: 't1', wizard_attention: { state: 'needs_you', ask: GLENN } }, [lapsed]).wizard_attention).toBeUndefined()
    const both = { id: 't1', wizard_attention: { state: 'needs_you', ask: GLENN, items: [offer, own] } }
    expect(projectClosedAsks(both, [lapsed]).wizard_attention).toMatchObject({ state: 'needs_you', ask: own.ask, items: [own] })
    const done = { id: 't1', wizard_attention: { state: 'done', ask: 'All set', items: [offer] } }
    expect(projectClosedAsks(done, [{ ...offer, state: 'done', owner_done_at: 1 }]).wizard_attention).toEqual({ state: 'done', ask: 'All set', items: [] })
    // An open ask, or an item a newer reply reopened, is untouched.
    expect(projectClosedAsks(both, [own, offer])).toBe(both)
  })
})

describe('the Service, switch on and off', () => {
  const run = async (on: boolean) => {
    const d = tmp()
    return scene('main', { threadItemsStatePath: join(d, 'items.json'), ownerDoneStatePath: join(d, 'done.json'), threadTracker: !on, offersLapse: on }) // on: the offers switch alone turns the ledger on
  }
  const row = async (s: any, id: string) => ((await (await s.request('/api/sessions')).json()).data || []).find((r: any) => r.id === id)

  for (const on of [true, false]) it(`an ignored offer ${on ? 'lapses' : 'stays Needs you'} / switch ${on ? 'on' : 'off'}`, async () => {
    const s: any = await run(on)
    try {
      expect(OFFERS_LAPSE_SWITCH).toBe('wizard/offers-lapse')
      expect((await s.request('/v1/runs', post({ session_id: 'wizard_offer_c', input: 'hello' }))).status).toBe(202)
      const sent = s.seen.filter((r: any) => r.method === 'POST' && r.path.endsWith('/v1/runs')).at(-1)
      expect(sent.body.instructions).toContain(ITEMS_INSTRUCTIONS)
      expect(sent.body.instructions.includes(OFFERS_INSTRUCTIONS)).toBe(on)

      expect((await s.request('/api/sessions', post({ id: 'wizard_offer_a', source: 'wizard-mobile', hidden: false }))).status).toBe(201)
      const t = Date.now() / 1000 - 300
      s.sessions.get('wizard_offer_a').messages.push(
        { id: 1, role: 'user', content: 'Write up the mentor call', timestamp: t },
        { id: 2, role: 'assistant', content: `Notes are in.\n${tag({ state: 'needs_you', ask: GLENN, items: [offer] })}`, timestamp: t + 10 },
        { id: 3, role: 'user', content: 'What did Anna say about pricing?', timestamp: t + 20 },
        // The agent answers and still restates the offer in its status line, without listing the item.
        { id: 4, role: 'assistant', content: `She said 40.\n${tag({ state: 'needs_you', ask: GLENN, items: [{ id: 'pricing', title: 'Anna on pricing', state: 'done' }] })}`, timestamp: t + 30 },
      )
      expect((await s.request('/api/sessions/wizard_offer_a/messages?view=wizard&limit=50')).status).toBe(200)
      const items = await (await s.raw('/wizard/v1/thread-items?thread=wizard_offer_a')).json()
      expect(items.items.find((i: any) => i.id === 'glenn-invite')?.state).toBe(on ? 'done' : 'needs_you')
      const a = await row(s, 'wizard_offer_a')
      if (on) expect(a?.wizard_attention).toBeUndefined()
      else expect(a?.wizard_attention).toMatchObject({ state: 'needs_you', ask: GLENN })
      const listed = ((await (await s.request('/api/sessions?view=list&window=archive-50')).json()).data || []).find((r: any) => r.id === 'wizard_offer_a')
      expect(listed?.attention?.state ?? null).toBe(on ? null : 'needs_you')
    } finally { await s.close() }
  }, 60_000)
})
