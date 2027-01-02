// Separate history (issue 1103), end to end: the real import engine (the Hermes plugin, Python) sends a made-up Hermes
// backup into a real Service on a privacy-mode box, and each agent asks through its own gateway key. Synthetic data only.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { scene } from '../qa/agent-parity/fixture.mjs'

const MAIN_KEY = 'parity-main-gateway'
const CANARIES = ['Quillon-77', 'smoked plum oolong', 'Zephyr Lantern festival']
const BACKUP = `
import sqlite3, sys, zipfile
out = sys.argv[1]
def db(name, script):
    path = out + '.' + name
    con = sqlite3.connect(path); con.executescript(script); con.commit(); con.close()
    return path
state = db('state.db', """CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, title TEXT, parent_session_id TEXT, started_at REAL);
CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL);
INSERT INTO sessions VALUES ('old1', 'cli', 'Planning the Zephyr Lantern festival', NULL, 1750000000);
INSERT INTO messages (session_id, role, content, timestamp) VALUES ('old1', 'user', 'Who runs the stage?', 1750000000), ('old1', 'assistant', 'Ottoline Krebs runs the stage.', 1750000060);""")
facts = db('facts.db', """CREATE TABLE facts (fact_id INTEGER PRIMARY KEY, content TEXT, category TEXT, tags TEXT, trust_score REAL, created_at TIMESTAMP);
INSERT INTO facts VALUES (1, 'The boat is moored at berth Quillon-77', 'general', '', 0.5, '2026-03-02'), (2, 'The favourite tea is smoked plum oolong from Tarrow', 'user_pref', '', 0.5, '2026-04-09');""")
with zipfile.ZipFile(out, 'w') as z:
    z.write(state, 'state.db'); z.write(facts, 'memory_store.db')
    z.writestr('SOUL.md', 'You are Old Faithful.'); z.writestr('memories/USER.md', 'Lives near Lake Orrin.')
    z.writestr('cron/jobs.json', '{"jobs": [{"id": "job1", "name": "Water plants", "prompt": "Say water", "skills": ["brew"], "schedule": {"kind": "cron", "expr": "0 9 * * *"}, "enabled": true}]}')
    z.writestr('skills/tea/brew/SKILL.md', '---\\nname: brew\\ndescription: Oolong\\n---\\nUse 92 degrees.')
import os; os.unlink(state); os.unlink(facts)
`
const ENGINE = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('engine', sys.argv[1]); bd = importlib.util.module_from_spec(spec); sys.modules['engine'] = bd; spec.loader.exec_module(bd)
print('\\n' + (bd.handle if sys.argv[2] == 'tool' else lambda a: bd.handle_app(sys.argv[2], a))(json.loads(sys.argv[3])))
`
const python = promisify(execFile)

async function box(t, separateHistory) {
  const s = await scene('container', { agentBridge: true, mcpToken: MAIN_KEY, agentGatewayUrl: 'http://gateway/wizard/mcp', bridgeWriteSkills: false, bridgeWatchMs: 0, separateHistory, followUpParity: true })
  t.after(() => s.close())
  const os = join(s.root, 'os'), home = join(s.root, 'standard-home'), filesRoot = join(s.root, 'files')
  mkdirSync(home, { recursive: true }); mkdirSync(join(filesRoot, 'Inbox'), { recursive: true })
  const agentFile = join(os, 'agents', s.id, 'agent.json')
  const setAgent = (change) => writeFileSync(agentFile, JSON.stringify({ ...JSON.parse(readFileSync(agentFile, 'utf8')), ...change }))
  const setMain = (id) => writeFileSync(join(os, 'settings.json'), JSON.stringify({ agents: { default_agent_id: id } }))
  // The privacy-mode box: the private agent is the main agent; the plugin runs in the standard one.
  setAgent({ privacy: 'private', label: 'Private Main Agent' }); setMain(s.id)
  const engine = async (action, args = {}) => {
    const env = { PATH: process.env.PATH, HOME: s.root, HERMES_HOME: home, WIZARD_FILES_ROOT: filesRoot, WIZARD_AGENTS_DIR: join(os, 'agents'), WIZARD_HEAVY_ORIGIN: s.origin(), WIZARD_HEAVY_TOKEN: MAIN_KEY }
    const { stdout } = await python('python3', ['-c', ENGINE, resolve('hermes-plugin/wizard-os/bring_data.py'), action, JSON.stringify(args)], { env })
    return JSON.parse(stdout.trim().split('\n').at(-1))
  }
  await python('python3', ['-c', BACKUP, join(filesRoot, 'Inbox', 'old.zip')])
  const rpc = async (agent, method, params) => {
    const response = agent === 'private' ? await s.agentMcp(method, params)
      : await fetch(`${s.origin()}/wizard/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${MAIN_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
    const reply = await response.json()
    if (!reply.result) throw new Error(JSON.stringify(reply))
    return reply.result
  }
  const offered = async (agent) => (await rpc(agent, 'tools/list', {})).tools.map((tool) => tool.name).filter((name) => name.startsWith('wizard_history__'))
  const ask = async (agent, query) => (await rpc(agent, 'tools/call', { name: 'wizard_history__search', arguments: { query } }))
  const owner = (path = '', body) => fetch(`${s.origin()}/wizard/v1/history-stores${path}`, { ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), headers: { ...s.ownerHeaders, 'Content-Type': 'application/json', 'X-Wizard-Setup': '1' } })
  const knows = async (agent) => { let n = 0; for (const canary of CANARIES) n += JSON.stringify(await ask(agent, canary)).includes(canary) ? 1 : 0; return n }
  return { s, home, filesRoot, os, engine, offered, ask, owner, knows, rpc, setAgent, setMain }
}
const everything = (dir) => existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name)) : []
const standardSees = (b) => [...everything(b.home), ...everything(b.filesRoot)].filter((file) => { const text = readFileSync(file); return [...CANARIES, 'Lake Orrin', '92 degrees'].some((c) => text.includes(c)) })

