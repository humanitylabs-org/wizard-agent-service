// Mark done tells the agent (wizard-ux issue 2166, shell switch wizard/mark-done-archives). The owner's done event is
// stored per agent and thread, takes its ask off the row's Needs you on every device (the next open item takes its
// place), reaches the agent in that thread's next run notes exactly once, sets the tracker item done, and Undo takes
// it all back. Main and routed agents alike; nothing happens until the shell posts an event.
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OwnerDoneStore, sameAsk, openItems, NOTE_HEAD } from '../server/owner-done.mjs'
import { ThreadItemStore } from '../server/thread-items.mjs'
import { scene, post, kinds } from '../qa/agent-parity/fixture.mjs'

const dirs: string[] = []
afterEach(() => { dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })) })
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'owner-done-')); dirs.push(d); return d }
const clock = (start = Date.parse('2026-11-30T10:00:00Z')) => { const c = { at: start, now: () => c.at }; return c }
const LAMP = 'Pick a colour for the desk lamp', SOFA = 'Choose the sofa fabric'
const two = { state: 'needs_you', ask: LAMP, items: [{ id: 'lamp-colour', title: 'Desk lamp colour', ask: LAMP, state: 'needs_you' }, { id: 'sofa-fabric', title: 'Sofa fabric', ask: SOFA, state: 'needs_you' }] }

