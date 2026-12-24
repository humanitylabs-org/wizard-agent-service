// Issue 922: on a box whose Agent Service can't read Hermes' state.db (no WIZARD_HERMES_STATE_PATH, the standard Mac
// guest), a chat archived through the Service's PATCH proxy is gone from Sent (its rows carry thread_archived), is
// listed in the Chats list's archive window (so the shell shows it archived, Restore not Archive) and, once restored,
// is back. Hermes' own listing never shows archived chats; the fixture below lists like it does.
import { afterEach, describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWizardServer, listen } from '../server/service.mjs'
import { createArchiveLog, createArchiveMemory } from '../server/archive-log.mjs'
import { createSessionStateReads } from '../server/session-state-reads.mjs'

const dirs: string[] = [], servers: any[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise<void>(r => s.close(r))))
  dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true }))
})
const home = () => { const d = mkdtempSync(join(tmpdir(), 'sent-no-state-db-')); dirs.push(d); return d }
const MEET = 'wizard_1796967904932_ee7a2c3a17ba', OPEN = 'wizard_1796967904932_0000000000aa', OLD = 'wizard_1796967904932_0000000000bb'
const sentRow = (c: string, thread: string) => ({ id: 'sent_' + c.repeat(24), at: Date.now() - c.charCodeAt(0) * 1000, source: 'reply', agent: 'hermes', text: `Synthetic ask ${c}`,
  route: 'thread', decided_by: 'owner_words', rules_matched: [], tags: [], urgent: false, thread_id: thread, record_id: null })

// A stock Hermes: /api/sessions lists live chats only; /api/sessions/<id> names archived and hidden.
function fakeHermes() {
  const now = Date.now() / 1000
  const sessions = new Map<string, any>([
    [MEET, { id: MEET, source: 'api_server', title: 'Meet Wiz', message_count: 6, started_at: now - 600, last_active: now - 60, archived: false, hidden: false, parent_session_id: null }],
    [OPEN, { id: OPEN, source: 'api_server', title: 'Open chat', message_count: 2, started_at: now - 300, last_active: now - 30, archived: false, hidden: false, parent_session_id: null }],
    // Archived on another surface, older than the listing: only a session read knows.
    [OLD, { id: OLD, source: 'api_server', title: 'Old chat', message_count: 2, started_at: now - 90 * 86400, last_active: now - 90 * 86400, archived: true, hidden: false, parent_session_id: null }],
  ])
  const reads: string[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json')
      const url = new URL(req.url!, 'http://fixture'), parts = url.pathname.split('/')
      if (url.pathname === '/api/sessions' && req.method === 'GET') {
        res.end(JSON.stringify({ data: [...sessions.values()].filter(s => !s.archived), has_more: false })); return
      }
      if (parts[1] === 'api' && parts[2] === 'sessions' && parts.length === 4) {
        const row = sessions.get(decodeURIComponent(parts[3]))
        if (!row) { res.writeHead(404); res.end('{"error":"not_found"}'); return }
        if (req.method === 'PATCH') {
          const patch = JSON.parse(body || '{}')
          if (typeof patch.archived === 'boolean') row.archived = patch.archived
          res.end(JSON.stringify({ object: 'hermes.session', session: row })); return
        }
        reads.push(row.id)
        // Hermes' single read has no last_active.
        const { last_active: _skip, ...rest } = row
        res.end(JSON.stringify({ object: 'hermes.session', session: rest })); return
      }
      res.writeHead(404); res.end('{}')
    })
  })
  servers.push(server)
  return { server, sessions, reads }
}

