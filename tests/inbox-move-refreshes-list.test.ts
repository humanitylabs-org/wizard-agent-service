// humanitylabs-org/wizard-ux#2816: Send to inbox and Open hide or show a chat in Hermes directly, past the proxy write
// that refreshes the Chats list. The cached listing (canonical sessions, 30 s) and the list snapshot still listed a
// chat just sent to the inbox, and left out one just opened, for up to minutes, so the shell put the row back (its
// Undo went with it) or showed it nowhere. Each move now refreshes the listing before it answers.
import { expect, it } from 'vitest'
import { scene, owner } from '../qa/agent-parity/fixture.mjs'

for (const listCacheMode of ['on', 'off']) it(`the Chats list follows Send to inbox and Open at once (list cache ${listCacheMode})`, async () => {
  const s: any = await scene('main', { agentInbox: true, fixtureHideHidden: true, canonicalSessionListing: process.env.CSL !== '0', listCacheMode })
  try {
    const t = Math.floor(Date.now() / 1000) - 600
    s.sessions.set('wizard_meet_1', { id: 'wizard_meet_1', title: 'Meet Wiz', source: 'wizard-mobile', created_at: t, messages: [{ role: 'user', timestamp: t + 1, content: 'hello' }, { role: 'assistant', timestamp: t + 2, content: 'Hi, I am Wiz.' }] })
    const list = async () => {
      const r = await fetch(`${s.origin()}/wizard/hermes/api/sessions?view=list&window=archive-50&limit=100&offset=0&include_children=false`, { headers: { ...owner, Connection: 'close' } })
      expect(r.status).toBe(200)
      return ((await r.json()).data || []).map((row: any) => row.id)
    }
    const move = async (kind: string) => {
      const r = await fetch(`${s.origin()}/wizard/v1/agent-inbox/${kind}`, { method: 'POST', headers: { ...owner, 'content-type': 'application/json', Connection: 'close' }, body: JSON.stringify({ thread_id: 'wizard_meet_1', title: 'Meet Wiz' }) })
      expect(r.status).toBe(200)
    }
    expect(await list()).toContain('wizard_meet_1')
    expect(await list()).toContain('wizard_meet_1') // (warm: the listing and the snapshot are cached now)
    await move('send')
    expect(s.sessions.get('wizard_meet_1').hidden).toBe(true)
    expect(await list()).not.toContain('wizard_meet_1')
    await move('open')
    expect(s.sessions.get('wizard_meet_1').hidden).toBe(false)
    expect(await list()).toContain('wizard_meet_1')
  } finally { await s.close() }
})