describe('the owner done store', () => {
  it('keeps one event per Mark done, tells the next run once, and Undo takes it back', () => {
    const d = tmp(), path = join(d, 'owner-done.json'), c = clock()
    const store = new OwnerDoneStore(path, { now: c.now })
    expect(store.record('hermes', 't1', { ask: '' })).toBeNull()
    expect(store.record('Bad Agent', 't1', { ask: LAMP })).toBeNull()
    const ev = store.record('hermes', 't1', { id: 'done-abc123', ask: LAMP, item: 'lamp-colour', message: '12' })
    expect(ev).toMatchObject({ id: 'done-abc123', ask: LAMP, item: 'lamp-colour', message: '12', at: c.at })
    expect(store.record('hermes', 't1', { id: 'done-abc123', ask: 'other' })).toBe(ev) // a retry is the same event
    const note = store.noteContext('hermes', 't1')
    expect(note).toContain(NOTE_HEAD)
    expect(note).toContain(`The owner marked “${LAMP}” done (item lamp-colour).`)
    expect(store.noteContext('hermes', 't2')).toBe('')
    expect(store.noteContext('philosopher', 't1')).toBe('') // per agent
    // Only a dispatched run that carried the exact line delivers it.
    expect(store.acknowledge('hermes', 't1', { instructions: 'something else' })).toBe(0)
    expect(store.acknowledge('hermes', 't1', { instructions: note })).toBe(1)
    expect(new OwnerDoneStore(path).noteContext('hermes', 't1')).toBe('') // survives a restart
    // An approval's turn is the owner's own message: never repeated in the notes.
    store.record('hermes', 't3', { ask: 'Phone update is ready. Reply ship to send it', approval: true })
    expect(store.noteContext('hermes', 't3')).toBe('')
    const undo = store.record('hermes', 't4', { id: 'done-undo01', ask: SOFA })
    expect(store.undo('hermes', 't4', undo!.id)).toMatchObject({ id: 'done-undo01' })
    expect(store.undo('hermes', 't4', undo!.id)).toBeNull()
    expect(store.noteContext('hermes', 't4')).toBe('')
    // A queued run's instructions at dispatch: a Mark done after admission is added, an undone one dropped.
    const fresh = new OwnerDoneStore('', { now: c.now })
    const admitted = ['Title note', fresh.noteContext('hermes', 'q1')].filter(Boolean).join('\n')
    expect(fresh.refreshInstructions('hermes', 'q1', admitted)).toBe(admitted)
    const late = fresh.record('hermes', 'q1', { id: 'done-late01', ask: SOFA })
    const withLate = fresh.refreshInstructions('hermes', 'q1', admitted)
    expect(withLate).toContain('Title note'); expect(withLate).toContain(`The owner marked “${SOFA}” done.`)
    fresh.undo('hermes', 'q1', late!.id)
    expect(fresh.refreshInstructions('hermes', 'q1', withLate)).toBe('Title note')
  })

  it('takes the done ask off the row, shows the next open item, and a newer reply wins', () => {
    const c = clock(), store = new OwnerDoneStore('', { now: c.now })
    const replyAt = new Date(c.at - 60_000).toISOString()
    const one = { id: 't1', last_assistant_at: replyAt, wizard_attention: { state: 'needs_you', ask: LAMP } }
    const both = { id: 't2', last_assistant_at: replyAt, wizard_attention: two }
    expect(store.project('hermes', one)).toBe(one) // no event: untouched
    store.record('hermes', 't1', { ask: LAMP })
    expect(store.project('hermes', one).wizard_attention).toBeUndefined()
    expect(store.project('host', one)).toBe(one) // another agent's thread with the same id keeps its own
    store.record('hermes', 't2', { ask: LAMP, item: 'lamp-colour' })
    const left = store.project('hermes', both).wizard_attention
    expect(left).toMatchObject({ state: 'needs_you', ask: SOFA })
    expect(left.items.map((i: any) => i.id)).toEqual(['sofa-fabric'])
    // A reply after the Mark done that asks again is on purpose: it shows.
    const newer = { ...one, last_assistant_at: new Date(c.at + 60_000).toISOString() }
    expect(store.project('hermes', newer)).toBe(newer)
    // A routed row with no reply field: the reader's own newest message time decides.
    const bare = { id: 't1', wizard_attention: { state: 'needs_you', ask: LAMP } }
    expect(store.project('hermes', bare, (c.at + 60_000) / 1000)).toBe(bare)
    expect(store.project('hermes', bare, (c.at - 60_000) / 1000).wizard_attention).toBeUndefined()
    // A list clip (…) of the ask is the same ask, and so is the 140-character Ready clip of a long one.
    const long = 'x'.repeat(130) + ' and then the rest of a very long ask that goes on'
    expect(sameAsk(long.slice(0, 140), long)).toBe(true)
    expect(sameAsk('Pick a colour for the…', LAMP)).toBe(true)
    expect(sameAsk('Pick a colour', LAMP)).toBe(false)
    // The shell reads the open items: ids, titles and asks only.
    expect(openItems(two)).toEqual([{ id: 'lamp-colour', title: 'Desk lamp colour', ask: LAMP }, { id: 'sofa-fabric', title: 'Sofa fabric', ask: SOFA }])
  })

  it('sets the tracker item done; an older status line does not reopen it, a newer one does; Undo restores it', () => {
    const c = clock(), items = new ThreadItemStore('', { now: c.now })
    const at = (c.at - 60_000) / 1000
    items.ingest('hermes', 't1', { items: two.items, at, messageId: '12' })
    expect(items.ownerDone('hermes', 't1', 'lamp-colour')).toBe('needs_you')
    expect(items.list('hermes', 't1').find(i => i.id === 'lamp-colour')).toMatchObject({ state: 'done', seen: true })
    // The same reply read again, and a reply from before the Mark done, keep it done.
    items.ingest('hermes', 't1', { items: two.items, at, messageId: '12' })
    items.ingest('hermes', 't1', { items: [{ ...two.items[0], title: 'Lamp colour (again)' }], at: at + 10 })
    expect(items.list('hermes', 't1').find(i => i.id === 'lamp-colour')?.state).toBe('done')
    expect(items.undoOwnerDone('hermes', 't1', 'lamp-colour', 'needs_you')).toBe(true)
    expect(items.list('hermes', 't1').find(i => i.id === 'lamp-colour')?.state).toBe('needs_you')
    items.ownerDone('hermes', 't1', 'lamp-colour')
    c.at += 120_000
    items.ingest('hermes', 't1', { items: [two.items[0]], at: c.at / 1000 })
    expect(items.list('hermes', 't1').find(i => i.id === 'lamp-colour')?.state).toBe('needs_you')
  })
})

