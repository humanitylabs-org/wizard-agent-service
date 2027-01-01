// An app's own chats (issue 1083). Movies, Wisdom, the Recorder and James's Goals and Day Close start a chat with the
// owner's agent and follow it. They used to call the owner's chat routes with no key at all. Now they send their own
// app token (<wizard-os home>/app-tokens/<app id>) on the same addresses and reach only the chats and runs they
// started themselves: never the list, another thread, files or settings.
//
// A turn is free text, and an agent can read what its owner can, so this is not open to every installed app: only the
// ids below, plus the ones a box adds with WIZARD_APP_THREADS. docs/app-threads.md has the contract.
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const APP_THREAD_APPS = Object.freeze(['day-close', 'goals', 'mizel', 'movies', 'wisdom'])

const CHATS = '/wizard/hermes'
const AGENTS_PATH = '/wizard/v1/agents'
const NEW_THREAD_ID = /^wizard_\d{13}_[0-9a-f]{12,32}$/u
const APP_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/u
const ROUTES = [
  ['POST', /^\/api\/sessions$/u, 'create'],
  ['GET', /^\/api\/sessions\/([A-Za-z0-9._:-]{1,200})$/u, 'thread'],
  ['PATCH', /^\/api\/sessions\/([A-Za-z0-9._:-]{1,200})$/u, 'thread'],
  ['GET', /^\/api\/sessions\/([A-Za-z0-9._:-]{1,200})\/messages$/u, 'thread'],
  ['POST', /^\/v1\/runs$/u, 'run'],
  ['GET', /^\/v1\/runs\/([A-Za-z0-9._:-]{1,200})$/u, 'follow'],
]
// Only what these apps send. Everything else (attachments, retry and recovery markers) stays the shell's.
const FIELDS = {
  create: ['id', 'source', 'title', 'model', 'provider', 'require_model_lock'],
  run: ['session_id', 'input', 'instructions', 'model', 'provider', 'require_model_lock'],
  thread: ['title', 'archived'],
}
const READ_QUERY = ['limit', 'offset', 'order']

/** The app-thread route a request is for: { kind, id, path }, or null. */
export function appThreadRoute(method, pathname) {
  if (method === 'GET' && pathname === AGENTS_PATH) return { kind: 'agents', id: '', path: '' }
  if (!pathname.startsWith(`${CHATS}/`)) return null
  const path = pathname.slice(CHATS.length)
  for (const [verb, pattern, kind] of ROUTES) {
    const match = verb === method ? pattern.exec(path) : null
    if (match) return { kind, id: match[1] ?? '', path }
  }
  return null
}

/** The built-in apps plus a box's own WIZARD_APP_THREADS list (comma-separated app ids). */
export function appThreadApps(extra = '') {
  return new Set([...APP_THREAD_APPS, ...String(extra || '').split(',').map(id => id.trim()).filter(id => APP_ID.test(id))])
}

const refuse = (status, error) => { throw Object.assign(new Error(error), { appThreads: { status, body: { error, check: 'app.threads' } } }) }

