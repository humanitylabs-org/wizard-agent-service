// wizard-os issue 1838: a send to a chat that no longer exists (its Hermes session was deleted) stayed in Sent for good,
// with its failed mark, also after the owner dismissed the failure: Sent files a row away only when its thread reads as
// archived or hidden, and a missing thread read as neither. The box now says so (thread_gone, and thread_archived so
// every shell leaves it out of the active list) once the thread's runtime answers that it has no such session, and only
// while the send no longer runs. A failed read (runtime down) still says nothing.
import { afterEach, describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createWizardServer, listen } from '../server/service.mjs'
import { readSessionStates } from '../server/archived-sessions.mjs'

const dirs: string[] = [], servers: any[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise<void>(r => s.close(r))))
  dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true }))
})
const home = () => { const d = mkdtempSync(join(tmpdir(), 'sent-gone-')); dirs.push(d); return d }
const OPEN = 'wizard_1796967904932_0000000000aa', GONE = 'wizard_1796967904932_0000000000dd', NEW = 'wizard_1796967904932_0000000000ee'
const sentRow = (c: string, thread: string, extra: any = {}) => ({ id: 'sent_' + c.repeat(24), at: Date.now() - c.charCodeAt(0) * 1000, source: 'reply', agent: 'hermes', text: `Synthetic ask ${c}`,
  route: 'thread', decided_by: 'owner_words', rules_matched: [], tags: [], urgent: false, thread_id: thread, record_id: null, ...extra })

// A stock Hermes that has OPEN but no longer has GONE (deleted) and has no NEW yet. `down` makes every read fail.
function fakeHermes() {
  const now = Date.now() / 1000
  const sessions = new Map<string, any>([
    [OPEN, { id: OPEN, source: 'api_server', title: 'Open chat', message_count: 2, started_at: now - 300, last_active: now - 30, archived: false, hidden: false, parent_session_id: null }],
  ])
  const state = { down: false }
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json')
      if (state.down) { res.writeHead(502); res.end('{}'); return }
      const url = new URL(req.url!, 'http://fixture'), parts = url.pathname.split('/')
      if (url.pathname === '/api/sessions' && req.method === 'GET') { res.end(JSON.stringify({ data: [...sessions.values()], has_more: false })); return }
      if (parts[1] === 'api' && parts[2] === 'sessions' && parts.length === 4) {
        const row = sessions.get(decodeURIComponent(parts[3]))
        if (!row) { res.writeHead(404); res.end('{"error":"not_found"}'); return }
        res.end(JSON.stringify({ object: 'hermes.session', session: row })); return
      }
      res.writeHead(404); res.end('{}')
    })
  })
  servers.push(server)
  return { server, sessions, state }
}

async function start(d: string, upstream: string, rows: any[], extra: any = {}) {
  writeFileSync(join(d, 'settings.json'), '{}')
  writeFileSync(join(d, 'sent-log.json'), JSON.stringify({ schema: 1, check: null, rows }))
  const s = createWizardServer({ wizardOsHome: d, settingsPath: join(d, 'settings.json'), requireAccess: false, hermesKey: ['k', 'e', 'y'].join(''), agents: false, agentBridge: false, followThrough: false,
    joinedDelegation: 'off', upstreamOrigin: upstream, canonicalSessionListing: true, archiveLogPath: join(d, 'archive-log.jsonl'),
    dismissedFailureStatePath: join(d, 'dismissed.json'),
    runQueueStatePath: join(d, 'q.db'), runQueuePollIntervalMs: 0, agentInboxStatePath: join(d, 'agent-inbox.json'), agentInbox: true, ...extra })
  servers.push(s)
  const a: any = await listen(s)
  return `http://127.0.0.1:${a.port}`
}
const sentByThread = async (base: string) => {
  const { rows } = await (await fetch(`${base}/wizard/v1/sent?limit=100`)).json()
  return Object.fromEntries(rows.map((r: any) => [r.thread_id, { gone: r.thread_gone === true, archived: r.thread_archived === true }]))
}

describe('Sent rows whose chat no longer exists (wizard-os issue 1838)', () => {
  it('a failed send to a deleted chat leaves the active list, also after its failure is dismissed', async () => {
    const d = home(), hermes = fakeHermes(), u: any = await listen(hermes.server)
    const base = await start(d, `http://127.0.0.1:${u.port}`, [sentRow('a', GONE, { outcome: { state: 'failed' } }), sentRow('b', OPEN)])
    const sent = await sentByThread(base)
    expect(sent[GONE]).toEqual({ gone: true, archived: true })
    expect(sent[OPEN]).toEqual({ gone: false, archived: false })
    // Dismissing the failure (the owner's own step) keeps it out.
    expect((await fetch(`${base}/wizard/session-failure/${GONE}/dismiss`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(200)
    expect((await sentByThread(base))[GONE]).toEqual({ gone: true, archived: true })
  })

  it('a runtime that cannot be read says nothing (the row stays as it was)', async () => {
    const d = home(), hermes = fakeHermes(), u: any = await listen(hermes.server)
    hermes.state.down = true
    const base = await start(d, `http://127.0.0.1:${u.port}`, [sentRow('a', GONE, { outcome: { state: 'failed' } })])
    expect((await sentByThread(base))[GONE]).toEqual({ gone: false, archived: false })
  })

  it('a send still on its way (its chat not made yet) is never marked gone', async () => {
    const d = home(), hermes = fakeHermes(), u: any = await listen(hermes.server)
    const base = await start(d, `http://127.0.0.1:${u.port}`, [sentRow('c', NEW, { at: Date.now(), route: undefined })])
    const { rows } = await (await fetch(`${base}/wizard/v1/sent?limit=100`)).json()
    const row = rows.find((r: any) => r.thread_id === NEW)
    expect(['routing', 'running']).toContain(row.state)
    expect(row.thread_gone).toBeUndefined()
    expect(row.thread_archived).toBeUndefined()
  })

  it('with a state.db, a thread it does not hold reads as gone', () => {
    const d = home(), path = join(d, 'state.db')
    const db = new DatabaseSync(path)
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, archived INTEGER, hidden INTEGER)')
    db.prepare('INSERT INTO sessions VALUES (?, 0, 0)').run(OPEN)
    db.close()
    const states = readSessionStates(path, [OPEN, GONE])
    expect(states.get(OPEN)).toEqual({ archived: false, hidden: false })
    expect(states.get(GONE)).toEqual({ archived: false, hidden: false, gone: true })
  })
})
