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
  // A failed run's output can hold a partial answer; only Hermes' failure copy ("… Provider said: …") counts.
  const copy = (v) => { const t = textOf(v); return /Provider said:/.test(t) ? t : '' }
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
  const said = [payload.output, payload.final_response].map((v) => /Provider said:\s*([^\n]+)/.exec(textOf(v))?.[1]).find(Boolean)
  const own = typeof error === 'string' ? error
    : error && typeof error === 'object' ? [error.message, error.detail].find((v) => typeof v === 'string' && v.trim()) || '' : ''
  // The model-locked start wraps Hermes' own words in Wizard's (locked-run-bridge.mjs): the owner reads Hermes' words.
  const raw = String(said || own || '').trim().replace(/^Selected model (?:failed before acknowledgement|was rejected before execution \(\d{3}\)):\s+(?=\S)/u, '')
  if (!raw || MEANINGLESS.test(raw)) return ''
  return messageOf({ error: raw }).replace(/[.\s]+$/u, '')
}
// Issue 942: a refusal's line names the filter and the way out (another model), never "tap Retry" first.
const PROVIDER_NAMES = [[/codex|chatgpt|openai/i, 'ChatGPT'], [/claude|anthropic/i, 'Claude'], [/gemini|google/i, 'Gemini'], [/tinfoil/i, 'Tinfoil'], [/openrouter/i, 'OpenRouter']]
export function refusalCopy(provider = '') {
  const name = (PROVIDER_NAMES.find(([re]) => re.test(String(provider || ''))) || [])[1]
  return `${name ? `${name}’s` : 'The AI provider’s'} safety filter blocked this message, so it never reached your agent. Sending it again on the same model will be refused again: choose another model, or reword it. Your message is saved.`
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
