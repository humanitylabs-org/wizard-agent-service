import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveThreadSection, projectOpenAskSession, threadBackground, liveWorker } from '../server/open-ask.mjs'
import { readHermesSessionTruth } from '../server/session-truth.mjs'
import { latestVisibleSessionMessages, createWizardServer, listen } from '../server/service.mjs'
import { listRow } from '../server/session-list-view.mjs'
import { STATUS_INSTRUCTIONS } from '../server/thread-status.mjs'
import { scene, kinds, post } from '../qa/agent-parity/fixture.mjs'

for (const kind of kinds) test(`open QR ask survives progress while background runs through ${kind} HTTP`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'open-ask-runtime-')), heavyStatePath = join(root, 'heavy.db')
  const s = await scene(kind, { heavyStatePath, heavyToken: 'fixture-open-ask-token-not-secret', heavyPollIntervalMs: 3_600_000,
    dispatchHealthReader: () => false,
    heavyTransport: async () => { throw Error('fixture never contacts a worker') } })
  const db = new DatabaseSync(heavyStatePath), sid = 'wizard_qr_runtime', now = Date.now() / 1000
  const message = (state, ask, at) => ({ role: 'assistant', timestamp: at, content: `QR reply\n[WIZARD_STATUS_V1]${JSON.stringify({ state, ask, subject: 'Parity QA' })}[/WIZARD_STATUS_V1]` })
  const row = { id: sid, source: 'wizard-mobile', title: 'Phone', created_at: now - 300, messages: [
    { role: 'user', content: 'Connect my phone', timestamp: now - 290 },
    message('needs_you', qr.ask, now - 200), message('fyi', 'Still building the button', now - 100) ] }
  s.sessions.set(sid, row)
  db.prepare('INSERT INTO heavy_jobs(id,session,origin,key,hash,data,agent_id) VALUES(?,?,?,?,?,?,?)')
    .run('qr_background', sid, 'synthetic', 'key', 'hash', JSON.stringify({ job_id: 'qr_background', sessionId: sid, agent_id: s.id, state: 'running', created_at: Date.now() }), s.id)
  try {
    const response = await s.request('/api/sessions?limit=100')
    assert.equal(response.status, 200)
    const projected = (await response.json()).data.find(r => r.id === sid)
    assert.equal(projected.status, 'completed')
    assert.equal(projected.wizard_attention.state, 'needs_you')
    assert.equal(projected.wizard_attention.ask, qr.ask)
    assert.equal(projected.wizard_background, 'heavy')
    // The new owner message has not reached upstream history: the old ask is
    // still its newest visible reply, but durable admission now owns lifecycle.
    const prior = await s.request('/v1/runs', post({ session_id: sid, input: '[Wizard follow-through] Finish integration' }))
    assert.equal(prior.status, 202)
    const admitted = await s.request('/v1/runs', post({ session_id: sid, input: 'I scanned it; continue' }))
    assert.equal(admitted.status, 202)
    const run = await admitted.json()
    assert.equal(run.status, 'queued')
    for (const query of ['?limit=100', '?view=list&window=archive-50&overrides=%7B%7D&limit=100&offset=0&include_children=false']) {
      const response = await s.request('/api/sessions' + query)
      assert.equal(response.status, 200)
      const queued = (await response.json()).data.find(r => r.id === sid)
      assert.equal(queued.status, 'queued', `${kind} ${query}`)
      assert.equal(queued.runId ?? queued.wizard_run_id, run.run_id)
      assert.equal(queued.background ?? queued.wizard_background, undefined)
      assert.equal(queued.attention ?? queued.wizard_attention, undefined)
    }
  } finally { db.close(); await s.close(); rmSync(root, { recursive: true, force: true }) }
})

