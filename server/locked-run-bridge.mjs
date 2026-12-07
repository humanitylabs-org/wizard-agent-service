import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { abortKeeperStream, keeperFetch, keeperUnavailable } from './run-stream-keeper.mjs'
import { migrateJson, atomicStoreWrite } from './thread-reference.mjs'
import { RunEventLog } from './run-event-log.mjs'
import { claudeModelId } from './agents.mjs'

const idPattern = /^[A-Za-z0-9._:-]{1,180}$/
// Connect-phase failures: the request never reached Hermes, so a replay cannot duplicate it.
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'])
export function neverSent(error) {
  for (let e = error, depth = 0; e && depth < 4; e = e.cause, depth++) if (NOT_SENT_CODES.has(e.code)) return true
  return false
}
const fail = (message, status = 422) => Object.assign(new Error(message), { status })
// Hermes' JSON refusal ({ error: { message } } or { error: "..." }) as one short line, or ''.
export function hermesRefusal(raw) {
  let value = null
  try { value = JSON.parse(String(raw)) } catch { return '' }
  const error = value?.error
  const said = typeof error === 'string' ? error : typeof error?.message === 'string' ? error.message : typeof value?.message === 'string' ? value.message : ''
  return said.replace(/\s+/g, ' ').trim().slice(0, 300)
}
export function hermesRefusalCode(raw) {
  try { const code = JSON.parse(String(raw))?.error?.code; return typeof code === 'string' ? code : '' } catch { return '' }
}
// Hermes api_server _runtime_lock_error: the requested model lock has no route on this Hermes (409). Retrying the same
// send can never route it; picking another model can.
const PERMANENT_REFUSALS = new Set(['model_lock_unavailable', 'missing_model'])

// A stale client can keep sending its old Opus default after the thread was locked elsewhere.
// Deliberate picker changes persist the new lock first, so a stored Opus selection still wins.
export function selectLockedRoute(value, stored, log) {
  const explicit = value.model && value.provider ? { model: value.model, provider: value.provider } : null
  const confirmed = stored?.model && stored?.provider ? { model: stored.model, provider: stored.provider } : null
  if (value.require_model_lock && explicit) return explicit
  if (typeof explicit?.model === 'string' && explicit.model.startsWith('claude-opus')
    && confirmed && typeof confirmed.model === 'string' && !confirmed.model.startsWith('claude-opus')) {
    log('[locked-run] stale Opus send retained the confirmed non-Opus session route')
    return confirmed
  }
  return explicit || confirmed
}

// Issue 874: Hermes runs a Claude model on the Anthropic route under its dashed id (claude-fable-5-1) even when the
// lock names the catalogue's dotted spelling (claude-fable-5.1), then fails the finished turn on a literal compare.
// So a lock on that route always names the dashed id, and the two spellings count as the same model.
const DASHED_CLAUDE_PROVIDER = /^(?:anthropic|claude)(?:-|$)/u
export function canonicalModelRoute(route) {
  if (typeof route?.model !== 'string' || typeof route.provider !== 'string' || !DASHED_CLAUDE_PROVIDER.test(route.provider)) return route
  const model = claudeModelId(route.model)
  return model === route.model ? route : { ...route, model }
}
const sameModel = (a, b) => a === b || (typeof a === 'string' && typeof b === 'string' && /^claude-/u.test(a) && claudeModelId(a) === claudeModelId(b))
// Hermes' "confirmed model lock runtime mismatch" raised only because of the dotted/dashed spelling above. Hermes raises it
// after the turn finished and its reply was written, so such a run delivered its answer.
const SPELLING_MISMATCH = /confirmed model lock runtime mismatch: expected provider=(\S+) model=(\S+); actual provider=(\S+) model=(\S+)/u
export function spellingOnlyMismatch(error) {
  const text = typeof error === 'string' ? error : typeof error?.message === 'string' ? error.message : ''
  const found = SPELLING_MISMATCH.exec(text)
  return Boolean(found) && found[1] === found[3] && found[2] !== found[4] && /^claude-/u.test(found[2]) && sameModel(found[2], found[4])
}
// A run payload that failed only for that spelling, told as the completed run it was (null when it is not one).
export function healSpellingMismatch(payload) {
  if (payload?.status !== 'failed' || !spellingOnlyMismatch(payload.error)) return null
  const healed = { ...payload, status: 'completed' }
  delete healed.error; delete healed.safe_error
  return healed
}

