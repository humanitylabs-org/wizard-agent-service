// Why the last run of a thread failed, in one structured field the shell can name plainly
// (wizard-ux issue 166): `wizard_last_run_error: { code, provider, message }`.
// An expired ChatGPT plan, a usage limit and a dropped connection all end as the same Hermes
// "Your request was not processed" row; only the run's `error` / `output` say which one it was.
// Classified from the provider's HTTP status (401/403 auth, 402 billing, 429 quota) and its
// error body, with the same wording families Hermes' agent/error_classifier.py uses.
// The field only appears on a failed run with provider evidence; ordinary failures get none.
import { classifyProviderSignOut, hermesNoCredentialsCopy } from './provider-reconnect.mjs'

export const RUN_ERROR_CODES = Object.freeze(['provider_auth', 'provider_billing', 'provider_quota', 'provider_refusal', 'network', 'unknown'])

// Issue 942: the provider's safety filter refused the message (Hermes `content_policy_blocked`). Deterministic for the
// same message on the same model, so Retry there is refused again; another model is the way out. Hermes' own copy
// (agent/turn_failure_copy.py content_policy_copy, turn_recovery.py) plus the verbatim provider phrases Hermes'
// agent/error_classifier.py treats as content-policy blocks; never a bare word like "policy" that billing also uses.
const REFUSAL = [
  /\bsafety filter refused\b/i, /\bsafeguards flagged\b/i, /\bCyber Verification Program\b/i,
  /\bflagged for possible cybersecurity risk\b/i, /\btrusted access for cyber\b/i, /\bviolates (?:our|openai's) usage policies\b/i,
  /\byour request was flagged by\b/i, /\bprompt was flagged by our safety\b/i, /\bresponses cannot be generated due to safety\b/i,
  /\bcontent_filter\b/, /\bResponsibleAIPolicyViolation\b/i, /\bdata_inspection_failed\b/, /\bcontent_policy_blocked\b/,
]

// Plan ended, payment needed or credit gone: Retry on the same account cannot work.
const BILLING = [
  /\b(?:insufficient[_ ](?:quota|credits?|balance)|credit[_ ]balance|credits? (?:have been |are )?exhausted|no usable credits)\b/i,
  /\bpayment[_ ]required\b/i, /\bbilling(?:[_ ]not[_ ]active| hard limit|_hard_limit)\b/i, /\bhard billing limit\b/i,
  /\bexceeded your current quota\b/i, /\baccount (?:is|has been) deactivated\b/i, /\bplan does not include\b/i,
  /\b(?:subscription|plan) (?:has |is )?(?:ended|expired|inactive|cancel(?:l)?ed|lapsed)\b/i,
  /\bno active (?:subscription|plan)\b/i, /\b(?:balance_depleted|out of funds|budget limit exceeded)\b/i,
  /\b(?:organization|project)_(?:spend|usage)_limit_exceeded\b/i,
]
// A usage or rate limit that resets: Retry later, or another model now.
// wizard-ux issue 2838: Claude's native route answers HTTP 400 "You're out of extra usage" once the account's extra
// usage credit is spent; Retry on that route can't work until it is topped up, so it is a quota, not "unknown".
const QUOTA = [
  /\bout of extra usage\b/i,
  /\busage[_ ]limit(?:[_ ]reached)?\b/i, /\bhit your (?:usage )?limit\b/i, /\brate[_ -]?limit/i, /\btoo many requests\b/i,
  /\bresource[_ -]?exhausted\b/i, /\b(?:requests|tokens) per (?:minute|day)\b/i, /\bquota\b/i, /\blimit exceeded\b/i,
]
const AUTH = [
  /\binvalid[_ ]api[_ ]key\b/i, /\brejected your (?:sign-in|API key)\b/i, /\bunauthori[sz]ed\b/i, /\bauthentication[_ ](?:error|failed)\b/i,
  /\bFailed to authenticate\b/i, /\b(?:token[_ ](?:expired|revoked)|expired_token|invalid_grant)\b/i, /\baccess denied\b/i,
  /\bNo (?:Anthropic|usable) credentials found\b/i,
]
// The connection to the provider failed before it answered (the account is fine).
const NETWORK = [
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH)\b/,
  /\bgetaddrinfo\b/i, /\bsocket hang up\b/i, /\b(?:APIConnectionError|ConnectError|ConnectTimeout|ReadTimeout)\b/,
  /\bconnection (?:error|refused|reset|aborted|timed out)\b/i, /\bnetwork (?:error|is unreachable)\b/i,
  /\bname resolution\b/i, /\b(?:request|read|operation|connect) timed out\b/i, /\bfetch failed\b/i,
]

const textOf = (value) => {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object') return ''
  return [value.message, value.code, value.type, value.detail, typeof value.status === 'number' ? `HTTP ${value.status}` : '']
    .filter((v) => typeof v === 'string' && v).join(' ')
}