const qr = { state: 'needs_you', ask: 'Your QR is ready. Scan it to connect your phone', subject: 'Phone' }
const reply = (status, timestamp = 20) => ({ timestamp, status })
const solve = (replies, background = 'helper', lastUserAt = 10) => resolveThreadSection({ replies, background, lastUserAt })
const cases = [
  ['QR delivered while helper builds button', [reply(qr)], 'helper', 10, 'Ready', qr],
  ['immediate QR action with future result stays Ready while helper runs', [reply({ state: 'needs_you', ask: 'Scan this QR; it will link the phone' })], 'helper', 10, 'Ready', { state: 'needs_you', ask: 'Scan this QR; it will link the phone' }],
  ['handoff-only reply with helper running', [reply({ state: 'fyi', ask: 'A helper is building the button' })], 'helper', 10, 'Working'],
  ['unmarked handoff reply with helper running', [reply(null)], 'helper', 10, 'Working'],
  ['needs_you then later fyi progress keeps the original ask', [reply(qr), reply({ state: 'fyi', ask: 'Still building' }, 30)], 'helper', 10, 'Ready', qr],
  ['helper finishes and agent replies check', [reply(qr), reply({ state: 'check', ask: 'New button is live. Say if it feels right' }, 30)], '', 10, 'Ready', { state: 'check', ask: 'New button is live. Say if it feels right' }],
  ['user message after needs_you while helper runs clears the ask', [reply(qr)], 'helper', 25, 'Working'],
  ['done with helper running is only progress', [reply({ state: 'done', ask: 'Finished' })], 'helper', 10, 'Working'],
  ['check with heavy job pending stays Working', [reply({ state: 'check', ask: 'Try the new button' })], 'heavy', 10, 'Working'],
  ['future QR promise once helper finishes is not an owner action', [reply({ state: 'needs_you', ask: 'I will send the QR once the helper finishes' })], 'helper', 10, 'Working'],
  ['no background and done stays Ready', [reply({ state: 'done', ask: 'Finished' })], '', 10, 'Ready'],
]
for (const [name, replies, background, lastUserAt, section, attention] of cases) test(name, () => {
  const decision = solve(replies, background, lastUserAt)
  assert.equal(decision.section, section)
  if (attention) assert.deepEqual(decision.attention, attention)
  const row = projectOpenAskSession({ id: 'qr', status: background ? 'running' : 'completed' }, { replies, background, lastUserAt })
  assert.equal(row.status === 'running' ? 'Working' : 'Ready', section)
  assert.equal(row.wizard_background, section === 'Ready' && background ? background : undefined)
  if (attention) assert.deepEqual(row.wizard_attention, attention)
})
test('admitted owner runs stay Working ahead of a transcript ask and helper background', () => {
  const replies = [reply(qr, 20)]
  for (const status of ['queued', 'started', 'accepted', 'running', 'unknown']) {
    const row = { id: 'wizard_active', status, wizard_run_id: 'wizardq_owner', wizard_assigned_at: 30,
      wizard_attention: qr, wizard_background: 'helper', wizard_waiting_on: 'helper' }
    const projected = projectOpenAskSession(row, { replies, lastUserAt: 10, background: 'helper' })
    assert.equal(projected.status, status)
    assert.equal(projected.wizard_run_id, 'wizardq_owner')
    assert.equal(projected.wizard_attention, undefined)
    assert.equal(projected.wizard_background, undefined)
    assert.equal(projected.wizard_waiting_on, undefined)
    assert.equal(row.wizard_attention.state, 'needs_you', 'input remains unchanged')
  }
  assert.equal(projectOpenAskSession({ status: 'queued' }, { replies, lastUserAt: 10, background: 'helper' }).status, 'queued')
  // A running continuation's own reply (after admission) keeps its status line.
  const fyi = { state: 'fyi', ask: 'Checks finished' }
  const own = projectOpenAskSession({ status: 'running', wizard_run_id: 'wizardq_cont', wizard_assigned_at: 30 },
    { replies: [reply(qr, 20), reply(fyi, 40)], lastUserAt: 10, background: 'helper' })
  assert.equal(own.status, 'running')
  assert.deepEqual(own.wizard_attention, fyi)
  // Queued input supersedes even a reply written after an earlier admission.
  assert.equal(projectOpenAskSession({ status: 'queued', wizard_run_id: 'wizardq_next', wizard_assigned_at: 30 },
    { replies: [reply(fyi, 40)], lastUserAt: 10 }).wizard_attention, undefined)
  const helperOnly = projectOpenAskSession({ status: 'running', wizard_waiting_on: 'helper' }, { replies, lastUserAt: 10, background: 'helper' })
  assert.equal(helperOnly.status, 'completed', 'synthetic helper activity still releases to the owner gate')
  assert.equal(helperOnly.wizard_attention.state, 'needs_you')
  assert.equal(helperOnly.wizard_background, 'helper')
})

