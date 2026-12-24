// AI Look up: a fast, stateless, context-only explanation of a selected word, phrase, sentence or paragraph in a chat
// message (a whole passage up to 1,200 characters / 200 words: wizard-ux issue 2991).
//
//   POST /wizard/v1/lookup/stream   {text, before?, after?, frame?, agent?, session?}
//     -> 200 application/x-ndjson: {type:'delta',text}... then exactly one {type:'done',text,model,provider}.
//        Bad input / private source / no usable model: plain JSON 4xx/503 before streaming, with a `detail` that says
//        which capability is missing (never a secret).
//
// Look up is a core WizardOS feature (issue 885, James 9 Dec): it calls the owner's own connection apps (Claude,
// ChatGPT, ...) directly at their box-only `POST /api/infer`, the stateless contract the Connection Router uses: one
// explicit passage, the fast-tier model of that subscription, no Hermes, thread, memory, profile or tools. The owner's
// primary subscription (the main agent's provider) goes first; when a route is unavailable, signed out, at its limit,
// times out or has nothing usable to say, the next connected subscription is tried. An answer the owner has seen stream in
// stays (issue 1027): a format or length miss is tidied, never answered again by another subscription.
// Routes are read again on every request, so Retry re-checks them. Nothing is persisted or logged.
//
// Privacy: text of a private (Tinfoil) agent, an incognito or a hidden thread never leaves for a cloud model: refused
// with 403 before any route is read. A private (Tinfoil) primary uses only its own app's fast private model and never
// falls back to a cloud subscription, and a primary that cannot be read sends nothing (the main agent might be private).
import { StringDecoder } from 'node:string_decoder'
import { SYSTEM_RESEARCH, citedSource, researchMessage, searchQuery, searchWeb, threadContext } from './lookup-research.mjs'
import { LOCAL_MS, SYSTEM_OWN_CONTEXT, keyWord, ownContextMessage, ownSource, ownWebQuery } from './lookup-own-context.mjs'
import { plainAnswer } from './lookup-answer.mjs'
import { transientSocketError } from './transient-socket.mjs'

export const LOOKUP_MODEL = 'claude-haiku-4-5'
export const LOOKUP_DEADLINE_MS = 30_000
export const MAX_TERM_CHARS = 1200
export const MAX_TERM_WORDS = 200
export const MAX_SIDE_CHARS = 800
// The passage the model reads: the selection with its nearest context each side, never more.
const MAX_PASSAGE = MAX_TERM_CHARS + 2 * MAX_SIDE_CHARS
const MAX_SIDE_ACCEPTED = 1600
const MAX_STREAMED = 1400
const BODY_LIMIT = 16 * 1024
const BUSY = 'Ask AI is busy with other questions. Tap Retry in a moment.'
const NO_PROVIDER = 'Ask AI needs a connected Claude, ChatGPT or Tinfoil subscription. Connect one in its app, then tap Retry.'
const PRIVATE_PRIMARY = 'Your main subscription is private (Tinfoil or a local model), and no private app can answer Ask AI, so nothing was sent to a cloud model. Update the Tinfoil app, then tap Retry.'
const PRIMARY_UNKNOWN = 'Ask AI could not check which subscription your agent uses, so nothing was sent. Tap Retry in a moment.'
const PER_ROUTE_MS = 20_000
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u
const MAX_UPSTREAM = 256 * 1024
// What each connection-app failure code means to the owner (wizard.ai-connection codes plus this module's own).
const WHY = {
  signed_out: (name) => `${name} is signed out`,
  expired: (name) => `${name}'s sign-in has expired`,
  limit: (name) => `${name} is at its usage limit`,
  unreachable: (name) => `${name} did not answer`,
  timeout: (name) => `${name} took too long`,
  no_fast_model: (name) => `${name} offers no fast model`,
  no_model_route: (name) => `${name} cannot answer one-off questions yet`,
  invalid: (name) => `${name} gave an unusable answer`,
  provider_error: (name) => `${name} failed`,
  no_grant: (name) => `${name} is not set up for Ask AI yet`,
}
// Skips that can never work on this box until something is installed or updated (issue 987): named only when nothing
// else explains a failure, so they don't ride along on every failure message.
const QUIET = new Set(['no_fast_model', 'no_grant'])
const why = (code, name) => (WHY[code] || WHY.provider_error)(name)

const badControl = (text) => [...text].some((char) => char.charCodeAt(0) < 32 && !/\s/u.test(char))

export class LookupInputError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; this.name = 'LookupInputError' }
}

