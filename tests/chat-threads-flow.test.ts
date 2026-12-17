// Chat threads (issue 1000), end to end on a box-shaped Service with a Hermes that answers: a chat turn whose reply
// even carries a needs_you status line puts nothing in Sent, the agent inbox, Ready or Inbox; a normal thread beside
// it is filed exactly as before.
import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWizardServer, listen } from '../server/service.mjs'
import { CHAT_FIELD, CHAT_NOTE } from '../server/chat-threads.mjs'

const dirs: string[] = [], servers: any[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise<void>(r => { try { s.closeAllConnections?.() } catch {} s.close(() => r()) })))
  dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true }))
})
const readBody = (req: IncomingMessage) => new Promise<any>(resolve => { let b = ''; req.on('data', c => { b += c }); req.on('end', () => { try { resolve(b ? JSON.parse(b) : null) } catch { resolve(null) } }) })
const needsYou = '[WIZARD_STATUS_V1]{"state":"needs_you","ask":"Decide whether to book the flight"}[/WIZARD_STATUS_V1]'

async function fakeHermes() {
  const rows = new Map<string, any>(), messages = new Map<string, any[]>(), outputs = new Map<string, string>(), bodies: any[] = []
  const control = { bodies, reply: '' }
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
      bodies.push(body)
      const id = body.session_id, t = Date.now() / 1000
      // Even a chat reply that (out of habit) writes a needs_you status line must not reach Inbox or Ready.
      const out = control.reply || `Lima is the capital of Peru.\n${needsYou}`
      if (!rows.has(id)) rows.set(id, { id, title: 'Peru', source: 'api_server', archived: false, started_at: t })
      const list = messages.get(id) ?? []
      list.push({ id: list.length + 1, session_id: id, role: 'user', content: body.input, timestamp: t })
      list.push({ id: list.length + 1, session_id: id, role: 'assistant', content: out, timestamp: t + 0.5 })
      messages.set(id, list)
      Object.assign(rows.get(id), { message_count: list.length, last_active: t + 0.5, preview: body.input })
      const runId = `run-${bodies.length}`
      outputs.set(runId, out)
      return json(202, { run_id: runId, status: 'started' })
    }
    const run = url.pathname.match(/^\/v1\/runs\/([^/]+)$/)
    if (req.method === 'GET' && run) return json(200, { run_id: run[1], status: 'completed', output: outputs.get(run[1]) })
    json(404, { error: 'nope' })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  servers.push(server)
  return Object.assign(control, { origin: `http://127.0.0.1:${(server.address() as any).port}` })
}

async function box(extra: any = {}) {
  const d = mkdtempSync(join(tmpdir(), 'chat-threads-flow-')); dirs.push(d)
  writeFileSync(join(d, 'settings.json'), '{}')
  const hermes = await fakeHermes()
  const s = createWizardServer({ wizardOsHome: d, settingsPath: join(d, 'settings.json'), requireAccess: false, hermesKey: ['fixture', 'key', '1000'].join('-'), agentBridge: false, followThrough: false, joinedDelegation: 'off',
    upstreamOrigin: hermes.origin, runQueueStatePath: join(d, 'q.db'), runQueuePollIntervalMs: 20, agentInboxStatePath: join(d, 'agent-inbox.json'), agentInbox: true,
    threadItemsStatePath: join(d, 'thread-items.json'), ...extra })
  servers.push(s)
  return { d, base: `http://127.0.0.1:${((await listen(s)) as any).port}`, hermes }
}
const send = (base: string, thread: string, key: string, extra: any = {}) => fetch(`${base}/wizard/hermes/v1/runs`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify({ session_id: thread, input: "what's the capital of Peru?", ...extra }) })
const sent = async (base: string) => (await (await fetch(`${base}/wizard/v1/sent`)).json()).rows as any[]
const list = async (base: string) => { const j = await (await fetch(`${base}/wizard/hermes/api/sessions?limit=50`)).json(); return Object.fromEntries((j.data || j.sessions || []).map((x: any) => [x.id, x])) }
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 8000): Promise<T> {
  const end = Date.now() + ms
  let v = await read()
  while (!ok(v) && Date.now() < end) { await new Promise(r => setTimeout(r, 50)); v = await read() }
  return v
}