test('archived user-only history without background keeps its existing section', () => {
  assert.equal(projectOpenAskSession({ id: 'old', status: 'completed', archived: true }, { replies: [], lastUserAt: 10 }).status, 'completed')
})
test('ISO and millisecond API timestamps share the canonical seconds boundary', () => {
  const iso = '2026-10-28T10:00:00.000Z', timestamp = Date.parse(iso)
  assert.equal(solve([reply(qr, iso)], 'helper', timestamp - 1000).section, 'Ready')
  assert.equal(solve([reply(qr, timestamp)], 'helper', timestamp + 1000).section, 'Working')
})
test('done and unmarked progress never erase a live ask; a new ask replaces it', () => {
  for (const status of [null, { state: 'done', ask: 'Finished' }]) assert.deepEqual(solve([reply(qr), reply(status, 30)]).attention, qr)
  const newer = { state: 'needs_you', ask: 'Choose a layout' }
  assert.deepEqual(solve([reply(qr), reply(newer, 30)]).attention, newer)
  assert.equal(solve([reply(qr), reply({ state: 'done', ask: 'Finished' }, 30)], '').attention.state, 'done')
  // An fyi never cancels an earlier ask (the status contract), with or without background (issue 525).
  assert.deepEqual(solve([reply(qr), reply({ state: 'fyi', ask: 'Finished' }, 30)], '').attention, qr)
})

