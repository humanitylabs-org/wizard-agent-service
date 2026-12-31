// Issue 1062: Clear all clears everything the catch-up counted (the "N more" overflow included), "clear except X" keeps
// what he named, nothing is archived before his answer, and a main agent without the wizard_catch_up tool can do it too.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentInboxStore } from '../server/agent-inbox.mjs'
import { createCatchUp, isClearAll } from '../server/catch-up.mjs'
import { parseStatusCatchUp } from '../server/thread-status.mjs'

let root: string
let clock: number
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'wizard-clear-all-case-')); clock = Date.parse('2026-12-31T10:00:00Z') })
afterEach(() => rmSync(root, { recursive: true, force: true }))

const statusLine = (value: any) => `[WIZARD_STATUS_V1]${JSON.stringify(value)}[/WIZARD_STATUS_V1]`
type Chat = { id: string, at: number, title: string, state?: string, archived?: boolean, working?: boolean, sent?: boolean, listed?: boolean }

function box({ chats = 0, sent = 0, records = 0, appTools = true, options = {} as any } = {}) {
  const inbox = new AgentInboxStore(join(root, 'agent-inbox.json'), { now: () => clock })
  const all = new Map<string, Chat>()
  const now = clock / 1000
  for (let n = 0; n < chats; n++) all.set(`wizard_c${n}`, { id: `wizard_c${n}`, at: now - 600 - n, title: `Synthetic chat ${n}` })
  for (let n = 0; n < sent; n++) all.set(`wizard_s${n}`, { id: `wizard_s${n}`, at: now - 9 * 86400 - n, title: `Synthetic sent ${n}`, sent: true })
  const ids = Array.from({ length: records }, (_, n) => {
    const { record } = inbox.capture({ thread_id: `wizard_bg_${n}`, title: `Synthetic update ${n}`, ask: `Synthetic ask ${n}`, kind: 'result' })
    inbox.patch(record.id, { action: 'snooze' })
    return record.id as string
  })
  const catchUp = createCatchUp({
    statePath: join(root, 'catch-up.json'), now: () => clock, inbox, appTools, log: () => {},
    readChats: async () => [...all.values()].filter(c => c.listed !== false).map(c => ({ id: c.id, title: c.title, last_active: c.at, archived: Boolean(c.archived) })),
    readTurns: async (id: string) => { const c = all.get(id)!; return { data: [{ role: 'user', content: 'Synthetic ask', timestamp: c.at - 5 }, { role: 'assistant', content: `Synthetic answer\n${statusLine({ state: c.state ?? 'done', ask: 'x' })}`, timestamp: c.at }] } },
    archiveChat: async (id: string) => { all.get(id)!.archived = true },
    sentOn: () => true,
    readSent: async () => [...all.values()].filter(c => c.sent).map(c => ({ id: c.id, title: c.title, at: c.at * 1000, listed: c.listed !== false, archived: c.listed !== false && Boolean(c.archived), hidden: false, snoozed: false, working: Boolean(c.working) })),
    readSession: async (id: string) => { const c = all.get(id); return c ? { id, title: c.title, archived: Boolean(c.archived), last_active: c.at } : null },
    ...options,
  })
  const clear = async (args: any) => { const r: any = await catchUp.tools.call('wizard_catch_up', { action: 'clear', ...args }); return { error: r.isError === true, text: r.content[0].text as string } }
  const openRecords = () => ids.filter(id => inbox.get(id)!.state !== 'archived')
  const openChats = () => [...all.values()].filter(c => !c.archived).map(c => c.id)
  const start = async () => { const out = await catchUp.compose({ threadId: 'wizard_cu' }); clock += 1000; return out }
  const answer = (text: string) => { clock += 1000; return catchUp.ownerTurn('wizard_cu', text) }
  return { inbox, all, ids, catchUp, clear, openRecords, openChats, start, answer }
}

