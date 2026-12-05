// Issue 761, round 17: the live box served ~61 history reads a minute while neither history memo counted any of them.
// A routed agent in a sandboxed container (the private agent: its home is unreadable to the Service, so each file a
// chat names is copied out through the runtime) rebuilt the whole page on every read, uncounted, whenever one copy was
// more than 20 s old, and forever once the agent had deleted that file. The kept answer now names each copy by size and
// inode, an old copy is refreshed first, the same bytes keep the copy, and a rewritten file still shows on that read.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, statSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { scene, post } from '../qa/agent-parity/fixture.mjs'
import { historyMemoStats, routedHistoryMemoStats } from '../server/history-memo.mjs'

const files = new Map()
let fetches = 0
const runtime = {
  place: async () => ({ verified: true, path: '/opt/data/inbox/synthetic' }),
  fetch: async (_agent, { path }) => {
    fetches++
    const bytes = files.get(path)
    if (!bytes) throw new Error('not found')
    return { verified: true, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), data_base64: bytes.toString('base64') }
  },
}
const settle = () => new Promise(resolve => setTimeout(resolve, 50))

// Main has no agent home to name, and a host profile's home is read in place (no copies); both are covered below.
for (const kind of ['container', 'restricted']) test(`${kind}: a sandboxed agent\u2019s open chat naming files is served from the memo, also once a copy is old or its file is gone`, { timeout: 60000 }, async (t) => {
  files.clear(); fetches = 0
  const s = await scene(kind, { agentRuntime: runtime })
  const id = `wizard_round17_sandboxed_${kind}`
  assert.equal((await s.request('/api/sessions', post({ id, source: 'wizard-mobile' }))).status, 201)
  const row = s.sessions.get(id), at = Math.floor(Date.now() / 1000) - 3600
  for (const n of [0, 1, 2]) files.set(`/opt/data/work/out-${n}.md`, Buffer.from(`# Synthetic file ${n}\n`))
  for (let i = 0; i < 60; i++) row.messages.push({ id: `r17-${i}`, role: i % 2 ? 'assistant' : 'user',
    content: i % 2 ? `Synthetic answer ${i}, wrote /opt/data/work/out-${i % 3}.md\n\nMEDIA:/opt/data/work/out-${i % 3}.md` : `Synthetic question ${i}`, timestamp: at + i })
  chmodSync(s.agentHome, 0o000) // owned by the sandbox uid on a box: unreadable to the Service
  t.after(async () => { chmodSync(s.agentHome, 0o700); await s.close() })
  const mirror = join(s.root, 'os', 'agents', s.id, 'wizard-artifacts', 'mirror', 'work')
  const age = () => { const old = new Date(Date.now() - 60_000); for (const n of [0, 1, 2]) utimesSync(join(mirror, `out-${n}.md`), old, old) }
  const path = `/api/sessions/${id}/messages?order=oldest&limit=500&offset=0&include_compacted=true&view=wizard`
  const read = async () => { const r = await s.request(path); assert.equal(r.status, 200); return r.text() }

  await read()
  assert.equal(fetches, 3, 'the three named files were copied out through the runtime')
  const first = await read() // built once more, now naming the copies
  const inode = statSync(join(mirror, 'out-0.md')).ino

  // Every copy is old: the copies are read through the runtime again, and the answer is still served from the memo.
  age()
  let before = { ...routedHistoryMemoStats }
  assert.equal(await read(), first)
  await settle()
  assert.equal(routedHistoryMemoStats.hits - before.hits, 1, 'an old copy no longer turns the memo off')
  assert.equal(fetches, 6, 'the old copies were read through the runtime again')
  assert.equal(statSync(join(mirror, 'out-0.md')).ino, inode, 'the same bytes keep the copy')
  before = { ...routedHistoryMemoStats }
  for (let i = 0; i < 5; i++) assert.equal(await read(), first)
  assert.equal(routedHistoryMemoStats.hits - before.hits, 5)
  assert.equal(routedHistoryMemoStats.skipped - before.skipped, 0)

  // The agent deleted one file: its copy stays old for good, and the chat is still answered from the memo.
  files.delete('/opt/data/work/out-1.md')
  age()
  before = { ...routedHistoryMemoStats }
  for (let i = 0; i < 5; i++) { assert.equal(await read(), first); await settle() }
  assert.equal(routedHistoryMemoStats.hits - before.hits, 5, 'a file gone from the agent never rebuilds every read (the box: hits 0, misses 0)')

  // The agent rewrote a file: the refresh renames the new copy in and this same read builds the page again.
  files.set('/opt/data/work/out-2.md', Buffer.from('# Synthetic file 2, rewritten by the agent\n'))
  age()
  before = { ...routedHistoryMemoStats }
  await read()
  assert.equal(routedHistoryMemoStats.misses - before.misses, 1, 'the rewritten file rebuilds the page on the very next read')
  assert.equal(routedHistoryMemoStats.hits - before.hits, 0)
})