/** Validate the request body. Returns {text, before, after, frame, agent, session}; throws LookupInputError. */
export function parseLookup(body) {
  const allowed = new Set(['text', 'before', 'after', 'frame', 'agent', 'session'])
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !allowed.has(key))) {
    throw new LookupInputError('Send the selected text with optional surrounding message text only.')
  }
  const { text, before = '', after = '', frame = '', agent = '', session = '' } = body
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_TERM_CHARS || text.trim().split(/\s+/u).length > MAX_TERM_WORDS
    || badControl(text) || !/[\p{L}\p{N}]/u.test(text)) {
    throw new LookupInputError(`Select up to a paragraph (${MAX_TERM_CHARS} characters and ${MAX_TERM_WORDS} words).`)
  }
  for (const [name, value] of [['before', before], ['after', after]]) {
    if (typeof value !== 'string' || value.length > MAX_SIDE_ACCEPTED || badControl(value)) throw new LookupInputError(`Invalid ${name} context.`)
  }
  if (typeof frame !== 'string' || frame.length > 80 || badControl(frame) || /[\r\n]/u.test(frame)) throw new LookupInputError('Invalid frame.')
  if (typeof agent !== 'string' || (agent && !/^[a-z][a-z0-9-]{0,30}$/u.test(agent))) throw new LookupInputError('Invalid agent.')
  if (typeof session !== 'string' || session.length > 200) throw new LookupInputError('Invalid session.')
  return {
    text: text.trim(),
    // Only the nearest 800 characters each side reach the model, whatever the caller sent.
    before: before.length > MAX_SIDE_CHARS ? before.slice(-MAX_SIDE_CHARS) : before,
    after: after.slice(0, MAX_SIDE_CHARS),
    frame: frame.trim(),
    agent,
    session,
  }
}

/** The passage handed to the model: surrounding text with the term in place. */
export function passageOf({ text, before, after }) {
  return `${before}${text}${after}`.replace(/[ \t]+\n/gu, '\n').replace(/\n{3,}/gu, '\n\n').trim()
}

/**
 * The model's final text as the plain answer the owner sees (lookup-answer.mjs tidies format and length). Throws only
 * when nothing usable is left: empty, or just the selected term. `shown`: the owner already read it as it streamed, so a
 * very short answer stays too; unseen, it is not worth showing.
 */
export function completion(value, term, { shown = false, partial = false } = {}) {
  if (typeof value !== 'string') throw new Error('invalid completion')
  const text = plainAnswer(value, { partial })
  const letters = (part) => part.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
  if (!letters(text) || letters(text) === letters(term) || (!shown && text.length < 12)) {
    throw new Error('invalid completion')
  }
  return text
}

/** The model that answered is the fast model asked for, or a dated snapshot of it (claude-haiku-4-5-20251001). */
const sameModel = (reported, asked) => typeof reported === 'string' && (reported === asked || reported.startsWith(`${asked}-`))
/** An error code an app reported (`{code}` or `{ok:false, error:{code}}`), else provider_error. */
const errorCode = (value) => {
  const code = typeof value?.code === 'string' ? value.code : typeof value?.error?.code === 'string' ? value.error.code : ''
  return WHY[code] ? code : 'provider_error'
}

/**
 * Ask one connection app's `/api/infer` once: returns {text, model, partial?} or throws {code}. Once text has gone out, a
 * stream that is only malformed or too long is not a failed route (issue 1027): what arrived comes back, `partial` when it
 * never finished.
 */
