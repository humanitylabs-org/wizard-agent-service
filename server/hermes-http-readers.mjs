// Hermes reads over its public HTTP API (stock Hermes, no state.db access).
//
// The Agent Service used to open Hermes's state.db read-only for six reads. These are the HTTP
// replacements for every read stock Hermes exposes; spec/AGENT_BRIDGE.md ("Agent adapter") lists
// the calls a second agent must serve and the reads that still need WIZARD_HERMES_STATE_PATH.
//
//   turn held          POST /v1/runs/<id>/steer {input:""}  400 = agent attached, 404/409 = none
//   abandoned outcome  GET  /api/sessions/<id>/messages?order=latest
//   follow-through     GET  /api/sessions  +  GET /api/sessions/<id>/messages?order=latest&limit=1
//   canonical listing  GET  /api/sessions?source=<s> (paged, one listing per LISTED_SOURCES source)
//
// `request(path, init)` is the caller's authenticated fetch: it returns parsed JSON or throws.

export const FOLLOW_THROUGH_DISPLAY_KIND = 'async_delegation_complete'
const HUMAN_SESSION_SOURCES = new Set(['webui', 'telegram', 'discord', 'slack', 'whatsapp', 'signal', 'wizard-mobile'])
const HUMAN_ID_PREFIXES = ['wizard_', 'wizard-assistant-', 'wizardop_user_']
const SESSION_PAGE = 200
// Issue 931: the sources a Wizard-visible chat can live in. Hermes files every session the Service creates under
// `api_server` (it turns `wizard-mobile` and any unknown source into `api_server`), the messaging gateways under their
// own name. Listing only these (Hermes' GET /api/sessions takes one `source=` each) keeps the cron, subagent and tool
// sessions, tens of thousands a month on a busy box, out of the read: walking them took 170 pages and 3.5 minutes.
const LISTED_SOURCES = ['api_server', ...HUMAN_SESSION_SOURCES]
// A parent ended at one of these is a conversation boundary: the child after a /new (/reset, daily or
// idle reset) or a /branch is its own conversation, as stock Hermes lists it (hermes_state_common.py
// _RESET_END_REASONS + 'branched'). Any other child (a sub-agent run) stays out of Chats.
const BOUNDARY_END_REASONS = new Set(['session_reset', 'session_switch', 'idle', 'daily', 'suspended', 'resume_pending_expired', 'branched'])
const PARENT_LOOKUPS = 50
const PARENT_RECHECK_MS = 60_000
const MAX_AGE_SECONDS = 30 * 24 * 60 * 60

const enc = encodeURIComponent
const listOf = (payload) => (Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.sessions) ? payload.sessions : [])

/**
 * True while an agent is attached to the run (Hermes refuses an empty steer with 400), false when
 * Hermes reports no agent (409) or no longer knows the run (404). Any other answer is unknown and
 * throws, so the stale-run guard leaves the run alone.
 */
export async function hermesRunHasAgent(fetchImpl, origin, key, runId) {
  const response = await fetchImpl(`${origin}/v1/runs/${enc(runId)}/steer`, {
    method: 'POST', redirect: 'manual',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ input: '' }),
  })
  await response.arrayBuffer().catch(() => null)
  if (response.status === 409 || response.status === 404) return false
  if (response.status === 400) return true
  throw new Error(`run liveness unknown (${response.status})`)
}

const RUN_TERMINAL = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'expired'])

/**
 * Stale-run guard: is Hermes still holding this run's turn? GET /v1/runs/<id> first: unknown (404)
 * or terminal is not held; queued, waiting_for_approval and stopping are held (Hermes still owns
 * the turn); `running` is held only while an agent is attached (empty-steer probe). Anything else
 * throws, and the guard treats unknown as held.
 */