// Issue 525: thread wizard_1794735180110_9d77c93bd0e5. A check ask lost from Ready by a later fyi or an
// owner message on another topic, while the item tracker still listed the ask's item as needs_you.
const musicItem = state => ({ id: 'music-back-search-bug', title: 'Music Back on search', state })
const searchItem = state => ({ id: 'search-back-bug', title: 'Search Back button', state })
const musicCheck = { state: 'check', ask: 'Back on Music search results should now clear the search and keep Music open. Try it on your phone.', items: [musicItem('needs_you')] }
const searchFyi = (...items) => ({ state: 'fyi', ask: "Search's Back button still leaves the app. Filed it as a bug.", items })
test('issue 525: check then fyi with no owner message keeps the check ask', () => {
  for (const later of [{ state: 'fyi', ask: 'Filed the Search bug' }, searchFyi(searchItem('running')), searchFyi(musicItem('needs_you'), searchItem('running'))]) {
    const decision = resolveThreadSection({ replies: [reply(musicCheck, 20), reply(later, 30)], lastUserAt: 10 })
    assert.equal(decision.section, 'Ready')
    assert.deepEqual(decision.attention, musicCheck, JSON.stringify(later))
  }
})
test('issue 525: owner message on another topic then fyi re-listing the item keeps the check ask', () => {
  const replies = [reply(musicCheck, 20), reply(searchFyi(musicItem('needs_you'), searchItem('running')), 40)]
  assert.deepEqual(resolveThreadSection({ replies, lastUserAt: 30 }).attention, musicCheck)
  const row = projectOpenAskSession({ id: 'music', status: 'completed' }, { replies, lastUserAt: 30 })
  assert.deepEqual(row.wizard_attention, musicCheck)
  // Session truth only reads replies after the owner's last message: the re-listed item is the pending ask.
  const only = resolveThreadSection({ replies: [reply(searchFyi(musicItem('needs_you'), searchItem('running')), 40)], lastUserAt: 30 })
  assert.equal(only.section, 'Ready')
  assert.equal(only.attention.state, 'needs_you')
  assert.equal(only.attention.ask, 'Music Back on search')
  assert.deepEqual(only.attention.items, [musicItem('needs_you')])
})
test('issue 525: an owner reply then a resolving done or a newer ask clears or replaces the check ask', () => {
  const done = { state: 'done', ask: 'Music Back works now', items: [musicItem('done')] }
  assert.deepEqual(resolveThreadSection({ replies: [reply(musicCheck, 20), reply(done, 40)], lastUserAt: 30 }).attention, done)
  assert.deepEqual(resolveThreadSection({ replies: [reply(musicCheck, 20), reply(done, 40)], lastUserAt: 10 }).attention, done)
  const plainDone = { state: 'done', ask: 'All fixed' }
  assert.deepEqual(resolveThreadSection({ replies: [reply(musicCheck, 20), reply(plainDone, 40)], lastUserAt: 30 }).attention, plainDone)
  const newer = { state: 'needs_you', ask: 'Pick the Search layout. Reply A or B' }
  assert.deepEqual(resolveThreadSection({ replies: [reply(musicCheck, 20), reply(newer, 40)], lastUserAt: 30 }).attention, newer)
  // The tracker marking the ask's item running (the owner said it still fails) also resolves it.
  const running = searchFyi(musicItem('running'))
  assert.deepEqual(resolveThreadSection({ replies: [reply(musicCheck, 20), reply(running, 40)], lastUserAt: 10 }).attention, running)
  // An owner message answered an ask the later reply no longer lists: the old behaviour.
  const silent = { state: 'fyi', ask: 'Search fix is on its way' }
  assert.deepEqual(resolveThreadSection({ replies: [reply(musicCheck, 20), reply(silent, 40)], lastUserAt: 30 }).attention, silent)
  assert.deepEqual(resolveThreadSection({ replies: [reply(qr, 20), reply(silent, 40)], lastUserAt: 30 }).attention, silent)
})
test('issue 525: a check or ask demoted by a background guard never reopens Ready through its items', () => {
  assert.equal(resolveThreadSection({ replies: [reply(musicCheck, 20)], lastUserAt: 10, background: 'heavy' }).section, 'Working')
  const future = { state: 'needs_you', ask: 'I will send the QR once the helper finishes', items: [musicItem('needs_you')] }
  assert.equal(resolveThreadSection({ replies: [reply(future, 20)], lastUserAt: 10, background: 'helper' }).section, 'Working')
})
test('issue 525: check then done for a different item keeps the check ask', () => {
  const other = { state: 'done', ask: 'Search Back is fixed', items: [searchItem('done')] }
  assert.deepEqual(resolveThreadSection({ replies: [reply(musicCheck, 20), reply(other, 30)], lastUserAt: 10 }).attention, musicCheck)
  assert.deepEqual(resolveThreadSection({ replies: [reply(musicCheck, 20), reply(other, 40)], lastUserAt: 30 }).attention.state, 'done', 'an owner message answered it and the reply does not re-list it')
})
test('future-tense guards cover will, once, when the helper, after the helper and soon', () => {
  for (const ask of ['It will arrive', 'Scan once ready', 'Try when the helper returns', 'Try after the helper returns', 'Try soon']) {
    assert.equal(solve([reply({ state: 'needs_you', ask })]).section, 'Working', ask)
  }
})
test('same-tick owner and reply use proven message order, never revive an older ask', () => {
  const content = `QR ready\n[WIZARD_STATUS_V1]${JSON.stringify(qr)}[/WIZARD_STATUS_V1]`
  const user = { role: 'user', content: 'Connect my phone', timestamp: 20 }
  const assistant = { role: 'assistant', content, timestamp: 20 }
  const after = latestVisibleSessionMessages({ data: [user, assistant] })
  const before = latestVisibleSessionMessages({ data: [assistant, user] })
  assert.equal(resolveThreadSection({ replies: after.replies, lastUserAt: 20, background: 'helper' }).section, 'Ready')
  assert.equal(resolveThreadSection({ replies: before.replies, lastUserAt: 20, background: 'helper' }).section, 'Working')
  assert.equal(resolveThreadSection({ replies: [{ ...reply(qr, 20), afterUser: true }], lastUserAt: 20, background: 'helper' }).section, 'Ready')
})

