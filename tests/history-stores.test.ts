import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { HISTORY_TOOLS, createHistoryStores } from '../server/history-stores.mjs'

// Issue 1103: who can read an imported history, and what a search finds. tests/separate-history.node.mjs runs it with the
// real import engine and gateway.
const A = 'aaaaaaaaaaaa', B = 'bbbbbbbbbbbb'
let root: string, files: string, on: boolean, main: string, agents: any[], changes: number
const registry = () => ({ read: (id: string) => agents.find((a) => a.id === id), list: () => agents, defaultAgentId: () => main })
const make = () => createHistoryStores({ root: join(root, 'stores'), on: () => on, agents: registry, mainId: 'hermes', filesRoot: files, changed: () => { changes += 1 } })
let h: any
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'history-')); files = join(root, 'files'); mkdirSync(join(files, 'Inbox'), { recursive: true })
  on = true; main = 'private'; changes = 0
  agents = [{ id: 'hermes', label: 'Wizard', privacy: 'standard' }, { id: 'private', label: 'Private', privacy: 'private', created_at: 10 }, { id: 'scout', label: 'Scout', privacy: 'standard', created_at: 20 },
    { id: 'repair', label: 'Repair', privacy: 'standard', access: 'machine-access', created_at: 30 }, { id: 'rescue', label: 'Rescue', privacy: 'standard', role: 'recovery', created_at: 40 }]
  h = make()
})
afterEach(() => { h.close(); rmSync(root, { recursive: true, force: true }) })
const item = (kind: string, key: string, text: string, title = key, date = '2026-01-02') => ({ kind, key, title, date, text })
async function bring(id: string, items: any[], agent = 'private', parts = [...new Set(items.map((i) => i.kind))]) {
  await h.engine.begin({ import_id: id, agent, parts, source: 'Hermes' })
  h.engine.add({ import_id: id, items })
  return h.engine.finish({ import_id: id })
}
const said = (result: any) => JSON.parse(result.content[0].text)
const search = (query: string, agent = 'private', more = {}) => said(h.tools.call(HISTORY_TOOLS[0], { query, ...more }, agent))
const open = (id: string, agent = 'private') => said(h.tools.call(HISTORY_TOOLS[1], { id }, agent))

it('finds the telling words, titles first, and reads a long chat part by part', async () => {
  await bring(A, [item('chat', 'c1', 'We talked about the boat and the harbour.', 'Boat plans'), item('chat', 'c1', 'The second half: the berth is number nine.', 'Boat plans'),
    item('chat', 'c2', 'A long walk. The boat was mentioned once.', 'Walks'), item('fact', 'f1', 'The bicycle is green'), item('memory', 'm1', 'เจ้าของชอบชาอู่หลงมาก')])
  expect(search('what do you know about my boats?').results.map((r: any) => r.title)).toEqual(['Boat plans', 'Walks'])
  expect(search('boat unicorn', 'private').results[0]).toMatchObject({ title: 'Boat plans', date: '2026-01-02', from: 'Hermes' })
  expect(search('bicycle', 'private', { kind: 'chat' }).results).toEqual([])
  expect(search('ชาอู่หลง').results).toHaveLength(1)
  expect(search('" OR * NEAR(').results).toEqual([])
  expect(search('').results.map((r: any) => r.kind)).toEqual(['chat', 'chat'])
  const first = open(search('harbour').results[0].id)
  expect(first).toMatchObject({ part: '1 of 2', text: 'We talked about the boat and the harbour.' })
  expect(open(first.next)).toMatchObject({ part: '2 of 2', text: 'The second half: the berth is number nine.' })
  expect(open(first.next).next).toBeUndefined()
  expect(h.tools.call(HISTORY_TOOLS[1], { id: '../../etc' }, 'private').isError).toBe(true)
})

