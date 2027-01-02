// Issue 1106: an ask that says the owner has nothing to do is an update (fyi), never Needs you.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scene, kinds } from '../qa/agent-parity/fixture.mjs'
import { normalizeStatus, statusInstructions, withSmartInbox } from '../server/thread-status.mjs'
import { ThreadItemStore, normalizeItems } from '../server/thread-items.mjs'
import { AgentInboxStore } from '../server/agent-inbox.mjs'
import { parseReaderReply } from '../server/result-reader.mjs'

const KEYBOARD = 'Nothing to do yet; prep starts after version 2 ships'
const SHIP = 'Phone update for everyone is ready. Reply ship to send it'
const tag = status => `Ok.\n[WIZARD_STATUS_V1]${JSON.stringify(status)}[/WIZARD_STATUS_V1]`

for (const kind of kinds) test(`no Needs you for a nothing-to-do ask, new or carried, through ${kind} HTTP`, async () => {
  const s = await scene(kind, {})
  const now = Date.now() / 1000
  const user = { role: 'user', content: 'How is the keyboard going?', timestamp: now - 300 }
  const reply = (status, ago) => ({ role: 'assistant', content: tag(status), timestamp: now - ago })
  const threads = {
    fresh: [user, reply({ state: 'needs_you', ask: KEYBOARD }, 200)],
    carried: [user, reply({ state: 'needs_you', ask: KEYBOARD }, 200), reply({ state: 'fyi', ask: 'Version 2 is building' }, 100)],
    item: [user, reply({ state: 'fyi', ask: 'Version 2 is building', items: [{ id: 'prep', title: 'Nothing to do yet', state: 'needs_you' }] }, 200)],
    real: [user, reply({ state: 'needs_you', ask: SHIP }, 200), reply({ state: 'fyi', ask: 'Version 2 is building' }, 100)],
    other: [user, reply({ state: 'needs_you', ask: KEYBOARD, items: [{ id: 'ship', title: 'Phone update', ask: 'Reply ship to send it', state: 'needs_you' }] }, 200)],
  }
  for (const [id, messages] of Object.entries(threads)) s.sessions.set(`wizard_1106_${id}`, { id: `wizard_1106_${id}`, source: 'wizard-mobile', title: 'Keyboard', created_at: now - 400, messages })
  try {
    for (const view of ['', '&view=list']) {
      const response = await s.request(`/api/sessions?limit=100${view}`)
      assert.equal(response.status, 200)
      const rows = (await response.json()).data
      const shown = id => { const row = rows.find(r => r.id === `wizard_1106_${id}`), a = row.wizard_attention ?? row.attention; return [a?.state, a?.ask] }
      assert.deepEqual(shown('fresh'), ['fyi', KEYBOARD], `${kind}${view}`)
      assert.deepEqual(shown('carried'), ['fyi', 'Version 2 is building'], `${kind}${view}: an earlier one is not carried`)
      assert.deepEqual(shown('item'), ['fyi', 'Version 2 is building'], `${kind}${view}: nor is a tracker item`)
      assert.deepEqual(shown('real'), ['needs_you', SHIP], `${kind}${view}: a real ask still carries`)
      assert.deepEqual(shown('other'), ['needs_you', 'Reply ship to send it'], `${kind}${view}: the open item is the ask`)
    }
  } finally { await s.close() }
})

test('the status line: nothing to do is fyi, a real step stays needs_you', () => {
  const state = (ask, more = {}) => normalizeStatus({ state: 'needs_you', ask, ...more }).state
  assert.equal(state(KEYBOARD), 'fyi')
  assert.equal(state('Nothing needed from you'), 'fyi')
  assert.equal(state(SHIP), 'needs_you')
  // The step is past the 140 characters the chat list keeps: it still counts.
  assert.equal(state(`Nothing to do on the server. ${'The long story of it. '.repeat(7)}Reply ship to send it`), 'needs_you')
  // Answer choices or a confirm gate wait on the owner whatever the words say.
  assert.equal(state('Waiting on Glenn', { options: { chase: 'Chase Glenn' } }), 'needs_you')
  assert.equal(state('Nothing to do yet', { confirm: true }), 'needs_you')
  assert.equal(normalizeStatus({ state: 'done', ask: 'Nothing needed from you' }).state, 'done')
})

