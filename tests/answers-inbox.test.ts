// Issue 962 (Answers in Inbox, owner switch wizard/answers-in-inbox, off by default): the final answer to a question the
// owner himself asked carries "answer": true on its done / fyi status line, so the Smart inbox puts it in Inbox once
// with the verdict as its ask. Progress notes and agent-started updates never carry it. Switch off: nothing changes.
// Synthetic threads only.
import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { STATUS_INSTRUCTIONS, STATUS_PROTOCOL_INSTRUCTIONS, ANSWER_RULE, withSmartInbox, withAnswers, normalizeStatus, parseStatus } from '../server/thread-status.mjs'
import { smartPlace } from '../server/catch-up.mjs'
import { createWizardServer, listen } from '../server/service.mjs'

const dirs: string[] = [], servers: any[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise<void>(r => { try { s.closeAllConnections?.() } catch {} s.close(() => r()) })))
  dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true }))
})
const readBody = (req: IncomingMessage) => new Promise<any>(resolve => { let b = ''; req.on('data', c => { b += c }); req.on('end', () => { try { resolve(b ? JSON.parse(b) : null) } catch { resolve(null) } }) })
const line = (value: object) => `[WIZARD_STATUS_V1]${JSON.stringify(value)}[/WIZARD_STATUS_V1]`
const VERDICT = 'Tinfoil would likely only need account ID checks. Read the answer'

// A Hermes that answers each run with `answer(input)`, and keeps the instructions each run got.
async function fakeHermes(answer: (input: string) => string) {
  const instructions: string[] = [], rows = new Map<string, any>(), messages = new Map<string, any[]>(), outputs = new Map<string, string>()
  let runs = 0
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const body = await readBody(req)
    const json = (code: number, value: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
    if (url.pathname === '/health') return json(200, { status: 'ok' })
    if (url.pathname === '/v1/capabilities') return json(200, { features: {} })
    if (req.method === 'GET' && url.pathname === '/api/sessions') return json(200, { data: [...rows.values()] })
    if (req.method === 'POST' && url.pathname === '/api/sessions') {
      if (rows.has(body.id)) return json(409, { error: 'exists' })
      rows.set(body.id, { id: body.id, title: body.title || '', source: body.source || 'api_server', archived: false, hidden: body.hidden === true, started_at: Date.now() / 1000 })
      return json(201, { session: rows.get(body.id) })
    }
    const one = url.pathname.match(/^\/api\/sessions\/([^/]+)$/)
    if (req.method === 'PATCH' && one) { const row = rows.get(decodeURIComponent(one[1])); if (!row) return json(404, {}); Object.assign(row, body); return json(200, { session: row }) }
    if (req.method === 'GET' && one) { const row = rows.get(decodeURIComponent(one[1])); return row ? json(200, { session: row }) : json(404, { error: 'not found' }) }
    const msgs = url.pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/)
    if (req.method === 'GET' && msgs) return json(200, { object: 'list', data: messages.get(decodeURIComponent(msgs[1])) ?? [] })
    if (req.method === 'POST' && url.pathname === '/v1/runs') {
      runs += 1
      instructions.push(String(body.instructions || ''))
      const id = body.session_id, input = typeof body.input === 'string' ? body.input : JSON.stringify(body.input)
      const t = Date.now() / 1000, out = answer(input)
      if (!rows.has(id)) rows.set(id, { id, title: 'Open-weight bill', source: 'api_server', archived: false, hidden: false, started_at: t })
      const list = messages.get(id) ?? []
      list.push({ id: list.length + 1, session_id: id, role: 'user', content: input, timestamp: t })
      list.push({ id: list.length + 1, session_id: id, role: 'assistant', content: out, timestamp: t + 0.5 })
      messages.set(id, list)
      Object.assign(rows.get(id), { message_count: list.length, last_active: t + 0.5, preview: input })
      outputs.set(`run-${runs}`, out)
      return json(202, { run_id: `run-${runs}`, status: 'started' })
    }
    const run = url.pathname.match(/^\/v1\/runs\/([^/]+)$/)
    if (req.method === 'GET' && run) return json(200, { run_id: run[1], status: 'completed', output: outputs.get(run[1]) })
    json(404, { error: 'nope' })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  servers.push(server)
  return { origin: `http://127.0.0.1:${(server.address() as any).port}`, instructions, rows }
}

