// Chat threads (issue 1000, the Service half of wizard-ux issue 3113; switch wizard/chat-tab, off by default). A run the
// shell's Chat view marks `wizard_chat: true` gets the short chat note and none of the thread contract; its thread is
// remembered, so later turns stay chat; its rows carry no attention. Non-chat threads and the switch off: unchanged.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWizardServer, listen } from '../server/service.mjs'
import { AGENT_RUN_INSTRUCTIONS, agentChatInstructions, agentRunInstructions } from '../server/agents-http.mjs'
import { CHAT_FIELD, CHAT_NOTE, chatRunInstructions, createChatThreads, takeChatMark } from '../server/chat-threads.mjs'
import { REPLY_BUTTONS_INSTRUCTIONS } from '../server/reply-buttons.mjs'
import { QUICK_LINKS_INSTRUCTIONS } from '../server/quick-links.mjs'
import { STATUS_PROTOCOL_INSTRUCTIONS, SUMMARY_REPLY_INSTRUCTIONS } from '../server/thread-status.mjs'

const root = mkdtempSync(join(tmpdir(), 'wizard-chat-threads-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('the store', () => {
  it('marks and remembers a chat thread only while the switch is on', () => {
    let on = true
    const path = join(root, 'store', 'chat-threads.json')
    const store = createChatThreads({ path, on: () => on })
    expect(store.has('wizard_chat_a')).toBe(false)
    expect(store.mark('wizard_chat_a')).toBe(true)
    expect(store.has('wizard_chat_a')).toBe(true)
    expect(JSON.parse(readFileSync(path, 'utf8')).threads.wizard_chat_a).toBeTypeOf('number')
    // A restart reads it back.
    expect(createChatThreads({ path, on: () => true }).has('wizard_chat_a')).toBe(true)
    on = false
    expect(store.has('wizard_chat_a')).toBe(false)
    expect(store.mark('wizard_chat_b')).toBe(false)
    on = true
    expect(store.has('wizard_chat_b')).toBe(false)
    expect(store.mark('../nope')).toBe(false)
  })
  it('a chat row loses its attention and says it is a chat; other rows are the same object', () => {
    const store = createChatThreads({ on: () => true })
    store.mark('wizard_chat_row')
    const chat = { id: 'wizard_chat_row', title: 'x', wizard_attention: { state: 'needs_you', ask: 'Decide' } }
    expect(store.projectRow(chat)).toEqual({ id: 'wizard_chat_row', title: 'x', [CHAT_FIELD]: true })
    const other = { id: 'wizard_other', wizard_attention: { state: 'done', ask: 'Done' } }
    expect(store.projectRow(other)).toBe(other)
  })
  it('takes the mark off a run body', () => {
    expect(takeChatMark({ session_id: 's', [CHAT_FIELD]: true })).toEqual({ value: { session_id: 's' }, marked: true })
    const plain = { session_id: 's' }
    expect(takeChatMark(plain)).toEqual({ value: plain, marked: false })
    expect(chatRunInstructions('Base.', ['', 'Apps.'])).toBe(`Base.\n\n${CHAT_NOTE}\n\nApps.`)
  })
})

describe('routed agents (profiles, containers, private)', () => {
  it('a chat turn keeps who the agent is and drops the status line and finish report, in either contract', () => {
    for (const base of [agentRunInstructions(), AGENT_RUN_INSTRUCTIONS]) {
      const out = agentChatInstructions(base, ['You can open a new Wizard chat thread (wizard_start_thread).', ''])
      expect(out).toContain('This is a separate agent with its own history')
      expect(out).toContain(CHAT_NOTE)
      expect(out.endsWith('(wizard_start_thread).')).toBe(true)
      for (const gone of ['WIZARD_STATUS_V1', SUMMARY_REPLY_INSTRUCTIONS]) expect(out).not.toContain(gone)
    }
  })
})