export async function hermesRunTurnHeld(fetchImpl, origin, key, runId) {
  const response = await fetchImpl(`${origin}/v1/runs/${enc(runId)}`, {
    redirect: 'manual', headers: { Authorization: `Bearer ${key}` },
  })
  const raw = await response.text().catch(() => '')
  if (response.status === 404) return false
  if (!response.ok) throw new Error(`run status unknown (${response.status})`)
  let status = '', run
  try { run = JSON.parse(raw); status = String(run?.status ?? '') } catch { throw new Error('run status unreadable') }
  if (RUN_TERMINAL.has(status)) return false
  // Canonical admissions are authoritative even without a locally attached agent.
  // An empty steer tests input validation, not canonical owner liveness.
  if (run?.admission_id || Number.isSafeInteger(run?.execution_generation)) return true
  if (status !== 'running') return true
  return hermesRunHasAgent(fetchImpl, origin, key, runId)
}

// A message accepted while the thread's earlier reply is still running (or while Hermes has no free
// slot) is reported `running` with no agent until Hermes ingests it, sometimes 15+ minutes later.
// Only a message Hermes has ingested can have been abandoned; one it never ingested is still waiting.
export const UNDELIVERED_GRACE_SECONDS = 45 * 60
export const UNDELIVERED_SAFE_ERROR = 'This message was never delivered. Send it again if you still want it carried out.'

/** Verdict for a run with no agent attached: null keeps waiting, otherwise a terminal status. */
export function abandonedRunVerdict({ delivered, outcome, ageSeconds, graceSeconds = UNDELIVERED_GRACE_SECONDS }) {
  if (delivered) return { status: outcome }
  if (ageSeconds < graceSeconds) return null
  return { status: 'failed', safeError: UNDELIVERED_SAFE_ERROR }
}

/** Newest active messages first, as Hermes returns them for the thread's live lineage. */
async function latestMessages(request, sessionId, limit) {
  const payload = await request(`/api/sessions/${enc(sessionId)}/messages?order=latest&limit=${limit}`)
  return listOf(payload).slice().reverse()
}

// Hermes persists display-only failure boundaries and, on older versions, raw interruption
// diagnostics as assistant text. They close an incomplete turn; they are never an answer.
function isFailedTurnBoundary(row) {
  const text = String(row?.content ?? '').trim()
  return row?.display_kind === 'failed_turn'
    || /^Operation interrupted:/u.test(text)
    || text === 'Your request was not processed. Send it again if you still want me to carry it out.'
    || text === 'This turn did not complete. Some actions may already have run; verify their effects before resending.'
}

/**
 * After an abandoned run: `completed` when the thread's last assistant text since the run started
 * is followed only by tool rows (the answer reached the person), otherwise `interrupted`.
 */
export async function readAbandonedRunOutcomeHttp(request, sessionId, startedAt) {
  const since = Number(startedAt) || 0
  for (const row of await latestMessages(request, sessionId, 50)) {
    if (Number(row?.timestamp ?? 0) < since) break
    if (row?.display_kind === 'hidden' || row?.role === 'tool') continue
    if (row?.role === 'assistant' && isFailedTurnBoundary(row)) return 'interrupted'
    if (row?.role === 'assistant' && !String(row?.content ?? '').trim()) continue
    return row?.role === 'assistant' ? 'completed' : 'interrupted'
  }
  return 'interrupted'
}

/**
 * After a restart cut a run: 'completed' only when a real answer (assistant text with no tool calls)
 * landed after the run started; a tool-call commentary row or an empty interrupted row is not an answer.
 */
export async function readInterruptedRunOutcomeHttp(request, sessionId, startedAt) {
  const since = Number(startedAt) || 0
  for (const row of await latestMessages(request, sessionId, 50)) {
    if (Number(row?.timestamp ?? 0) < since) break
    if (row?.display_kind === 'hidden' || row?.role === 'tool') continue
    if (row?.role === 'assistant' && isFailedTurnBoundary(row)) return 'interrupted'
    if (row?.role === 'assistant' && !String(row?.content ?? '').trim()) continue
    const toolCalls = Array.isArray(row?.tool_calls) ? row.tool_calls.length > 0 : Boolean(row?.tool_calls)
    return row?.role === 'assistant' && !toolCalls ? 'completed' : 'interrupted'
  }
  return 'interrupted'
}

