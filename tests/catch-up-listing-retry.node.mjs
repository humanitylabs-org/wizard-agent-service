// Issue 891: one transient Hermes 5xx on the chat listing (GET /api/sessions) must not empty "Catch me up". The
// listing is retried (with a short backoff) before the catch-up says the chat list or Sent can't be read, and the
// chat read and the Sent read share one listing. Synthetic threads only.
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { scene, post } from '../qa/agent-parity/fixture.mjs'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const UNAVAILABLE = JSON.stringify({ error: { message: 'Session database unavailable', code: 'session_db_unavailable' } })

// `failures`: how many /api/sessions listing pages answer 503 before Hermes answers again.
const boot = ({ failures = 1, status = 503, retryAfter = null } = {}) => {
  const listings = []
  let left = failures
  return scene('main', ({ root }) => {
    mkdirSync(root, { recursive: true })
    const now = Date.now()
    const rows = [0, 1].map(n => ({ id: `sent_891_${n}`, idempotency_key: null, at: now - (n + 2) * 3600_000, source: 'typed', agent: 'hermes',
      text: `Synthetic task ${n}`, route: 'agent', decided_by: 'owner_words', rules_matched: ['typed'], model: '', tags: [], urgent: false,
      correction_id: null, thread_id: `wizard_891_sent_${n}`, record_id: null, run_key: `p891-${n}`, routed_at: now - (n + 2) * 3600_000 }))
    writeFileSync(join(root, 'sent-log.json'), JSON.stringify({ schema: 1, rows, check: null }))
    const flaky = async (url, init) => {
      const u = new URL(String(url))
      if ((init?.method ?? 'GET') === 'GET' && u.pathname === '/api/sessions' && u.searchParams.has('offset')
        // Issue 931: a listing reads each chat source; its api_server page stands for the listing.
        && (u.searchParams.get('source') ?? 'api_server') === 'api_server') {
        listings.push(performance.now())
        if (left > 0) {
          left -= 1
          return new Response(UNAVAILABLE, { status, headers: { 'content-type': 'application/json', ...(retryAfter ? { 'retry-after': retryAfter } : {}) } })
        }
      }
      return fetch(url, init)
    }
    return { agentInboxStatePath: join(root, 'agent-inbox.json'), pagesRoot: join(root, 'Pages'), pagesGitDir: join(root, 'pages-history.git'), pagesWatch: false,
      fetchImpl: flaky }
  }).then(s => Object.assign(s, { listings }))
}

const dispatchedTo = (s, thread) => s.seen.filter(r => r.method === 'POST' && r.path.endsWith('/v1/runs') && r.body?.session_id === thread)

async function catchUp(s, thread) {
  // Two answered chats in the last 7 days: what the catch-up should report.
  for (const n of [0, 1]) {
    const id = `wizard_891_sent_${n}`
    assert.equal((await s.request('/api/sessions', post({ id, source: 'wizard-mobile' }))).status, 201)
    const row = s.sessions.get(id), t = Date.now() / 1000 - 3600 * (n + 1)
    Object.assign(row, { hidden: false, title: `Synthetic chat ${n}`, updated_at: t + 1 })
    row.messages = [{ role: 'user', content: `Synthetic task ${n}`, timestamp: t }, { role: 'assistant', content: `Synthetic answer ${n}`, timestamp: t + 1, finish_reason: 'stop' }]
  }
  assert.equal((await s.request('/api/sessions', post({ id: thread, source: 'wizard-mobile' }))).status, 201)
  s.listings.length = 0
  const first = await s.request('/v1/runs', post({ session_id: thread, input: 'catch me up' }))
  assert.equal(first.status, 202, await first.clone().text())
  const admitted = await first.json()
  let sent = []
  for (let n = 0; n < 60 && !sent.length; n++) {
    await sleep(300)
    await s.request(`/v1/runs/${admitted.run_id}`)
    sent = dispatchedTo(s, thread)
  }
  assert.equal(sent.length, 1, 'the turn reaches the agent')
  return String(sent[0].body.instructions || '')
}

test('one 503 "Session database unavailable" on the listing: the catch-up still has chats and Sent, no failure line', { timeout: 60_000 }, async () => {
  const s = await boot({ failures: 1 })
  try {
    const instructions = await catchUp(s, 'wizard_891_catchup')
    assert.ok(instructions.includes('End step one with this one button row'), 'the run carries the catch-up')
    assert.ok(!instructions.includes('The chat list could not be read'), 'no chat-list failure line')
    assert.ok(!instructions.includes('the Sent list could not be read'), 'no Sent failure line')
    assert.ok(!instructions.includes('could not read his chats and agent inbox'), 'not the unread note')
    // Both answered chats are read and reported (Smart inbox keeps them in Inbox here, so they are chats, not Sent),
    // and the Sent section is built from the same listing.
    for (const n of [0, 1]) assert.ok(instructions.includes(`id wizard_891_sent_${n} | "Synthetic chat ${n}"`), `chat ${n} listed`)
    assert.ok(instructions.includes('Finished chats in Sent (any age'), 'the Sent section is there')
    // Retried once after a short backoff (0.5 to 1 s), and the chat read and the Sent read shared that listing.
    assert.equal(s.listings.length, 2, `listing pages read: ${s.listings.length}`)
    const gap = s.listings[1] - s.listings[0]
    assert.ok(gap >= 450 && gap < 2500, `backoff ${Math.round(gap)} ms`)
  } finally { await s.close() }
})

test('a listing that keeps failing is tried three times, then the catch-up says so honestly', { timeout: 60_000 }, async () => {
  const s = await boot({ failures: 1000 })
  try {
    const instructions = await catchUp(s, 'wizard_891_catchup_down')
    assert.ok(instructions.includes('The chat list could not be read right now'), 'chat-list failure line')
    assert.ok(instructions.includes('the Sent list could not be read right now'), 'Sent failure line')
    assert.equal(s.listings.length, 3, 'one shared listing, tried three times')
  } finally { await s.close() }
})

test('Retry-After from Hermes is respected (capped) before the listing is asked again', { timeout: 60_000 }, async () => {
  const s = await boot({ failures: 1, status: 502, retryAfter: '2' })
  try {
    const instructions = await catchUp(s, 'wizard_891_catchup_after')
    assert.ok(!instructions.includes('The chat list could not be read'), 'no chat-list failure line')
    assert.equal(s.listings.length, 2)
    assert.ok(s.listings[1] - s.listings[0] >= 1900, `waited ${Math.round(s.listings[1] - s.listings[0])} ms`)
  } finally { await s.close() }
})
