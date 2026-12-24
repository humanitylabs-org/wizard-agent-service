// wizard-ux issue 2187: GET /wizard/v1/sent says what each row's thread is now (thread_archived / thread_hidden), so
// Sent leaves out an archived thread the shell never loaded (it lists only the newest 50 archived) and a finished
// helper's hidden worker. Read from the read-only state.db, any age; without it, from the cached listing.
import { afterEach, describe, expect, it } from 'vitest'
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
const home = () => { const d = mkdtempSync(join(tmpdir(), 'sent-thread-state-')); dirs.push(d); return d }
const sid = (c: string) => 'sent_' + c.repeat(24)
const at = Date.parse('2026-11-30T10:00:00Z')
const row = (c: string, thread: string, extra: any = {}) => ({ id: sid(c), at: at - c.charCodeAt(0) * 1000, source: 'orb', text: `Synthetic ask ${c}`, route: 'agent', decided_by: 'owner_words', rules_matched: [], tags: [], urgent: false, thread_id: thread, record_id: null, ...extra })

function stateDb(d: string, sessions: Array<[string, number, number]>) {
  const path = join(d, 'state.db'), db = new DatabaseSync(path)
  db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, archived INTEGER DEFAULT 0, hidden INTEGER DEFAULT 0)')
  const put = db.prepare('INSERT INTO sessions (id, title, archived, hidden) VALUES (?, ?, ?, ?)')
  for (const [id, archived, hidden] of sessions) put.run(id, `Synthetic ${id}`, archived, hidden)
  db.close()
  return path
}
async function start(d: string, extra: any = {}) {
  writeFileSync(join(d, 'settings.json'), '{}')
  writeFileSync(join(d, 'sent-log.json'), JSON.stringify({ schema: 1, check: null, rows: [
    row('a', 'wizard_open'),
    row('b', 'wizard_old_archived'),
    row('c', 'wizard_old_archived'),
    row('d', 'wizard_helper', { route: 'dump', record_id: 'inbox_' + 'd'.repeat(24) }),
    row('e', 'wizard_private', { agent_id: 'private-synthetic', chosen_by: 'owner_words' }),
    row('f', null as any),
  ] }))
  const s = createWizardServer({ wizardOsHome: d, settingsPath: join(d, 'settings.json'), requireAccess: false, hermesKey: ['k', 'e', 'y'].join(''), agentBridge: false, followThrough: false,
    upstreamOrigin: 'http://127.0.0.1:9', runQueueStatePath: join(d, 'q.db'), runQueuePollIntervalMs: 0, agentInboxStatePath: join(d, 'agent-inbox.json'), agentInbox: true, ...extra })
  servers.push(s); const a: any = await listen(s)
  return `http://127.0.0.1:${a.port}`
}
const byThread = (rows: any[]) => Object.fromEntries(rows.map(r => [r.id.slice(5, 6), { archived: r.thread_archived === true, hidden: r.thread_hidden === true, hasArchived: 'thread_archived' in r, hasHidden: 'thread_hidden' in r }]))

describe('Sent rows carry their thread state (wizard-ux issue 2187)', () => {
  it('an archived thread of any age and a hidden worker are marked from state.db; open, routed and threadless rows are unchanged', async () => {
    const d = home()
    const path = stateDb(d, [['wizard_open', 0, 0], ['wizard_old_archived', 1, 0], ['wizard_helper', 0, 1], ['wizard_private', 1, 1]])
    const base = await start(d, { hermesStatePath: path })
    const { rows } = await (await fetch(`${base}/wizard/v1/sent`)).json()
    const t = byThread(rows)
    expect(t.b).toMatchObject({ archived: true, hidden: false, hasHidden: false })
    expect(t.c).toMatchObject({ archived: true })
    expect(t.d).toMatchObject({ archived: false, hidden: true, hasArchived: false })
    // An open thread has neither key (the row is exactly as before).
    expect(t.a).toMatchObject({ hasArchived: false, hasHidden: false })
    // A privately routed row's thread lives in its own runtime: never read from main's store.
    expect(t.e).toMatchObject({ hasArchived: false, hasHidden: false })
    expect(t.f).toMatchObject({ hasArchived: false, hasHidden: false })
  })

  it('a thread restored since: no mark (the read is fresh on every page)', async () => {
    const d = home()
    const path = stateDb(d, [['wizard_old_archived', 1, 0]])
    const base = await start(d, { hermesStatePath: path })
    expect(byThread((await (await fetch(`${base}/wizard/v1/sent`)).json()).rows).b.archived).toBe(true)
    const db = new DatabaseSync(path); db.prepare('UPDATE sessions SET archived = 0 WHERE id = ?').run('wizard_old_archived'); db.close()
    expect(byThread((await (await fetch(`${base}/wizard/v1/sent`)).json()).rows).b.hasArchived).toBe(false)
  })

  it('a store that cannot be read leaves the rows unmarked, never failing the page', async () => {
    const d = home()
    const base = await start(d, { sentThreadStateReader: () => { throw new Error('synthetic read failure') } })
    const r = await fetch(`${base}/wizard/v1/sent`)
    expect(r.status).toBe(200)
    const { rows } = await r.json()
    expect(rows).toHaveLength(6)
    expect(rows.some((x: any) => 'thread_archived' in x || 'thread_hidden' in x)).toBe(false)
  })

  it('readSessionStates: only the asked ids, ids the database lacks are gone (wizard-os issue 1838), no database = empty', () => {
    const d = home()
    const path = stateDb(d, [['wizard_a', 1, 0], ['wizard_b', 0, 1], ['wizard_c', 0, 0]])
    const m = readSessionStates(path, ['wizard_a', 'wizard_b', 'wizard_missing', 'wizard_a'])
    expect([...m.entries()].sort()).toEqual([['wizard_a', { archived: true, hidden: false }], ['wizard_b', { archived: false, hidden: true }],
      ['wizard_missing', { archived: false, hidden: false, gone: true }]])
    expect(readSessionStates(join(d, 'none.db'), ['wizard_a']).size).toBe(0)
    expect(readSessionStates(path, []).size).toBe(0)
  })
})
