// wizard-ux issue 2326: a reply-button tap is never the owner saying "urgent". The shell sends taps as one owner message
// ("Tapped <label> · <group>" lines plus [WIZARD_TAPS_V1]); the group caption "Wisdom update bug priority" used to match
// the urgent tail rule, so the Sent row got urgent: true and the shell pinned the chat. Only words the owner typed or
// said can mark a message urgent. An owner's Unpin of an auto-pinned chat lives in ui-preferences `unpinnedChats`; a
// later urgent message in that chat takes it off that list, so it may pin again.
import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWizardServer, listen } from '../server/service.mjs'
import { tapFreeWords } from '../server/reply-buttons.mjs'
import { SentLog } from '../server/sent-log.mjs'

const dirs: string[] = [], servers: any[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise<void>(r => { try { s.closeAllConnections?.() } catch {} s.close(() => r()) })))
  dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true }))
})
const readBody = (req: IncomingMessage) => new Promise<any>(resolve => { let b = ''; req.on('data', c => { b += c }); req.on('end', () => { try { resolve(b ? JSON.parse(b) : null) } catch { resolve(null) } }) })

async function fakeHermes() {
  const rows = new Map<string, any>(), messages = new Map<string, any[]>()
  let runs = 0
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const body = await readBody(req)
    const json = (code: number, value: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
    if (url.pathname === '/health') return json(200, { status: 'ok' })
    if (url.pathname === '/v1/capabilities') return json(200, { features: {} })
    if (req.method === 'GET' && url.pathname === '/api/sessions') return json(200, { data: [...rows.values()] })
    const one = url.pathname.match(/^\/api\/sessions\/([^/]+)$/)
    if (req.method === 'GET' && one) { const row = rows.get(decodeURIComponent(one[1])); return row ? json(200, { session: row }) : json(404, { error: 'not found' }) }
    const msgs = url.pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/)
    if (req.method === 'GET' && msgs) return json(200, { object: 'list', data: messages.get(decodeURIComponent(msgs[1])) ?? [] })
    if (req.method === 'POST' && url.pathname === '/v1/runs') {
      runs += 1
      const id = body.session_id, input = typeof body.input === 'string' ? body.input : JSON.stringify(body.input), t = Date.now() / 1000
      if (!rows.has(id)) rows.set(id, { id, title: 'Update hold', source: 'api_server', archived: false, started_at: t })
      const list = messages.get(id) ?? []
      list.push({ id: list.length + 1, session_id: id, role: 'user', content: input, timestamp: t })
      list.push({ id: list.length + 1, session_id: id, role: 'assistant', content: 'Noted.', timestamp: t + 0.5 })
      messages.set(id, list)
      Object.assign(rows.get(id), { message_count: list.length, last_active: t + 0.5, preview: input })
      return json(202, { run_id: `run-${runs}`, status: 'started' })
    }
    const run = url.pathname.match(/^\/v1\/runs\/([^/]+)$/)
    if (req.method === 'GET' && run) return json(200, { run_id: run[1], status: 'completed', output: 'Noted.' })
    json(404, { error: 'nope' })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  servers.push(server)
  return { origin: `http://127.0.0.1:${(server.address() as any).port}` }
}

async function box() {
  const d = mkdtempSync(join(tmpdir(), 'tap-urgent-')); dirs.push(d)
  writeFileSync(join(d, 'settings.json'), '{}')
  const hermes = await fakeHermes()
  const s = createWizardServer({ wizardOsHome: d, settingsPath: join(d, 'settings.json'), requireAccess: false, hermesKey: ['fixture', 'key', '2326'].join('-'), agentBridge: false, followThrough: false, joinedDelegation: 'off',
    upstreamOrigin: hermes.origin, runQueueStatePath: join(d, 'q.db'), runQueuePollIntervalMs: 20, agentInboxStatePath: join(d, 'agent-inbox.json'), agentInbox: true })
  servers.push(s)
  return { d, base: `http://127.0.0.1:${((await listen(s)) as any).port}` }
}
const send = (base: string, thread: string, input: string, key: string) => fetch(`${base}/wizard/hermes/v1/runs`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify({ session_id: thread, input }) })
const sent = async (base: string) => (await (await fetch(`${base}/wizard/v1/sent`)).json()).rows as any[]
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 8000): Promise<T> {
  const end = Date.now() + ms
  let v = await read()
  while (!ok(v) && Date.now() < end) { await new Promise(r => setTimeout(r, 50)); v = await read() }
  return v
}
const tapMessage = (thread: string, label: string, group: string) =>
  `Tapped ${label} · ${group}\n[WIZARD_TAPS_V1]${JSON.stringify({ taps: [{ thread, message: 'm1', group, button: 'normal', label }] })}[/WIZARD_TAPS_V1]`