test('prompt requires a status even for handoffs and uses the request view', () => {
  assert.ok(STATUS_INSTRUCTIONS.includes('including replies that hand work to a helper'))
  assert.ok(STATUS_INSTRUCTIONS.includes("the user's request cannot move forward"))
  assert.ok(STATUS_INSTRUCTIONS.includes('install, scan, or act'))
  assert.ok(!STATUS_INSTRUCTIONS.includes('Leave the line out'))
})
test('API history extraction retains earlier asks for routed and main list fallback', () => {
  const marker = status => `[WIZARD_STATUS_V1]${JSON.stringify(status)}[/WIZARD_STATUS_V1]`
  const messages = latestVisibleSessionMessages({ messages: [
    { role: 'user', timestamp: 10, content: 'Connect my phone' },
    { role: 'assistant', timestamp: 20, content: 'QR ready\n' + marker(qr) },
    { role: 'assistant', timestamp: 30, content: 'Building the button\n' + marker({ state: 'fyi', ask: 'Still building' }) },
  ] })
  assert.deepEqual(solve(messages.replies).attention, qr)
})
test('QR delivered while helper builds button survives real main HTTP and slim list projection', async () => {
  const root = mkdtempSync(join(tmpdir(), 'open-ask-')), path = join(root, 'state.db'), db = new DatabaseSync(path)
  const now = Date.now() / 1000, sid = 'wizard_qr_fixture'
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,started_at REAL,model TEXT,model_config TEXT);
    CREATE TABLE session_turn_leases(conversation_id TEXT,expires_at REAL);
    CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id TEXT,role TEXT,content TEXT,timestamp REAL,active INT DEFAULT 1,display_kind TEXT,tool_calls TEXT,finish_reason TEXT DEFAULT 'stop');
    CREATE TABLE async_delegations(delegation_id TEXT PRIMARY KEY,origin_session_id TEXT,parent_session_id TEXT,origin_ui_session_id TEXT,state TEXT,dispatched_at REAL,completed_at REAL,task_json TEXT,delivery_state TEXT,result_json TEXT);`)
  db.prepare('INSERT INTO sessions(id,started_at) VALUES(?,?)').run(sid, now - 300)
  const add = (role, content, at) => db.prepare('INSERT INTO messages(session_id,role,content,timestamp) VALUES(?,?,?,?)').run(sid, role, content, at)
  add('user', 'Connect my phone', now - 290)
  add('assistant', `QR ready\n[WIZARD_STATUS_V1]${JSON.stringify(qr)}[/WIZARD_STATUS_V1]`, now - 200)
  add('assistant', 'A helper is building the button\n[WIZARD_STATUS_V1]{"state":"fyi","ask":"Still building"}[/WIZARD_STATUS_V1]', now - 100)
  db.prepare('INSERT INTO async_delegations VALUES(?,?,?,?,?,?,?,?,?,?)').run('deleg_qr', sid, null, '', 'running', now - 250, null, '{"goals":["Build button"]}', 'pending', '{}')
  const server = createWizardServer({ requireAccess: false, hermesKey: 'synthetic-only', hermesStatePath: path, sessionDbPath: path, followThrough: false, archivedSessionReader: () => [], fetchImpl: async url => new Response(JSON.stringify(String(url).includes('/api/sessions?') ? { data: [{ id: sid, title: 'Phone', source: 'wizard-mobile', status: 'completed' }] } : { data: [] }), { headers: { 'content-type': 'application/json' } }) })
  try {
    const truth = readHermesSessionTruth(path, [sid]).get(sid)
    assert.equal(threadBackground(truth), 'helper')
    assert.deepEqual(solve(truth.replies, 'helper', truth.lastUserAt).attention, qr)
    await listen(server)
    const response = await fetch(`http://127.0.0.1:${server.address().port}/wizard/hermes/api/sessions?limit=10`)
    assert.equal(response.status, 200)
    const row = (await response.json()).data[0]
    assert.equal(row.status, 'completed')
    assert.deepEqual(row.wizard_attention, qr)
    assert.equal(row.wizard_background, 'helper')
    assert.equal(listRow(row).background, 'helper')
    assert.deepEqual(listRow(row).attention, qr)
  } finally { if (server.listening) await new Promise(r => server.close(r)); db.close(); rmSync(root, { recursive: true, force: true }) }
})