// Comparable form of a message: its words before any Wizard file block, whitespace collapsed.
const messageProbe = (text) => {
  const raw = typeof text === 'string' ? text : Array.isArray(text)
    ? text.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n') : ''
  const words = raw.split('[WIZARD_FILES_V1]')[0].replace(/\s+/g, ' ').trim()
  return words || raw.replace(/\s+/g, ' ').trim()
}

/**
 * Pending steer replay guard: true when the thread already holds a user turn carrying the steer's
 * text since the steered run started (the owner resent it by hand), other than the run's own request.
 * Main and routed agents share it; `request` is that agent's own authenticated history read.
 * Hermes injects a consumed steer into a tool result, never as a user row, so a user row means a resend.
 */
export async function readSteerResentHttp(request, sessionId, startedAt, steerText, originalText = '') {
  const since = Number(startedAt) || 0
  const probe = messageProbe(steerText)
  if (!probe) return false
  const original = messageProbe(originalText)
  for (const row of await latestMessages(request, sessionId, 50)) {
    if (Number(row?.timestamp ?? 0) < since) break
    if (row?.role !== 'user') continue
    const text = messageProbe(row?.content)
    // Equal words only: a short steer ("yes") must never match an unrelated turn ("yesterday's report").
    if (text && text !== original && text === probe) return true
  }
  return false
}

/**
 * Threads waiting on a follow-through: the newest message is a background-delegation completion
 * row and no run of ours is active on the thread. Only threads whose last_active moved are re-read.
 */
export function createFollowThroughFinder({ request, busy = () => false, prefix, sessionPrefixes = ['wizard_'], maxAgeSeconds = 2 * 3600 }) {
  const seen = new Map()
  return async (now = Date.now()) => {
    const cutoff = now / 1000 - maxAgeSeconds
    const sessions = listOf(await request(`/api/sessions?limit=100`))
    const pending = []
    for (const session of sessions) {
      const id = String(session?.id ?? '')
      const root = String(session?._lineage_root_id ?? id)
      const lastActive = Number(session?.last_active ?? session?.started_at ?? 0)
      if (!id || lastActive < cutoff || !sessionPrefixes.some((p) => root.startsWith(p) || id.startsWith(p))) continue
      if (seen.get(id) === lastActive) continue
      const [last] = await latestMessages(request, id, 1)
      seen.set(id, lastActive)
      if (!last || last.role !== 'user' || Number(last.timestamp ?? 0) < cutoff) continue
      const completion = last.display_kind === FOLLOW_THROUGH_DISPLAY_KIND || String(last.content ?? '').startsWith(prefix)
      if (!completion) continue
      // A pending thread is re-read every tick until a turn answers it (the watcher dedupes per row).
      seen.delete(id)
      if (busy(root) || busy(id)) continue
      pending.push({ sessionId: root, messageId: Number(last.id), at: Number(last.timestamp) })
    }
    return pending
  }
}

/** Revalidate a service-captured HTTP completion; no receipt/state.db authority is invented. */
export async function requireHttpContinuation(request, token, prefix, now = Date.now()) {
  const stale = () => Object.assign(new Error('Helper request is no longer current'), { status: 410 })
  if (token?.kind !== 'http-completion' || !token.sessionId || !Number.isSafeInteger(token.messageId)
    || token.messageId <= 0 || !Number.isFinite(token.at) || token.at > now / 1000
    || now / 1000 - token.at > 2 * 3600) throw stale()
  const [last] = await latestMessages(request, token.sessionId, 1)
  if (!last || last.role !== 'user' || Number(last.id) !== token.messageId || Number(last.timestamp) !== token.at
    || !(last.display_kind === FOLLOW_THROUGH_DISPLAY_KIND || String(last.content ?? '').startsWith(prefix))) throw stale()
}

function isHumanSession(session) {
  const id = String(session?._lineage_root_id ?? session?.id ?? '')
  return HUMAN_SESSION_SOURCES.has(String(session?.source ?? '').toLowerCase()) || HUMAN_ID_PREFIXES.some((p) => id.startsWith(p))
}