test('host-profile: a page naming files in the readable home is served from the memo until a file changes', { timeout: 60000 }, async (t) => {
  const { writeFileSync, mkdirSync } = await import('node:fs')
  const s = await scene('host-profile')
  t.after(() => s.close())
  const id = 'wizard_round17_profile_files'
  assert.equal((await s.request('/api/sessions', post({ id, source: 'wizard-mobile' }))).status, 201)
  mkdirSync(join(s.agentHome, 'work'), { recursive: true })
  const file = join(s.agentHome, 'work', 'notes.md')
  writeFileSync(file, '# Synthetic notes\n')
  const at = Math.floor(Date.now() / 1000) - 600
  s.sessions.get(id).messages.push({ id: 'h-1', role: 'user', content: 'Synthetic write the notes', timestamp: at },
    { id: 'h-2', role: 'assistant', content: `Synthetic notes ready.\n\nMEDIA:${file}`, timestamp: at + 1 })
  const path = `/api/sessions/${id}/messages?order=oldest&limit=500&offset=0&include_compacted=true&view=wizard`
  const read = async () => { const r = await s.request(path); assert.equal(r.status, 200); return r.text() }
  const first = await read()
  let before = { ...routedHistoryMemoStats }
  for (let i = 0; i < 3; i++) assert.equal(await read(), first)
  assert.equal(routedHistoryMemoStats.hits - before.hits, 3)
  assert.equal(routedHistoryMemoStats.skipped - before.skipped, 0)
  writeFileSync(file, '# Synthetic notes, rewritten by the agent\n')
  before = { ...routedHistoryMemoStats }
  await read()
  assert.equal(routedHistoryMemoStats.misses - before.misses, 1, 'the rewritten file rebuilds the page')
})

test('history reads the memo does not cover are counted, on every kind', { timeout: 120000 }, async (t) => {
  for (const kind of ['main', 'host-profile', 'container', 'restricted']) {
    const s = await scene(kind)
    try {
      const id = `wizard_round17_counts_${kind}`
      assert.equal((await s.request('/api/sessions', post({ id, source: 'wizard-mobile' }))).status, 201)
      s.sessions.get(id).messages.push({ id: 'c-1', role: 'user', content: 'Synthetic counted question', timestamp: Math.floor(Date.now() / 1000) - 60 })
      const stats = kind === 'main' ? historyMemoStats : routedHistoryMemoStats
      const before = { ...stats }, reads = historyMemoStats.reads
      assert.equal((await s.request(`/api/sessions/${id}/messages`)).status, 200)
      // Round 20: a read without view=wizard is kept by the memo too now, and counted as bare (not plain).
      assert.equal(stats.plain - before.plain, 0, `${kind}: a read without view=wizard is no longer left uncovered`)
      assert.equal(stats.bare - before.bare, 1, `${kind}: a read without view=wizard is counted as bare`)
      assert.equal((await s.request(`/api/sessions/${id}/messages?view=wizard`)).status, 200)
      assert.equal(historyMemoStats.reads - reads, 2, `${kind}: every history read reaching the proxy is counted`)
    } finally { await s.close() }
  }
})