const runs = (s: any) => s.seen.filter((r: any) => r.method === 'POST' && r.path.endsWith('/v1/runs'))
const tag = (o: object) => `[WIZARD_STATUS_V1]${JSON.stringify(o)}[/WIZARD_STATUS_V1]`

describe('POST /wizard/v1/thread-done, per agent kind', () => {
  for (const kind of kinds) it(`main and routed alike / ${kind}`, async () => {
    const d = tmp()
    const s: any = await scene(kind, { ownerDoneStatePath: join(d, 'owner-done.json'), threadItemsStatePath: join(d, 'items.json') })
    try {
      const agent = kind === 'main' ? '' : s.id
      const done = (body: object) => s.raw('/wizard/v1/thread-done', post({ ...(agent ? { agent } : {}), ...body }))
      const seed = async (id: string, status: object) => {
        expect((await s.request('/api/sessions', post({ id, source: 'wizard-mobile', hidden: false }))).status).toBe(201)
        const t = Date.now() / 1000 - 120
        s.sessions.get(id).messages.push({ id: 1, role: 'user', content: 'Sort out the room', timestamp: t }, { id: 2, role: 'assistant', content: `Here is where we are.\n${tag(status)}`, timestamp: t + 10 })
      }
      const row = async (id: string) => ((await (await s.request('/api/sessions')).json()).data || []).find((r: any) => r.id === id)
      await seed('wizard_done_one', { state: 'needs_you', ask: LAMP })
      await seed('wizard_done_two', two)
      expect((await row('wizard_done_one'))?.wizard_attention?.ask).toBe(LAMP)
      const before = runs(s).length
      // One open ask: the event takes it off the row. No run starts.
      const res = await done({ thread: 'wizard_done_one', id: 'done-one-01', ask: LAMP, message: '2' })
      expect(res.status).toBe(200)
      expect((await res.json()).event).toMatchObject({ id: 'done-one-01', ask: LAMP })
      expect((await row('wizard_done_one'))?.wizard_attention).toBeUndefined()
      // Two open asks: the other one stays on the row.
      expect((await done({ thread: 'wizard_done_two', id: 'done-two-01', ask: LAMP, item: 'lamp-colour' })).status).toBe(200)
      expect((await row('wizard_done_two'))?.wizard_attention).toMatchObject({ state: 'needs_you', ask: SOFA })
      // The shell's own list read (view=list) carries the same Needs you and its open items.
      const listed = ((await (await s.request('/api/sessions?view=list&window=archive-50')).json()).data || [])
      const slim = (id: string) => listed.find((r: any) => r.id === id)
      expect(slim('wizard_done_one')?.attention ?? null).toBeNull()
      expect(slim('wizard_done_two')?.attention).toMatchObject({ state: 'needs_you', ask: SOFA, items: [{ id: 'sofa-fabric', title: 'Sofa fabric', ask: SOFA }] })
      // Undo brings that Needs you back on every device; marking it again takes it off again.
      expect((await (await done({ thread: 'wizard_done_two', undo: 'done-two-01' })).json()).undone).toBe(true)
      expect((await row('wizard_done_two'))?.wizard_attention).toMatchObject({ state: 'needs_you', ask: LAMP })
      expect((await done({ thread: 'wizard_done_two', id: 'done-two-02', ask: LAMP, item: 'lamp-colour' })).status).toBe(200)
      expect((await row('wizard_done_two'))?.wizard_attention).toMatchObject({ state: 'needs_you', ask: SOFA })
      expect(runs(s).length).toBe(before)
      // The thread's next run carries the line once; the one after it does not.
      expect((await s.request('/v1/runs', post({ session_id: 'wizard_done_one', input: 'Next thing' }))).status).toBe(202)
      const first = String(runs(s).at(-1).body.instructions || '')
      expect(first).toContain(`The owner marked “${LAMP}” done.`)
      expect(first).toContain('[Wizard owner done]')
      await new Promise(r => setTimeout(r, 300))
      expect((await s.request('/v1/runs', post({ session_id: 'wizard_done_two', input: 'And this' }))).status).toBe(202)
      expect(String(runs(s).at(-1).body.instructions || '')).toContain('(item lamp-colour)')
      // Delivered: the next run of that thread (a fresh one, so no queue is in the way) carries nothing more.
      const tally = runs(s).length
      expect((await s.request('/v1/runs', post({ session_id: 'wizard_done_one', input: 'Once more' }))).status).toBeLessThan(500)
      for (let i = 0; i < 20 && runs(s).length === tally; i++) await new Promise(r => setTimeout(r, 100))
      if (runs(s).length > tally) expect(String(runs(s).at(-1).body.instructions || '')).not.toContain('[Wizard owner done]')
      // Undo brings the Needs you back and nothing more is told.
      expect((await (await done({ thread: 'wizard_done_two', undo: 'nope' })).json()).undone).toBe(false)
      expect((await (await done({ thread: 'wizard_done_one', undo: 'done-one-01' })).json()).undone).toBe(true)
      // Bad input is refused, and a cross-site write too.
      expect((await done({ thread: '../x', ask: LAMP })).status).toBe(400)
      expect((await s.raw('/wizard/v1/thread-done', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status).toBe(415)
      const cross = post({ thread: 'wizard_done_one', ask: LAMP })
      expect((await s.raw('/wizard/v1/thread-done', { ...cross, headers: { ...cross.headers, 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403)
    } finally { await s.close() }
  }, 60_000)
})

describe('two devices on one box (stale device, simultaneous Mark done and Undo)', () => {
  for (const kind of ['main', 'container']) it(`each event is its own item: no device erases another's / ${kind}`, async () => {
    const d = tmp()
    const s: any = await scene(kind, { ownerDoneStatePath: join(d, 'owner-done.json') })
    try {
      const agent = kind === 'main' ? '' : s.id
      const phone = (body: object) => s.raw('/wizard/v1/thread-done', post({ ...(agent ? { agent } : {}), ...body }))
      const desk = (body: object) => s.raw('/wizard/v1/thread-done', post({ ...(agent ? { agent } : {}), ...body }))
      expect((await s.request('/api/sessions', post({ id: 'wizard_two_dev', source: 'wizard-mobile', hidden: false }))).status).toBe(201)
      const t = Date.now() / 1000 - 120
      s.sessions.get('wizard_two_dev').messages.push({ id: 1, role: 'user', content: 'Sort out the room', timestamp: t }, { id: 2, role: 'assistant', content: `Here.\n${tag(two)}`, timestamp: t + 10 })
      const row = async () => ((await (await s.request('/api/sessions')).json()).data || []).find((r: any) => r.id === 'wizard_two_dev')
      // Simultaneous: the phone marks the lamp, the desktop the sofa, at the same moment. Both stand.
      const [a, b] = await Promise.all([phone({ thread: 'wizard_two_dev', id: 'done-phone-1', ask: LAMP, item: 'lamp-colour' }), desk({ thread: 'wizard_two_dev', id: 'done-desk-1', ask: SOFA, item: 'sofa-fabric' })])
      expect([a.status, b.status]).toEqual([200, 200])
      expect((await row())?.wizard_attention).toBeUndefined()
      // The same tap retried (a flaky network) is one event, not two.
      expect((await (await phone({ thread: 'wizard_two_dev', id: 'done-phone-1', ask: LAMP, item: 'lamp-colour' })).json()).event.id).toBe('done-phone-1')
      // A stale device undoes only its own event: the desktop's Mark done of the sofa stays.
      expect((await (await phone({ thread: 'wizard_two_dev', undo: 'done-phone-1' })).json()).undone).toBe(true)
      expect((await row())?.wizard_attention).toMatchObject({ state: 'needs_you', ask: LAMP })
      expect((await row())?.wizard_attention?.items?.map((i: any) => i.id)).toEqual(['lamp-colour'])
      // An Undo of an event that is already gone changes nothing.
      expect((await (await desk({ thread: 'wizard_two_dev', undo: 'done-phone-1' })).json()).undone).toBe(false)
      expect((await row())?.wizard_attention).toMatchObject({ ask: LAMP })
    } finally { await s.close() }
  }, 60_000)
})
