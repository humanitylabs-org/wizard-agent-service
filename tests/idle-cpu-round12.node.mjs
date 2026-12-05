// Issue 761, round 12: the live box's own profile (GET /wizard/list-cache speed.windows, 5 Dec) named two pieces of quiet
// CPU that grew with how long the box had been used:
//  - every Chats list decoration asked state.db again for the first owner request of each chat that has none visible
//    (its first 50 owner rows are machine notes), up to 50 long rows a chat (`readHermesFirstRequests` under `apply`);
//  - every run poll (about one a second while a chat is Working) copied and searched the whole model-route journal,
//    which keeps every model-locked send for its idempotency key (`fetch locked-run-bridge.mjs`).
// These pin both: the empty answer is read once while the thread in state.db is unchanged and again when it moves, and a run poll
// finds its journal entry without walking the journal, with exactly the answers as before.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChannelStore } from '../server/channel-store.mjs'
import { createAutoTagger } from '../server/auto-tags.mjs'
import { LockedRunBridge } from '../server/locked-run-bridge.mjs'

const thread = n => `wizard_17957000000${String(n).padStart(2, '0')}_aaaaaaaaaaaa`

function tagger(firstMessage, firstMark) {
  const dir = mkdtempSync(join(tmpdir(), 'r12-tags-'))
  const store = createChannelStore(join(dir, 'channels.sqlite')); store.migrateTags()
  store.create({ name: 'Synthetic reports' })
  const t = createAutoTagger({ store: () => store, on: () => true, firstMessage, firstMark, log: () => {} })
  return { t, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }) } }
}

test('a chat with no visible first request is read from state.db once while the thread is unchanged', () => {
  const reads = []
  let mark = '60:7001:60'
  const { t, close } = tagger((agent, id) => { reads.push(id); return '' }, () => mark)
  try {
    const row = { id: thread(1), title: 'Synthetic chat', preview: 'Synthetic latest words', message_count: 60 }
    for (let i = 0; i < 5; i++) t.apply('hermes', row.id, null, { ...row })
    assert.equal(reads.length, 1, 'one state.db read for five decorations of the same thread')
    // Anything written to the thread (even while the listing row still says the same) moves the mark: read again.
    mark = '61:7002:61'
    t.apply('hermes', row.id, null, { ...row })
    assert.equal(reads.length, 2)
    t.apply('hermes', row.id, null, { ...row })
    assert.equal(reads.length, 2)
  } finally { close() }
})

test('the first request that arrives later is found at once; without a mark every decoration reads, as before', () => {
  const reads = []
  let first = '', mark = '2:10:2'
  const { t, close } = tagger((agent, id) => { reads.push(id); return first }, () => mark)
  try {
    const row = { id: thread(2), title: 'Synthetic chat', preview: 'Synthetic latest words' }
    t.apply('hermes', row.id, null, { ...row }); t.apply('hermes', row.id, null, { ...row })
    assert.equal(reads.length, 1)
    first = 'Synthetic first request'; mark = '3:11:3'
    t.apply('hermes', row.id, null, { ...row })
    assert.equal(reads.length, 2)
    mark = '9:99:9'
    t.apply('hermes', row.id, null, { ...row })
    assert.equal(reads.length, 2, 'a visible first request never changes, so it is not read again')
  } finally { close() }
  const unmarked = []
  const plain = tagger((agent, id) => { unmarked.push(id); return '' }, () => '')
  try {
    const row = { id: thread(3), title: 'Synthetic chat', preview: 'Synthetic latest words' }
    for (let i = 0; i < 3; i++) plain.t.apply('hermes', row.id, null, { ...row })
    assert.equal(unmarked.length, 3)
  } finally { plain.close() }
})

test('a run poll finds its model-route journal entry without walking the journal, with the same answers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'r12-locked-'))
  try {
    const statePath = join(dir, 'model-locked-admissions.json')
    const entries = []
    for (let i = 0; i < 5000; i++) entries.push([`key${i}`, { sessionId: `wizard_r12_${i}`, session_id: `wizard_r12_${i}`, agent_id: 'hermes', model: 'synthetic-model', provider: 'synthetic', runId: `run_r12_${i}`, state: 'running', createdAt: i }])
    writeFileSync(statePath, JSON.stringify(entries))
    const bridge = new LockedRunBridge({ origin: 'http://127.0.0.1:8865', statePath, log: () => {},
      fetchImpl: async url => new Response(JSON.stringify({ id: url.split('/').at(-1), status: 'running', runtime: { model: 'other-model', provider: 'synthetic' } }), { headers: { 'Content-Type': 'application/json' } }) })
    // The entry's own route decides the answer exactly as before: a different observed model fails the run.
    const poll = async id => (await bridge.fetch(`http://127.0.0.1:8865/v1/runs/${id}`)).json()
    assert.equal((await poll('run_r12_4999')).status, 'failed')
    assert.equal((await poll('run_unknown')).status, 'running')
    assert.equal(bridge.isLockedRun('run_r12_10'), true)
    assert.equal(bridge.isLockedRun('run_unknown'), false)
    assert.equal(bridge.hasSession('wizard_r12_10'), true)
    assert.equal(bridge.hasSession('wizard_r12_none'), false)
    // Polls after the first walk nothing: the journal's values are not iterated again.
    const values = bridge.entries.values.bind(bridge.entries)
    let walks = 0
    bridge.entries.values = () => { walks++; return values() }
    for (let i = 0; i < 50; i++) await poll(`run_r12_${i}`)
    assert.equal(walks, 0)
    // A journal change (through save, as every change goes) is seen at once.
    bridge.entries.set('key_new', { sessionId: 'wizard_r12_new', runId: 'run_r12_new', model: 'synthetic-model', provider: 'synthetic' }); bridge.save()
    assert.equal(bridge.isLockedRun('run_r12_new'), true)
    bridge.entries.delete('key_new'); bridge.save()
    assert.equal(bridge.isLockedRun('run_r12_new'), false)
    assert.equal(bridge.hasSession('wizard_r12_new'), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a body with no protected location is passed on untouched; any spelling of one is still redacted', async () => {
  const { projectPrivateFilePaths } = await import('../server/private-file-projection.mjs')
  const root = '/srv/synthetic/inbox'
  const plain = Buffer.from(JSON.stringify({ data: [{ role: 'assistant', content: 'Synthetic reply \ud83d\ude00 with no location' }] }))
  assert.equal(projectPrivateFilePaths(plain, [root]), plain, 'same bytes, no parse and stringify')
  const python = Buffer.from('{"data": [{"role": "assistant", "content": "Synthetic \\ud83d\\ude00 caf\\u00e9"}]}')
  assert.equal(projectPrivateFilePaths(python, [root]), python)
  const spellings = [
    JSON.stringify({ content: `see ${root}/2026-01-01/a.txt` }),
    '{"content": "see \\/srv\\/synthetic\\/inbox\\/2026-01-01\\/a.txt"}',
    '{"content": "see \\u002fsrv\\u002fsynthetic\\u002finbox/2026-01-01/a.txt"}',
  ]
  for (const body of spellings) {
    const out = JSON.parse(projectPrivateFilePaths(Buffer.from(body), [root]).toString('utf8'))
    assert.equal(out.content, 'see [private attachment]', body)
  }
})