describe('clear {all: true}', () => {
  it('30 finished records, all but one kept id: exactly one stays open, and it is not offered again until it changes', async () => {
    const b = box({ records: 30 })
    const { note } = await b.start()
    expect(note).toContain('20 more: show as "20 more" in Clear all')
    expect(b.openRecords().length).toBe(30)
    expect((await b.clear({ all: true })).error).toBe(true)
    expect(b.openRecords().length).toBe(30)
    b.answer('clear except the synthetic one')
    const out = await b.clear({ all: true, keep: [b.ids[3]] })
    expect(out.text).toContain('Cleared 29: 29 agent inbox records. Kept: ')
    expect(b.openRecords()).toEqual([b.ids[3]])
    const next = await b.catchUp.compose({ threadId: 'wizard_cu2' })
    expect(next.nothing_new).toBe(true)
    expect(next.note).not.toContain(b.ids[3])
    clock += 1000
    b.inbox.update(b.ids[3], { ask: 'Changed' })
    expect((await b.catchUp.compose({ threadId: 'wizard_cu3' })).records).toEqual([b.ids[3]])
  })

  it('clears chats past the 15 listed, records past the 10 and every Sent chat, and leaves what waits on him', async () => {
    const b = box({ chats: 40, sent: 25, records: 30 })
    b.all.get('wizard_c39')!.state = 'needs_you'
    const { note } = await b.start()
    expect(note).toContain('24 more finished chats')
    expect(note).toContain('1 more chat waiting on the owner not listed')
    b.answer('Tapped Clear all · Clear all')
    expect((await b.clear({ all: true, keep: ['wizard_c30', 'wizard_s24'] })).text).toContain('Cleared 92: 38 chats, 30 agent inbox records, 24 chats in Sent.')
    expect(b.openChats().sort()).toEqual(['wizard_c30', 'wizard_c39', 'wizard_s24'])
    expect(b.openRecords()).toEqual([])
    // A later "clear all" in the same catch-up still leaves what he kept.
    await b.clear({ all: true })
    expect(b.openChats().sort()).toEqual(['wizard_c30', 'wizard_c39', 'wizard_s24'])
  })

  it('checks each Sent chat it could only count, and clears the finished ones', async () => {
    const b = box({ sent: 230 })
    b.all.get('wizard_s229')!.state = 'needs_you'
    const { note } = await b.start()
    expect(note).toContain('30 older Sent chats were not checked this time')
    b.answer('clear')
    expect((await b.clear({ all: true })).text).toContain('Cleared 229: 229 chats in Sent.')
    expect(b.openChats()).toEqual(['wizard_s229'])
  })

  it('leaves a chat or record that changed since, and says so', async () => {
    const b = box({ chats: 3, sent: 2, records: 2 })
    await b.start()
    b.all.get('wizard_c1')!.at = clock / 1000 + 60
    b.all.get('wizard_s1')!.working = true
    b.inbox.update(b.ids[1], { ask: 'New result' })
    b.answer('clear')
    const { text } = await b.clear({ all: true })
    expect(b.openChats()).toEqual(['wizard_c1', 'wizard_s1'])
    expect(b.openRecords()).toEqual([b.ids[1]])
    for (const id of ['wizard_c1', 'wizard_s1', b.ids[1]]) expect(text).toContain(`(${id})`)
  })

  it('clears nothing when a keep is not an id from the catch-up', async () => {
    const b = box({ chats: 3, records: 3 })
    await b.start()
    b.answer('clear except philosopher')
    const later = b.inbox.capture({ thread_id: 'wizard_bg_later', title: 'Filed after the catch-up', ask: 'Later', kind: 'result' }).record.id
    for (const keep of [['philosopher'], [later], 'wizard_c1', [b.ids[0], 7]]) {
      const out = await b.clear({ all: true, keep })
      expect(out.error).toBe(true)
      expect(out.text).toMatch(/nothing was cleared/iu)
    }
    expect(b.openRecords().length + b.openChats().length).toBe(6)
  })

  it('a Sent chat past the listing: a hand-archived one is remembered, a cleared one is left out of the Sent log', async () => {
    const b = box({ sent: 202 })
    for (const id of ['wizard_s200', 'wizard_s201']) b.all.get(id)!.listed = false
    await b.start()
    b.all.get('wizard_s201')!.archived = true
    b.answer('clear')
    await b.clear({ all: true })
    expect(b.openChats()).toEqual([])
    expect(Object.keys(b.catchUp.cleared()).sort()).toEqual(['wizard_s200', 'wizard_s201'])
  })

  it('leaves a chat snoozed or set to work since, also with no Sent log; one snoozed before the catch-up is cleared', async () => {
    const now: Record<string, any> = { wizard_c0: { snoozedAt: clock - 60_000 } }
    const b = box({ chats: 4, options: { sentOn: () => false, chatNow: (id: string) => now[id] ?? {} } })
    await b.start()
    now.wizard_c1 = { snoozedAt: clock }
    now.wizard_c2 = { working: true }
    b.answer('clear')
    await b.clear({ all: true })
    expect(b.openChats()).toEqual(['wizard_c1', 'wizard_c2'])
  })

  it('answers in time and goes on in the background; a keep said meanwhile still counts', async () => {
    const waits: (() => void)[] = []
    let b: any = null
    b = box({ chats: 12, options: { clearWaitMs: 5, archiveChat: async (id: string) => { await new Promise<void>(done => waits.push(done)); b.all.get(id).archived = true } } })
    await b.start()
    b.answer('clear')
    const out = await b.clear({ all: true })
    expect(out.text).toContain('goes on clearing the other 12 by itself')
    const second = b.clear({ all: true, keep: ['wizard_c11'] })
    for (let n = 0; n < 200 && b.openChats().length > 1; n++) { waits.splice(0).forEach(done => done()); await new Promise(r => setTimeout(r, 2)) }
    await second
    expect(b.openChats()).toEqual(['wizard_c11'])
  })

  it('unanswered items stay counted at the next catch-up and are cleared from there', async () => {
    const b = box({ chats: 20, records: 30 })
    await b.start()
    clock += 60_000
    const next = await b.catchUp.compose({ threadId: 'wizard_cu' })
    expect(next.note).toContain('10 from earlier catch-ups still open')
    b.answer('clear')
    await b.clear({ all: true })
    expect([b.openRecords(), b.openChats()]).toEqual([[], []])
  })

  it('a catch-up from before the update is not guessed at', async () => {
    const b = box({ records: 3 })
    await b.start()
    b.answer('clear')
    const path = join(root, 'catch-up.json'), state = JSON.parse(readFileSync(path, 'utf8'))
    delete state.last.open
    writeFileSync(path, JSON.stringify(state))
    const old = box()
    expect((await old.clear({ all: true })).error).toBe(true)
    expect(old.catchUp.answerNote('wizard_cu')).toBe('')
  })
})