it('opens only for its own agent and the ones the owner let in, and closes again', async () => {
  await bring(A, [item('fact', 'f', 'Berth Quillon')]); await bring(B, [item('fact', 'f', 'Tea Tarrow')])
  const may = (agent: string) => ['quillon', 'tarrow'].filter((w) => !h.tools.call(HISTORY_TOOLS[0], { query: w }, agent).isError && search(w, agent).results.length)
  expect([may('private'), may('scout'), may('hermes')]).toEqual([['quillon', 'tarrow'], [], []])
  const before = changes
  expect(h.grant(A, { agent: 'scout', read: true }).histories.find((x: any) => x.id === A).readers).toEqual([{ id: 'scout', label: 'Scout', private: false }])
  expect(changes).toBe(before + 1)
  const id = search('quillon', 'scout').results[0].id
  expect([may('scout'), h.runNote('scout') !== '', h.runNote('hermes')]).toEqual([['quillon'], true, ''])
  agents.find((a) => a.id === 'scout').created_at = 21 // removed, and another agent made under its id
  expect([may('scout'), h.state().histories.find((x: any) => x.id === A).readers]).toEqual([[], []])
  agents.find((a) => a.id === 'scout').created_at = 20
  h.grant(A, { agent: 'scout', read: false })
  expect([h.tools.list('scout'), h.tools.call(HISTORY_TOOLS[1], { id }, 'scout').isError]).toEqual([[], true])
  for (const [agent, code] of [['repair', 'access_level_closed'], ['rescue', 'access_level_closed'], ['nobody', 'agent_not_found'], ['private', 'own_history']]) expect(() => h.grant(A, { agent, read: true })).toThrowError(expect.objectContaining({ code }))
  on = false
  expect([h.tools.list('private'), h.runNote('private'), h.state()]).toEqual([[], '', { on: false, histories: [], agents: [] }])
  expect(() => h.grant(A, { agent: 'scout', read: true })).toThrowError()
})

it('keeps a history whole: a part brought in again replaces only itself, a stopped import changes nothing', async () => {
  await bring(A, [item('chat', 'c', 'Old chat words'), item('fact', 'f', 'Old fact words')])
  h.grant(A, { agent: 'scout', read: true })
  await bring(A, [item('fact', 'f', 'Fresh fact words')])
  expect(search('words').results.map((r: any) => r.excerpt).sort()).toEqual(['Fresh fact words', 'Old chat words'])
  expect(search('fresh', 'scout').results).toHaveLength(1) // the owner's choice stays
  await h.engine.begin({ import_id: A, agent: 'private', parts: ['chat', 'fact'] }) // the facts fail this time, half way
  h.engine.add({ import_id: A, items: [item('chat', 'c', 'Newer chat words'), item('fact', 'g', 'Half a fact words')] })
  h.engine.finish({ import_id: A, failed: ['fact'] })
  expect(search('words').results.map((r: any) => r.excerpt).sort()).toEqual(['Fresh fact words', 'Newer chat words'])
  expect(open(search('fresh').results[0].id).text).toBe('Fresh fact words')
  await h.engine.begin({ import_id: A, agent: 'private', parts: ['chat'] })
  h = make() // the Service stopped here
  expect(search('newer').results).toHaveLength(1)
  expect(() => h.engine.add({ import_id: A, items: [item('chat', 'x', 'y')] })).toThrowError()
  await expect(h.engine.begin({ import_id: A, agent: 'hermes', parts: [] })).rejects.toMatchObject({ code: 'other_agent' })
  expect(statSync(join(root, 'stores', A, 'history.db')).mode & 0o777).toBe(0o400)
  expect(await h.engine.remove({ import_id: A })).toMatchObject({ removed: { chat: 1, fact: 1 } })
  expect(existsSync(join(root, 'stores', A))).toBe(false)
})

it('takes a private agent\'s backup out of Files, and only that file; Undo puts it back beside a newer one', async () => {
  await bring(A, [item('fact', 'f', 'x')]); await bring(B, [item('fact', 'f', 'x')], 'hermes')
  writeFileSync(join(files, 'Inbox', 'old.zip'), 'backup'); writeFileSync(join(root, 'secret.zip'), 'secret')
  const take = (id: string, path: string, size = 6) => h.engine['take-export']({ import_id: id, path, size })
  expect(await take(B, 'Inbox/old.zip')).toMatchObject({ moved: false, why: 'not_private' })
  for (const path of ['../secret.zip', 'Inbox/../../secret.zip', 'Notes/a.md', 'Inbox/..']) expect(await take(A, path)).toMatchObject({ moved: false })
  expect(await take(A, 'Inbox/old.zip', 7)).toMatchObject({ moved: false })
  expect(await take(A, 'Inbox/old.zip')).toEqual({ ok: true, moved: true })
  expect(existsSync(join(files, 'Inbox', 'old.zip'))).toBe(false)
  writeFileSync(join(files, 'Inbox', 'old.zip'), 'newer')
  expect((await h.engine.remove({ import_id: A })).restored).toEqual(['Inbox/old (2).zip'])
  expect(readFileSync(join(files, 'Inbox', 'old (2).zip'), 'utf8')).toBe('backup')
  expect(readFileSync(join(files, 'Inbox', 'old.zip'), 'utf8')).toBe('newer')
})
