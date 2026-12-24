// wizard-ux issue 2254: GET /wizard/v1/sent marks a privately routed row's thread too (thread_archived / thread_hidden),
// read from that agent's own runtime, so Sent leaves out a Philosopher or Private thread archived or hidden there.
// Real Service over the agent-parity scene: host profile, container and restricted (sealed home, Unix ingress).
import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { scene, post } from '../qa/agent-parity/fixture.mjs'

const open: any[] = []
afterEach(async () => { await Promise.all(open.splice(0).map(s => s.close())) })
const sid = (c: string) => 'sent_' + c.repeat(24)
const at = Date.parse('2026-12-01T10:00:00Z')
const row = (c: string, thread: string | null, extra: any = {}) => ({ id: sid(c), at: at - c.charCodeAt(0) * 1000, source: 'orb', text: `Synthetic ask ${c}`, route: 'agent', decided_by: 'owner_words', rules_matched: [], tags: [], urgent: false, thread_id: thread, record_id: null, ...extra })
const routed = { agent_id: 'parity-agent', chosen_by: 'owner_words' }

const ROWS = () => [
  row('a', 'wizard_r_archived', routed), row('b', 'wizard_r_hidden', routed), row('c', 'wizard_r_open', routed),
  row('d', 'wizard_r_gone', routed), row('e', null, routed), row('f', 'wizard_r_archived'),
]
async function start(kind: string, extra: any = {}, { rows = ROWS(), create = ['wizard_r_archived', 'wizard_r_hidden', 'wizard_r_open'], port = 0 } = {}) {
  const s: any = await scene(kind, ({ root, folder }: any) => {
    const path = join(root, 'sent-log.json')
    writeFileSync(path, JSON.stringify({ schema: 1, check: null, rows }))
    // A runtime that accepts and never answers (the container's port moved to it).
    if (port) { const a = JSON.parse(readFileSync(join(folder, 'agent.json'), 'utf8')); a.runtime.port = port; writeFileSync(join(folder, 'agent.json'), JSON.stringify(a)) }
    return { agentInbox: true, sentLogPath: path, ...extra }
  })
  open.push(s)
  for (const id of create) expect([200, 201]).toContain((await s.request('/api/sessions', post({ id, title: `Synthetic ${id}`, source: 'wizard-mobile' }))).status)
  return s
}
const patch = (s: any, id: string, body: any) => s.request(`/api/sessions/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
const marks = async (s: any) => Object.fromEntries(((await (await fetch(`${s.origin()}/wizard/v1/sent?limit=100`, { headers: s.ownerHeaders })).json()).rows || [])
  .map((r: any) => [r.id.slice(5, 6), { archived: r.thread_archived === true, hidden: r.thread_hidden === true, keys: ['thread_archived', 'thread_hidden', 'thread_gone'].filter(k => k in r) }]))

describe('Sent rows of a routed agent carry their thread state (wizard-ux issue 2254)', () => {
  for (const kind of ['host-profile', 'container', 'restricted']) {
    it(`${kind}: archived and hidden in the agent's own runtime are marked; open, unknown and threadless rows are not`, async () => {
      const s = await start(kind)
      expect((await marks(s)).a.keys).toEqual([])
      expect((await patch(s, 'wizard_r_archived', { archived: true })).status).toBe(200)
      expect((await patch(s, 'wizard_r_hidden', { hidden: true })).status).toBe(200)
      const t = await marks(s)
      // Marked at once, though the page just before read it open (the owner's own archive clears the kept read).
      expect(t.a).toEqual({ archived: true, hidden: false, keys: ['thread_archived'] })
      expect(t.b).toEqual({ archived: false, hidden: true, keys: ['thread_hidden'] })
      expect(t.c.keys).toEqual([])
      // The runtime has no such thread (deleted): filed away like an archived one (wizard-os issue 1838).
      expect(t.d).toEqual({ archived: true, hidden: false, keys: ['thread_archived', 'thread_gone'] })
      expect(t.e.keys).toEqual([])
      // The same id as a main-agent row is read from main's store only (it has no such thread): never the agent's state.
      expect(t.f.keys).toEqual(['thread_archived', 'thread_gone'])
      // Restored in its runtime: the mark is gone on the next page.
      expect((await patch(s, 'wizard_r_archived', { archived: false })).status).toBe(200)
      expect((await marks(s)).a.keys).toEqual([])
    })
  }

  it('a page of more than 100 routed threads marks every one of them', async () => {
    const ids = Array.from({ length: 130 }, (_, i) => `wizard_r_many_${i}`)
    const rows = ids.map((id, i) => ({ ...row('a', id, routed), id: 'sent_' + i.toString(16).padStart(24, '0'), at: at - i * 1000 }))
    const s = await start('restricted', { routedSentStatePageMs: 30000 }, { rows, create: ids })
    for (const id of ids) expect((await patch(s, id, { archived: true })).status).toBe(200)
    const page = (await (await fetch(`${s.origin()}/wizard/v1/sent?limit=200`, { headers: s.ownerHeaders })).json()).rows
    expect(page).toHaveLength(130)
    expect(page.filter((r: any) => r.thread_archived === true)).toHaveLength(130)
  }, 60000)

  it('a runtime that never answers delays the page by at most the page deadline, rows unmarked', async () => {
    const hang = createServer(() => {}), sockets: any[] = []
    hang.on('connection', c => sockets.push(c))
    await new Promise<void>(r => hang.listen(0, '127.0.0.1', () => r()))
    try {
      const s = await start('container', { routedSentStatePageMs: 400 }, { create: [], port: (hang.address() as any).port })
      const t0 = Date.now()
      const r = await fetch(`${s.origin()}/wizard/v1/sent?limit=100`, { headers: s.ownerHeaders })
      expect(r.status).toBe(200)
      expect(Date.now() - t0).toBeLessThan(2000)
      const { rows } = await r.json()
      expect(rows).toHaveLength(6)
      expect(rows.some((x: any) => x.agent_id && ('thread_archived' in x || 'thread_hidden' in x))).toBe(false)
    } finally { sockets.forEach(c => c.destroy()); await new Promise(r => hang.close(r)) }
  })

  it('a reader that fails leaves the routed rows unmarked, never failing the page', async () => {
    const s = await start('restricted', { routedSentThreadStateReader: () => { throw new Error('synthetic read failure') } })
    const r = await fetch(`${s.origin()}/wizard/v1/sent?limit=100`, { headers: s.ownerHeaders })
    expect(r.status).toBe(200)
    const { rows } = await r.json()
    expect(rows).toHaveLength(6)
    expect(rows.some((x: any) => x.agent_id && ('thread_archived' in x || 'thread_hidden' in x))).toBe(false)
  })
})