describe('wizard-ux issue 2326: reply-button taps never set urgency', { timeout: 30_000 }, () => {
  it('tapFreeWords keeps only what the owner typed beside his taps', () => {
    expect(tapFreeWords('Tapped Normal queue · Wisdom update bug priority', true)).toBe('')
    expect(tapFreeWords('Tapped Hotfix · Urgent ASAP fix\nalso check the logs', true)).toBe('also check the logs')
    // Without the taps marker the words are his own, even if they start with "Tapped".
    expect(tapFreeWords('Tapped the wrong button, this is urgent', false)).toBe('Tapped the wrong button, this is urgent')
  })

  it('a tap whose caption ends in "priority" writes urgent: false; typed "urgent: ..." still marks it urgent', async () => {
    const { base } = await box()
    const thread = 'wizard_1796051155796_b3df67a1e6b1'
    await send(base, thread, 'Should the Wisdom update bug go in the normal queue?', 'k-1')
    await until(() => sent(base), r => r.length === 1)
    for (const [i, [label, group]] of [['Normal queue', 'Wisdom update bug priority'], ['Hotfix', 'Urgent'], ['Yes', 'ASAP'], ['Go', 'High priority release']].entries()) {
      expect((await send(base, thread, tapMessage(thread, label, group), `tap-${i}`)).status).toBe(202)
      const rows = await until(() => sent(base), r => r[0]?.text === `Tapped ${label} · ${group}`)
      expect(rows[0]).toMatchObject({ source: 'reply', thread_id: thread, urgent: false })
      expect(rows[0].rules_matched.some((x: string) => x.startsWith('urgent:'))).toBe(false)
    }
    await send(base, thread, 'urgent: the build is broken again', 'typed-1')
    const typed = await until(() => sent(base), r => r[0]?.text === 'urgent: the build is broken again')
    expect(typed[0]).toMatchObject({ source: 'reply', urgent: true })
    expect(typed[0].rules_matched).toContain('urgent:urgent')
    await send(base, thread, 'please look at the release, high priority', 'typed-2')
    const tail = await until(() => sent(base), r => r[0]?.text === 'please look at the release, high priority')
    expect(tail[0]).toMatchObject({ urgent: true })
  })

  it('Unpin is kept in ui-preferences unpinnedChats; a later urgent message in that chat takes it off', async () => {
    const { base } = await box()
    const thread = 'wizard_1796051155796_aaaaaaaaaaaa', other = 'wizard_1796051155796_bbbbbbbbbbbb'
    const prefs = async () => (await (await fetch(`${base}/wizard/v1/ui-preferences`)).json())
    expect((await prefs()).unpinnedChats).toEqual([])
    const patch = (ops: unknown) => fetch(`${base}/wizard/v1/ui-preferences`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ops }) })
    expect((await patch([{ op: 'add', key: 'unpinnedChats', item: thread }, { op: 'add', key: 'unpinnedChats', item: other }])).status).toBe(200)
    expect((await prefs()).unpinnedChats).toEqual([thread, other])
    expect((await patch([{ op: 'add', key: 'unpinnedChats', item: 'bad id!' }])).status).toBe(400)
    // A tap and a plain reply leave the owner's Unpin alone.
    await send(base, thread, 'first', 'u-1')
    await send(base, thread, tapMessage(thread, 'Normal queue', 'Wisdom update bug priority'), 'u-2')
    await until(() => sent(base), r => r[0]?.text?.startsWith('Tapped'))
    expect((await prefs()).unpinnedChats).toEqual([thread, other])
    // His own urgent words pin it again: the chat leaves unpinnedChats, the other chat's Unpin stays.
    await send(base, thread, 'urgent: ship it today', 'u-3')
    await until(() => sent(base), r => r[0]?.text === 'urgent: ship it today')
    const after = await until(prefs, p => !p.unpinnedChats.includes(thread))
    expect(after.unpinnedChats).toEqual([other])
  })

  it('a tap row already written urgent by an older Service is read back not urgent', () => {
    const d = mkdtempSync(join(tmpdir(), 'tap-urgent-log-')); dirs.push(d)
    const path = join(d, 'sent-log.json')
    writeFileSync(path, JSON.stringify({ schema: 1, rows: [
      { id: 'sent_aaaaaaaaaaaaaaaaaaaaaaaa', at: 1, agent: 'hermes', source: 'reply', text: 'Tapped Normal queue · Wisdom update bug priority', thread_id: 'wizard_1', route: 'thread', decided_by: 'owner_words', rules_matched: ['urgent:priority'], urgent: true, tags: [] },
      { id: 'sent_bbbbbbbbbbbbbbbbbbbbbbbb', at: 2, agent: 'hermes', source: 'reply', text: 'urgent: the build', thread_id: 'wizard_1', route: 'thread', decided_by: 'owner_words', rules_matched: ['urgent:urgent'], urgent: true, tags: [] },
    ] }))
    const log = new SentLog(path)
    expect(log.get('sent_aaaaaaaaaaaaaaaaaaaaaaaa')).toMatchObject({ urgent: false, rules_matched: [] })
    expect(log.get('sent_bbbbbbbbbbbbbbbbbbbbbbbb')).toMatchObject({ urgent: true })
    expect(JSON.parse(readFileSync(path, 'utf8')).rows[0].urgent).toBe(false)
  })
})
