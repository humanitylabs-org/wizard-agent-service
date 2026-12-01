// wizard-ux issue 2254: GET /wizard/v1/sent marks a privately routed row's thread too (thread_archived / thread_hidden),
// read from that agent's own runtime, so Sent leaves out a Philosopher or Private thread archived or hidden there.
// Real Service over the agent-parity scene: host profile, container and restricted (sealed home, Unix ingress).
import { afterEach, describe, expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { scene, post } from '../qa/agent-parity/fixture.mjs'

const open: any[] = []
afterEach(async () => { await Promise.all(open.splice(0).map(s => s.close())) })
const sid = (c: string) => 'sent_' + c.repeat(24)
const at = Date.parse('2026-12-01T10:00:00Z')
const row = (c: string, thread: string | null, extra: any = {}) => ({ id: sid(c), at: at - c.charCodeAt(0) * 1000, source: 'orb', text: `Synthetic ask ${c}`, route: 'agent', decided_by: 'owner_words', rules_matched: [], tags: [], urgent: false, thread_id: thread, record_id: null, ...extra })
const routed = { agent_id: 'parity-agent', chosen_by: 'owner_words' }

async function start(kind: string, extra: any = {}) {
  const s: any = await scene(kind, ({ root }: any) => {
    const path = join(root, 'sent-log.json')
    writeFileSync(path, JSON.stringify({ schema: 1, check: null, rows: [
      row('a', 'wizard_r_archived', routed), row('b', 'wizard_r_hidden', routed), row('c', 'wizard_r_open', routed),
      row('d', 'wizard_r_gone', routed), row('e', null, routed), row('f', 'wizard_r_archived'),
    ] }))
    return { agentInbox: true, sentLogPath: path, ...extra }
  })
  open.push(s)
  for (const id of ['wizard_r_archived', 'wizard_r_hidden', 'wizard_r_open']) expect([200, 201]).toContain((await s.request('/api/sessions', post({ id, title: `Synthetic ${id}`, source: 'wizard-mobile' }))).status)
  return s
}
const patch = (s: any, id: string, body: any) => s.request(`/api/sessions/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
const marks = async (s: any) => Object.fromEntries(((await (await fetch(`${s.origin()}/wizard/v1/sent?limit=100`, { headers: s.ownerHeaders })).json()).rows || [])
  .map((r: any) => [r.id.slice(5, 6), { archived: r.thread_archived === true, hidden: r.thread_hidden === true, keys: ['thread_archived', 'thread_hidden'].filter(k => k in r) }]))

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
      expect(t.d.keys).toEqual([]) // the runtime has no such thread
      expect(t.e.keys).toEqual([])
      // The same id as a main-agent row is read from main's store only (this scene has none): never the agent's state.
      expect(t.f.keys).toEqual([])
      // Restored in its runtime: the mark is gone on the next page.
      expect((await patch(s, 'wizard_r_archived', { archived: false })).status).toBe(200)
      expect((await marks(s)).a.keys).toEqual([])
    })
  }

  it('a reader that fails leaves the routed rows unmarked, never failing the page', async () => {
    const s = await start('restricted', { routedSentThreadStateReader: () => { throw new Error('synthetic read failure') } })
    const r = await fetch(`${s.origin()}/wizard/v1/sent?limit=100`, { headers: s.ownerHeaders })
    expect(r.status).toBe(200)
    const { rows } = await r.json()
    expect(rows).toHaveLength(6)
    expect(rows.some((x: any) => 'thread_archived' in x || 'thread_hidden' in x)).toBe(false)
  })
})