export function runtimeMatches(runtime, route) {
  if (!sameModel(runtime?.model, route.model)) return false
  if (runtime.provider === route.provider) return true
  // Hermes names the transport "custom"; the requested slug may disambiguate ONLY that actual transport.
  return runtime.provider === 'custom' && route.provider.startsWith('custom:')
    && runtime.requested?.provider === route.provider
}

export function sessionMessage(input) {
  if (typeof input === 'string') return input
  if (!Array.isArray(input)) throw fail('Invalid locked-chat input', 400)
  if (input.every(item => !item?.role)) return input  // already multimodal content parts
  if (!input.every(item => item?.role === 'user')) throw fail('Locked chat input must contain user messages only', 400)
  return input.flatMap(item => typeof item.content === 'string' ? [{ type: 'text', text: item.content }]
    : Array.isArray(item.content) ? item.content : [])
}

// A distinctive slice of the user's own words, used to find this exact send in the Hermes transcript.
export function probeText(input) {
  let text = ''
  try {
    const message = sessionMessage(input)
    text = typeof message === 'string' ? message
      : message.filter(part => part?.type === 'text' || part?.type === 'input_text').map(part => part.text || '').join('\n')
  } catch { return '' }
  text = text.replace(/\[WIZARD_FILES_V1\][\s\S]*?\[\/WIZARD_FILES_V1\]/g, '').trim()
  return text.slice(0, 120)
}