describe('issue 1000: a chat thread files nothing', { timeout: 30_000 }, () => {
  it('switch on: the chat reply is in no Sent row, agent inbox record, Ready or Inbox; a normal thread is filed as before', async () => {
    const { d, base, hermes } = await box({ chatTab: true })
    expect((await send(base, 'wizard_plain_1', 'plain-1')).status).toBe(202)
    expect((await send(base, 'wizard_chat_1', 'chat-1', { [CHAT_FIELD]: true })).status).toBe(202)
    const rows = await until(() => list(base), r => r.wizard_plain_1?.wizard_attention?.state === 'needs_you' && !!r.wizard_chat_1?.latest_message)
    expect(rows.wizard_plain_1.wizard_attention.state).toBe('needs_you')
    expect(rows.wizard_chat_1[CHAT_FIELD]).toBe(true)
    expect(rows.wizard_chat_1.wizard_attention).toBeUndefined()
    // The shell's own slim list read too.
    const slim = await (await fetch(`${base}/wizard/hermes/api/sessions?view=list&window=archive-50&limit=100&offset=0&include_children=false`)).json()
    const slimChat = (slim.data || slim.sessions || []).find((x: any) => x.id === 'wizard_chat_1')
    expect(slimChat).toMatchObject({ chat: true })
    expect(slimChat.attention ?? null).toBeNull()
    const slimPlain = (slim.data || slim.sessions || []).find((x: any) => x.id === 'wizard_plain_1')
    expect(slimPlain.chat).toBeUndefined()
    expect(slimPlain.attention?.state ?? slimPlain.attention).toBeTruthy()
    const sentRows = await until(() => sent(base), r => r.some(x => x.thread_id === 'wizard_plain_1' && x.state))
    expect(sentRows.some(x => x.thread_id === 'wizard_plain_1')).toBe(true)
    expect(sentRows.some(x => x.thread_id === 'wizard_chat_1')).toBe(false)
    const inbox = existsSync(join(d, 'agent-inbox.json')) ? readFileSync(join(d, 'agent-inbox.json'), 'utf8') : ''
    expect(inbox).not.toContain('wizard_chat_1')
    // What the agent got: the chat note for the chat, the thread contract for the other.
    const chatBody = hermes.bodies.find(b => b.session_id === 'wizard_chat_1')
    const plainBody = hermes.bodies.find(b => b.session_id === 'wizard_plain_1')
    expect(chatBody.instructions).toContain(CHAT_NOTE)
    expect(chatBody.instructions).not.toContain('WIZARD_STATUS_V1')
    expect(chatBody[CHAT_FIELD]).toBeUndefined()
    expect(plainBody.instructions).toContain('WIZARD_STATUS_V1')
  })

  it('"Catch me up" in a chat builds no catch-up (nothing marked shown); a chat history read files no tracker items', async () => {
    let composed = 0
    const { d, base, hermes } = await box({ chatTab: true, threadTracker: true, catchUpNow: () => { composed++; return Date.now() } })
    const before = composed
    expect((await send(base, 'wizard_chat_cu', 'chat-cu', { input: 'Catch me up', [CHAT_FIELD]: true })).status).toBe(202)
    await until(async () => hermes.bodies.length, n => n >= 1)
    expect(hermes.bodies[0].instructions).toContain(CHAT_NOTE)
    expect(composed).toBe(before)
    // The same words in a normal thread still build one (so the check above can see it).
    expect((await send(base, 'wizard_plain_cu', 'plain-cu', { input: 'Catch me up' })).status).toBe(202)
    await until(async () => hermes.bodies.length, n => n >= 2)
    expect(composed).toBeGreaterThan(before)
    // A history read of a chat whose reply carries tracker items files nothing; the same read of a normal thread does.
    hermes.reply = `Pick one.\n[WIZARD_STATUS_V1]{"state":"needs_you","ask":"Pick one","items":[{"id":"pick","title":"Pick one","state":"needs_you"}]}[/WIZARD_STATUS_V1]`
    expect((await send(base, 'wizard_chat_cu', 'chat-cu-2', { input: 'which one?' })).status).toBe(202)
    expect((await send(base, 'wizard_plain_cu', 'plain-cu-2', { input: 'which one?' })).status).toBe(202)
    await until(async () => hermes.bodies.length, n => n >= 4)
    for (const id of ['wizard_chat_cu', 'wizard_plain_cu']) await fetch(`${base}/wizard/hermes/api/sessions/${id}/messages?order=latest&limit=50&view=wizard`)
    const filed = await until(async () => existsSync(join(d, 'thread-items.json')) ? readFileSync(join(d, 'thread-items.json'), 'utf8') : '', t => t.includes('wizard_plain_cu'))
    expect(filed).toContain('wizard_plain_cu')
    expect(filed).not.toContain('wizard_chat_cu')
  })

  it('a catch-up in a normal thread never lists a chat thread (neither finished nor waiting)', async () => {
    const { base, hermes } = await box({ chatTab: true })
    expect((await send(base, 'wizard_chat_cu2', 'chat-cu2', { [CHAT_FIELD]: true })).status).toBe(202)
    expect((await send(base, 'wizard_plain_other', 'plain-other')).status).toBe(202)
    await until(() => list(base), r => r.wizard_plain_other?.wizard_attention?.state === 'needs_you' && !!r.wizard_chat_cu2?.latest_message)
    expect((await send(base, 'wizard_plain_cu2', 'plain-cu2', { input: 'Catch me up' })).status).toBe(202)
    await until(async () => hermes.bodies.length, n => n >= 3)
    const note = hermes.bodies.find(b => b.session_id === 'wizard_plain_cu2').instructions
    expect(note).toContain('wizard_plain_other')
    expect(note).not.toContain('wizard_chat_cu2')
  })

  it('switch off: the mark is ignored and the thread is filed like any other', async () => {
    const { base } = await box({ chatTab: false })
    expect((await send(base, 'wizard_chat_off', 'chat-off', { [CHAT_FIELD]: true })).status).toBe(202)
    const rows = await until(() => list(base), r => r.wizard_chat_off?.wizard_attention?.state === 'needs_you')
    expect(rows.wizard_chat_off.wizard_attention.state).toBe('needs_you')
    expect(rows.wizard_chat_off[CHAT_FIELD]).toBeUndefined()
    const sentRows = await until(() => sent(base), r => r.some(x => x.thread_id === 'wizard_chat_off'))
    expect(sentRows.some(x => x.thread_id === 'wizard_chat_off')).toBe(true)
  })
})