/** Which app started which thread and run. */
function createLedger(path) {
  let db = null
  const open = () => {
    if (db) return db
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const next = new DatabaseSync(path)
    if (path !== ':memory:') chmodSync(path, 0o600)
    next.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS threads (agent TEXT NOT NULL, session TEXT NOT NULL, app TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (agent, session));
      CREATE TABLE IF NOT EXISTS runs (agent TEXT NOT NULL, run TEXT NOT NULL, app TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (agent, run));`)
    return (db = next)
  }
  return {
    owns: (app, agent, session) => open().prepare('SELECT app FROM threads WHERE agent = ? AND session = ?').get(agent, session)?.app === app,
    claim: (app, agent, session) => open().prepare('INSERT OR IGNORE INTO threads VALUES (?, ?, ?, ?)').run(agent, session, app, Date.now()).changes === 1,
    release: (app, agent, session) => { open().prepare('DELETE FROM threads WHERE agent = ? AND session = ? AND app = ?').run(agent, session, app) },
    ownsRun: (app, agent, run) => open().prepare('SELECT app FROM runs WHERE agent = ? AND run = ?').get(agent, run)?.app === app,
    addRun: (app, agent, run) => { open().prepare('INSERT OR IGNORE INTO runs VALUES (?, ?, ?, ?)').run(agent, run, app, Date.now()) },
    close: () => { db?.close(); db = null },
  }
}

/**
 * options: {
 *   path                       the ledger's SQLite file,
 *   apps                       Set of app ids that may use this,
 *   mainAgent                  the agent used when the app names none,
 *   agentsFor(app)             async: [{ id, label, privacy, status }] this app may start chats with,
 *   call(path, method, body, idempotencyKey)  the Service's own chat routes: { status, ok, payload },
 * }
 */
export function createAppThreads({ path, apps, mainAgent, agentsFor, call }) {
  const ledger = createLedger(path)

  async function handle(app, route, { query, input, idempotencyKey = '' }) {
    if (!apps.has(app)) refuse(403, 'app_not_allowed')
    const allowed = await agentsFor(app)
    if (route.kind === 'agents') return { status: 200, body: { agents: allowed } }

    const named = [query.get('agent'), query.get('agent_id'), input?.agent, input?.agent_id].filter(Boolean)
    if (new Set(named).size > 1) refuse(400, 'agent_mismatch')
    const agent = named[0] || mainAgent
    if (!allowed.some(item => item.id === agent)) refuse(403, 'agent_not_granted')

    const sessionId = route.kind === 'create' ? input?.id : route.kind === 'run' ? input?.session_id : route.id
    const body = input && Object.fromEntries(FIELDS[route.kind].filter(key => Object.hasOwn(input, key)).map(key => [key, input[key]]))
    const search = new URLSearchParams({ agent })
    for (const key of READ_QUERY) if (query.has(key)) search.set(key, query.get(key))
    const send = (path, method, key) => call(`${CHATS}${path}?${search}`, method, body, key)
    const answer = ({ status, payload }) => ({ status, body: payload })

    if (route.kind === 'create') {
      if (typeof sessionId !== 'string' || !NEW_THREAD_ID.test(sessionId)) refuse(400, 'invalid_thread_id')
      if (!ledger.owns(app, agent, sessionId)) {
        // A thread that is already there belongs to the owner or another app: naming its id must never hand it over.
        const there = await call(`${CHATS}/api/sessions/${encodeURIComponent(sessionId)}?agent=${encodeURIComponent(agent)}`, 'GET')
        if (there.ok) refuse(409, 'thread_exists')
        if (there.status !== 404) refuse(503, 'agent_unavailable')
        if (!ledger.claim(app, agent, sessionId)) refuse(409, 'thread_exists')
      }
      const created = await send(route.path, 'POST')
      // A plain refusal made nothing. An unclear answer (5xx, timeout) may have: the claim stays for the app's retry.
      if (created.status >= 400 && created.status < 500 && created.status !== 409) ledger.release(app, agent, sessionId)
      return answer(created)
    }
    // Another's thread or run looks exactly like one that does not exist.
    if (route.kind === 'follow') {
      if (!ledger.ownsRun(app, agent, route.id)) refuse(404, 'not_found')
      return answer(await send(route.path, 'GET'))
    }
    if (typeof sessionId !== 'string' || !ledger.owns(app, agent, sessionId)) refuse(404, 'not_found')
    if (route.kind === 'thread') return answer(await send(route.path, body ? 'PATCH' : 'GET'))

    if (typeof input.input !== 'string' || !input.input.trim()) refuse(400, 'text_required')
    // The app's key inside its own namespace: a retry finds its run, and no app can name the Service's own runs.
    const key = idempotencyKey ? `wizard-app-${createHash('sha256').update(`${app}\n${agent}\n${idempotencyKey}`).digest('hex').slice(0, 40)}` : ''
    const started = await send(route.path, 'POST', key)
    const run = started.ok ? String(started.payload?.run_id || started.payload?.id || '') : ''
    if (run) ledger.addRun(app, agent, run)
    return answer(started)
  }

  return {
    async handle(app, route, request) {
      try { return await handle(app, route, request) } catch (error) {
        if (error?.appThreads) return error.appThreads
        throw error
      }
    },
    close: () => ledger.close(),
  }
}