async function inferOnce(fetchImpl, route, input, signal, onDelta = () => {}, research) {
  const passage = passageOf(input)
  // The connection apps' /api/infer streams SSE by default (their contract check defaults `stream` to true), so no
  // flag is sent; a plain JSON answer is read too. Look up always reads the wider thread and any web results
  // (issue 988, on for everyone: lookup-research.mjs).
  // Issue 996 (switch wizard/lookup-own-context): the agent's own notes and earlier chats join the thread and the web.
  const content = research.own ? ownContextMessage(input, passage.slice(0, MAX_PASSAGE), research.context, research.own, research.search)
    : researchMessage(input, passage.slice(0, MAX_PASSAGE), research.context, research.search)
  const body = { model: route.model, system: research.own ? SYSTEM_OWN_CONTEXT : SYSTEM_RESEARCH, max_tokens: 1024,
    messages: [{ role: 'user', content }] }
  const failed = (code) => Object.assign(new Error(code), { code })
  const malformed = () => Object.assign(failed('invalid'), { malformed: true })
  let upstream
  try {
    // A private route carries the gateway's grant key for that app (service.mjs); no redirects, so it never leaves it.
    upstream = await fetchImpl(route.url, { method: 'POST', signal, redirect: 'error',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...(route.grant ? { 'X-Wizard-Grant': route.grant } : {}) },
      body: JSON.stringify(body) })
  } catch (error) {
    // A refused or reset socket before any answer: the caller asks the same route once more (issue 987).
    throw Object.assign(failed(signal.aborted ? 'timeout' : 'unreachable'), { transient: !signal.aborted && transientSocketError(error) })
  }
  if (!upstream.ok || !upstream.body) {
    let code = upstream.status === 429 ? 'limit' : 'provider_error'
    try { const value = await upstream.json(); if (errorCode(value) !== 'provider_error') code = errorCode(value) } catch { /* plain status */ }
    throw failed(code)
  }
  const json = /^application\/json\b/iu.test(String(upstream.headers?.get?.('content-type') || ''))
  const decoder = new StringDecoder('utf8') // keeps a multi-byte character split across chunks whole
  let buffer = ''
  let total = 0
  let text = ''
  // One event, whatever shape the app uses: `type` in the data, or only the SSE `event:` name (the ChatGPT app relays
  // its agent's frames: `delta {text}`, `done {ok, model}`, `error {ok:false, error:{code}}`).
  const take = (kind, event) => {
    if (kind === 'delta' || kind === 'text') {
      if (typeof event.text !== 'string') throw malformed()
      const piece = event.text.slice(0, MAX_STREAMED - text.length)
      text += piece
      if (piece) onDelta(piece)
      // Longer than any answer the pop shows: stop reading, completion() cuts it.
      return piece.length < event.text.length ? { text, model: route.model } : null
    }
    if (kind === 'done') {
      if (event.ok === false) throw failed(errorCode(event))
      // The answer must come from the fast model asked for, never a silent substitute: another model's answer is refused
      // before anything was shown; one the owner already read stays, under the name of the model that wrote it.
      if (!sameModel(event.model, route.model) && !text.trim()) throw malformed()
      const full = [event.text, event.content].find((value) => typeof value === 'string' && value.trim())
      return { text: full ?? text, model: MODEL_ID.test(event.model || '') ? event.model : route.model }
    }
    if (kind === 'error') throw failed(errorCode(event))
    throw malformed()
  }
  try {
    for await (const chunk of upstream.body) {
      total += chunk.length
      if (total > MAX_UPSTREAM) throw malformed()
      buffer += decoder.write(Buffer.from(chunk)).replace(/\r\n/gu, '\n')
      if (json) continue
      let at
      while ((at = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, at).split('\n'); buffer = buffer.slice(at + 2)
        const data = frame.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
        if (!data) continue // heartbeat comment or empty frame
        const name = (frame.find((line) => line.startsWith('event:')) || '').slice(6).trim()
        let event
        try { event = JSON.parse(data) } catch { throw malformed() }
        if (!event || typeof event !== 'object' || (event.type && name && event.type !== name)) throw malformed()
        const done = take(event.type || name, event)
        if (done) return done
      }
    }
    if (json) {
      // A non-streaming answer: {ok, model, content} (or a done-shaped object).
      let value
      try { value = JSON.parse(buffer) } catch { throw malformed() }
      return take(value?.type || 'done', value || {})
    }
  } catch (error) {
    // An abort (per-route deadline or a closed client) surfaces as AbortError, whose own `code` is not ours.
    if (signal.aborted) throw failed('timeout')
    if (error?.malformed && text.trim()) return { text, model: route.model, partial: true }
    if (error?.code && WHY[error.code]) throw error
    throw Object.assign(failed('unreachable'), { transient: !text && transientSocketError(error) })
  } finally { await upstream.body?.cancel?.().catch(() => undefined) }
  // The stream ended without its done.
  if (text.trim()) return { text, model: route.model, partial: true }
  throw malformed()
}

/**
 * Returns {handle, routes}: `handle(request, response, ctx)` answers the request (true = answered).
 * routes(): {routes: [{provider, name, url, model}], skipped: [{provider, name, code}], primary} read fresh per request
 * (ai-usage.mjs fastModelRoutes). isPrivate(agentId) / isHiddenSession(session) are server-side gates.
 */