test('tracker items: the ask decides, then the title', () => {
  const state = item => normalizeItems([{ id: 'a', state: 'needs_you', ...item }])[0].state
  assert.equal(state({ title: 'Nothing to do yet' }), 'fyi')
  assert.equal(state({ title: 'Android keyboard', ask: KEYBOARD }), 'fyi')
  assert.equal(state({ title: 'Nothing to do yet', ask: 'Version 2 is building' }), 'fyi')
  assert.equal(state({ title: 'Nothing to do yet', ask: 'Reply go to start it' }), 'needs_you')
  assert.equal(state({ title: 'Phone update', ask: 'Reply ship to send it' }), 'needs_you')
  assert.equal(state({ title: 'Pick a layout' }), 'needs_you')
  // Read twice (the status line, then the ledger), also with a title the tracker clips; an agent's own fyi is ignored.
  const once = normalizeItems([{ id: 'a', state: 'needs_you', title: KEYBOARD }])
  assert.equal(once[0].state, 'fyi')
  assert.deepEqual(normalizeItems(once), once)
  assert.deepEqual(normalizeItems([{ id: 'a', state: 'fyi', title: 'Phone update' }]), [])
})

test('the tracker files it as done and seen, also what was saved before', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nothing-1106-'))
  try {
    const path = join(dir, 'items.json')
    const store = new ThreadItemStore(path)
    store.ingest('hermes', 't', { items: [{ id: 'prep', title: 'Android keyboard', ask: 'Reply go to start it', state: 'needs_you' }, { id: 'ship', title: 'Reply ship to send it', state: 'needs_you' }], at: 100 })
    assert.equal(store.counts('hermes', 't').needs_you, 2)
    store.ingest('hermes', 't', { items: [{ id: 'prep', title: 'Android keyboard', ask: KEYBOARD, state: 'needs_you' }], at: 200 })
    const prep = s => s.list('hermes', 't').find(item => item.id === 'prep')
    assert.deepEqual([prep(store).state, prep(store).seen], ['done', true])
    const saved = JSON.parse(readFileSync(path, 'utf8'))
    Object.assign(saved.threads['hermes/t'].items.prep, { state: 'needs_you', seen_at: 0 })
    writeFileSync(path, JSON.stringify(saved))
    const again = new ThreadItemStore(path)
    assert.deepEqual([prep(again).state, prep(again).seen], ['done', true])
    assert.equal(again.list('hermes', 't').find(item => item.id === 'ship').state, 'needs_you')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the agent inbox and its result reader file it as an update, also what was saved before', () => {
  const read = (ask, options) => parseReaderReply(JSON.stringify({ kind: 'needs_you', urgent: false, ask, options })).kind
  assert.equal(read(KEYBOARD), 'fyi')
  assert.equal(read(SHIP), 'needs_you')
  assert.equal(read('Waiting on Glenn', { chase: 'Chase Glenn' }), 'needs_you')
  const dir = mkdtempSync(join(tmpdir(), 'nothing-1106-'))
  try {
    const path = join(dir, 'inbox.json')
    const store = new AgentInboxStore(path)
    const file = (thread, ask) => {
      store.capture({ agent: 'hermes', thread_id: thread, title: `Synthetic ${thread}`, utterance: 'Synthetic' }, { ready: true })
      return store.noteRun('hermes', thread, { id: thread, status: 'completed', output: tag({ state: 'needs_you', ask }) }).kind
    }
    assert.equal(file('wizard_keyboard_1', KEYBOARD), 'fyi')
    assert.equal(file('wizard_phone_1', SHIP), 'needs_you')
    const saved = JSON.parse(readFileSync(path, 'utf8'))
    for (const r of Object.values(saved.records)) if (r.thread_id === 'wizard_keyboard_1') Object.assign(r, { kind: 'needs_you', ask: KEYBOARD, last_update: KEYBOARD })
    writeFileSync(path, JSON.stringify(saved))
    const kinds = Object.fromEntries(new AgentInboxStore(path).list().map(r => [r.thread_id, r.kind]))
    assert.deepEqual(kinds, { wizard_keyboard_1: 'fyi', wizard_phone_1: 'needs_you' })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('agents are told, with Smart inbox on or off and in both reply styles', () => {
  const rule = 'work waiting on a build, release, another person or a later step is fyi, never needs_you; an ask that says there is nothing to do is never needs_you'
  for (const style of ['wizard', 'own']) for (const smart of [false, true]) assert.ok(withSmartInbox(statusInstructions(style), smart).includes(rule), `${style} ${smart}`)
})