test('owner-stopped, cancelled and expired runs keep their terminal status while background is recorded', () => {
  for (const status of ['cancelled', 'expired', 'stopping', 'failed']) {
    const row = projectOpenAskSession({ id: 'stopped', status }, { replies: [reply({ state: 'fyi', ask: 'Helper still working' })], background: 'helper', lastUserAt: 10 })
    assert.equal(row.status, status)
    assert.equal(row.wizard_waiting_on, undefined)
  }
})

// James, 7 Nov 2026 ('WizardOS · Chats #2'): a false interrupted run left the thread in
// Errors/Needs you while two helpers it had dispatched were still running. A running worker
// keeps any thread in Working, including after an errored run; the error status stays.
test('errored last run with a running helper or heavy job stays Working and keeps its status', () => {
  const fyi = [reply({ state: 'fyi', ask: 'Two fixes are being built' })]
  for (const status of ['interrupted', 'failed', 'cancelled', 'expired']) {
    for (const live of ['helper', 'heavy']) {
      const row = projectOpenAskSession({ id: 'err', status }, { replies: fyi, background: live, lastUserAt: 10, live })
      assert.equal(row.status, status, 'the error card keeps its status')
      assert.equal(row.wizard_background, live)
      assert.equal(listRow(row).background, live)
    }
    // A saved result the agent has not answered is not a running worker.
    const idle = projectOpenAskSession({ id: 'err', status, wizard_background: 'helper' }, { replies: fyi, background: 'helper', lastUserAt: 10 })
    assert.equal(idle.status, status)
    assert.equal(idle.wizard_background, undefined)
  }
  assert.equal(liveWorker({ helpersRunning: 2 }), 'helper')
  assert.equal(liveWorker({ helperStatus: { phase: 'running', pending: 1 } }), 'helper')
  assert.equal(liveWorker({ heavyPending: true }), 'heavy')
  for (const truth of [{}, { helperResultUnanswered: true }, { helperStatus: { phase: 'stalled', pending: 0, returned: 2 } },
    { helperStatus: { phase: 'uncertain', pending: 1 } }, { supervisorPending: true }]) assert.equal(liveWorker(truth), '', JSON.stringify(truth))
})
for (const [name, status, helper, expected] of [
  ['interrupted + running helper -> Working', 'interrupted', 'running', { status: 'interrupted', background: 'helper' }],
  ['failed + running helper -> Working', 'failed', 'running', { status: 'failed', background: 'helper' }],
  ['interrupted + no helper -> not Working', 'interrupted', null, { status: 'interrupted' }],
  ['interrupted + stalled finished helper -> not Working', 'interrupted', 'stalled', { status: 'interrupted' }],
  ['fyi + running helper -> Working', 'completed', 'running', { status: 'running', waitingOn: 'helper' }],
]) test(`real main HTTP and slim list: ${name}`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'open-ask-err-')), path = join(root, 'state.db'), db = new DatabaseSync(path)
  const now = Date.now() / 1000, sid = 'wizard_err_fixture'
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,started_at REAL,model TEXT,model_config TEXT);
    CREATE TABLE session_turn_leases(conversation_id TEXT,expires_at REAL);
    CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id TEXT,role TEXT,content TEXT,timestamp REAL,active INT DEFAULT 1,display_kind TEXT,tool_calls TEXT,finish_reason TEXT DEFAULT 'stop');
    CREATE TABLE async_delegations(delegation_id TEXT PRIMARY KEY,origin_session_id TEXT,parent_session_id TEXT,origin_ui_session_id TEXT,state TEXT,dispatched_at REAL,completed_at REAL,task_json TEXT,delivery_state TEXT,result_json TEXT);`)
  db.prepare('INSERT INTO sessions(id,started_at) VALUES(?,?)').run(sid, now - 3000)
  const add = (role, content, at) => db.prepare('INSERT INTO messages(session_id,role,content,timestamp) VALUES(?,?,?,?)').run(sid, role, content, at)
  add('user', 'Fix my missing messages and the slow Archive', now - 2900)
  add('assistant', 'Both fixes are running now in two helpers.\n[WIZARD_STATUS_V1]{"state":"fyi","ask":"Two fixes are being built"}[/WIZARD_STATUS_V1]', now - 2800)
  if (helper === 'running') db.prepare('INSERT INTO async_delegations VALUES(?,?,?,?,?,?,?,?,?,?)').run('deleg_two', sid, null, '', 'running', now - 2810, null, '{"goals":["Fix A","Fix B"]}', 'pending', '{}')
  if (helper === 'stalled') db.prepare('INSERT INTO async_delegations VALUES(?,?,?,?,?,?,?,?,?,?)').run('deleg_two', sid, null, '', 'completed', now - 2810, now - 1200, '{"goals":["Fix A"]}', 'pending', '{}')
  const server = createWizardServer({ requireAccess: false, hermesKey: 'synthetic-only', hermesStatePath: path, sessionDbPath: path, followThrough: false, archivedSessionReader: () => [], fetchImpl: async url => new Response(JSON.stringify(String(url).includes('/api/sessions?') ? { data: [{ id: sid, title: 'WizardOS · Chats', source: 'wizard-mobile', status }] } : { data: [] }), { headers: { 'content-type': 'application/json' } }) })
  try {
    await listen(server)
    const response = await fetch(`http://127.0.0.1:${server.address().port}/wizard/hermes/api/sessions?limit=10`)
    assert.equal(response.status, 200)
    const row = (await response.json()).data.find(r => r.id === sid)
    assert.equal(row.status, expected.status)
    assert.equal(row.wizard_background, expected.background)
    assert.equal(row.wizard_waiting_on, expected.waitingOn)
    const slim = listRow(row)
    assert.equal(slim.background, expected.background)
  } finally { if (server.listening) await new Promise(r => server.close(r)); db.close(); rmSync(root, { recursive: true, force: true }) }
})

