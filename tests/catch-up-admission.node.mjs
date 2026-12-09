// Issue 889: "catch me up" is admitted as fast as any other message. The catch-up is built after the turn is admitted
// (the run waits on it), one build per thread (a resend joins it), and under a hard time budget whose note says how
// many Sent chats were not read. Synthetic threads only; every Hermes session read is slowed like a busy box.
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { scene, post } from '../qa/agent-parity/fixture.mjs'

const SENT = 600
const READ_MS = 400 // 600 Sent threads x 1 read each, 5 at a time: about 48 s of reads (the shell aborts a send at 45 s)
const sleep = ms => new Promise(r => setTimeout(r, ms))

const boot = (extra = {}, kind = 'main') => scene(kind, ({ root }) => {
  mkdirSync(root, { recursive: true })
  const now = Date.now()
  const rows = Array.from({ length: SENT }, (_, n) => ({ id: `sent_${String(n + 1).padStart(24, '0')}`, idempotency_key: null, at: now - (n + 2) * 3600_000,
    source: 'typed', agent: 'hermes', text: `Synthetic task ${n}`, route: 'agent', decided_by: 'owner_words', rules_matched: ['typed'], model: '', tags: [],
    urgent: false, correction_id: null, thread_id: `wizard_889_sent_${n}`, record_id: null, run_key: `p889-${n}`, routed_at: now - (n + 2) * 3600_000 }))
  writeFileSync(join(root, 'sent-log.json'), JSON.stringify({ schema: 1, rows, check: null }))
  const slow = async (url, init) => {
    const path = new URL(String(url)).pathname
    if ((init?.method ?? 'GET') === 'GET' && /^\/api\/sessions\/wizard_889_sent_/u.test(path)) await sleep(READ_MS)
    return fetch(url, init)
  }
  return { agentInboxStatePath: join(root, 'agent-inbox.json'), pagesRoot: join(root, 'Pages'), pagesGitDir: join(root, 'pages-history.git'), pagesWatch: false,
    fetchImpl: slow, ...extra }
})

const dispatchedTo = (s, thread) => s.seen.filter(r => r.method === 'POST' && r.path.endsWith('/v1/runs') && r.body?.session_id === thread)

test('"catch me up" with 600 Sent threads is admitted in under 3 s and its run gets the catch-up note', { timeout: 180_000 }, async () => {
  const s = await boot()
  try {
    const thread = 'wizard_889_catchup'
    assert.equal((await s.request('/api/sessions', post({ id: thread, source: 'wizard-mobile' }))).status, 201)
    const body = post({ session_id: thread, input: 'catch me up' })
    const started = performance.now()
    const first = await s.request('/v1/runs', body)
    const took = performance.now() - started
    assert.equal(first.status, 202, await first.clone().text())
    assert.ok(took < 3000, `admitted in ${Math.round(took)} ms`)
    const admitted = await first.json()
    // The shell's outbox resends the same message (same key) after a timeout: it joins the one admission and build.
    const again = await s.request('/v1/runs', body)
    assert.equal(again.status, 202)
    assert.equal(again.headers.get('idempotency-replayed'), 'true')
    assert.equal((await again.json()).run_id, admitted.run_id)
    // Not sent to the agent until the note is ready, then sent once, with the catch-up in it and no client retry.
    // The shell polls the run meanwhile (the fixture's queue has no poll timer of its own; a box's ticks every 1.5 s).
    let sent = []
    for (let n = 0; n < 120 && !sent.length; n++) {
      await sleep(500)
      const polled = await (await s.request(`/v1/runs/${admitted.run_id}`)).json()
      assert.notEqual(polled.status, 'failed', JSON.stringify(polled))
      sent = dispatchedTo(s, thread)
    }
    assert.equal(sent.length, 1, 'the turn reaches the agent once')
    const instructions = String(sent[0].body.instructions || '')
    assert.ok(instructions.includes('End step one with this one button row'), 'the run carries the catch-up')
    // The 25 s read budget ran out before all 600 were read: the note says how many were not.
    assert.match(instructions, /- \d+ older Sent chats were not checked this time; the next catch-up offers them\./u, 'it says how many were not read')
    await sleep(500)
    assert.equal(dispatchedTo(s, thread).length, 1, 'sent once')
  } finally { await s.close() }
})

