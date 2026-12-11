// Issue 928: a chat the owner sent to the inbox (Send to inbox) is hidden in Hermes. The agent's thread search must
// still find it, marked `background: true`, so the agent never tells the owner the chat is gone. A worker thread the
// owner never saw (no Send to inbox) stays out of the search. fixtureHideHidden: like stock Hermes, /api/sessions lists
// no hidden thread, so the Service reads the sent ones one by one.
import { expect, it } from 'vitest'
import { scene, owner } from '../qa/agent-parity/fixture.mjs'
import { AgentInboxStore } from '../server/agent-inbox.mjs'

for (const hideHidden of [true, false]) it(`spaces_search_threads finds a chat sent to the inbox, marked background, and still skips plain hidden threads (listing ${hideHidden ? 'without' : 'with'} hidden rows)`, async () => {
  const s: any = await scene('main', { agentBridge: true, bridgeWriteSkills: false, mcpToken: 'parity-main-gateway', agentGatewayUrl: 'http://gateway/wizard/mcp', agentInbox: true, fixtureHideHidden: hideHidden })
  try {
    s.sessions.set('wizard_meet_1', { id: 'wizard_meet_1', title: 'Meet Wiz', source: 'wizard-mobile', created_at: 1, messages: [{ role: 'user', timestamp: 2, content: 'hello' }, { role: 'assistant', timestamp: 3, content: 'Hi, I am Wiz.' }] })
    s.sessions.set('wizard_worker_1', { id: 'wizard_worker_1', title: 'Meet the worker', source: 'wizard-mobile', created_at: 1, hidden: true, messages: [{ role: 'assistant', timestamp: 2, content: 'done' }] })
    const sent = await fetch(`${s.origin()}/wizard/v1/agent-inbox/send`, { method: 'POST', headers: { ...owner, 'content-type': 'application/json', Connection: 'close' }, body: JSON.stringify({ thread_id: 'wizard_meet_1' }) })
    expect(sent.status).toBe(200)
    expect(s.sessions.get('wizard_meet_1').hidden).toBe(true)
    const search = async (query: string) => {
      const r = await s.agentMcp('tools/call', { name: 'spaces_search_threads', arguments: { query } })
      const result = (await r.json()).result
      expect(result.isError).not.toBe(true)
      return JSON.parse(result.content[0].text)
    }
    const found = await search('Meet')
    expect(found.threads).toEqual([{ id: 'wizard_meet_1', title: 'Meet Wiz', subject: expect.any(String), archived: false, background: true }])
    expect((await search('')).threads.map((t: any) => t.id)).not.toContain('wizard_worker_1')
    // Open brings it back to Chats: no longer background.
    const opened = await fetch(`${s.origin()}/wizard/v1/agent-inbox/open`, { method: 'POST', headers: { ...owner, 'content-type': 'application/json', Connection: 'close' }, body: JSON.stringify({ thread_id: 'wizard_meet_1' }) })
    expect(opened.status).toBe(200)
    const back = await search('Meet')
    expect(back.threads).toHaveLength(1)
    expect(back.threads[0].background).toBeUndefined()
  } finally { await s.close() }
})

it('sentThreads lists only chats still in the background, skipping listed ones before the limit', () => {
  let t = Date.parse('2026-12-11T10:00:00Z')
  const store = new AgentInboxStore('', { now: () => (t += 1000) })
  store.sendToInbox('hermes', 'wizard_old_hidden', { title: 'Old hidden' })
  // 250 newer chats sent and opened again: none of them is in the background, so the old one is not pushed out.
  for (let i = 0; i < 250; i++) { store.sendToInbox('hermes', `wizard_reopened_${i}`, { title: `R${i}` }); store.openFromInbox('hermes', `wizard_reopened_${i}`) }
  expect(store.sentThreads('hermes')).toEqual(['wizard_old_hidden'])
  // Sent again after an Open: back in the background.
  store.sendToInbox('hermes', 'wizard_reopened_3', {})
  expect(store.sentThreads('hermes')).toEqual(['wizard_reopened_3', 'wizard_old_hidden'])
  // Listed ids are skipped before the limit.
  expect(store.sentThreads('hermes', { skip: new Set(['wizard_reopened_3']), limit: 1 })).toEqual(['wizard_old_hidden'])
  expect(store.sentThreads('other-agent')).toEqual([])
})