describe('through the Service to the agent', () => {
  const runs: Array<Record<string, any>> = []
  let upstream: ReturnType<typeof createServer>
  const services: Array<ReturnType<typeof createWizardServer>> = []
  const status = '[WIZARD_STATUS_V1]{"state":"needs_you","ask":"Decide whether to ship it"}[/WIZARD_STATUS_V1]'
  beforeAll(async () => {
    upstream = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      response.setHeader('Content-Type', 'application/json')
      const url = new URL(request.url ?? '/', 'http://x')
      if (url.pathname === '/v1/capabilities') { response.end(JSON.stringify({ features: { run_submission: true, run_status: true } })); return }
      if (request.method === 'POST' && url.pathname === '/v1/runs') {
        runs.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        response.end(JSON.stringify({ run_id: `run_${runs.length}`, status: 'started' })); return
      }
      if (/^\/v1\/runs\/run_\d+$/.test(url.pathname)) { response.end(JSON.stringify({ status: 'running' })); return }
      if (request.method === 'GET' && url.pathname === '/api/sessions') {
        const row = (id: string) => ({ id, title: id, source: 'wizard', message_count: 2, started_at: 1, last_active: 2,
          latest_message: { role: 'assistant', content: `Lima.\n${status}`, timestamp: 2 } })
        response.end(JSON.stringify({ data: [row('wizard_chat_list'), row('wizard_plain_list')] })); return
      }
      const messages = url.pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/)
      if (request.method === 'GET' && messages) {
        response.end(JSON.stringify({ data: [
          { id: 2, role: 'assistant', content: `Lima.\n${status}`, timestamp: 2 },
          { id: 1, role: 'user', content: "what's the capital of Peru?", timestamp: 1 },
        ] })); return
      }
      response.statusCode = 404; response.end('{}')
    })
    await listen(upstream)
  })
  afterAll(async () => {
    await Promise.all([upstream, ...services].map((s) => new Promise<void>((r) => s.close(() => r()))))
  })
  const start = async (extra: Record<string, unknown> = {}) => {
    const svc = createWizardServer({
      joinedDelegation: 'prefer', requireAccess: false, followThrough: false, hermesKey: 'fixture', sttConfigured: false,
      upstreamOrigin: `http://127.0.0.1:${(upstream.address() as any).port}`, sttOrigin: 'http://127.0.0.1:9', ...extra,
    })
    services.push(svc)
    return `http://127.0.0.1:${(await listen(svc)).port}`
  }
  const send = (base: string, key: string, session: string, extra: Record<string, unknown> = {}) => fetch(`${base}/wizard/hermes/v1/runs`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ session_id: session, input: "what's the capital of Peru?", ...extra }),
  })
  const waitRun = async (before: number) => { for (let i = 0; i < 80 && runs.length === before; i++) await new Promise((x) => setTimeout(x, 50)); return runs.at(-1)! }
  const runOf = async (base: string, key: string, session: string, extra: Record<string, unknown> = {}) => {
    const before = runs.length
    expect([200, 202]).toContain((await send(base, key, session, extra)).status)
    return waitRun(before)
  }
  const expectChat = (run: Record<string, any>) => {
    expect(run[CHAT_FIELD]).toBeUndefined()
    expect(run.instructions).toContain(CHAT_NOTE)
    expect(run.instructions).toContain('You are serving the user through Wizard')
    for (const gone of ['WIZARD_STATUS_V1', STATUS_PROTOCOL_INSTRUCTIONS, SUMMARY_REPLY_INSTRUCTIONS, String(REPLY_BUTTONS_INSTRUCTIONS).slice(0, 60), String(QUICK_LINKS_INSTRUCTIONS).slice(0, 60), 'Thread tracker', 'Catch me up', 'Plan my day', 'Mark done']) {
      expect(run.instructions).not.toContain(gone)
    }
  }

  it('a chat turn gets the chat note and none of the thread contract; its later turns stay chat', async () => {
    const base = await start({ chatTab: true, threadItemsStatePath: join(root, 'on', 'thread-items.json') })
    expectChat(await runOf(base, 'chat-1', 'wizard_chat_peru', { [CHAT_FIELD]: true }))
    // The next turn in the same thread without the mark (a helper result, a retry) is still a chat.
    expectChat(await runOf(base, 'chat-2', 'wizard_chat_peru'))
    expect(JSON.parse(readFileSync(join(root, 'on', 'chat-threads.json'), 'utf8')).threads.wizard_chat_peru).toBeTypeOf('number')
  })

  it('queued (durable run queue) chat turns get the chat note too', async () => {
    const base = await start({ chatTab: true, runQueueStatePath: join(root, 'queue.db') })
    expectChat(await runOf(base, 'chat-q', 'wizard_chat_queued', { [CHAT_FIELD]: true }))
  })

  it('non-chat threads are byte-for-byte what they were; the switch off ignores the mark', async () => {
    const on = await start({ chatTab: true })
    const off = await start({ chatTab: false })
    const plainOn = await runOf(on, 'plain-on', 'wizard_plain')
    const plainOff = await runOf(off, 'plain-off', 'wizard_plain')
    expect(JSON.stringify(plainOn)).toBe(JSON.stringify(plainOff))
    expect(plainOn.instructions).toContain('WIZARD_STATUS_V1')
    expect(plainOn.instructions).not.toContain(CHAT_NOTE)
    const markedOff = await runOf(off, 'marked-off', 'wizard_plain', { [CHAT_FIELD]: true })
    expect(JSON.stringify(markedOff)).toBe(JSON.stringify(plainOff))
  })

  it('a chat thread\'s list row has no attention and says wizard_chat; other rows keep theirs', async () => {
    const store = createChatThreads({ on: () => true })
    store.mark('wizard_chat_list')
    const base = await start({ chatThreads: store, listCacheMode: 'off' })
    const listed = await (await fetch(`${base}/wizard/hermes/api/sessions?limit=20`)).json()
    const rows = Object.fromEntries((listed.data ?? listed.sessions).map((row: any) => [row.id, row]))
    expect(rows.wizard_chat_list[CHAT_FIELD]).toBe(true)
    expect(rows.wizard_chat_list.wizard_attention).toBeUndefined()
    expect(rows.wizard_plain_list[CHAT_FIELD]).toBeUndefined()
    expect(rows.wizard_plain_list.wizard_attention?.state).toBe('needs_you')
  })
})
