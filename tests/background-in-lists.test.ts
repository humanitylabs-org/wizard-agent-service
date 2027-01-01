// humanitylabs-org/wizard-ux#3383, switch wizard/background-in-lists: background chats stay in the chat lists, the ones
// Send to inbox hid before list again, and Send to inbox from Sent is kept on the box without touching the chat.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { scene, owner } from '../qa/agent-parity/fixture.mjs'
import { AgentInboxStore, START_FAILED } from '../server/agent-inbox.mjs'

const look = (root: string, on: boolean) => {
  mkdirSync(join(root, 'Pages', 'wizard-look'), { recursive: true })
  writeFileSync(join(root, 'Pages', 'wizard-look', 'look.json'), JSON.stringify({ version: 1, skin: null, tweaks: { 'wizard/background-in-lists': { on, at: Date.now() } } }))
}
const until = async (check: () => boolean | Promise<boolean>) => { for (let n = 0; n < 100; n++) { if (await check()) return true; await new Promise(r => setTimeout(r, 30)) } return false }

async function box(run: (b: any) => Promise<void>) {
  const s: any = await scene('main', ({ root }: any) => { look(root, false); return { agentInbox: true, fixtureHideHidden: true, fixtureSessionConflict: true, pagesRoot: join(root, 'Pages'), smartInboxTtlMs: 0, agentInboxStatePath: join(root, 'agent-inbox.json') } })
  try {
    const t = Math.floor(Date.now() / 1000) - 600
    for (const id of ['wizard_a', 'wizard_b', 'wizard_c']) s.sessions.set(id, { id, title: `Chat ${id}`, source: 'wizard-mobile', created_at: t, messages: [{ role: 'user', timestamp: t + 1, content: 'hello' }, { role: 'assistant', timestamp: t + 2, content: 'done' }] })
    const call = async (path: string, body?: object) => { const r = await fetch(`${s.origin()}${path}`, { method: body ? 'POST' : 'GET', headers: { ...owner, 'content-type': 'application/json', Connection: 'close' }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, body: await r.json() } }
    const inbox = () => call('/wizard/v1/agent-inbox')
    const list = async () => ((await call('/wizard/hermes/api/sessions?view=list&window=archive-50&limit=100&offset=0&include_children=false')).body.data || []).map((row: any) => row.id)
    await run({ s, call, inbox, list, turn: (on: boolean) => look(s.root, on) })
  } finally { await s.close() }
}

it('off: Send to inbox hides as before and the read says nothing new', () => box(async ({ s, call, inbox }) => {
  expect((await call('/wizard/v1/agent-inbox/send', { thread_id: 'wizard_a', title: 'A' })).body.hidden).toBe(true)
  const read = (await inbox()).body
  expect(read).not.toHaveProperty('placed')
  await new Promise(r => setTimeout(r, 100))
  expect(s.sessions.get('wizard_a').hidden).toBe(true)
}))

it('on: a chat hidden before lists again with its archive, messages and record kept, once', () => box(async ({ s, call, inbox, list, turn }) => {
  for (const id of ['wizard_a', 'wizard_b']) await call('/wizard/v1/agent-inbox/send', { thread_id: id, title: id })
  s.sessions.get('wizard_b').archived = true
  const before = (await inbox()).body.records.find((r: any) => r.thread_id === 'wizard_a')
  const messages = JSON.stringify(s.sessions.get('wizard_a').messages)
  expect(await list()).not.toContain('wizard_a')
  turn(true)
  await inbox()
  expect(await until(() => s.sessions.get('wizard_a').hidden === false && s.sessions.get('wizard_b').hidden === false)).toBe(true)
  expect(await until(async () => (await list()).filter((id: string) => id === 'wizard_a').length === 1)).toBe(true)
  expect(s.sessions.get('wizard_b').archived).toBe(true)
  expect(JSON.stringify(s.sessions.get('wizard_a').messages)).toBe(messages)
  const after = (await inbox()).body.records.find((r: any) => r.thread_id === 'wizard_a')
  expect({ ...after, listed_at: undefined }).toEqual({ ...before, listed_at: undefined })
  expect(after.listed_at).toBeGreaterThan(0)
}))

it('on: a new background task is an ordinary chat from the start', () => box(async ({ s, call, list, turn }) => {
  turn(true)
  const made = await call('/wizard/v1/agent-inbox', { source: 'x', thread_id: 'wizard_c', title: 'C', ask: 'c' })
  expect(made.status).toBe(201)
  const dump = await call('/wizard/v1/route', { text: 'note to self: water the plants', source: 'orb', accept_dump: true })
  const thread = dump.body?.cmd?.thread_id
  expect(thread, JSON.stringify(dump.body)).toBeTruthy()
  expect(await until(() => s.sessions.has(thread))).toBe(true)
  await new Promise(r => setTimeout(r, 150))
  expect(s.sessions.get(thread).hidden === true).toBe(false)
  expect(await list()).toContain('wizard_a')
}))

it('on: a task tried again shows the thread an earlier try hid', () => box(async ({ s, call, turn }) => {
  const words = { text: 'note to self: water the plants', source: 'orb', accept_dump: true }
  const first = (await call('/wizard/v1/route', words)).body.cmd
  expect(await until(() => s.sessions.get(first.thread_id)?.hidden === true)).toBe(true)
  await new Promise(r => setTimeout(r, 200))
  // its run could not start: the record waits on him, and the same words start it again
  const path = join(s.root, 'agent-inbox.json'), data = JSON.parse(readFileSync(path, 'utf8'))
  Object.assign(data.records[first.record_id], { state: 'new', kind: 'needs_you', last_update: START_FAILED })
  writeFileSync(path, JSON.stringify(data)); await s.restart()
  turn(true)
  expect((await call('/wizard/v1/route', words)).body.cmd.thread_id).toBe(first.thread_id)
  expect(await until(() => s.sessions.get(first.thread_id).hidden === false)).toBe(true)
}))

it('on: Send to inbox places the chat, starts nothing, hides nothing, and can be taken back', () => box(async ({ s, call, inbox, turn }) => {
  turn(true)
  const chat = JSON.stringify(s.sessions.get('wizard_a'))
  const put = await call('/wizard/v1/agent-inbox/place', { thread_id: 'wizard_a' })
  expect(put.status).toBe(200)
  expect(put.body.placed).toMatchObject({ agent: 'hermes', thread_id: 'wizard_a' })
  await call('/wizard/v1/agent-inbox/place', { thread_id: 'wizard_a' })
  const read = (await inbox()).body
  expect(read.placed.map((p: any) => p.thread_id)).toEqual(['wizard_a'])
  expect(read.records).toEqual([])
  expect(JSON.stringify(s.sessions.get('wizard_a'))).toBe(chat)
  // a shell from before the switch
  expect((await call('/wizard/v1/agent-inbox/send', { thread_id: 'wizard_b' })).body.hidden).toBe(false)
  expect(s.sessions.get('wizard_b').hidden === true).toBe(false)
  expect((await call('/wizard/v1/agent-inbox/place', { thread_id: 'wizard_a', on: false })).body.placed).toBe(null)
  expect((await inbox()).body.placed.map((p: any) => p.thread_id)).toEqual(['wizard_b'])
  expect((await call('/wizard/v1/agent-inbox/place', { thread_id: 'gone' })).status).toBe(404)
  expect((await call('/wizard/v1/agent-inbox/place', { thread_id: '../x' })).status).toBe(400)
}))

it('only chats he hid and tasks still running come back, never a finished worker', () => {
  const store = new AgentInboxStore('')
  const worker = (thread: string) => store.capture({ thread_id: thread, title: thread, ask: thread, source: 'orb:dump' }, { fields: { worker: true } }).record
  worker('running_1')
  store.noteRun('hermes', worker('done_1').thread_id, { id: 'r', status: 'completed', output: 'ok' })
  store.sendToInbox('hermes', 'his_1', { title: 'his' })
  store.sendToInbox('hermes', 'opened_1', { title: 'opened' })
  store.openFromInbox('hermes', 'opened_1')
  expect(store.hiddenToList('hermes').sort()).toEqual(['his_1', 'running_1'])
  store.markListed('hermes', 'his_1')
  expect(store.hiddenToList('hermes')).toEqual(['running_1'])
  // hidden again with the switch off, listed again with it on
  store.sendToInbox('hermes', 'his_1')
  expect(store.hiddenToList('hermes').sort()).toEqual(['his_1', 'running_1'])
})