describe('the turn that answers', () => {
  it('gets every open item with its id, only after his answer and only in that thread, until nothing is left', async () => {
    const b = box({ chats: 20, records: 15 })
    b.all.get('wizard_c19')!.state = 'needs_you'
    await b.start()
    expect(b.catchUp.answerNote('wizard_cu')).toBe('')
    b.answer('clear except synthetic update 2')
    expect(b.catchUp.answerNote('wizard_other')).toBe('')
    const note = b.catchUp.answerNote('wizard_cu')
    expect(note).toContain('Clear all covers (34)')
    for (const id of [...b.ids, ...b.openChats()]) expect(note).toContain(`id ${id} |`.replace(/(inbox_\w+) \|/u, '$1'))
    expect(note.indexOf('id wizard_c19')).toBeGreaterThan(note.indexOf('Waiting on him'))
    await b.clear({ all: true, chats: ['wizard_c19'] })
    expect(b.catchUp.answerNote('wizard_cu')).toBe('')
  })
})

describe('a main agent without the tool', () => {
  it('knows his plain Clear all from anything that needs reading', () => {
    for (const text of ['Tapped Clear all · Clear all', 'clear', 'Clear all.', 'yes, clear all', 'clear it all please', 'clear all of them', 'Clear everything!']) expect(isClearAll(text), text).toBe(true)
    for (const text of ['Clear except course monetization, also don\u2019t clear philosopher chats', 'clear all but the first', 'Tapped Keep some · Clear all', 'don\u2019t clear', 'clear 1 and 2', 'is it clear?', 'yes', '']) expect(isClearAll(text), text).toBe(false)
  })

  it('the Service does a plain Clear all itself, only after his answer', async () => {
    const b = box({ chats: 20, records: 30, appTools: false })
    await b.start()
    expect(b.catchUp.serviceClear('wizard_cu', 'clear')).toBe(null)
    b.answer('clear')
    expect(b.catchUp.serviceClear('wizard_other', 'clear')).toBe(null)
    expect(b.catchUp.serviceClear('wizard_cu', 'clear except 2')).toBe(null)
    expect(await b.catchUp.serviceClear('wizard_cu', 'clear')).toContain('has done it for you. Cleared 50: 20 chats, 30 agent inbox records.')
    expect([b.openRecords(), b.openChats()]).toEqual([[], []])
  })

  it('carries out the reply\u2019s hidden catch_up field once, never for a reply from before his answer', async () => {
    const b = box({ chats: 5, records: 30, appTools: false })
    const reply = (value: any) => `Clearing.\n${statusLine({ state: 'done', ask: 'Cleared', catch_up: value })}`
    await b.start()
    expect(await b.catchUp.applyReply('wizard_cu', 'run_0', reply({ clear: 'all' }))).toMatchObject([{ isError: true }])
    b.answer('clear except synthetic update 4')
    expect(await b.catchUp.applyReply('wizard_cu', 'run_0', reply({ clear: 'all' }))).toBe(null)
    expect(await b.catchUp.applyReply('wizard_other', 'run_1', reply({ clear: 'all' }))).toBe(null)
    expect(b.openRecords().length).toBe(30)
    await b.catchUp.applyReply('wizard_cu', 'run_2', reply({ clear: 'all', keep: ['update 4'] }))
    expect(b.openRecords().length).toBe(30)
    expect(b.catchUp.answerNote('wizard_cu')).toContain('was not carried out: Nothing was cleared')
    await b.catchUp.applyReply('wizard_cu', 'run_3', reply({ clear: 'all', keep: [b.ids[4], 'wizard_c2'] }))
    expect(b.openRecords()).toEqual([b.ids[4]])
    expect(b.openChats()).toEqual(['wizard_c2'])
  })

  it('with the tool, neither path acts', async () => {
    const b = box({ records: 2 })
    await b.start()
    b.answer('clear')
    expect(b.catchUp.serviceClear('wizard_cu', 'clear')).toBe(null)
    expect(await b.catchUp.applyReply('wizard_cu', 'run_1', statusLine({ state: 'done', catch_up: { clear: 'all' } }))).toBe(null)
    expect(b.openRecords().length).toBe(2)
  })

  it('reads only the last, finished status line', () => {
    expect(parseStatusCatchUp(`${statusLine({ catch_up: { clear: 'all' } })} then ${statusLine({ state: 'done' })}`)).toBe(null)
    expect(parseStatusCatchUp(`${statusLine({ catch_up: { clear: 'all' } })} [WIZARD_STATUS_V1]{"st`)).toBe(null)
    expect(parseStatusCatchUp(statusLine({ catch_up: { clear: 'all' } }))).toEqual({ clear: 'all' })
  })
})
