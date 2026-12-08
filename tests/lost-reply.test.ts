// Issue 882: a main-chat run completed with its reply saved in the Wizard queue, but Hermes wrote the transcript into
// another profile's state.db. The thread opened blank, unflagged. The saved reply must show and the thread must say so.
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWizardServer, listen } from '../server/service.mjs'
import { hermesReplySince } from '../server/session-truth.mjs'
import { LOST_REPLY_ERROR, projectLostReplyHistory, savedReplyText } from '../server/lost-reply.mjs'

const servers: ReturnType<typeof createServer>[] = []
const directories: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))))
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function request(origin: string, path: string, init: RequestInit = {}) {
  const response = await fetch(`${origin}${path}`, init)
  const text = await response.text()
  return { response, json: text ? JSON.parse(text) : null }
}

const REPLY = 'Here is the analysis of the forwarded message: three points, each with a source.'

describe('completed reply missing from the thread history (issue 882)', () => {
  it('shows the saved reply, flags the thread and logs it; a thread whose reply was saved is untouched', async () => {
    const now = Date.now() / 1000
    const sessions = ['wizard_lost', 'wizard_kept'].map(id => ({ id, source: 'api_server', title: 'Analyze', message_count: 1,
      hidden: false, archived: false, updated_at: new Date().toISOString() }))
    const directory = await mkdtemp(join(tmpdir(), 'wizard-lost-reply-'))
    directories.push(directory)
    const statePath = join(directory, 'state.db')
    const state = new DatabaseSync(statePath)
    state.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, started_at REAL, parent_session_id TEXT, end_reason TEXT);
      CREATE TABLE messages (session_id TEXT, role TEXT, finish_reason TEXT, content TEXT, display_kind TEXT, timestamp REAL, active INTEGER DEFAULT 1);
      CREATE TABLE session_turn_leases (conversation_id TEXT, expires_at REAL);
    `)
    state.prepare('INSERT INTO sessions VALUES (?, ?, NULL, NULL)').run('wizard_lost', now - 60)
    state.prepare('INSERT INTO sessions VALUES (?, ?, NULL, NULL)').run('wizard_kept', now - 60)
    state.close()
    // Hermes' history: the kept thread has its request and reply, the lost thread has nothing (it went elsewhere).
    const history: Record<string, any[]> = { wizard_lost: [], wizard_kept: [] }
    const runs = new Map<string, { sessionId: string }>()
    const upstream = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://fixture.local')
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
      res.setHeader('Content-Type', 'application/json')
      if (req.method === 'POST' && url.pathname === '/v1/runs') {
        const runId = `actual_${runs.size + 1}`
        runs.set(runId, { sessionId: body.session_id })
        res.writeHead(202).end(JSON.stringify({ run_id: runId, session_id: body.session_id, status: 'running' })); return
      }
      const run = url.pathname.match(/^\/v1\/runs\/([^/]+)$/)
      if (req.method === 'GET' && run && runs.has(run[1])) {
        res.writeHead(200).end(JSON.stringify({ object: 'run', run_id: run[1], session_id: runs.get(run[1])!.sessionId, status: 'completed', output: REPLY,
          usage: { input_tokens: 900, output_tokens: 40, total_tokens: 940 } })); return
      }
      const messages = url.pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/)
      if (req.method === 'GET' && messages) {
        const data = history[decodeURIComponent(messages[1])] ?? []
        res.writeHead(200).end(JSON.stringify({ object: 'list', data, pagination: { limit: 100, offset: 0, order: 'latest', returned: data.length } })); return
      }
      const detail = url.pathname.match(/^\/api\/sessions\/([^/]+)$/)
      if (req.method === 'GET' && detail) {
        const session = sessions.find(row => row.id === decodeURIComponent(detail[1]))
        res.writeHead(session ? 200 : 404).end(JSON.stringify(session ? { session } : {})); return
      }
      if (req.method === 'GET' && url.pathname === '/api/sessions') { res.writeHead(200).end(JSON.stringify({ object: 'list', data: sessions })); return }
      if (req.method === 'GET' && url.pathname === '/v1/capabilities') { res.writeHead(200).end('{}'); return }
      res.writeHead(404).end('{}')
    })
    servers.push(upstream)
    const upstreamAddress = await listen(upstream)
    const wizard = createWizardServer({
      channelStore: false, requireJoinedDelegationCapability: false,
      upstreamOrigin: `http://127.0.0.1:${upstreamAddress.port}`, hermesKey: 'fixture-key', requireAccess: false,
      hermesStatePath: statePath, wizardOsHome: directory, canonicalSessionReader: () => sessions,
      runQueueStatePath: join(directory, 'queue.sqlite3'), runQueueMaxActive: 4, runQueuePollIntervalMs: 0,
      activeSessionReader: async () => [], dispatchHealthReader: () => true,
    })
    servers.push(wizard)
    const origin = `http://127.0.0.1:${(await listen(wizard)).port}`
    const warn = vi.spyOn(console, 'warn')
    const admitted: Record<string, string> = {}
    for (const id of ['wizard_lost', 'wizard_kept']) {
      const sent = await request(origin, '/wizard/hermes/v1/runs', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `key-${id}` }, body: JSON.stringify({ session_id: id, input: 'Analyze' }) })
      expect(sent.response.status).toBe(202)
      admitted[id] = sent.json.run_id
    }
    // The kept thread's transcript landed in this state.db after the run started (the negative control).
    const written = new DatabaseSync(statePath)
    written.prepare("INSERT INTO messages VALUES ('wizard_kept', 'user', NULL, 'Analyze', '', ?, 1)").run(now + 1)
    written.prepare("INSERT INTO messages VALUES ('wizard_kept', 'assistant', 'stop', ?, 'final', ?, 1)").run(REPLY, now + 2)
    written.close()
    history.wizard_kept = [{ id: 1, role: 'user', content: 'Analyze', timestamp: now + 1 }, { id: 2, role: 'assistant', content: REPLY, timestamp: now + 2 }]
    for (const id of Object.keys(admitted)) {
      let status = ''
      for (let attempt = 0; attempt < 40 && status !== 'completed'; attempt++) {
        status = (await request(origin, `/wizard/hermes/v1/runs/${admitted[id]}`)).json.status
        if (status !== 'completed') await new Promise(resolve => setTimeout(resolve, 25))
      }
      expect(status).toBe('completed')
    }

    const list = (await request(origin, '/wizard/hermes/api/sessions?limit=20&offset=0')).json.data
    const lostRow = list.find((row: any) => row.id === 'wizard_lost')
    const keptRow = list.find((row: any) => row.id === 'wizard_kept')
    expect(lostRow).toMatchObject({ status: 'failed', wizard_safe_error: LOST_REPLY_ERROR, wizard_last_run_status: 'completed',
      wizard_transcript_missing: { run_id: admitted.wizard_lost, output_chars: REPLY.length } })
    expect(keptRow.status).toBeUndefined()
    expect(keptRow.wizard_safe_error).toBeUndefined()
    expect(keptRow.wizard_transcript_missing).toBeUndefined()

    const lostHistory = (await request(origin, '/wizard/hermes/api/sessions/wizard_lost/messages?view=wizard&order=latest&limit=100')).json.data
    expect(lostHistory.map((row: any) => [row.role, row.content])).toEqual([['user', 'Analyze'], ['assistant', REPLY]])
    expect(lostHistory[1].id).toBe(`wizard-transcript-missing:${admitted.wizard_lost}`)
    const keptHistory = (await request(origin, '/wizard/hermes/api/sessions/wizard_kept/messages?view=wizard&order=latest&limit=100')).json.data
    expect(keptHistory.map((row: any) => row.id)).toEqual([1, 2])

    const detail = (await request(origin, '/wizard/hermes/api/sessions/wizard_lost?view=detail')).json
    expect(detail.session ?? detail).toMatchObject({ status: 'failed', wizard_safe_error: LOST_REPLY_ERROR, wizard_retry_input: 'Analyze' })
    const keptDetail = (await request(origin, '/wizard/hermes/api/sessions/wizard_kept?view=detail')).json
    expect((keptDetail.session ?? keptDetail).status).toBeUndefined()

    // Never re-run on its own: the saved turn stays completed and Hermes saw one run per thread.
    expect((await request(origin, `/wizard/hermes/v1/runs/${admitted.wizard_lost}`)).json.status).toBe('completed')
    expect(runs.size).toBe(2)
    const logged = warn.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('[transcript-missing]'))
    expect(logged).toEqual([`[transcript-missing] session=wizard_lost run=${admitted.wizard_lost} output_chars=${REPLY.length}`])
  })

  it('counts only a definite "no reply anywhere" as lost', () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT, end_reason TEXT);
      CREATE TABLE messages (session_id TEXT, role TEXT, content TEXT, timestamp REAL, active INTEGER);
      INSERT INTO sessions VALUES ('empty', NULL, NULL), ('answered', NULL, NULL), ('compressed', NULL, 'compression'),
        ('child', 'compressed', NULL), ('old', NULL, NULL), ('helped', NULL, NULL), ('helper', 'helped', NULL);
      INSERT INTO messages VALUES ('answered', 'assistant', 'hi', 105, 0), ('old', 'assistant', 'earlier', 90, 1)`)
    expect(hermesReplySince(db, 'empty', 100)).toBe(false)
    expect(hermesReplySince(db, 'old', 100)).toBe(false)
    expect(hermesReplySince(db, 'answered', 100)).toBe(true) // compacted/inactive rows count too
    expect(hermesReplySince(db, 'compressed', 100)).toBe(true) // the reply lives in the continuation
    expect(hermesReplySince(db, 'helped', 100)).toBe(false) // a helper/branch child is not where the reply went
    expect(hermesReplySince(db, 'missing', 100)).toBeNull()
    expect(hermesReplySince(null, 'empty', 100)).toBeNull()
    db.close()
  })

  it('treats zero-token provider notices as no reply and projects only the newest page', () => {
    expect(savedReplyText({ output: '⚠️ Provider authentication failed: x', usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } })).toBe('')
    expect(savedReplyText({ output: '  ', final_response: 'Answer' })).toBe('Answer')
    const lost = { publicRunId: 'wizardq_1', createdAt: 100, updatedAt: 120, output: 'Answer', request: 'Ask' }
    const page = Buffer.from(JSON.stringify({ data: [{ id: 7, role: 'user', content: 'Ask', timestamp: 101 }] }))
    const projected = JSON.parse(projectLostReplyHistory(page, lost, 's', new URLSearchParams('order=latest')).toString())
    expect(projected.data.map((row: any) => row.id)).toEqual([7, 'wizard-transcript-missing:wizardq_1'])
    expect(projectLostReplyHistory(page, lost, 's', new URLSearchParams('offset=100'))).toBe(page)
    expect(projectLostReplyHistory(page, null, 's')).toBe(page)
  })
})