async function start(d: string, upstream: string, extra: any = {}) {
  writeFileSync(join(d, 'settings.json'), '{}')
  writeFileSync(join(d, 'sent-log.json'), JSON.stringify({ schema: 1, check: null, rows: [sentRow('a', MEET), sentRow('b', MEET), sentRow('c', OPEN), sentRow('d', OLD)] }))
  const s = createWizardServer({ wizardOsHome: d, settingsPath: join(d, 'settings.json'), requireAccess: false, hermesKey: ['k', 'e', 'y'].join(''), agents: false, agentBridge: false, followThrough: false,
    joinedDelegation: 'off', upstreamOrigin: upstream, canonicalSessionListing: true, archiveLogPath: join(d, 'archive-log.jsonl'),
    runQueueStatePath: join(d, 'q.db'), runQueuePollIntervalMs: 0, agentInboxStatePath: join(d, 'agent-inbox.json'), agentInbox: true, ...extra })
  servers.push(s)
  const a: any = await listen(s)
  return `http://127.0.0.1:${a.port}`
}
const sentByThread = async (base: string) => {
  const { rows } = await (await fetch(`${base}/wizard/v1/sent?limit=100`)).json()
  const out: Record<string, any> = {}
  for (const r of rows) out[r.thread_id] = { archived: r.thread_archived === true, hasArchived: 'thread_archived' in r }
  return out
}
const archiveWindow = async (base: string) => {
  const body = await (await fetch(`${base}/wizard/hermes/api/sessions?view=list&window=archive-50`)).json()
  return { total: body.archive_total, rows: Object.fromEntries((body.data || []).map((s: any) => [s.id, s.archived === true])) }
}
const patch = (base: string, id: string, archived: boolean) => fetch(`${base}/wizard/hermes/api/sessions/${id}`, {
  method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Wizard-Archive-Source': 'owner-tap' }, body: JSON.stringify({ archived }) })

describe('Archive without a Hermes state.db (issue 922)', () => {
  it('an archived chat leaves Sent, is in the archive window, and comes back when restored', async () => {
    const d = home(), hermes = fakeHermes(), u: any = await listen(hermes.server)
    const base = await start(d, `http://127.0.0.1:${u.port}`)
    expect((await archiveWindow(base)).rows[MEET]).toBe(false)
    expect((await sentByThread(base))[MEET].hasArchived).toBe(false)

    expect((await patch(base, MEET, true)).status).toBe(200)
    expect(hermes.sessions.get(MEET).archived).toBe(true)
    // The Sent read right after the archive (before any list read) already marks it.
    const sent = await sentByThread(base)
    expect(sent[MEET].archived).toBe(true)
    expect(sent[OPEN].hasArchived).toBe(false)
    // A chat archived elsewhere and older than the listing: marked from one session read.
    expect(sent[OLD].archived).toBe(true)
    const win = await archiveWindow(base)
    expect(win.rows[MEET]).toBe(true)
    expect(win.total).toBeGreaterThanOrEqual(1)
    expect(win.rows[OPEN]).toBe(false)
    // Polled again: still archived (no hold that runs out).
    expect((await sentByThread(base))[MEET].archived).toBe(true)

    expect((await patch(base, MEET, false)).status).toBe(200)
    expect((await sentByThread(base))[MEET].hasArchived).toBe(false)
    expect((await archiveWindow(base)).rows[MEET]).toBe(false)
  })

  it('after a restart the archive log still names the chat, and a chat Hermes no longer calls archived is not listed so', async () => {
    const d = home(), hermes = fakeHermes(), u: any = await listen(hermes.server)
    const first = await start(d, `http://127.0.0.1:${u.port}`)
    expect((await patch(first, MEET, true)).status).toBe(200)
    const again = await start(d, `http://127.0.0.1:${u.port}`)
    expect((await archiveWindow(again)).rows[MEET]).toBe(true)
    expect((await sentByThread(again))[MEET].archived).toBe(true)
    // A new message un-archives it in Hermes (no Service PATCH): a fresh Service reads Hermes and lists it open.
    hermes.sessions.get(MEET).archived = false
    const third = await start(d, `http://127.0.0.1:${u.port}`)
    expect((await archiveWindow(third)).rows[MEET]).toBe(false)
    expect((await sentByThread(third))[MEET].hasArchived).toBe(false)
  })

  it('with a state.db path, Sent reads only state.db (no session reads)', async () => {
    const d = home(), hermes = fakeHermes(), u: any = await listen(hermes.server)
    const base = await start(d, `http://127.0.0.1:${u.port}`, { sentThreadStateReader: (ids: string[]) => new Map(ids.filter(id => id === MEET).map(id => [id, { archived: true, hidden: false }])) })
    const sent = await sentByThread(base)
    expect(sent[MEET].archived).toBe(true)
    expect(sent[OLD].hasArchived).toBe(false)
    expect(hermes.reads).toEqual([])
  })
})

describe('archive memory and session state reads', () => {
  it('keeps the newest change per main-agent chat, skips other agents, reads the log file once', () => {
    const d = home(), path = join(d, 'log.jsonl')
    let t = Date.parse('2026-12-11T06:00:00Z')
    const log = createArchiveLog({ path, now: () => t, log: () => {} })
    log.record({ session: 'wizard_a', archived: true, source: 'owner-tap' })
    t += 1000
    log.record({ session: 'wizard_b', archived: true, source: 'owner-tap', agent: 'private' })
    const changed: string[] = []
    const memory = createArchiveMemory(createArchiveLog({ path, now: () => t + 5000, log: () => {} }), { lastActive: () => 123, changed: id => changed.push(id), now: () => t + 5000 })
    expect(memory.archivedChats().map(k => k.id)).toEqual(['wizard_a'])
    memory.record({ session: 'wizard_c', archived: true, source: 'owner-tap' })
    memory.record({ session: 'wizard_a', archived: false, source: 'owner-tap' })
    expect(memory.archivedChats()).toEqual([{ id: 'wizard_c', at: t + 5000, last_active: 123 }])
    expect(memory.archived('wizard_a')).toBe(false)
    expect(changed).toEqual(['wizard_c', 'wizard_a'])
    expect(typeof memory.read).toBe('function')
  })

  it('reads each id once per ttl, keeps 404 as gone (wizard-os issue 1838), stops a page on a failure', async () => {
    let t = 0
    const reads = createSessionStateReads({ ttlMs: 10_000, now: () => t })
    const asked: string[] = []
    const fetchRow = async (id: string) => { asked.push(id); return id === 'gone' ? { ok: false, status: 404 } : { ok: true, status: 200, row: { archived: id === 'arch', hidden: false } } }
    const first = await reads.states('hermes', ['arch', 'open', 'gone'], fetchRow)
    expect([...first]).toEqual([['arch', { archived: true, hidden: false }], ['open', { archived: false, hidden: false }], ['gone', { archived: false, hidden: false, gone: true }]])
    await reads.states('hermes', ['arch', 'open', 'gone'], fetchRow)
    expect(asked.sort()).toEqual(['arch', 'gone', 'open'])
    reads.forget('hermes', 'arch')
    await reads.states('hermes', ['arch'], fetchRow)
    expect(asked.filter(id => id === 'arch')).toHaveLength(2)
    t = 20_000
    let calls = 0
    const failing = async () => { calls += 1; throw new Error('synthetic down') }
    expect((await reads.states('hermes', ['x1', 'x2', 'x3', 'x4', 'x5', 'x6'], failing)).size).toBe(0)
    expect(calls).toBeLessThanOrEqual(4)
  })
})
