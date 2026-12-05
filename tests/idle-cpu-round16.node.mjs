// Issue 761, round 16: a routed agent's open chat is re-read every few seconds by each open window, as the main agent's
// is, but only the main agent's answer was kept, so every read of a routed chat ran every history projection again
// (the live box: ~61 history reads a minute, its main-agent memo counters barely moving). Routed reads now keep the
// finished answer while the agent's page and everything else it is built from are unchanged, and a new message, a new
// turn or a sweep card still shows on the very next read.
import test from 'node:test'
import assert from 'node:assert/strict'
import { scene, post } from '../qa/agent-parity/fixture.mjs'
import { routedHistoryMemoStats } from '../server/history-memo.mjs'

const status = (state, ask) => `[WIZARD_STATUS_V1]${JSON.stringify({ state, ask })}[/WIZARD_STATUS_V1]`

for (const kind of ['container', 'host-profile', 'restricted']) {
  test(`${kind}: an unchanged routed chat is answered from the memo, and every change shows on the next read`, { timeout: 60000 }, async (t) => {
    const s = await scene(kind)
    t.after(() => s.close())
    const id = 'wizard_round16_long'
    assert.equal((await s.request('/api/sessions', post({ id, source: 'wizard-mobile' }))).status, 201)
    const row = s.sessions.get(id), at = Math.floor(Date.now() / 1000) - 3600
    for (let i = 0; i < 120; i++) row.messages.push({ id: `r16-${i}`, role: i % 2 ? 'assistant' : 'user',
      content: i % 2 ? `Synthetic answer ${i}\n${status('done', `Synthetic task ${i}`)}` : `Synthetic question ${i}`, timestamp: at + i })
    const path = `/api/sessions/${id}/messages?order=oldest&limit=500&offset=0&include_compacted=true&view=wizard`
    const read = async (headers = {}) => { const r = await s.request(path, { headers }); return { status: r.status, etag: r.headers.get('etag'), text: await r.text() } }

    const first = await read()
    assert.equal(first.status, 200)
    assert.ok(first.etag, 'a routed open-chat answer carries an ETag')
    assert.match(first.text, /Synthetic answer 119/)
    assert.doesNotMatch(first.text, /WIZARD_STATUS_V1/, 'status markers are still projected')
    const before = { ...routedHistoryMemoStats }
    for (let i = 0; i < 5; i++) assert.equal((await read()).text, first.text, 'an unchanged chat reads the same')
    assert.equal(routedHistoryMemoStats.hits - before.hits, 5, 'the five re-reads were served from the memo')
    const again = await read({ 'If-None-Match': first.etag })
    assert.equal(again.status, 304)
    assert.equal(again.text, '')

    // A new reply upstream: the next read shows it, even to a window holding the old ETag.
    row.messages.push({ id: 'r16-new', role: 'assistant', content: `Synthetic brand new routed reply\n${status('needs_you', 'Synthetic approve?')}`, timestamp: at + 500 })
    const fresh = await read({ 'If-None-Match': first.etag })
    assert.equal(fresh.status, 200)
    assert.match(fresh.text, /Synthetic brand new routed reply/)
    assert.notEqual(fresh.etag, first.etag)
    assert.equal((await read()).text, fresh.text)

    // A turn into the chat: the read still answers, and an unchanged running chat reads the same.
    assert.equal((await s.request('/v1/runs', post({ session_id: id, input: 'Synthetic running routed turn' }))).status, 202)
    const running = await read()
    assert.equal(running.status, 200)
    assert.match(running.text, /Synthetic running routed turn/, 'the owner\u2019s new turn shows on the next read')
    assert.equal((await read()).text, running.text)

  })
}

test('the same chat id under another path or agent is never answered from another key', { timeout: 60000 }, async (t) => {
  const s = await scene('container')
  t.after(() => s.close())
  const id = 'wizard_round16_pages'
  assert.equal((await s.request('/api/sessions', post({ id, source: 'wizard-mobile' }))).status, 201)
  const row = s.sessions.get(id), at = Math.floor(Date.now() / 1000) - 600
  for (let i = 0; i < 30; i++) row.messages.push({ id: `p-${i}`, role: i % 2 ? 'assistant' : 'user', content: `Synthetic page row ${i}`, timestamp: at + i })
  const page = async offset => JSON.parse(await (await s.request(`/api/sessions/${id}/messages?order=oldest&limit=10&offset=${offset}&include_compacted=true&view=wizard`)).text())
  const rows = async offset => (await page(offset)).data.map(m => m.content)
  for (let round = 0; round < 2; round++) {
    assert.deepEqual(await rows(0), Array.from({ length: 10 }, (_, i) => `Synthetic page row ${i}`))
    assert.deepEqual(await rows(10), Array.from({ length: 10 }, (_, i) => `Synthetic page row ${i + 10}`))
    assert.deepEqual(await rows(20), Array.from({ length: 10 }, (_, i) => `Synthetic page row ${i + 20}`))
  }
})

test('a file the page names in the agent home, also with spaces in its name, rebuilds the page when it changes', { timeout: 60000 }, async (t) => {
  const { writeFileSync, mkdirSync } = await import('node:fs')
  const { join } = await import('node:path')
  const s = await scene('container')
  t.after(() => s.close())
  const id = 'wizard_round16_files'
  assert.equal((await s.request('/api/sessions', post({ id, source: 'wizard-mobile' }))).status, 201)
  mkdirSync(join(s.agentHome, 'cache', 'documents'), { recursive: true })
  const file = join(s.agentHome, 'cache', 'documents', 'my report.md')
  writeFileSync(file, '# Synthetic report\n')
  const at = Math.floor(Date.now() / 1000) - 600
  s.sessions.get(id).messages.push({ id: 'f-1', role: 'user', content: 'Synthetic send the report', timestamp: at },
    { id: 'f-2', role: 'assistant', content: 'Synthetic report ready.\n\nMEDIA:/opt/data/cache/documents/my report.md', timestamp: at + 1 })
  const path = `/api/sessions/${id}/messages?order=oldest&limit=500&offset=0&include_compacted=true&view=wizard`
  const read = async () => { const r = await s.request(path); assert.equal(r.status, 200); return r.text() }
  const first = await read()
  const hits = routedHistoryMemoStats.hits
  assert.equal(await read(), first)
  assert.equal(routedHistoryMemoStats.hits - hits, 1, 'an unchanged page with a file is served from the memo')
  writeFileSync(file, '# Synthetic report, rewritten by the agent\n')
  const misses = routedHistoryMemoStats.misses
  await read()
  assert.equal(routedHistoryMemoStats.misses - misses, 1, 'the rewritten file rebuilds the page')
})