/**
 * Wizard-visible sessions from GET /api/sessions: top-level or their own conversation (the one after
 * a /new or a /branch), not hidden, not delegate children, with messages, active in the last 30 days,
 * human sources or Wizard ids. A compression chain is listed under its root id with its live tip's
 * fields (title, activity, count), the same identity Wizard threads already use. Archived threads
 * come from `archived()` (Hermes lists only live ones). `parents` caches parent end reasons between
 * calls (a parent not on the page is read once with GET /api/sessions/<id>).
 */
/** @param {{ limit?: number, archived?: () => Array<Record<string, any>> | Promise<Array<Record<string, any>>>, now?: number, parents?: Map<string, { boundary: boolean, at: number }> }} [options] */
export async function readCanonicalSessionsHttp(request, { limit = 2_000, archived = () => [], now = Date.now(), parents = new Map() } = {}) {
  const cutoff = now / 1000 - MAX_AGE_SECONDS
  const out = []
  const known = new Set()
  const endReasons = new Map()
  let lookups = 0
  const ownConversation = async (session) => {
    const parent = String(session.parent_session_id)
    if (endReasons.has(parent)) return BOUNDARY_END_REASONS.has(endReasons.get(parent))
    const cached = parents.get(parent)
    if (cached && (cached.boundary || now - cached.at < PARENT_RECHECK_MS)) return cached.boundary
    if (lookups >= PARENT_LOOKUPS) return false
    lookups += 1
    let row = null
    try { row = (await request(`/api/sessions/${enc(parent)}`))?.session ?? null } catch { row = null }
    const boundary = BOUNDARY_END_REASONS.has(String(row?.end_reason ?? ''))
    parents.set(parent, { boundary, at: now })
    if (parents.size > 5_000) parents.delete(parents.keys().next().value)
    return boundary
  }
  const add = (session, lastActive) => {
    const id = String(session._lineage_root_id ?? session.id)
    if (known.has(id)) return 0
    known.add(id)
    const { _lineage_root_id: _root, _lineage_ids: _ids, ...rest } = session
    out.push({ ...rest, id, last_active: lastActive, pinned: Boolean(session.pinned), archived: Boolean(session.archived), hidden: false })
    return 1
  }
  // One source, newest first, until it has `limit` chats, Hermes runs out, or a row is older than the window.
  const listSource = async (source) => {
    let listed = 0
    for (let offset = 0; listed < limit; offset += SESSION_PAGE) {
      const page = listOf(await request(`/api/sessions?source=${enc(source)}&limit=${SESSION_PAGE}&offset=${offset}`))
      const children = []
      let older = false
      for (const session of page) {
        if (session?.id != null) endReasons.set(String(session.id), String(session.end_reason ?? ''))
      }
      for (const session of page) {
        const lastActive = Number(session?.last_active ?? session?.started_at ?? 0)
        // Hermes back-fills old pinned rows past the window: they are dropped but do not end the paging.
        if (lastActive < cutoff) { if (!session?.pinned) older = true; continue }
        if (session?.hidden || session?.is_internal_child || !(Number(session?.message_count) > 0) || !isHumanSession(session)) continue
        if (session.parent_session_id) children.push(session)
        else listed += add(session, lastActive)
      }
      for (const session of children) {
        if (await ownConversation(session)) listed += add(session, Number(session.last_active ?? session.started_at ?? 0))
      }
      if (listed >= limit || page.length < SESSION_PAGE || older) break
    }
  }
  await Promise.all(LISTED_SOURCES.map(listSource))
  const byActivity = (a, b) => Number(b.last_active ?? b.started_at ?? 0) - Number(a.last_active ?? a.started_at ?? 0)
  if (out.length > limit) out.sort(byActivity).length = limit
  for (const session of await archived()) {
    if (out.length >= limit) break
    if (!known.has(session.id) && Number(session.last_active ?? session.started_at ?? 0) >= cutoff) { known.add(session.id); out.push(session) }
  }
  return out.sort(byActivity)
}