for (const kind of kinds) test(`issue 525: a later fyi keeps the pending check ask on the Ready line through ${kind} HTTP`, async () => {
  const s = await scene(kind, {})
  const now = Date.now() / 1000
  const marked = (status, at) => ({ role: 'assistant', timestamp: at, content: `Reply\n[WIZARD_STATUS_V1]${JSON.stringify({ ...status, subject: 'Music' })}[/WIZARD_STATUS_V1]` })
  const threads = {
    wizard_525_plain: [{ role: 'user', content: 'Fix Music search Back', timestamp: now - 300 }, marked(musicCheck, now - 200), marked({ state: 'fyi', ask: 'Filed the Search bug' }, now - 100)],
    wizard_525_owner: [{ role: 'user', content: 'Fix Music search Back', timestamp: now - 300 }, marked(musicCheck, now - 200),
      { role: 'user', content: 'Is the search app back button shipped too?', timestamp: now - 150 }, marked(searchFyi(musicItem('needs_you'), searchItem('running')), now - 100)],
  }
  for (const [id, messages] of Object.entries(threads)) s.sessions.set(id, { id, source: 'wizard-mobile', title: 'Music search', created_at: now - 400, messages })
  try {
    const response = await s.request('/api/sessions?limit=100')
    assert.equal(response.status, 200)
    const rows = (await response.json()).data
    const plain = rows.find(r => r.id === 'wizard_525_plain'), owner = rows.find(r => r.id === 'wizard_525_owner')
    assert.equal(plain.wizard_attention?.state, 'check', `${kind} plain`)
    assert.equal(plain.wizard_attention?.ask, musicCheck.ask)
    assert.ok(['check', 'needs_you'].includes(owner.wizard_attention?.state), `${kind} owner: ${JSON.stringify(owner.wizard_attention)}`)
    assert.ok(owner.wizard_attention.items.some(item => item.id === 'music-back-search-bug' && item.state === 'needs_you'))
  } finally { await s.close() }
})