test('a catch-up that is not built in time gives the run the honest "could not read" note, still with no client retry', { timeout: 120_000 }, async () => {
  const s = await boot({ catchUpWaitMs: 1_500 })
  try {
    const thread = 'wizard_889_catchup_late'
    assert.equal((await s.request('/api/sessions', post({ id: thread, source: 'wizard-mobile' }))).status, 201)
    const started = performance.now()
    const first = await s.request('/v1/runs', post({ session_id: thread, input: 'Catch me up.' }))
    assert.equal(first.status, 202)
    assert.ok(performance.now() - started < 3000)
    const admitted = await first.json()
    let sent = []
    for (let n = 0; n < 60 && !sent.length; n++) {
      await sleep(500)
      await s.request(`/v1/runs/${admitted.run_id}`)
      sent = dispatchedTo(s, thread)
    }
    assert.equal(sent.length, 1, 'the turn reaches the agent')
    assert.ok(performance.now() - started < 20_000, 'it did not wait for the whole build')
    const instructions = String(sent[0].body.instructions || '')
    assert.ok(instructions.includes('could not read his chats and agent inbox just now'), 'the honest note')
    assert.ok(!instructions.includes('End step one with this one button row'), 'no made-up catch-up')
  } finally { await s.close() }
})

test('a "catch me up" admitted before a restart still gets its catch-up when the queue sends it after', { timeout: 120_000 }, async () => {
  const s = await boot({ catchUpReadBudgetMs: 4_000 })
  try {
    const thread = 'wizard_889_catchup_restart'
    assert.equal((await s.request('/api/sessions', post({ id: thread, source: 'wizard-mobile' }))).status, 201)
    const first = await s.request('/v1/runs', post({ session_id: thread, input: 'catch me up' }))
    assert.equal(first.status, 202)
    const admitted = await first.json()
    assert.equal(dispatchedTo(s, thread).length, 0, 'still being built')
    await s.restart() // the build in memory is gone; the queued turn is not
    let sent = []
    for (let n = 0; n < 60 && !sent.length; n++) {
      await sleep(500)
      await s.request(`/v1/runs/${admitted.run_id}`)
      sent = dispatchedTo(s, thread)
    }
    assert.equal(sent.length, 1, 'the turn reaches the agent once')
    const instructions = String(sent[0].body.instructions || '')
    assert.ok(instructions.includes('End step one with this one button row'), 'built again after the restart')
    assert.equal(sent[0].body.wizard_catch_up, undefined, "the Service's mark never reaches Hermes")
  } finally { await s.close() }
})

test("main: a client's copy of the catch-up mark on another message is dropped and holds nothing", { timeout: 60_000 }, async () => {
  const s = await boot()
  try {
    const thread = 'wizard_889_forged'
    await s.request('/api/sessions', post({ id: thread, source: 'wizard-mobile' }))
    const admitted = await (await s.request('/v1/runs', post({ session_id: thread, input: 'Synthetic question', wizard_catch_up: true }))).json()
    let sent = []
    for (let n = 0; n < 40 && !sent.length; n++) { await sleep(100); await s.request(`/v1/runs/${admitted.run_id}`); sent = dispatchedTo(s, thread) }
    assert.equal(sent.length, 1)
    assert.equal(sent[0].body.wizard_catch_up, undefined)
    assert.ok(!String(sent[0].body.instructions || '').includes('End step one with this one button row'))
  } finally { await s.close() }
})

// Chat feature parity: routed agents never get a catch-up, and their "catch me up" is admitted and sent as before.
for (const kind of ['host-profile', 'container', 'restricted']) {
  test(`${kind}: "catch me up" is admitted at once and sent without a catch-up`, { timeout: 60_000 }, async () => {
    const s = await boot({}, kind)
    try {
      const thread = `wizard_889_routed_${kind.replace(/\W/gu, '_')}`
      await s.request('/api/sessions', post({ id: thread, source: 'wizard-mobile' }))
      const started = performance.now()
      const first = await s.request('/v1/runs', post({ session_id: thread, input: 'catch me up' }))
      assert.equal(first.status, 202, await first.clone().text())
      assert.ok(performance.now() - started < 3000)
      const admitted = await first.json()
      let sent = []
      for (let n = 0; n < 40 && !sent.length; n++) { await sleep(250); await s.request(`/v1/runs/${admitted.run_id}`); sent = dispatchedTo(s, thread) }
      assert.equal(sent.length, 1, 'sent to the agent')
      assert.ok(!String(sent[0].body.instructions || '').includes('End step one with this one button row'), 'no catch-up for a routed agent')
    } finally { await s.close() }
  })
}