// The owner's switches in his Look file (Settings > Try new features).
const look = (d: string, tweaks: Record<string, boolean>) => {
  const p = join(d, 'files', 'Pages', 'wizard-look'); mkdirSync(p, { recursive: true })
  writeFileSync(join(p, 'look.json'), JSON.stringify({ version: 1, skin: null, tweaks: Object.fromEntries(Object.entries(tweaks).map(([id, on]) => [id, { on, at: Date.now() }])) }))
}
async function box(answers: boolean) {
  const d = mkdtempSync(join(tmpdir(), 'answers-inbox-')); dirs.push(d)
  look(d, { 'wizard/smart-inbox': true, 'wizard/answers-in-inbox': answers })
  writeFileSync(join(d, 'settings.json'), '{}')
  const hermes = await fakeHermes(input => /\[Wizard schedule\]/.test(input)
    ? `Nightly digest.\n${line({ state: 'fyi', ask: 'Nightly digest: nothing new.', answer: true })}`
    : `The bill exempts hosted inference.\n${line({ state: 'fyi', ask: VERDICT, answer: true })}`)
  const s = createWizardServer({ wizardOsHome: d, settingsPath: join(d, 'settings.json'), requireAccess: false, hermesKey: ['fixture', 'key', '962'].join('-'), agentBridge: false, followThrough: false, joinedDelegation: 'off',
    upstreamOrigin: hermes.origin, pagesRoot: join(d, 'files', 'Pages'), pagesGitDir: join(d, 'pages.git'), pagesWatch: false, smartInboxTtlMs: 0, runQueueStatePath: join(d, 'q.db'), runQueuePollIntervalMs: 20, agentInboxStatePath: join(d, 'agent-inbox.json'), agentInbox: true })
  servers.push(s)
  return { base: `http://127.0.0.1:${((await listen(s)) as any).port}`, hermes }
}
const send = (base: string, thread: string, input: string, key: string) => fetch(`${base}/wizard/hermes/v1/runs`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify({ session_id: thread, input }) })
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 8000): Promise<T> {
  const end = Date.now() + ms
  let v = await read()
  while (!ok(v) && Date.now() < end) { await new Promise(r => setTimeout(r, 50)); v = await read() }
  return v
}
const sent = async (base: string) => (await (await fetch(`${base}/wizard/v1/sent`)).json()).rows as any[]
const listRow = async (base: string, id: string) => {
  const j = await (await fetch(`${base}/wizard/hermes/api/sessions?limit=50`)).json()
  return (j.data || j.sessions || []).find((x: any) => x.id === id)
}
const inbox = async (base: string) => (await (await fetch(`${base}/wizard/v1/agent-inbox`)).json()).records as any[]
const settle = () => new Promise(r => setTimeout(r, 400))
// His words to the orb, which the box runs in the background (a hidden worker thread and an agent-inbox record).
const say = (base: string, text: string) => fetch(`${base}/wizard/v1/route`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, accept_dump: true }) })
async function backgroundAnswer(answers: boolean) {
  const { base, hermes } = await box(answers)
  const routed = await (await say(base, 'Note to self: research whether the open weight bill affects Tinfoil')).json()
  expect(routed.cmd).toMatchObject({ route: 'dump' })
  const thread = routed.cmd.thread_id
  await until(() => inbox(base), r => r.some(x => x.thread_id === thread && x.state !== 'running'))
  await settle()
  return { base, hermes, thread }
}