test('privacy mode: the private agent reads the history, the standard agent only while the owner lets it', async (t) => {
  const b = await box(t, true)
  const scan = await b.engine('scan', { path: 'Inbox/old.zip', history: true })
  assert.equal(scan.into, 'Private Main Agent', 'said before anything is brought in')
  assert.deepEqual(scan.separate, { id: b.s.id, label: 'Private Main Agent', private: true })
  const done = await b.engine('import', { import_id: scan.import_id, chats: true, skills: 'all', facts: true, schedules: ['job1'], about: { facts: ['Likes the Zephyr Lantern festival'], text: '' } })
  assert.deepEqual(done.errors, {})
  const jobs = (await (await fetch(`${b.s.origin()}/wizard/v1/schedules`, { headers: b.s.ownerHeaders })).json()).schedules
  assert.deepEqual(jobs.map((job) => [job.agent, job.enabled]), [[b.s.id, false]], JSON.stringify(done.done.schedules))
  assert.match(jobs[0].prompt, /wizard_history__search/u); assert.doesNotMatch(jobs[0].prompt, /Files\/Imported/u)
  assert.equal(done.done.chats.chats_written, 1); assert.equal(done.done.facts.facts_added, 2); assert.equal(done.done.skills.documents, 1)
  assert.deepEqual(done.done.export, { moved: true })

  assert.deepEqual(standardSees(b), [], 'nothing of it in the standard agent\'s home or in Files, the backup included')
  assert.equal(await b.knows('private'), 3)
  assert.match(JSON.stringify(await b.ask('private', 'where is the boat berth')), /2026-03-02/u, 'with its date')
  assert.deepEqual(await b.offered('standard'), [])
  assert.equal(await b.knows('standard'), 0)
  assert.equal((await b.ask('standard', 'boat')).isError, true)

  const listed = await (await b.owner()).json()
  assert.deepEqual(listed.histories[0].counts, { chat: 1, memory: 2, fact: 2, skill: 1, about: 1 })
  assert.deepEqual(listed.histories[0].readers, [])
  const grant = (read) => b.owner(`/${scan.import_id}/readers`, { agent: 'hermes', read })
  assert.equal((await grant(true)).status, 200)
  assert.equal(await b.knows('standard'), 3)
  assert.deepEqual((await b.engine('status')).imports[0].separate.readers.map((r) => r.id), ['hermes'], 'the Importer sees the grant too')
  assert.equal((await grant(false)).status, 200)
  assert.equal(await b.knows('standard'), 0)
  assert.deepEqual(await b.offered('standard'), [])
  assert.equal(await b.knows('private'), 3)

  // No agent changes who may read it, or removes it in a chat.
  const key = { Authorization: `Bearer ${MAIN_KEY}`, 'Content-Type': 'application/json' }
  assert.notEqual((await fetch(`${b.s.origin()}/wizard/v1/history-stores/${scan.import_id}/readers`, { method: 'POST', headers: key, body: JSON.stringify({ agent: 'hermes', read: true }) })).status, 200)
  assert.equal((await fetch(`${b.s.origin()}/wizard/internal/history/grant`, { method: 'POST', headers: key, body: '{}' })).status, 404)
  const internal = await (await fetch(`${b.s.origin()}/wizard/internal/history/list`, { method: 'POST', headers: key, body: '{}' })).text()
  assert.ok(!CANARIES.some((canary) => internal.includes(canary)))
  assert.equal((await b.engine('tool', { action: 'undo', import_id: scan.import_id })).success, false)

  const undone = await b.engine('undo', { import_id: scan.import_id })
  assert.deepEqual(undone.export_restored, ['Inbox/old.zip'])
  assert.ok(existsSync(join(b.filesRoot, 'Inbox', 'old.zip')))
  assert.deepEqual(await b.offered('private'), [])
  assert.deepEqual((await b.engine('status')).imports, [])
})

