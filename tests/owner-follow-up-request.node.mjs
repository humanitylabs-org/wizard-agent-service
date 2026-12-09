// Issue 890: Hermes 0.22.7 stores every /v1/runs admission, the owner's own follow-ups included, as
// display_kind=internal_notification stamped with display_metadata.submission_id. Those are the owner's
// requests: a Working row's time (wizard_assigned_at / wizard_last_user_at) and its request preview must
// follow the newest of them, not the thread's first message. A gateway wake (no submission_id) stays machinery.
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readHermesSessionTruth, readHermesFirstRequests, visibleUserRequest } from '../server/session-truth.mjs'
import { createWizardServer, listen } from '../server/service.mjs'
import { listRow } from '../server/session-list-view.mjs'

const submitted = id => JSON.stringify({ submission_id: id })

function stateDb() {
  const root = mkdtempSync(join(tmpdir(), 'owner-follow-up-890-')), path = join(root, 'state.db'), db = new DatabaseSync(path)
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,started_at REAL,model TEXT,model_config TEXT);
    CREATE TABLE session_turn_leases(conversation_id TEXT,expires_at REAL);
    CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id TEXT,role TEXT,content TEXT,timestamp REAL,active INT DEFAULT 1,compacted INT DEFAULT 0,display_kind TEXT,display_metadata TEXT,tool_calls TEXT,finish_reason TEXT DEFAULT 'stop');
    CREATE TABLE async_delegations(delegation_id TEXT PRIMARY KEY,origin_session_id TEXT,parent_session_id TEXT,origin_ui_session_id TEXT,state TEXT,dispatched_at REAL,completed_at REAL,task_json TEXT,delivery_state TEXT,result_json TEXT);`)
  const add = (sid, role, content, at, kind = null, meta = null, active = 1, compacted = 0) => db.prepare(
    'INSERT INTO messages(session_id,role,content,timestamp,display_kind,display_metadata,active,compacted) VALUES(?,?,?,?,?,?,?,?)').run(sid, role, content, at, kind, meta, active, compacted)
  return { root, path, db, add, close: () => { db.close(); rmSync(root, { recursive: true, force: true }) } }
}

test('visibleUserRequest counts a submitted owner turn and keeps a gateway wake hidden', () => {
  assert.equal(visibleUserRequest('Reinstall the Mac app', 'internal_notification', submitted('run_1')), true)
  assert.equal(visibleUserRequest('Reinstall the Mac app', 'internal_notification', { submission_id: 'run_1' }), true)
  assert.equal(visibleUserRequest('Reinstall the Mac app', 'internal_notification'), false)
  assert.equal(visibleUserRequest('Reinstall the Mac app', 'internal_notification', '{}'), false)
  assert.equal(visibleUserRequest('[IMPORTANT: Background process 12 finished]', 'internal_notification', submitted('run_2')), false)
  assert.equal(visibleUserRequest('[ASYNC DELEGATION BATCH COMPLETE — deleg_a]', 'internal_notification', submitted('run_3')), false)
  assert.equal(visibleUserRequest('done', 'async_delegation_complete', submitted('run_4')), false)
})

test('issue 890: a Working thread is timed and previewed by the owner\'s newest follow-up over real main HTTP', async () => {
  const s = stateDb(), sid = 'wizard_890_mac_reinstall', now = Date.now() / 1000
  s.db.prepare('INSERT INTO sessions(id,started_at) VALUES(?,?)').run(sid, now - 90_000)
  s.add(sid, 'user', 'Reinstall the Mac app for me', now - 86_400)
  s.add(sid, 'assistant', 'A helper is reinstalling it.\n[WIZARD_STATUS_V1]{"state":"fyi","ask":"Reinstalling"}[/WIZARD_STATUS_V1]', now - 86_300)
  s.add(sid, 'user', 'Is it done yet? The dock icon is still old', now - 7_200, 'internal_notification', submitted('run_a'))
  s.add(sid, 'assistant', 'Still on it.\n[WIZARD_STATUS_V1]{"state":"fyi","ask":"Reinstalling"}[/WIZARD_STATUS_V1]', now - 7_100)
  s.add(sid, 'user', 'Also clear the old login item please', now - 660, 'internal_notification', submitted('run_b'))
  // A gateway wake after the owner's turn stays machinery: it never becomes the request.
  s.add(sid, 'user', 'Background job finished, continue', now - 600, 'internal_notification', null)
  s.db.prepare('INSERT INTO async_delegations VALUES(?,?,?,?,?,?,?,?,?,?)').run('deleg_890', sid, null, '', 'running', now - 650, null, '{"goals":["Reinstall"]}', 'pending', '{}')
  const server = createWizardServer({ requireAccess: false, hermesKey: 'synthetic-only', hermesStatePath: s.path, sessionDbPath: s.path, followThrough: false, archivedSessionReader: () => [],
    fetchImpl: async url => new Response(JSON.stringify(String(url).includes('/api/sessions?') ? { data: [{ id: sid, title: 'Mac app reinstall', source: 'wizard-mobile', status: 'completed', preview: 'Reinstall the Mac app for me' }] } : { data: [] }), { headers: { 'content-type': 'application/json' } }) })
  try {
    const truth = readHermesSessionTruth(s.path, [sid]).get(sid)
    assert.equal(truth.lastUserAt, now - 660)
    assert.equal(truth.requestPreview, 'Also clear the old login item please')
    await listen(server)
    const response = await fetch(`http://127.0.0.1:${server.address().port}/wizard/hermes/api/sessions?limit=10`)
    assert.equal(response.status, 200)
    const row = (await response.json()).data.find(r => r.id === sid)
    assert.equal(row.wizard_waiting_on, 'helper')
    assert.equal(Math.round(row.wizard_last_user_at), Math.round(now - 660))
    assert.equal(Math.round(row.wizard_assigned_at), Math.round(now - 660))
    assert.equal(row.wizard_request_preview, 'Also clear the old login item please')
    assert.equal(Math.round(Date.parse(listRow(row).assignedAt) / 1000), Math.round(now - 660))
  } finally { if (server.listening) await new Promise(r => server.close(r)); s.close() }
})