export function createLookup({ routes = async () => ({ routes: [], skipped: [] }), fetchImpl = fetch, slots = 3, deadlineMs = LOOKUP_DEADLINE_MS, perRouteMs = PER_ROUTE_MS,
  readThread = async () => [], searchUrl = () => '', threadMs = 1500, searchMs = 4000,
  ownContextOn = () => false, readOwnContext = async () => ({ notes: [], threads: [] }), ownMs = LOCAL_MS } = {}) {
  let busy = 0
  // Issue 996 (owner switch wizard/lookup-own-context, off by default): the thread's agent's own notes and recent chats,
  // read server-side for the agent and session the request names (already refused when private, incognito or hidden),
  // bounded in time; any failure reads as nothing found. `skip(id)` refuses an earlier thread the owner must not see here.
  async function ownOf(input, skip, signal) {
    const key = keyWord(input.text)
    if (!key) return { notes: [], threads: [], key }
    try {
      const got = await Promise.race([readOwnContext({ agent: input.agent, session: input.session, key, skip, signal }),
        new Promise((resolve) => { setTimeout(() => resolve(null), ownMs).unref?.() })])
      return { notes: Array.isArray(got?.notes) ? got.notes : [], threads: Array.isArray(got?.threads) ? got.threads : [], agent: got?.agent || input.agent || '', key }
    } catch { return { notes: [], threads: [], key } }
  }
  // Issue 988 (on for everyone): the thread's own history, read server-side for the session the shell
  // names (never trusted from the caller), bounded in time; any failure reads as no thread.
  async function threadOf(input, signal) {
    if (!input.session) return []
    try {
      return await Promise.race([readThread({ agent: input.agent, session: input.session, signal }),
        new Promise((resolve) => { setTimeout(() => resolve([]), threadMs).unref?.() })]) || []
    } catch { return [] }
  }

  async function handle(request, response, { sendJson, readBody, isPrivate = () => false, isHiddenSession = () => false }) {
    if (request.method !== 'POST') { sendJson(response, 405, { error: 'method_not_allowed' }, { Allow: 'POST' }); return true }
    if (!String(request.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) { sendJson(response, 415, { error: 'json_required' }); return true }
    let input
    try {
      let raw
      try { raw = await readBody(request, BODY_LIMIT) } catch (error) { throw new LookupInputError('Request too large.', error?.status === 413 ? 413 : 400) }
      let json
      try { json = JSON.parse(Buffer.from(raw).toString('utf8')) } catch { throw new LookupInputError('Invalid JSON.') }
      input = parseLookup(json)
    } catch (error) {
      if (error instanceof LookupInputError) { sendJson(response, error.status, { error: 'invalid_request', detail: error.message }); return true }
      throw error
    }
    if ((input.agent && isPrivate(input.agent)) || (input.session && (/(?:^|[:/])incog_/u.test(input.session) || isHiddenSession(input.session)))) {
      sendJson(response, 403, { error: 'private_thread', detail: 'Private threads never use a cloud model.' }); return true
    }
    if (busy >= slots) { sendJson(response, 503, { error: 'lookup_busy', detail: BUSY }); return true }
    busy += 1
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(), deadlineMs)
    const onClose = () => { if (!response.writableEnded) controller.abort() }
    response.on('close', onClose)
    try {
      let own = false
      try { own = ownContextOn() === true } catch { own = false }
      const routesRead = Promise.resolve().then(() => routes()).catch(() => ({ routes: [], skipped: [] }))
      // Switch on: the web search starts as soon as the routes are known, alongside the thread and the agent's own reads.
      const webRead = own ? routesRead.then(async (value) => {
        const known = value || {}
        const query = known.privatePrimary !== true && known.primary !== 'unknown' && Array.isArray(known.routes) && known.routes.length ? ownWebQuery(input.text) : ''
        let at = ''
        try { at = query ? String(searchUrl() || '') : '' } catch { at = '' }
        return { query: at ? query : '', results: at ? await searchWeb(fetchImpl, at, query, { signal: controller.signal, timeoutMs: searchMs }) : [] }
      }) : null
      const [rawFound, thread, ownFound, ownWeb] = await Promise.all([
        routesRead,
        threadOf(input, controller.signal),
        own ? ownOf(input, (id) => isHiddenSession(id), controller.signal) : null,
        webRead,
      ])
      const found = rawFound || { routes: [], skipped: [] }
      const context = threadContext(thread, input)
      // Search only when the primary is known and not private and some route can answer: a private (or unreadable, so
      // maybe private) primary keeps its private route, since the Search app's engines are not private. A private app
      // that is only a fallback (Tinfoil connected next to a Claude primary) does not stop it: only the term is searched.
      const routesNow = Array.isArray(found.routes) ? found.routes : []
      const searchable = found.privatePrimary !== true && found.primary !== 'unknown' && routesNow.length > 0
      let study
      if (ownWeb) {
        const checked = ['the thread', 'the notes', 'earlier chats', ...(ownWeb.query ? ['a web search'] : [])].join(', ')
        study = { context, search: ownWeb, own: { ...ownFound, checked } }
      } else {
        const query = searchable ? searchQuery(input, context) : ''
        let url = ''
        try { url = query ? String(searchUrl() || '') : '' } catch { url = '' }
        const results = url ? await searchWeb(fetchImpl, url, query, { signal: controller.signal, timeoutMs: searchMs }) : []
        study = { context, search: { query: url ? query : '', results } }
      }
      const list = routesNow
      const skipped = Array.isArray(found.skipped) ? found.skipped : []
      const reasons = skipped.filter((row) => !QUIET.has(row.code)).map((row) => why(row.code, row.name))
      const quiet = skipped.filter((row) => QUIET.has(row.code)).map((row) => why(row.code, row.name))
      let started = false
      const stopped = [] // the routes whose shown text was dropped, in plain words
      const emit = (event) => { if (!response.writableEnded && !response.destroyed) response.write(`${JSON.stringify(event)}\n`) }
      const begin = () => {
        if (started) return
        started = true
        response.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Accel-Buffering': 'no' })
      }
      for (const route of list) {
        if (controller.signal.aborted) break
        const step = new AbortController()
        const stop = () => step.abort()
        controller.signal.addEventListener('abort', stop, { once: true })
        const timer = setTimeout(stop, perRouteMs)
        let shown = false
        let answer
        try {
          // Deltas go out as they arrive (provisional); the done carries the same answer, tidied.
          const onDelta = (text) => { begin(); if (text.trim()) shown = true; emit({ type: 'delta', text }) }
          try { answer = await inferOnce(fetchImpl, route, input, step.signal, onDelta, study) }
          catch (error) {
            if (!error?.transient || shown || step.signal.aborted) throw error
            answer = await inferOnce(fetchImpl, route, input, step.signal, onDelta, study)
          }
          const text = completion(answer.text, input.text, { shown, partial: answer.partial === true })
          // Issue 988: an answer that used a web search carries its one source link.
          const source = study.own ? ownSource(answer.text, { agent: study.own.agent, notes: study.own.notes, threads: study.own.threads, results: study.search.results })
            : study?.search.query ? citedSource(answer.text, study.search.results) : null
          if (response.destroyed) return true
          begin()
          emit({ type: 'done', text, model: answer.model, provider: route.provider, ...(source ? { source } : {}),
            ...(stopped.length ? { note: `${stopped.join('; ')}; answered by ${route.name}` } : {}) })
          response.end()
          return true
        } catch (error) {
          reasons.push(why(error?.code || 'invalid', route.name))
          // The next route starts over: clients drop the partial text they were shown.
          if (shown) {
            stopped.push(error?.code || answer?.partial ? `${route.name} stopped part-way` : why('invalid', route.name))
            emit({ type: 'reset' })
          }
        } finally {
          clearTimeout(timer)
          controller.signal.removeEventListener('abort', stop)
        }
      }
      if (response.destroyed || response.writableEnded) return true
      const said = [...new Set(reasons.length ? reasons : quiet)].slice(0, 4).join('; ')
      if (!list.length && found?.primary === 'unknown') { sendJson(response, 503, { error: 'lookup_primary_unknown', detail: PRIMARY_UNKNOWN }); return true }
      if (found?.privatePrimary === true) {
        // A private primary only ever uses its own app (Tinfoil's fast model): say why it could not, never a cloud fallback.
        const detail = said ? `Ask AI could not get an answer from your private subscription: ${said}. Nothing was sent to a cloud model. Tap Retry to try again.` : PRIVATE_PRIMARY
        if (started) { emit({ type: 'error', status: 503, error: detail }); response.end(); return true }
        sendJson(response, 503, { error: list.length ? 'lookup_provider_failed' : 'lookup_private_primary', detail }); return true
      }
      if (started) { emit({ type: 'error', status: 503, error: `Ask AI could not get an answer: ${said}. Tap Retry to try again.` }); response.end(); return true }
      if (!list.length && !reasons.length && !quiet.length) { sendJson(response, 503, { error: 'lookup_no_provider', detail: NO_PROVIDER }); return true }
      sendJson(response, 503, { error: list.length ? 'lookup_provider_failed' : 'lookup_no_provider',
        detail: `Ask AI could not get an answer: ${said}. ${list.length ? 'Tap Retry to try again.' : 'Check the Claude, ChatGPT or Tinfoil app, then tap Retry.'}` })
    } finally {
      clearTimeout(deadline)
      response.off('close', onClose)
      busy -= 1
    }
    return true
  }
  return { handle, routes }
}