export class LockedRunBridge {
  constructor({ fetchImpl = fetch, origin, statePath = '', sessionRoute = () => null, deliveryProbe = null, uncertainSettleMs = 15_000, keeperSocket = '', log = (line) => console.warn(line), onCompleted = null }) {
    // onCompleted(entry, payload): the finished turn's transcript, so files it sent are kept before any cache prune.
    this.onCompleted = onCompleted
    // Hermes interrupts a locked turn when its stream closes. The run stream keeper holds that
    // stream in a separate process so an Agent Service restart no longer cuts replies.
    this.keeperSocket = keeperSocket
    this.keeperState = ''
    this.log = log
    this.rawFetch = fetchImpl
    // deliveryProbe(sessionId, sinceMs) -> true (Hermes has a user turn since then), false (it does not), null (unknown).
    // Lets an uncertain send (connection lost mid-request, e.g. a gateway restart) be replayed once Hermes
    // provably never recorded it, instead of failing James's message permanently.
    this.deliveryProbe = deliveryProbe
    this.uncertainSettleMs = uncertainSettleMs
    this.origin = origin.replace(/\/$/, '')
    this.statePath = statePath
    this.sessionRoute = sessionRoute
    this.entries = new Map()
    this.pending = new Map()
    this.streams = new Set()
    // Live progress of each locked turn, served as GET /v1/runs/<id>/events (Hermes 404s that for chat/stream runs).
    this.events = new RunEventLog()
    if (statePath) {
      migrateJson(statePath, rows => rows.map(([key, row]) => [key, { ...row, agent_id: row.agent_id ?? 'hermes', session_id: row.session_id ?? row.sessionId }]))
      try { this.entries = new Map(JSON.parse(readFileSync(statePath, 'utf8'))) }
      catch (error) { if (error.code !== 'ENOENT') throw fail('Model-route journal is unreadable', 503) }
    }
  }
  isLockedRun(runId) {
    return Boolean(runId) && Boolean(this.entryForRun(runId))
  }
  // Issue 761, round 12: the journal keeps every model-locked send for its idempotency key, so on a box used for months
  // it holds thousands of entries, and each run poll (about one a second while a chat is Working) copied and searched
  // all of them: the live box's `fetch locked-run-bridge.mjs` self time. Every change to the journal goes through
  // save(), so the run id index is rebuilt only after one.
  entryForRun(runId) {
    if (!runId) return undefined
    return this.indexed().runs.get(runId)
  }
  /** True when the journal holds a model-locked send of this thread (same index). */
  hasSession(sessionId) {
    return Boolean(sessionId) && this.indexed().sessions.has(sessionId)
  }
  indexed() {
    if (!this.index || this.indexVersion !== this.version || this.indexSize !== this.entries.size) {
      const runs = new Map(), sessions = new Set()
      for (const entry of this.entries.values()) {
        if (entry.runId && !runs.has(entry.runId)) runs.set(entry.runId, entry)
        if (entry.sessionId) sessions.add(entry.sessionId)
      }
      this.index = { runs, sessions }; this.indexVersion = this.version; this.indexSize = this.entries.size
    }
    return this.index
  }
  save() {
    this.version = (this.version ?? 0) + 1
    if (!this.statePath) return
    mkdirSync(dirname(this.statePath), { recursive: true, mode: 0o700 })
    atomicStoreWrite(this.statePath, JSON.stringify([...this.entries]))
  }
  async fetch(url, init = {}) {
    const target = new URL(url)
    if (target.origin === new URL(this.origin).origin && /^\/v1\/runs\/[^/]+$/.test(target.pathname) && (!init.method || init.method === 'GET')) {
      const response = await this.rawFetch(url, init)
      if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) return response
      let value = await response.json()
      value = healSpellingMismatch(value) ?? value
      const entry = this.entryForRun(target.pathname.split('/').at(-1))
      const actual = value.runtime || value.usage?.runtime || entry?.runtime
      if (actual) value.runtime = actual
      if (entry && actual && !runtimeMatches(actual, entry)) {
        value.status = 'failed'; value.output = null; value.error = 'Selected model/provider did not match the observed runtime'
      }
      return new Response(JSON.stringify(value), { status: response.status, headers: response.headers })
    }
    if (target.origin !== new URL(this.origin).origin || target.pathname !== '/v1/runs' || init.method !== 'POST')
      return this.rawFetch(url, init)
    let value
    try { value = JSON.parse(init.body.toString()) }
    catch { throw fail('Invalid model-route request', 400) }
    // Resolve once: the effective route must drive launch, the journal and runtime checks alike.
    const stored = this.sessionRoute(value.session_id)
    if (!value.require_model_lock && !stored) return this.rawFetch(url, init)
    const selected = selectLockedRoute(value, stored, this.log)
    const route = canonicalModelRoute(selected)
    if (!route && !value.require_model_lock) return this.rawFetch(url, init)
    if (!route?.model || !route?.provider || !idPattern.test(value.session_id || ''))
      // A send with no route into a thread with no saved route either (wizard-ux issue 1973): the owner's words say what to do.
      throw Object.assign(fail('No confirmed model/provider for this message', 400), { code: 'no_model_route' })
    return this.start(value, route, init, selected)
  }
  async start(value, route, init, selected = route) {
    const headers = new Headers(init.headers)
    const idem = headers.get('Idempotency-Key')
    if (!idem) throw fail('Model-locked sends need an idempotency key', 400)
    const key = createHash('sha256').update(value.session_id + '\0' + idem).digest('hex')
    const requestHash = createHash('sha256').update(JSON.stringify({ ...value, ...route })).digest('hex')
    const existing = this.entries.get(key)
    // A send journalled before issue 874 hashed the dotted Claude id it was sent with.
    const sentHash = selected === route ? requestHash : createHash('sha256').update(JSON.stringify({ ...value, ...selected })).digest('hex')
    if (existing && existing.requestHash !== requestHash && existing.requestHash !== sentHash) throw fail('Idempotency key belongs to a different selected model or message')
    if (this.pending.has(key)) return this.response(await this.pending.get(key), true)
    if (existing?.runId) return this.response(existing, true)
    if (existing && !(await this.provablyUndelivered(key, existing, value.session_id, probeText(value.input))))
      throw fail('Model-locked delivery is uncertain; automatic replay is blocked to avoid a duplicate')
    const entry = { sessionId: value.session_id, session_id: value.session_id, agent_id: 'hermes', ...route, requestHash, state: 'starting', createdAt: Date.now() }
    this.entries.set(key, entry); this.save()
    const task = this.launch(value, route, headers, entry)
    this.pending.set(key, task)
    try { return this.response(await task) }
    finally { this.pending.delete(key) }
  }
  async provablyUndelivered(key, existing, sessionId, text) {
    if (existing.state !== 'uncertain' || typeof this.deliveryProbe !== 'function') return false
    // Give a send that did reach Hermes time to land in its transcript before judging it missing.
    if (Date.now() - existing.createdAt < this.uncertainSettleMs)
      throw fail('Model-locked delivery is being confirmed; retrying shortly', 503)
    let seen
    try { seen = await this.deliveryProbe(sessionId, existing.createdAt - 1_000, text) }
    catch { seen = null }
    if (seen === null || seen === undefined) throw fail('Model-locked delivery could not be confirmed yet; retrying', 503)
    if (seen) return false
    this.entries.delete(key); this.save()
    return true
  }
  response(entry, replay = false) {
    return new Response(JSON.stringify({ object: 'run', run_id: entry.runId, session_id: entry.sessionId,
      status: 'running', runtime: { model: entry.model, provider: entry.provider, model_lock: 'accepted' },
      created_at: entry.createdAt / 1000 }), {
      status: 202, headers: { 'Content-Type': 'application/json', ...(replay ? { 'Idempotency-Replayed': 'true' } : {}) },
    })
  }
  async openStream(path, init) {
    if (this.keeperSocket) {
      try {
        const response = await keeperFetch(this.keeperSocket, { path, headers: init.headers, body: init.body })
        if (this.keeperState !== 'on') { this.keeperState = 'on'; this.log('[locked-run] reply streams held by the run stream keeper') }
        return response
      } catch (error) {
        if (!keeperUnavailable(error)) throw error
        if (this.keeperState !== 'off') {
          this.keeperState = 'off'
          this.log(`[locked-run] run stream keeper unavailable (${error.code}); streaming directly, so a restart would interrupt replies`)
        }
      }
    }
    return this.rawFetch(this.origin + path, init)
  }
  async launch(value, route, headers, entry) {
    // This native endpoint passes confirmed_runtime_lock to _create_agent, disables fallbacks and overrides /model.
    // Its run id uses the same native registry: status, steer, stop and approvals keep their existing URLs.
    const body = { ...value, ...route, require_model_lock: true, message: sessionMessage(value.input) }
    delete body.input
    if (typeof body.instructions === 'string') body.instructions = body.instructions.replace(
      'Join any delegated work in this run, inspect its result, finish integration or release work, and verify the real target before giving one final answer.',
      'When you hand work to background helpers, say in one short line what is running and end the turn. Wizard returns their results as a follow-up turn; then finish and verify the original request.')
    headers.set('Accept', 'text/event-stream')
    headers.set('Content-Type', 'application/json')
    let upstream
    try {
      // The stream belongs to the durable send, not the browser connection which may close on acknowledgement.
      upstream = await this.openStream('/api/sessions/' + encodeURIComponent(value.session_id) + '/chat/stream',
        { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual' })
      if (!upstream.ok) {
        const key = [...this.entries].find(([, e]) => e === entry)?.[0]
        if (key) this.entries.delete(key)
        this.save()
        // Hermes says why it refused the turn (wizard-os issue 1195): keep its words, so the failure can be named.
        // A refusal no retry can change (a bad request, a model lock Hermes cannot route) fails at once with them,
        // instead of retrying the same refused send for ever; a busy session or a restarting Hermes still retries.
        const raw = await upstream.text().catch(() => '')
        const why = hermesRefusal(raw)
        const permanent = upstream.status === 400 || upstream.status === 422 || PERMANENT_REFUSALS.has(hermesRefusalCode(raw))
        const refusal = fail('Selected model was rejected before execution (' + upstream.status + ')' + (why ? ': ' + why : ''), upstream.status >= 500 ? 503 : permanent ? 422 : 409)
        if (permanent && hermesRefusalCode(raw)) refusal.code = hermesRefusalCode(raw)
        throw refusal
      }
      if (!upstream.body || !upstream.headers.get('content-type')?.includes('text/event-stream'))
        throw fail('Selected model could not start (' + upstream.status + ')', upstream.status >= 500 ? 503 : 409)
    } catch (error) {
      if ([...this.entries.values()].includes(entry)) {
        if (neverSent(error)) {
          const key = [...this.entries].find(([, e]) => e === entry)?.[0]
          if (key) this.entries.delete(key)
        } else entry.state = 'uncertain'
        this.save()
      }
      throw error
    }
    const reader = upstream.body.getReader()
    let accept, reject
    const admitted = new Promise((yes, no) => { accept = yes; reject = no })
    let accepted = false
    const consume = async () => {
      const decoder = new TextDecoder()
      let buffer = ''
      try {
        while (true) {
          const { value: chunk, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n')
          let pos
          while ((pos = buffer.indexOf('\n\n')) !== -1) {
            const frame = buffer.slice(0, pos); buffer = buffer.slice(pos + 2)
            const event = frame.match(/^event:\s*(.+)$/m)?.[1]
            const data = frame.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n')
            if (!data) continue
            let payload
            try { payload = JSON.parse(data) } catch { throw fail('Invalid locked-run event') }
            if (!accepted && event === 'run.started') {
              const meta = payload.runtime
              const ackMatches = (meta?.model || meta?.provider)
                ? runtimeMatches(meta, route)
                : meta?.requested?.model === route.model && meta?.requested?.provider === route.provider
              if (!idPattern.test(payload.run_id || '') || meta?.model_lock !== 'accepted' || !ackMatches)
                throw fail('Hermes did not acknowledge the selected model lock')
              entry.runId = payload.run_id; entry.state = 'running'; this.save()
              this.events.open(entry.runId)
              accepted = true; accept(entry)
            }
            if (accepted && event) this.events.record(entry.runId, event, payload)
            if (event === 'error' && !accepted) {
              const why = hermesRefusal(JSON.stringify({ error: payload?.message ?? payload?.error }))
              throw fail('Selected model failed before acknowledgement' + (why ? ': ' + why : ''))
            }
            if (payload.runtime?.model_lock === 'confirmed') { entry.runtime = payload.runtime; this.save() }
            if (event?.startsWith('run.') && ['completed','failed','cancelled','interrupted'].includes(event.slice(4))) {
              entry.state = event.slice(4)
              if (event === 'run.completed' && this.onCompleted) {
                try { this.onCompleted(entry, payload) } catch (error) { this.log(`[locked-run] keeping sent files failed: ${error?.message || error}`) }
              }
              if (payload.runtime && !runtimeMatches(payload.runtime, route)) entry.state = 'runtime_mismatch'
              this.save()
            }
          }
          if (buffer.length > 32 * 1024 * 1024) throw fail('Locked-run event exceeded the bound')
        }
        if (!accepted) throw fail('Selected model stream ended without an admission receipt')
        this.events.detach(entry.runId)
      } catch (error) {
        if (accepted) this.events.detach(entry.runId)
        entry.state = accepted ? 'stream_disconnected' : 'uncertain'; this.save()
        if (!accepted) reject(error)
        // A deliberate stop must still reach Hermes when the keeper holds the stream.
        if (upstream.keeperStream) await abortKeeperStream(this.keeperSocket, upstream.keeperStream)
        await reader.cancel().catch(() => {})
      } finally { reader.releaseLock() }
    }
    const task = consume()
    this.streams.add(task)
    void task.finally(() => this.streams.delete(task))
    return admitted
  }
}