describe('issue 962: answers to the owner\'s own questions reach Inbox (switch wizard/answers-in-inbox)', { timeout: 60_000 }, () => {
  it('the contract tells agents about "answer" only while the switch is on, in both reply styles', () => {
    for (const text of [STATUS_INSTRUCTIONS, STATUS_PROTOCOL_INSTRUCTIONS]) {
      expect(withSmartInbox(text, false)).toBe(text)
      expect(withSmartInbox(text, true)).not.toContain(ANSWER_RULE)
      expect(withSmartInbox(text, false, true)).toContain(ANSWER_RULE)
      expect(withSmartInbox(text, true, true)).toContain(ANSWER_RULE)
      expect(withAnswers(withAnswers(text, true), true).split(ANSWER_RULE)).toHaveLength(2)
    }
    expect(ANSWER_RULE).toContain('Read the answer')
    expect(ANSWER_RULE).toContain('Never add answer to progress notes')
  })

  it('the status keeps answer only on done and fyi (never on a blocker or a check)', () => {
    expect(normalizeStatus({ state: 'fyi', ask: VERDICT, answer: true })).toMatchObject({ state: 'fyi', answer: true })
    expect(normalizeStatus({ state: 'done', ask: VERDICT, answer: true })).toMatchObject({ answer: true })
    expect(normalizeStatus({ state: 'needs_you', ask: 'Pick A or B', answer: true })).not.toHaveProperty('answer')
    expect(normalizeStatus({ state: 'check', ask: 'Say if it looks right', answer: true })).not.toHaveProperty('answer')
    expect(normalizeStatus({ state: 'fyi', ask: 'Still running', answer: 'yes' })).not.toHaveProperty('answer')
    expect(parseStatus(`Hi\n${line({ state: 'fyi', ask: VERDICT, answer: true })}`)).toMatchObject({ answer: true })
  })

  it('catch me up mirrors the shell: a marked answer is Inbox even from a background capture; a progress note is not', () => {
    const last = { state: 'done', route: 'dump', text: 'research whether the open weight model bill affects tinfoil', rules: [] }
    const turns = { answered: true, reply: 'The bill exempts hosted inference.', status: { state: 'fyi', ask: VERDICT, answer: true }, at: 2 }
    expect(smartPlace({ last, turns })).toBe('sent') // today: the guess from his words keeps it out
    expect(smartPlace({ last, turns, answers: true })).toBe('inbox')
    expect(smartPlace({ last, turns: { ...turns, status: { state: 'fyi', ask: 'Still researching, about 4 minutes left.' } }, answers: true })).toBe('sent')
    expect(smartPlace({ last, turns: { ...turns, reply: '[SILENT]' }, answers: true })).toBe('sent')
  })

  it('switch on: the run gets the rule, the list row carries answer, and the answer is never filed quiet', async () => {
    const { base, hermes } = await box(true)
    await send(base, 'wizard_q_1', 'Research whether the open weight model bill affects Tinfoil', 'q-1')
    await until(() => sent(base), r => r.some(x => x.thread_id === 'wizard_q_1' && x.state === 'done'))
    await settle()
    expect(hermes.instructions.at(-1)).toContain(ANSWER_RULE)
    const row = await until(() => listRow(base, 'wizard_q_1'), r => r?.wizard_attention?.answer === true)
    expect(row.wizard_attention).toMatchObject({ state: 'fyi', ask: VERDICT, answer: true })
    expect(row.wizard_quiet_reply).not.toBe(true)
    // An agent-started run marked as an answer is not filed in the agent inbox as well (Inbox has it once).
    await send(base, 'wizard_q_2', '[Wizard schedule] nightly digest', 'q-2')
    await settle(); await settle()
    expect((await inbox(base)).filter(r => r.thread_id === 'wizard_q_2')).toHaveLength(0)
  })

  it('switch on: a background answer to his own question (said to the orb) lists in Chats with the mark; off, its worker stays hidden', async () => {
    const on = await backgroundAnswer(true)
    expect(on.hermes.instructions.at(-1)).toContain(ANSWER_RULE)
    const row = await until(() => listRow(on.base, on.thread), r => r?.wizard_attention?.answer === true)
    expect(row).toBeTruthy()
    expect(row.wizard_attention).toMatchObject({ state: 'fyi', ask: VERDICT, answer: true })
    expect(on.hermes.rows.get(on.thread).hidden).toBe(false)
    // The record is kept as before (catch me up still has it).
    expect((await inbox(on.base)).filter(r => r.thread_id === on.thread)).toHaveLength(1)
    const off = await backgroundAnswer(false)
    expect(off.hermes.rows.get(off.thread).hidden).toBe(true)
    expect(await listRow(off.base, off.thread)).toBeUndefined()
  })

  it('switch off: the contract is unchanged and the same reply is filed as before', async () => {
    const { base, hermes } = await box(false)
    await send(base, 'wizard_q_1', 'Research whether the open weight model bill affects Tinfoil', 'q-1')
    await until(() => sent(base), r => r.some(x => x.thread_id === 'wizard_q_1' && x.state === 'done'))
    await settle()
    expect(hermes.instructions.at(-1)).not.toContain(ANSWER_RULE)
    expect((await until(() => listRow(base, 'wizard_q_1'), r => r?.wizard_quiet_reply === true))?.wizard_quiet_reply).toBe(true)
    await send(base, 'wizard_q_2', '[Wizard schedule] nightly digest', 'q-2')
    expect((await until(() => inbox(base), r => r.some(x => x.thread_id === 'wizard_q_2'))).filter(r => r.thread_id === 'wizard_q_2')).toHaveLength(1)
  })
})