test('a standard main agent gets the same separate history, outside its own memory', async (t) => {
  const b = await box(t, true)
  b.setMain('hermes')
  const scan = await b.engine('scan', { path: 'Inbox/old.zip', history: true })
  assert.equal(scan.separate.private, false)
  const done = await b.engine('import', { import_id: scan.import_id, chats: true, skills: 'all', facts: true })
  assert.deepEqual(done.errors, {})
  assert.equal(done.done.export, undefined, 'its backup stays in Files')
  assert.ok(!existsSync(join(b.home, 'memory_store.db'))); assert.ok(!existsSync(join(b.filesRoot, 'Imported')))
  assert.equal(await b.knows('standard'), 3); assert.equal(await b.knows('private'), 0)
})

test('the main agent changed after the preview, or the Service is away: nothing lands anywhere else', async (t) => {
  const b = await box(t, true)
  const first = b.s.origin
  b.s.origin = () => 'http://127.0.0.1:9' // the very first import: nobody ever said the switch is on
  const early = await b.engine('scan', { path: 'Inbox/old.zip', history: true })
  b.s.origin = first
  assert.equal(early.success, false); assert.match(early.error, /can't be reached/u)
  const scan = await b.engine('scan', { path: 'Inbox/old.zip', history: true })
  b.setMain('hermes')
  const refused = await b.engine('import', { import_id: scan.import_id, chats: true, facts: true })
  assert.equal(refused.success, false); assert.match(refused.error, /open it again/u)
  const origin = b.s.origin
  b.s.origin = () => 'http://127.0.0.1:9'
  const away = await b.engine('scan', { path: 'Inbox/old.zip', history: true })
  b.s.origin = origin
  assert.equal(away.success, false); assert.match(away.error, /can't be reached/u)
  assert.ok(!existsSync(join(b.filesRoot, 'Imported')))
})

test('a second run that brings nothing new keeps what the list says', async (t) => {
  const b = await box(t, true)
  b.setMain('hermes')
  const scan = await b.engine('scan', { path: 'Inbox/old.zip', history: true })
  await b.engine('import', { import_id: scan.import_id, chats: true, facts: true })
  await b.engine('import', { import_id: scan.import_id, schedules: ['job1'] })
  const [row] = (await b.engine('status')).imports
  assert.deepEqual([row.archived_chats, row.facts_added, row.schedules_created], [1, 2, 1])
  assert.equal(await b.knows('standard'), 3)
})

test('switched off, the import does exactly what it did', async (t) => {
  const b = await box(t, false)
  const scan = await b.engine('scan', { path: 'Inbox/old.zip', history: true })
  assert.equal(scan.separate, undefined)
  const done = await b.engine('import', { import_id: scan.import_id, chats: true, skills: 'all', facts: true })
  assert.deepEqual(done.errors, {})
  assert.ok(existsSync(join(b.filesRoot, 'Imported', 'Hermes', 'Index.md'))); assert.ok(existsSync(join(b.home, 'memory_store.db')))
  assert.deepEqual(await b.offered('private'), []); assert.deepEqual(await b.offered('standard'), [])
  assert.deepEqual(await (await b.owner()).json(), { on: false, histories: [], agents: [] })
  assert.ok(!existsSync(join(b.os, 'history-stores')))
})