// Issue 888: James's Daily chat, 9 Dec. An fyi that still lists an item as needs_you showed the
// older reply's whole ask sentence as its banner, not the open item's own ask.
const staleAsk = { state: 'needs_you', ask: 'OLD ASK TEXT', items: [{ id: 'a', title: 'Mac test plan', state: 'running' }, { id: 'b', title: 'App list fix', state: 'needs_you' }] }
const deployFyi = { state: 'fyi', ask: 'nothing needed', items: [{ id: 'a', title: 'Mac test plan', state: 'done' }, { id: 'b', title: 'App list fix', state: 'needs_you', ask: 'Reply deploy or no' }] }
test('issue 888: an fyi re-listing an open item shows that item\'s ask, never the older reply\'s ask', () => {
  for (const lastUserAt of [200, 50]) {
    const decision = resolveThreadSection({ lastUserAt, replies: [{ timestamp: 100, status: staleAsk }, { timestamp: 300, status: deployFyi }] })
    assert.equal(decision.section, 'Ready', `lastUserAt ${lastUserAt}`)
    assert.equal(decision.attention.state, 'needs_you')
    assert.equal(decision.attention.ask, 'Reply deploy or no', `lastUserAt ${lastUserAt}`)
    assert.deepEqual(decision.attention.items, [deployFyi.items[1]])
  }
  // The newer item gives no ask of its own: the earlier item's ask, then its title, never the old sentence.
  const bare = { ...deployFyi, items: [{ id: 'a', state: 'done' }, { id: 'b', state: 'needs_you', title: 'Deploy the app list fix' }] }
  assert.equal(resolveThreadSection({ lastUserAt: 200, replies: [{ timestamp: 100, status: staleAsk }, { timestamp: 300, status: bare }] }).attention.ask, 'Deploy the app list fix')
  const earlierAsk = { ...staleAsk, items: [staleAsk.items[0], { id: 'b', state: 'needs_you', ask: 'Reply deploy for the app list fix' }] }
  const untitled = { ...bare, items: [bare.items[0], { id: 'b', state: 'needs_you' }] }
  assert.equal(resolveThreadSection({ lastUserAt: 50, replies: [{ timestamp: 100, status: earlierAsk }, { timestamp: 300, status: untitled }] }).attention.ask, 'Reply deploy for the app list fix')
  // An fyi silent about the items still keeps the pending ask whole (issue 525).
  assert.deepEqual(resolveThreadSection({ lastUserAt: 50, replies: [{ timestamp: 100, status: staleAsk }, { timestamp: 300, status: { state: 'fyi', ask: 'Still working' } }] }).attention, staleAsk)
})

for (const kind of kinds) test(`issue 888: an fyi's banner shows its open item's ask through ${kind} HTTP`, async () => {
  const s = await scene(kind, {})
  const now = Date.now() / 1000
  const marked = (status, at) => ({ role: 'assistant', timestamp: at, content: `Reply\n[WIZARD_STATUS_V1]${JSON.stringify(status)}[/WIZARD_STATUS_V1]` })
  const threads = {
    wizard_888_owner: [{ role: 'user', content: 'Plan the Mac tests', timestamp: now - 400 }, marked(staleAsk, now - 300),
      { role: 'user', content: 'Adopt the Mac test plan', timestamp: now - 200 }, marked(deployFyi, now - 100)],
    wizard_888_plain: [{ role: 'user', content: 'Plan the Mac tests', timestamp: now - 400 }, marked(staleAsk, now - 300), marked(deployFyi, now - 100)],
  }
  for (const [id, messages] of Object.entries(threads)) s.sessions.set(id, { id, source: 'wizard-mobile', title: 'Daily', created_at: now - 500, messages })
  try {
    const response = await s.request('/api/sessions?limit=100')
    assert.equal(response.status, 200)
    const rows = (await response.json()).data
    for (const id of Object.keys(threads)) {
      const row = rows.find(r => r.id === id)
      assert.equal(row.wizard_attention?.ask, 'Reply deploy or no', `${kind} ${id}: ${JSON.stringify(row.wizard_attention)}`)
    }
  } finally { await s.close() }
})