function routeOf(payload, body) {
  const candidates = [payload?.runtime?.provider, payload?.usage?.runtime?.provider,
    payload?.runtime?.requested?.provider, payload?.usage?.runtime?.requested?.provider, body?.provider]
  return candidates.find((v) => typeof v === 'string' && v.trim())?.trim().slice(0, 60) || ''
}

// The provider's HTTP status when the error names one ("HTTP 429:", "Error code: 402", "status 401").
function httpStatusOf(text) {
  const m = /\b(?:HTTP|Error code:?|status(?: code)?:?)\s*(\d{3})\b/i.exec(text)
  return m ? Number(m[1]) : 0
}

// The provider's own words, short and without anything token-shaped. A provider may echo the key it
// refused in any format (sk-…, AIza…, ghp_…, a JWT), so every long run of key characters that mixes
// letters and digits is dropped, plus whatever follows "key provided:" / "Bearer".
const KEYISH = /[A-Za-z0-9][A-Za-z0-9_\-+/=.*]{15,}/g
function messageOf(payload) {
  const said = [payload.output, payload.final_response].map((v) => /Provider said:\s*([^\n]+)/.exec(textOf(v))?.[1]).find(Boolean)
  const raw = said || textOf(payload.error) || ''
  return raw.replace(/\b(key|token|secret|password)( provided)?:\s*\S+/gi, '$1$2: [redacted]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(KEYISH, (m) => /[A-Za-z]/.test(m) && /\d/.test(m) ? '[redacted]' : m)
    .replace(/\s+/g, ' ').trim().slice(0, 200)
}

/**
 * `{ code, provider, message }` for a failed run whose provider said why, or null.
 * `payload` is the Hermes run status, `body` the queued request (names the route when runtime is missing).
 * @param {any} payload
 * @param {any} [body]
 */
export function classifyRunError(payload, body = null) {
  if (!payload || typeof payload !== 'object' || payload.status !== 'failed') return null
  // Wizard's own recovery or delivery failures are not provider answers.
  if (payload.error && typeof payload.error === 'object' && /^(?:provider_recovery_failed|provider_preflight_failed)$/.test(String(payload.error.type || ''))) return null
  // claude-connection issue 45: a Claude subscription works but is held back for a while; nobody has to sign in.
  if (payload.wizard_claude_paused) return { code: payload.wizard_claude_paused === 'limit' ? 'provider_quota' : 'network', provider: 'anthropic', message: '' }
  // A failed run's output can hold a partial answer; only Hermes' failure copy ("… Provider said: …") counts.
  // Issue 964: Hermes' own copies name the raw error on a "Details:" line too.
  const copy = (v) => { const t = textOf(v); return /Provider said:|(?:^|\n)\s*Details:/.test(t) ? t : '' }
  const text = [textOf(payload.error), copy(payload.output), copy(payload.final_response)].join('\n').slice(0, 8000)
  const signedOut = classifyProviderSignOut(payload, body)
  const provider = routeOf(payload, body) || signedOut?.provider || ''
  const field = (code) => ({ code, provider, message: messageOf(payload) })
  if (signedOut) return field('provider_auth')
  // Hermes' no-credentials copy (issue 615) names no provider; the route does, when the send carried one.
  if (hermesNoCredentialsCopy(payload)) return field('provider_auth')
  if (payload.failure_reason === 'content_policy_blocked') return field('provider_refusal')
  if (!text.trim()) return null
  // Before the status families: a refusal can ride an HTTP 400/403 and its copy names no billing or quota words.
  if (REFUSAL.some((re) => re.test(text))) return field('provider_refusal')
  const status = httpStatusOf(text)
  if (status === 402 || BILLING.some((re) => re.test(text))) return field('provider_billing')
  if (status === 429 || QUOTA.some((re) => re.test(text))) return field('provider_quota')
  if (status === 401 || status === 403 || AUTH.some((re) => re.test(text))) return field('provider_auth')
  if (NETWORK.some((re) => re.test(text))) return field('network')
  // Another provider HTTP error (500, 503, 400 …): the provider answered, but not with a known reason.
  if (status >= 400 && status <= 599) return field('unknown')
  return null
}

// wizard-os issue 1195: a failed send Wizard has no named reason for used to say only "Wizard could not deliver this
// message" / "didn't finish", while the box held the error it really failed with. Those words, cleaned like the
// provider's message above, are the reason the owner sees. Wizard's own diagnosed failures (sign-in, preflight,
// recovery) already carry their own words and are skipped.
const OWN_DIAGNOSIS = /^(?:provider_recovery_failed|provider_preflight_failed|provider_sign_in_expired|wizard_[a-z_]+)$/
const MEANINGLESS = /^(?:Hermes request failed|failed|error|unknown|internal(?: server)? error|null|undefined)$/i
export const UNNAMED_FAILURE_PREFIX = 'Stopped with this error:'
export function failureReasonOf(payload) {
  if (!payload || typeof payload !== 'object') return ''
  const error = payload.error
  if (error && typeof error === 'object' && OWN_DIAGNOSIS.test(String(error.type || ''))) return ''
  const own = typeof error === 'string' ? error
    : error && typeof error === 'object' ? [error.message, error.detail].find((v) => typeof v === 'string' && v.trim()) || '' : ''
  // Issue 964: Hermes' own failure copy puts the raw error on a trailing "Details:" line as well as "Provider said:",
  // and the copy may ride `error` (a failed turn's error is its whole reply text) as well as the output.
  const texts = [payload.output, payload.final_response, own].map(textOf)
  const line = (re) => texts.map((t) => re.exec(t)?.[1]).find((v) => v && v.trim())
  const said = line(/Provider said:\s*([^\n]+)/) || line(/(?:^|\n)\s*Details:\s*([^\n]+)/)
  // Issue 964: a turn Hermes ended unfinished says why on its own "⚠️ …" line ("⚠️ No reply: …", "⚠️ **No visible
  // answer was produced.** …"), or only in turn_exit_reason.
  const noReply = !said && !own
    ? (line(/(?:^|\n)\s*⚠️?\s*(?:No reply:\s*)?(\S[^\n]*)/u) || '').replace(/\*\*/g, '') || exitReasonWords(payload.turn_exit_reason) : ''
  // The model-locked start wraps Hermes' own words in Wizard's (locked-run-bridge.mjs): the owner reads Hermes' words.
  const raw = String(said || own || noReply || '').trim().replace(/^Selected model (?:failed before acknowledgement|was rejected before execution \(\d{3}\)):\s+(?=\S)/u, '')
  if (!raw || MEANINGLESS.test(raw)) return ''
  const reason = messageOf({ error: raw }).replace(/[.\s]+$/u, '')
  return noReply ? reason.charAt(0).toUpperCase() + reason.slice(1) : reason
}

// Issue 964: Hermes' `turn_exit_reason` for a turn that ended without finishing, in the owner's words (Hermes'
// explainer.exit copy, shortened). Unknown reasons are named as they are, so the cause is still on the card.
const EXIT_REASONS = [
  [/^empty_response/, 'The AI model sent back no answer, even after retries'],
  [/^all_retries_exhausted/, 'The AI provider did not answer after all retries'],
  [/^partial_stream_recovery/, 'The answer stopped partway: the AI provider ended its stream early'],
  [/^fallback_prior_turn_content/, 'The AI model produced nothing new this turn'],
  [/^redirect_restart_limit_exceeded/, 'Every attempt was cancelled by a newer correction'],
  [/^rebuilt_restart_limit_exceeded/, 'Every AI provider in the fallback chain kept failing'],
  [/^(?:budget_exhausted|max_iterations_reached)/, 'The turn used up its step limit before a final answer'],
  [/^pending_tool_result/, 'The turn stopped while a tool was still running and the AI model wrote nothing after it'],
  [/^interrupted_during_api_call/, 'The request was interrupted before the AI model replied'],
  [/^(?:repeated_outer_errors|error_near_max_iterations)/, 'The turn kept failing with errors and was stopped'],
  [/^(?:context_compression|ollama_runtime_context_too_small)/, 'This conversation is too long for the AI model'],
  [/^session_persistence_failed/, 'Hermes could not save this turn to its session storage'],
  [/^interpreter_shutdown/, 'Hermes was shutting down'],
]
function exitReasonWords(value) {
  const reason = typeof value === 'string' ? value.trim().slice(0, 80) : ''
  if (!reason || /^(?:completed|unknown|error|interrupted_by_user|text_response)/.test(reason)) return ''
  const known = EXIT_REASONS.find(([re]) => re.test(reason))?.[1]
  return known || `Hermes ended the turn early (${reason.replace(/[^\w().:/-]+/g, ' ').trim()})`
}

// Issue 964: Hermes ends a turn whose model stream stopped without an error as `failed` with no error, no failure
// copy and no exit reason (the reply text so far, or nothing, is its output). Nothing names a cause, so the line
// says what the box saw instead of the bare "didn't finish". Only for a run Hermes itself ended (`status`), and only
// when there is no Wizard line and no error of any kind.
export function wordlessFailureCopy(payload) {
  if (!payload || typeof payload !== 'object' || payload.status !== 'failed') return ''
  if (payload.error || payload.safe_error) return ''
  const partial = [payload.output, payload.final_response].some((v) => typeof v === 'string' && v.trim())
  return partial
    ? 'The answer stopped partway through: the AI model’s reply ended before it finished, and the provider sent no error. Your message is saved: tap Retry, or choose another model.'
    : 'The AI model ended this turn without an answer and without an error. Your message is saved: tap Retry, or choose another model.'
}
// Issue 942: a refusal's line names the filter and the way out (another model), never "tap Retry" first.
const PROVIDER_NAMES = [[/codex|chatgpt|openai/i, 'ChatGPT'], [/claude|anthropic/i, 'Claude'], [/gemini|google/i, 'Gemini'], [/tinfoil/i, 'Tinfoil'], [/openrouter/i, 'OpenRouter']]
export function refusalCopy(provider = '') {
  const name = (PROVIDER_NAMES.find(([re]) => re.test(String(provider || ''))) || [])[1]
  return `${name ? `${name}’s` : 'The AI provider’s'} safety filter blocked this message, so it never reached your agent. Sending it again on the same model will be refused again: choose another model, or reword it. Your message is saved.`
}
// Issue 1004: Hermes ends a turn whose model produced nothing as `completed` (its empty-response exit is advisory), with
// only its own notice as the output: "⚠️ No reply: <model> didn't produce a reply this time, even after retries. Send
// `continue` …" (agent/turn_explainers.py, prefix explainer.no_reply_prefix), or a "⚠️ <Provider>'s safety filter refused
// this request …" copy. Nothing was produced, so the turn is failed for the owner (Retry, Choose another model), while
// the stored run stays `completed` and nothing re-runs on its own. A partial reply followed by the notice is a reply.
const NOTICE_MARK = /^\u26A0\uFE0F?\s*/u
const NO_REPLY_NOTICE = /^\u26A0\uFE0F?\s*(?:\*\*)?No reply:?(?:\*\*)?\s*/u
const NO_REPLY_EXITS = /^(?:empty_response_exhausted|all_retries_exhausted_no_response)/
/**
 * `{ kind: 'no_reply' | 'refusal', notice }` for a completed run whose output is only Hermes' no-reply notice, or null.
 * @param {any} payload the Hermes run status
 * @param {string} [status] the run's status when the payload's own is narrowed away (queue rows)
 */
export function noReplyRun(payload, status = payload?.status) {
  if (!payload || typeof payload !== 'object' || status !== 'completed') return null
  const text = [payload.output, payload.final_response].find((v) => typeof v === 'string' && v.trim())?.trim() || ''
  if (payload.failure_reason === 'content_policy_blocked' || (NOTICE_MARK.test(text) && REFUSAL.some((re) => re.test(text.slice(0, 4000))))) return { kind: 'refusal', notice: text }
  if (NO_REPLY_NOTICE.test(text)) return { kind: 'no_reply', notice: text }
  if (!text && NO_REPLY_EXITS.test(String(payload.turn_exit_reason || ''))) return { kind: 'no_reply', notice: '' }
  return null
}
/**
 * What a no-reply run shows as a failed turn: `{ safeError, runError }` (runError only for a refusal), or null.
 * @param {any} payload
 * @param {string} [status]
 * @param {any} [body] the queued request (names the route when the run does not)
 */
export function noReplyFailure(payload, status = payload?.status, body = null) {
  const found = noReplyRun(payload, status)
  if (!found) return null
  if (found.kind === 'refusal') {
    const named = classifyRunError({ ...payload, status: 'failed' }, body)
    const runError = { code: 'provider_refusal', provider: named?.provider || routeOf(payload, body),
      message: named?.message || messageOf({ error: found.notice.replace(NOTICE_MARK, '') }) }
    return { safeError: refusalCopy(runError.provider), runError }
  }
  // Hermes' words without its terminal hints (`continue`, /model): on a phone the ways out are Retry and another model.
  const words = found.notice.replace(NO_REPLY_NOTICE, '').replace(/\*\*/g, '').split(/(?<=[.!?])\s+/u)
    .filter((sentence) => !/`continue`|\/model\b/u.test(sentence)).join(' ').replace(/\s+/g, ' ').trim().slice(0, 300)
  const reason = (words || exitReasonWords(payload.turn_exit_reason) || 'The AI model ended this turn without a reply').replace(/[.\s]+$/u, '')
  return { safeError: `No reply: ${reason}. Your message is saved: tap Retry, or choose another model.`, runError: null }
}
export function unnamedFailureCopy(reason) {
  return `${UNNAMED_FAILURE_PREFIX} “${reason}”. Your message is saved: tap Retry, or choose another model.`
}

/** The projected field, validated (stored or routed payloads are data, never trusted shape). */
export function runErrorOf(value) {
  if (!value || typeof value !== 'object' || !RUN_ERROR_CODES.includes(value.code)) return null
  const one = (x, n) => (typeof x === 'string' ? x : '').replace(/\s+/g, ' ').trim().slice(0, n)
  return { code: value.code, provider: one(value.provider, 60), message: one(value.message, 200) }
}