test('issue 890: compacted and first-request readers also see submitted owner turns', () => {
  const s = stateDb(), now = Date.now() / 1000
  // Compacted (inactive) follow-up is still the newest request.
  s.db.prepare('INSERT INTO sessions(id,started_at) VALUES(?,?)').run('wizard_890_compacted', now - 900)
  s.add('wizard_890_compacted', 'user', 'First ask', now - 800)
  s.add('wizard_890_compacted', 'assistant', 'Done.\n[WIZARD_STATUS_V1]{"state":"done","ask":"Done"}[/WIZARD_STATUS_V1]', now - 700)
  s.add('wizard_890_compacted', 'user', 'Second ask about the invoice', now - 300, 'internal_notification', submitted('run_c'), 0, 1)
  // A thread whose only owner rows were admitted by /v1/runs (no NULL-kind first row).
  s.db.prepare('INSERT INTO sessions(id,started_at) VALUES(?,?)').run('wizard_890_first', now - 900)
  s.add('wizard_890_first', 'user', 'Background job finished, continue', now - 850, 'internal_notification', null)
  s.add('wizard_890_first', 'user', 'Book the dentist for Friday', now - 800, 'internal_notification', submitted('run_d'))
  try {
    const truth = readHermesSessionTruth(s.path, ['wizard_890_compacted']).get('wizard_890_compacted')
    assert.equal(truth.lastUserAt, now - 300)
    assert.equal(truth.requestPreview, 'Second ask about the invoice')
    assert.equal(readHermesFirstRequests(s.path, ['wizard_890_first']).get('wizard_890_first'), 'Book the dentist for Friday')
  } finally { s.close() }
})
