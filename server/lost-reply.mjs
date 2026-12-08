// Issue 882: a main-chat run can finish with its reply saved in the Wizard queue while Hermes wrote the transcript
// somewhere else (8 Dec 2026, Telos: a second gateway profile's state.db). The thread then opened blank and nothing
// asked for attention. When the newest turn completed with words but the thread holds no assistant row at or after
// its start, show the saved reply, mark the thread failed with a plain line, and log it once. Never re-run it: the
// queue row stays `completed`, so no recovery path picks it up; Retry stays the owner's tap.

export const LOST_REPLY_ERROR = 'The reply was produced but not saved. Wizard kept a copy and shows it here; Retry asks again.'
export const LOST_REPLY_ROW_PREFIX = 'wizard-transcript-missing:'

// The words a completed run produced, or ''. Zero-token completions are provider notices, not replies.
export function savedReplyText(payload) {
  if (!payload || typeof payload !== 'object') return ''
  const usage = payload.usage && typeof payload.usage === 'object' ? payload.usage : null
  if (usage && ['input_tokens', 'output_tokens', 'total_tokens'].every(key => Object.hasOwn(usage, key) && Number(usage[key]) === 0)) return ''
  for (const value of [payload.output, payload.final_response]) if (typeof value === 'string' && value.trim()) return value.trim()
  return ''
}

const LOGGED_MAX = 1000
export function createLostReplyFinder({ runQueue, replySince, requestOf = () => '', log = (...args) => console.warn(...args) }) {
  const logged = new Set()
  // The newest turn's saved reply when Hermes' history for the thread lacks it, else null.
  // replySince(sessionId, at) answers true / false / null (unknown); only a definite false counts as lost.
  return function findLostReply(sessionId) {
    if (!runQueue || typeof runQueue.savedReply !== 'function' || typeof replySince !== 'function') return null
    let saved
    try { saved = runQueue.savedReply(sessionId) } catch { return null }
    if (!saved) return null
    let present
    try { present = replySince(sessionId, saved.createdAt) } catch { return null }
    if (present !== false) return null
    if (!logged.has(saved.publicRunId)) {
      if (logged.size >= LOGGED_MAX) logged.clear()
      logged.add(saved.publicRunId)
      log(`[transcript-missing] session=${sessionId} run=${saved.publicRunId} output_chars=${saved.output.length}`)
    }
    let request = ''
    try { request = String(requestOf(saved) || '').trim() } catch { /* the reply still shows without its request */ }
    return { ...saved, request }
  }
}

export const lostReplyFlag = lost => ({ run_id: lost.publicRunId, output_chars: lost.output.length })

// Newest history page only: the request (when Hermes lacks it too) and the saved reply, after every other row.
export function projectLostReplyHistory(result, lost, sessionId, params = new URLSearchParams()) {
  if (!lost) return result
  if (Number(params.get('offset') ?? 0) > 0) return result
  let payload
  try { payload = JSON.parse(result.toString('utf8')) } catch { return result }
  const key = ['data', 'messages', 'items'].find(name => Array.isArray(payload?.[name]))
  if (!key) return result
  const rows = payload[key]
  if (String(params.get('order') || '') === 'oldest' && Number(payload?.pagination?.limit) > 0 && rows.length >= Number(payload.pagination.limit)) return result
  if (rows.some(row => String(row?.id ?? '') === `${LOST_REPLY_ROW_PREFIX}${lost.publicRunId}`)) return result
  const at = Number(lost.createdAt) || 0
  const time = row => Number(row?.timestamp ?? row?.created_at ?? 0)
  const role = row => row?.role ?? row?.author
  const added = []
  if (lost.request && !rows.some(row => role(row) === 'user' && time(row) >= at)) {
    added.push({ id: `queue-${lost.publicRunId}`, session_id: sessionId, role: 'user', timestamp: at, content: lost.request })
  }
  added.push({ id: `${LOST_REPLY_ROW_PREFIX}${lost.publicRunId}`, session_id: sessionId, role: 'assistant',
    timestamp: Math.max(Number(lost.updatedAt) || at, at), content: lost.output, finish_reason: 'stop' })
  payload[key] = [...rows, ...added]
  if (payload.pagination && typeof payload.pagination === 'object' && Number.isFinite(Number(payload.pagination.returned))) {
    payload.pagination.returned = payload[key].length
  }
  return Buffer.from(JSON.stringify(payload))
}
