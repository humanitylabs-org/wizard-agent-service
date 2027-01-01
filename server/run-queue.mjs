import { createSlowTickLogger, trackWork } from './speed-meter.mjs'
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { withSqliteMigration, qualifyContinuation } from './thread-reference.mjs'
import { DatabaseSync } from 'node:sqlite'
import { CLAUDE_MODEL_LIMIT_SAFE_ERROR, normalizeProviderPreflightFailure } from './run-provider-failure.mjs'
import { healSpellingMismatch } from './locked-run-bridge.mjs'
import { annotateProviderSignOut } from './provider-reconnect.mjs'
import { classifyRunError, failureReasonOf, noReplyFailure, noReplyRun, refusalCopy, unnamedFailureCopy, wordlessFailureCopy } from './run-error.mjs'
import { admissionFailure, retryDelaySeconds } from './hermes-compat.mjs'
import { savedReplyText } from './lost-reply.mjs'

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'interrupted'])
const TERMINAL_READ_TICK_MS = 5_000
const ACTIVE = new Set(['launching', 'running', 'waiting_for_approval', 'stopping'])
const WAITING_TO_LAUNCH = new Set(['queued', 'launching'])
const HEAVY_COLUMNS = new Set(['body', 'dispatch_body', 'worker_dispatch_body', 'fold_body'])
const RETRIABLE = new Set([408, 409, 425, 429, 500, 502, 503, 504])
const PUBLIC_ID = /^wizardq_[0-9a-f]{32}$/
const SAFE_KEY = /^[^\p{Cc}]{1,256}$/u
// Owner-turn ledger (issue 145): newest rows kept, service-written sends never kept.
const OWNER_LEDGER_LIMIT = 10_000
const OWNER_LEDGER_SERVICE_KEY = /^(?:wizard-heavy-|wizard-follow-through-|wizard-helper-receipt-|schedule:)/u
const OWNER_LEDGER_IMAGE_TYPES = new Set(['image', 'image_url', 'input_image'])
function slimOwnerInput(input) {
  if (typeof input === 'string') return input
  if (Array.isArray(input)) return input.map(slimOwnerInput)
  if (!input || typeof input !== 'object') return null
  if (OWNER_LEDGER_IMAGE_TYPES.has(input.type)) return { type: input.type }
  const kept = {}
  for (const key of ['role', 'type', 'text']) if (typeof input[key] === 'string') kept[key] = input[key]
  if (input.content !== undefined) kept.content = slimOwnerInput(input.content)
  return kept
}
// Only service-owned continuation metadata selects the background lane. Manual
// Continue is an interactive request; model text never determines scheduling.
export const isBackgroundContinuation = record => Boolean(record.continuation)
  && record.continuation.kind !== 'background-recovery'
// A run the owner did not stop but that ended `cancelled` lost its transport: an Agent Service
// or gateway restart dropped the SSE stream and Hermes interrupted the turn (19 Oct 2026: four
// threads ended as a blank "Worked for Ns" receipt). Such runs become `interrupted` (Needs retry)
// and are resumed once, through normal admission, under this stable key prefix.
export const NOT_STARTED_REQUEUE_PREFIX = 'wizard-not-started-requeue-'
// A reply Hermes accepts but never starts is resent this many times, then fails visibly with Retry.
export const NOT_STARTED_MAX_RESENDS = 3
// wizard-os issue 1514: a reply Hermes holds `queued` while ANOTHER chat's turn is working on the agent is waiting its
// turn, not stuck. It is never stopped, resent or failed for that wait; its projection says so (queue_reason).
export const WAITING_OTHER_CHAT = 'other_chat'
const RESTART_REFUSED_ERROR = 'runtime_draining'
const RESTART_PENDING = 'restart_pending'
const RESTART_RESEND_WINDOW_SECONDS = 30 * 60 // a refusal older than this (Wizard itself was down) stays visible with Retry
export const NOT_STARTED_SAFE_ERROR = 'Your agent took this message but never started on it, even after Wizard sent it again. Your message is saved. Tap Retry, or open Troubleshooter if it keeps happening.'
// Issue 913: the same give-up for a message carrying several pictures says what to change.
export const notStartedPicturesError = (pictures) => `Your agent could not start on this message with ${pictures} pictures at once, even after Wizard sent it again. Your message is saved. Send fewer pictures at a time, or tap Retry.`
// Issue 913: Hermes takes longer to start a heavy message (pictures go inline), and each resend starts that over, so a
// 4-photo message on a long thread was cancelled at 60 s four times and never started. The not-started window grows
// with the saved request: NOT_STARTED_SECONDS_PER_MB more per MB, at most NOT_STARTED_MAX_EXTRA_SECONDS. A text-only
// message (well under 35 KB) keeps the plain window.
export const NOT_STARTED_SECONDS_PER_MB = 30
export const NOT_STARTED_MAX_EXTRA_SECONDS = 240
export const INTERRUPT_RECOVERY_PREFIX = 'wizard-interrupt-recovery-'
export const INTERRUPTED_SAFE_ERROR = 'Wizard restarted while this was running, so the reply was cut off.'
// Pending steer replay: Hermes accepts a steer (POST /v1/runs/<id>/steer -> 200) and injects it at the
// run's next tool result. A steer that arrives while the run is writing its final answer has no next
// tool result, so Hermes ends the run with the text in `pending_steer` "for replay" (24 Oct 2026: a voice
// note and a photo showed "Delivered · Wizard sees it next step" and were never read). The queue replays
// that text once, as the owner's next ordinary turn in the same thread, under this stable key prefix.
export const PENDING_STEER_REPLAY_PREFIX = 'wizard-pending-steer-'
const RECOVERY_EXCERPT_CHARS = 120
const MAX_QUEUED_BODY_BYTES = 12 * 1024 * 1024
const MAX_QUEUED_IMAGE_BYTES = 5 * 1024 * 1024
const MAX_QUEUED_IMAGES = 9
const MAX_PROJECTION_INPUTS = 2048
// Issue 804: owner messages that wait behind a running turn in the same thread go to the agent as ONE follow-up turn.
// Only the owner's own sends fold: the shell's outbox keys (`wos-…`), Android voice notes (`voice-…`) and the plain
// UUIDs older shells and the parity fixture use. Every service send (schedule:, wizard-…, agent-alert:, system-job:,
// share-, …) keeps its own turn, and so does anything whose words carry a machine tag.
const OWNER_SEND_KEY = /^(?:wos-|voice-|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$)/iu
const FOLD_MACHINE_INPUT = /^\[(?:Wizard\b|reporter\]|Relayed by\b|ASYNC\b|System\b)/iu
// What the follow-up turn carries between two folded messages: a blank line, so each message keeps its own lines.
const FOLD_SEPARATOR = '\n\n'
// The fields a folded message copies from the turn that carries it.
const FOLLOWED_FIELDS = new Set(['status', 'upstreamRunId', 'workerRunId', 'payload', 'waitingReason', 'retryAfter', 'terminalAt'])

// A waiting owner send that may fold (issue 804): { route, input } or null. `route` is everything in the request but its
// words (model, provider, model lock, agent, notes), so only messages bound for the same turn shape fold together.
function foldShape(record) {
  if (!record || record.status !== 'queued' || record.runtime !== 'direct' || record.dispatchAttempted || record.dispatchBody
    || record.foldBody || record.mergedInto || record.continuation || record.retrySourceId || record.providerRecoveryAttempted
    || record.waitingReason === 'provider_access' || !OWNER_SEND_KEY.test(String(record.idempotencyKey ?? ''))) return null
  const value = parseJson(record.body, null)
  if (!value || typeof value !== 'object' || Array.isArray(value) || value._wizard_background_recovery || value.wizard_retry_run_id) return null
  let input
  if (typeof value.input === 'string') input = value.input
  else if (Array.isArray(value.input) && value.input.length === 1 && value.input[0]?.role === 'user'
    && (typeof value.input[0].content === 'string' || Array.isArray(value.input[0].content))) input = value.input[0]
  else return null
  const words = typeof input === 'string' ? input : typeof input.content === 'string' ? input.content
    : input.content.find(part => typeof part?.text === 'string')?.text ?? ''
  if (FOLD_MACHINE_INPUT.test(words.trimStart())) return null
  const rest = {}
  for (const key of Object.keys(value).sort()) if (key !== 'input') rest[key] = value[key]
  return { route: JSON.stringify(rest), value, input }
}

// A kept owner turn's words, plus its fold (issue 804): body, and foldBody / mergedInto when it took part in one.
function ledgerFold(row) {
  const kept = parseJson(row.body, null)
  if (!kept || typeof kept !== 'object' || (kept.fold_input === undefined && !kept.merged_into)) return { body: row.body }
  return { body: JSON.stringify({ input: kept.input }), ...(kept.fold_input !== undefined ? { foldBody: JSON.stringify({ input: kept.fold_input }) } : {}),
    ...(typeof kept.merged_into === 'string' && kept.merged_into ? { mergedInto: kept.merged_into } : {}) }
}

const foldParts = input => typeof input === 'string' ? [{ type: 'text', text: input }]
  : typeof input.content === 'string' ? [{ type: 'text', text: input.content }] : input.content

// The one request a run of folded messages sends: the first message's request with every message's words in order
// (plain text stays plain text; attachments stay with their message). Null when it would pass the queue's limits.
function foldedBody(first, rest) {
  const inputs = [first.input, ...rest.map(shape => shape.input)]
  let input
  if (inputs.every(item => typeof item === 'string')) input = inputs.join(FOLD_SEPARATOR)
  else {
    const parts = []
    for (const [index, item] of inputs.entries()) {
      const own = foldParts(item)
      if (index > 0) parts.push({ type: 'text', text: FOLD_SEPARATOR })
      parts.push(...own)
    }
    input = [{ ...(typeof first.input === 'string' ? { role: 'user' } : first.input), content: parts }]
  }
  const body = JSON.stringify({ ...first.value, input })
  return withinQueuedLimits(body, input) ? body : null
}

function withinQueuedLimits(body, input) {
  const media = Array.isArray(input) ? input.flatMap(message => Array.isArray(message?.content)
    ? message.content.filter(part => part?.type === 'image_url' && typeof part.image_url?.url === 'string') : []) : []
  const inlineBytes = media.reduce((sum, part) => {
    const url = part.image_url.url
    const comma = url.indexOf(',')
    return sum + (url.startsWith('data:image/') && comma >= 0 ? Buffer.from(url.slice(comma + 1).replace(/\s+/g, ''), 'base64').length : 0)
  }, 0)
  return media.length <= MAX_QUEUED_IMAGES && inlineBytes <= MAX_QUEUED_IMAGE_BYTES && Buffer.byteLength(body) <= MAX_QUEUED_BODY_BYTES
}

const nowSeconds = () => Date.now() / 1000
// Issue 1012: two messages admitted in the same millisecond got the same created_at, and the random public run id
// then decided their order (fast taps folded or showed out of order). Each admission in a thread is later than the last.
const ADMISSION_STEP_SECONDS = 0.0001
const providerScope = record => {
  const body = parseJson(record.body, {})
  return JSON.stringify([record.runtime, body.provider || 'configured', body.model || 'configured'])
}
export function retryAfterSeconds(value, now = Date.now()) {
  if (value === null || value === undefined || value === '') return 0
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds
  const date = Date.parse(String(value))
  return Number.isFinite(date) ? Math.max(0, (date - now) / 1000) : 0
}
const safeStatus = (value) => {
  const status = String(value ?? '').toLowerCase()
  if (['accepted', 'pending', 'queued', 'submitting', 'started'].includes(status)) return 'running'
  if (['running', 'waiting_for_approval', 'stopping', 'completed', 'failed', 'cancelled', 'interrupted'].includes(status)) return status
  return value === 'unknown' ? 'unknown' : 'running'
}

const parseJson = (value, fallback) => {
  try { return JSON.parse(value) }
  catch { return fallback }
}

// A failed run whose provider sign-in expired names the connection app that fixes it
// (provider-reconnect.mjs). Classified at read time so runs that failed before this
// existed (and stored payloads) get the same plain message and Open button.
// Hermes names why it refused an accepted run as a bare code (`error: "permission_denied"`) or as `{ code }`.
export const runErrorCode = (payload) => typeof payload?.error === 'string' ? payload.error
  : typeof payload?.error?.code === 'string' ? payload.error.code : ''
// A send Wizard could not start keeps why (wizard-os issue 1195): Hermes' own error, else the thrown error's words and
// code (the model-locked start fails inside Wizard), so a failed run can be named and investigated afterwards.
const REFUSED_MARK = 'wizard_last_refusal'
export const NOT_STARTED_ERROR = 'Wizard could not start this queued work.'
// wizard-os issue 1828: Hermes refuses a send into a thread it no longer has (deleted, or gone from its store) with a 409
// `not_found` admission refusal. That never clears, so it ends the send instead of the 2 s capacity retry, which kept
// one chat on Working for hours. Only the POST's refusal counts here: a failed run's payload is projected unchanged.
const SESSION_GONE_ERROR = 'This chat no longer exists on your Wizard’s agent, so this message can’t be sent into it. Your message is saved: start a new chat to send it.'
const SESSION_GONE_CODES = new Set(['not_found', 'session_not_found'])
const refusalCode = (error) => (typeof error?.code === 'string' && error.code) || (typeof error?.upstreamError?.code === 'string' ? error.upstreamError.code : '')
function permanentAdmissionFailure(error) {
  const code = refusalCode(error)
  return admissionFailure({ code }) || (SESSION_GONE_CODES.has(code) ? SESSION_GONE_ERROR : null)
}
// A send Hermes answered with a clear refusal was never admitted: Hermes drops a refused admission's run and key
// (api_server_runs `_admit_run_to_authority`). Only its `admission_queued` 503 keeps the run (accepted, waiting for
// the restart), and a timeout, gateway error or lost response may have reached it, so neither counts.
function clearRefusal(error, status) {
  if (error instanceof TypeError || !error?.upstreamError) return null
  const code = refusalCode(error)
  if (status === 409 || status === 429 || (status === 503 && code !== 'admission_queued')) return { status, code }
  return null
}
function startError(error) {
  if (error?.upstreamError) return error.upstreamError
  const message = typeof error?.message === 'string' ? error.message.slice(0, 500) : ''
  const code = typeof error?.code === 'string' && error.code ? error.code : ''
  return message || code ? { ...(message ? { message } : {}), ...(code ? { code } : {}) } : undefined
}
// claude-connection issue 45: words for a failed Claude send while a working sign-in is only held back.
const claudePausedCopy = record => record.payload.wizard_claude_paused === 'limit' ? CLAUDE_MODEL_LIMIT_SAFE_ERROR
  : record.providerRecoveryAttempted ? "Wizard couldn't reach Claude just now. Your message is saved: tap Retry in a few minutes."
    : "Wizard couldn't reach Claude just now. Your message is saved: Wizard tries it again by itself, or tap Retry."
const CLAUDE_CHECK_HOLD_SECONDS = 45
// A Claude send that failed on its sign-in before the model answered anything, so sending it again repeats nothing.
const unansweredSignInFailure = (record, failure) => record.status === 'failed'
  && Boolean(record.payload?.wizard_claude_paused || failure.reconnect?.provider === 'claude' || (!failure.reconnect && failure.runError?.code === 'provider_auth'))
  && !['input_tokens', 'output_tokens', 'total_tokens'].some(key => Number(record.payload?.usage?.[key]) > 0)
const failureProjection = (record) => {
  const payload = record.payload && typeof record.payload === 'object' ? record.payload : {}
  // 9 Nov 2026: a refusal Hermes reports on the run (not on the POST) carried no words, so the thread said only
  // "didn't finish, Retry" for a reply no retry can deliver. Read time, so stored failures get the words too.
  let safeError = typeof payload.safe_error === 'string' ? payload.safe_error : admissionFailure({ code: runErrorCode(payload) }) || ''
  // Issue 1004: a turn Hermes completed with only its no-reply notice is failed for the owner (the stored row stays
  // completed, so nothing re-runs it): projections show it failed with the notice in plain words and Retry.
  if (record.status === 'completed' && noReplyRun(payload, 'completed')) {
    const noReply = noReplyFailure(payload, 'completed', parseJson(record.body, null))
    if (noReply) return { status: 'failed', safeError: noReply.safeError, ...(noReply.runError ? { runError: noReply.runError } : {}) }
  }
  if (record.status !== 'failed') return { safeError }
  if (payload.wizard_claude_paused) safeError = claudePausedCopy(record)
  // wizard-os issue 1195: no Wizard-named reason, but the run failed with words of its own: show those.
  if (!safeError || safeError === NOT_STARTED_ERROR) {
    const reason = failureReasonOf(payload)
    // Issue 964: Hermes ended the run failed with no words at all: say what the box saw.
    if (reason) safeError = unnamedFailureCopy(reason)
    else if (!safeError) safeError = wordlessFailureCopy(payload)
  }
  const body = parseJson(record.body, null)
  // Why it failed (run-error.mjs): wizard_last_run_error on the thread row.
  const runError = classifyRunError({ ...payload, status: 'failed' }, body)
  // Issue 942: a safety-filter refusal says so and points at another model (Retry on this one is refused again).
  if (runError?.code === 'provider_refusal' && !(typeof payload.safe_error === 'string' && payload.safe_error)) safeError = refusalCopy(runError.provider)
  const withReason = (value) => runError ? { ...value, runError } : value
  if (payload.wizard_claude_paused) return withReason({ safeError })
  if (record.providerRecoveryAttempted && annotateProviderSignOut({ ...payload, status: 'failed' }, body).wizard_reconnect) {
    return withReason({ safeError: 'The automatic send could not finish because sign-in still needs attention. Your message is saved. Sign in again, then tap Retry.' })
  }
  const annotated = annotateProviderSignOut({ ...payload, status: 'failed' }, body)
  return withReason(annotated.wizard_reconnect
    ? { safeError: '', reconnect: { ...annotated.wizard_reconnect, run_id: record.publicRunId } }
    : { safeError })
}

const queuedInputPreview = (body) => {
  const value = typeof body === 'string' ? parseJson(body, {}) : body
  const input = value?.input
  if (typeof input === 'string') return input.trim().slice(0, 300)
  if (!Array.isArray(input)) return ''
  return input.flatMap((item) => {
    if (typeof item?.content === 'string') return [item.content]
    if (!Array.isArray(item?.content)) return []
    return item.content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text)
  }).join('\n').trim().slice(0, 300)
}

const queuedInputText = (value) => {
  const input = value?.input
  if (typeof input === 'string') return input.trim()
  if (!Array.isArray(input)) return ''
  return input.flatMap((item) => {
    if (typeof item?.content === 'string') return [item.content]
    if (!Array.isArray(item?.content)) return []
    return item.content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text)
  }).join('\n').trim()
}

// The undelivered steer Hermes returns on a terminal run, or '' when there is none.
export const pendingSteerText = (payload) => (typeof payload?.pending_steer === 'string' ? payload.pending_steer.trim() : '')

// Comparable form of a message: its words before any Wizard file block, whitespace collapsed. Two
// messages are the same only when these are equal (never a substring: "yes" is not "yesterday").
export const steerProbe = (text) => {
  const words = String(text ?? '').split('[WIZARD_FILES_V1]')[0].replace(/\s+/g, ' ').trim()
  return words || String(text ?? '').replace(/\s+/g, ' ').trim()
}

// Files the steer attached that are not the owner's visible files stay redacted in the replay's output.
const hiddenFilePaths = (text) => {
  const block = String(text).match(/\[WIZARD_FILES_V1\]\s*([\s\S]*?)\s*\[\/WIZARD_FILES_V1\]/u)?.[1]
  const files = block ? parseJson(block, []) : []
  return Array.isArray(files) ? files.filter(file => file && !file.userVisible && typeof file.trusted_path === 'string').map(file => file.trusted_path) : []
}

/** The text of a saved /v1/runs request body (string or JSON). */
export const queuedInputTextOf = (body) => queuedInputText(typeof body === 'string' ? parseJson(body, {}) : body)

const requestError = (message, status) => Object.assign(new Error(message), { status })

export function queueRequestHash(runtime, body) {
  return createHash('sha256').update(`${runtime}\0${body}`).digest('hex')
}

// Issue 761: what a thread's history reads (admittedForSession(s)) take from each row: everything but the saved
// dispatch requests. Those carry the run's whole instructions (tens of KB per row) and only the launch path reads them
// (through get()), so history records have dispatchBody/workerDispatchBody null.
// Issue 761: `status NOT IN (...)` cannot seek an index, so the 1.5 s tick scanned every status entry of a queue that
// keeps every finished run. The same rows as NOT IN ('cancelled','completed','failed','interrupted','queued'), written
// as the ranges between those values (sorted), which the (status, ...) index answers with seeks.
export const NOT_QUEUED_OR_FINISHED = `(status < 'cancelled' OR (status > 'cancelled' AND status < 'completed') OR (status > 'completed' AND status < 'failed')
  OR (status > 'failed' AND status < 'interrupted') OR (status > 'interrupted' AND status < 'queued') OR status > 'queued')`
const HISTORY_COLUMNS = `public_run_id, runtime, session_id, agent_id, recovery_authorized, idempotency_key, request_hash, body,
  dispatch_attempted, continuation_json, trusted_paths_json, status, upstream_run_id, worker_run_id, payload_json, retry_source_id,
  retry_order_at, provider_wait_deadline, provider_recovery_attempted, waiting_reason, retry_after, created_at, updated_at, terminal_at,
  merged_into, fold_body`

// Admitted records in the order the queue keeps them (created_at, then public_run_id), the ledger's before the queue's on a tie.
const byAdmission = (a, b) => a.createdAt - b.createdAt || (a.publicRunId < b.publicRunId ? -1 : a.publicRunId > b.publicRunId ? 1 : 0)
// Threads whose admitted records are kept (issue 761, round 8): a Chats page asks for 200 at once.
const ADMITTED_MEMO_THREADS = 512

export class DurableRunQueue {
  constructor({
    statePath,
    agentId = 'hermes',
    maxActive = 8,
    reservedInteractive = 0,
    pollIntervalMs = 1_500,
    retryDelayMs = 2_000,
    activeSessionIds = async () => [],
    canDispatch = () => true,
    launch,
    lookup,
    // Stale-run guard: a run Hermes still calls `running` while no turn holds the session
    // (turnHeld → false) for `staleAfterSeconds`, and whose owner confirms nothing is
    // attached (confirmAbandoned → { status }), is closed so later messages can start.
    turnHeld = null,
    confirmAbandoned = null,
    onReconciled = () => {},
    staleAfterSeconds = 300,
    // Interrupt recovery: interruptOutcome(record) -> 'completed' when the answer landed before the
    // cut (no resume needed), anything else resumes. onInterruptRecovery logs each decision.
    interruptOutcome = null,
    onInterruptRecovery = () => {},
    interruptRecoveryMaxAgeSeconds = 6 * 3600,
    // Pending steer replay: steerDelivered(record, text) -> true when the thread already holds a user
    // turn with this text after the run started (resent by hand), false when not; a throw retries later.
    steerDelivered = null,
    onPendingSteerReplay = () => {},
    providerSignInReady = null,
    // claudePoolCheck(record) -> what the agent's own Claude sign-ins can do for that failed send right now
    // (claude-cooldown-bridge.mjs createClaudePoolCheck), undefined while it is being read, null when unknown.
    claudePoolCheck = null,
    providerAccessRecovery = false,
    providerAccessWindowSeconds = 6 * 3600,
    providerFailureDismissed = () => false,
    // Hermes can take minutes to accept one new run (7 Nov 2026: POST /v1/runs took 658-1201 s while
    // every other Hermes read stayed fast). A tick waits at most launchWaitMs in total for launches;
    // a slower launch keeps going in the background, holds its thread and slot, and is never re-sent
    // while it is in flight. summary() waits at most summaryWaitMs for a tick so health always answers.
    launchWaitMs = 3_000,
    summaryWaitMs = 500,
    // Graceful restart (issue 480): while launchHold() is true, queued sends stay saved and are not launched
    // (waiting reason restart_pending). Running turns keep going; the next process launches the held sends.
    launchHold = null,
    slowLaunchSeconds = 20,
    // 8 Nov 2026: new chats waited 13-20 min because every slot was held by runs Hermes had accepted but
    // whose turn nothing held (a stalled gateway, a dead agent). A run Hermes confirms has no turn held
    // for ghostGraceSeconds still fences its own thread but no longer occupies a global slot; people's
    // sends may use interactiveOverflow slots beyond maxActive (Hermes admits more than Wizard's 8).
    ghostGraceSeconds = 90,
    interactiveOverflow = 0,
    // 8 Nov 2026: Hermes accepted a reply (status `queued`, admission, no turn lease) and never started it, yet the
    // row stayed `running` for 20+ min, held a slot, and the owner's reply sat on "Queued". A run Hermes still calls
    // `queued` with no lease on its thread for notStartedSeconds is cancelled upstream (cancelUpstream -> true only
    // when Hermes confirms it is gone) and its exact message is sent again as a fresh run.
    notStartedSeconds = 60,
    leaseHeld = null,
    cancelUpstream = null,
    onRequeued = () => {},
    onNotStartedGaveUp = () => {},
    // Issue 145, point 3 (WIZARD_OWNER_TURN_LEDGER=1): before retention deletes a finished owner send, keep its
    // words (attachments stripped) so the owner's own message can still be matched or restored afterwards.
    keepOwnerTurns = false,
    // Issue 804: owner messages waiting behind a running turn in one thread start ONE follow-up turn (on for everyone;
    // false only for tests that pin the old one-turn-per-message order). onFolded(carrier, folded) logs each fold.
    foldWaitingTurns = true,
    onFolded = () => {},
  }) {
    if (!statePath) throw new Error('Wizard run queue state path is required')
    if (!Number.isSafeInteger(maxActive) || maxActive < 1 || maxActive > 64) throw new Error('Wizard run queue capacity is invalid')
    if (typeof launch !== 'function' || typeof lookup !== 'function') throw new Error('Wizard run queue transport is required')
    if (typeof agentId !== 'string' || !/^[a-z][a-z0-9-]{0,30}$/.test(agentId)) throw new Error('Wizard run queue agent is invalid')
    this.agentId = agentId
    this.logSlowTick = createSlowTickLogger(`run-queue:${agentId}`)
    this.statePath = resolve(statePath)
    this.maxActive = maxActive
    if (!Number.isSafeInteger(reservedInteractive) || reservedInteractive < 0 || reservedInteractive >= maxActive) throw new Error('Wizard interactive reservation is invalid')
    this.reservedInteractive = reservedInteractive
    this.pollIntervalMs = Math.max(0, Number(pollIntervalMs) || 0)
    this.retryDelayMs = Math.max(50, Number(retryDelayMs) || 2_000)
    this.activeSessionIds = activeSessionIds
    this.canDispatch = canDispatch
    this.launch = launch
    this.lookup = lookup
    this.turnHeld = turnHeld
    this.confirmAbandoned = confirmAbandoned
    this.onReconciled = onReconciled
    this.staleAfterSeconds = Math.max(1, Number(staleAfterSeconds) || 300)
    this.interruptOutcome = interruptOutcome
    this.onInterruptRecovery = onInterruptRecovery
    this.interruptRecoveryMaxAgeSeconds = Math.max(60, Number(interruptRecoveryMaxAgeSeconds) || 6 * 3600)
    this.steerDelivered = steerDelivered
    this.providerSignInReady = providerSignInReady
    this.claudePoolCheck = claudePoolCheck
    this.claudeHeld = new Map()
    this.providerAccessRecovery = providerAccessRecovery === true
    this.providerFailureDismissed = providerFailureDismissed
    this.providerAccessWindowSeconds = Math.max(1, Math.min(6 * 3600, Number(providerAccessWindowSeconds) || 6 * 3600))
    this.onPendingSteerReplay = onPendingSteerReplay
    this.leaselessSince = new Map()
    this.ghostGraceSeconds = Math.max(15, Number(ghostGraceSeconds) || 90)
    this.interactiveOverflow = Math.max(0, Math.min(8, Number.isSafeInteger(interactiveOverflow) ? interactiveOverflow : 0))
    this.ghostSessions = new Set()
    this.notStartedSeconds = Math.max(5, Number(notStartedSeconds) || 60)
    this.leaseHeld = leaseHeld
    this.cancelUpstream = cancelUpstream
    this.onRequeued = onRequeued
    this.onNotStartedGaveUp = onNotStartedGaveUp
    this.keepOwnerTurns = keepOwnerTurns === true
    this.foldWaitingTurns = foldWaitingTurns !== false
    this.onFolded = typeof onFolded === 'function' ? onFolded : () => {}
    this.stalledSince = new Map()
    this.statements = new Map()
    this.failureProjections = new Map()
    this.gaveUpAt = []
    this.notStartedSince = new Map()
    this.notStartedBytes = new Map() // public run id -> saved request size, read once (bodies never change)
    // Never-started replies Hermes holds only because another chat is working on the agent (issue 1514).
    // publicRunId -> sessionId. Not stored: it is folded into the list/thread revisions so cached lists re-project.
    this.behindOtherChat = new Map()
    this.refreshedAt = new Map()  // run id -> last lookup time; the 0.7 s throttle no longer relies on updated_at
    this.refreshing = new Map() // status polls share only this run's lookup, never the global tick
    this.launches = new Map() // run id -> { promise, startedAt }: one in-flight Hermes admission per run
    this.launchWaitMs = Math.max(0, Number.isFinite(Number(launchWaitMs)) ? Number(launchWaitMs) : 3_000)
    this.summaryWaitMs = Math.max(0, Number.isFinite(Number(summaryWaitMs)) ? Number(summaryWaitMs) : 500)
    this.launchHold = typeof launchHold === 'function' ? launchHold : () => false
    this.slowLaunchSeconds = Math.max(1, Number(slowLaunchSeconds) || 20)
    // Retain only preview text and the provider hint, never attachment-bearing requests.
    this.projectionInputs = new Map()
    this.timer = null
    this.tickPromise = null
    this.closed = false
    mkdirSync(dirname(this.statePath), { recursive: true, mode: 0o700 })
    const hadState = existsSync(this.statePath)
    this.database = new DatabaseSync(this.statePath)
    try {
    chmodSync(this.statePath, 0o600)
    withSqliteMigration(this.database, this.statePath, hadState, () => {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS wizard_provider_backoff (
        scope TEXT PRIMARY KEY, retry_after REAL NOT NULL, failures INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wizard_run_queue (
        public_run_id TEXT PRIMARY KEY,
        runtime TEXT NOT NULL,
        session_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        body TEXT NOT NULL,
        trusted_paths_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        upstream_run_id TEXT NOT NULL DEFAULT '',
        worker_run_id TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL DEFAULT '{}',
        waiting_reason TEXT NOT NULL DEFAULT '',
        retry_after REAL NOT NULL DEFAULT 0,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL,
        terminal_at REAL,
        UNIQUE(runtime, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS wizard_run_queue_fifo
        ON wizard_run_queue(status, created_at, public_run_id);
      CREATE INDEX IF NOT EXISTS wizard_run_queue_terminal
        ON wizard_run_queue(terminal_at, public_run_id) WHERE terminal_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS wizard_run_queue_session_latest
        ON wizard_run_queue(session_id, CASE WHEN status='unknown' THEN 0 ELSE 1 END,
          created_at DESC, public_run_id DESC, status);
      CREATE TABLE IF NOT EXISTS wizard_owner_stops (
        run_id TEXT PRIMARY KEY, at REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wizard_interrupt_recovery (
        public_run_id TEXT PRIMARY KEY, state TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '',
        recovery_run_id TEXT NOT NULL DEFAULT '', at REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wizard_pending_steer_replay (
        public_run_id TEXT PRIMARY KEY, state TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '',
        replay_run_id TEXT NOT NULL DEFAULT '', at REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wizard_accepted_steers (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, public_run_id TEXT NOT NULL,
        text TEXT NOT NULL, at REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS wizard_accepted_steers_session ON wizard_accepted_steers(session_id, at);
    `)
    if (!this.database.prepare('PRAGMA table_info(wizard_run_queue)').all().some(row => row.name === 'agent_id')) {

        this.database.exec("ALTER TABLE wizard_run_queue ADD COLUMN agent_id TEXT NOT NULL DEFAULT 'hermes'; ALTER TABLE wizard_run_queue ADD COLUMN recovery_authorized INTEGER NOT NULL DEFAULT 0;")
        if (this.database.prepare('PRAGMA table_info(wizard_run_queue)').all().some(row => row.name === 'continuation_json')) {
          for (const row of this.database.prepare('SELECT public_run_id,session_id,continuation_json FROM wizard_run_queue').all()) {
            this.database.prepare('UPDATE wizard_run_queue SET continuation_json=? WHERE public_run_id=?').run(JSON.stringify(qualifyContinuation(JSON.parse(row.continuation_json), row.session_id)), row.public_run_id)
          }
        }

    }
    if (!this.database.prepare('PRAGMA table_info(wizard_run_queue)').all().some(row => row.name === 'continuation_json')) {
      this.database.exec("ALTER TABLE wizard_run_queue ADD COLUMN continuation_json TEXT NOT NULL DEFAULT 'null'")
    }
    if (!this.database.prepare('PRAGMA table_info(wizard_run_queue)').all().some(row => row.name === 'dispatch_attempted')) {
      // Existing rows have unknown dispatch history. Never mutate their saved request.
      this.database.exec("ALTER TABLE wizard_run_queue ADD COLUMN dispatch_attempted INTEGER NOT NULL DEFAULT 0; UPDATE wizard_run_queue SET dispatch_attempted=1;")
    }
    if (!this.database.prepare('PRAGMA table_info(wizard_run_queue)').all().some(row => row.name === 'dispatch_body')) {
      this.database.exec("ALTER TABLE wizard_run_queue ADD COLUMN dispatch_body TEXT")
    }
    if (!this.database.prepare('PRAGMA table_info(wizard_run_queue)').all().some(row => row.name === 'provider_wait_deadline')) {
      this.database.exec('ALTER TABLE wizard_run_queue ADD COLUMN provider_wait_deadline REAL NOT NULL DEFAULT 0; ALTER TABLE wizard_run_queue ADD COLUMN provider_recovery_attempted INTEGER NOT NULL DEFAULT 0;')
    }
    if (!this.database.prepare('PRAGMA table_info(wizard_run_queue)').all().some(row => row.name === 'retry_source_id')) {
      this.database.exec("ALTER TABLE wizard_run_queue ADD COLUMN retry_source_id TEXT NOT NULL DEFAULT ''; ALTER TABLE wizard_run_queue ADD COLUMN retry_order_at REAL NOT NULL DEFAULT 0;")
    }
    if (!this.database.prepare('PRAGMA table_info(wizard_run_queue)').all().some(row => row.name === 'worker_dispatch_body')) {
      this.database.exec("ALTER TABLE wizard_run_queue ADD COLUMN worker_dispatch_body TEXT")
    }
    // Issue 804: a folded owner message names the turn that carries it (merged_into); that turn keeps the request it
    // sends (fold_body) beside its own words (body), so every message still shows as the owner wrote it.
    if (!this.database.prepare('PRAGMA table_info(wizard_run_queue)').all().some(row => row.name === 'merged_into')) {
      this.database.exec("ALTER TABLE wizard_run_queue ADD COLUMN merged_into TEXT NOT NULL DEFAULT ''; ALTER TABLE wizard_run_queue ADD COLUMN fold_body TEXT;")
    }
    this.database.exec("CREATE INDEX IF NOT EXISTS wizard_run_queue_merged ON wizard_run_queue(merged_into) WHERE merged_into <> ''")
    // Issue 761: a thread's turn states (Sent, inbox, run polls, message reads) come from this index alone. Without it
    // every such read loaded each of the thread's rows with its saved request bodies, and a scheduled thread keeps
    // every run (retention spares schedule rows), so one Sent refresh read hundreds of MB on a box used for months.
    this.database.exec(`CREATE INDEX IF NOT EXISTS wizard_run_queue_session_turns ON wizard_run_queue(session_id, runtime, created_at,
      public_run_id, status, terminal_at, upstream_run_id, retry_source_id, idempotency_key)`)
    // Issue 761, round 8: every queue row's revision, moved by triggers on any insert, update or delete (also writes
    // that leave updated_at alone, and writes by another connection). `rev` comes from one counter that only grows, so
    // a thread's (row count, highest rev) changes whenever any of its rows does. The Chats list's per-thread stamps and
    // the admitted-turn reads check this small table instead of walking every row and its saved request: a scheduled
    // thread keeps every run (retention spares `schedule:` rows), tens of thousands on a box used for weeks.
    const revTable = this.database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='wizard_run_queue_rev'").get()
    this.database.exec(`CREATE TABLE IF NOT EXISTS wizard_run_queue_rev (public_run_id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
        runtime TEXT NOT NULL, rev INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS wizard_run_queue_rev_session ON wizard_run_queue_rev(session_id, runtime, rev, public_run_id);
      CREATE TABLE IF NOT EXISTS wizard_run_queue_rev_seq (id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL);
      INSERT OR IGNORE INTO wizard_run_queue_rev_seq (id, n) VALUES (1, 0);
      CREATE TRIGGER IF NOT EXISTS wizard_run_queue_rev_insert AFTER INSERT ON wizard_run_queue BEGIN
        UPDATE wizard_run_queue_rev_seq SET n = n + 1 WHERE id = 1;
        INSERT OR REPLACE INTO wizard_run_queue_rev (public_run_id, session_id, runtime, rev)
          VALUES (NEW.public_run_id, NEW.session_id, NEW.runtime, (SELECT n FROM wizard_run_queue_rev_seq WHERE id = 1));
      END;
      CREATE TRIGGER IF NOT EXISTS wizard_run_queue_rev_update AFTER UPDATE ON wizard_run_queue BEGIN
        UPDATE wizard_run_queue_rev_seq SET n = n + 1 WHERE id = 1;
        DELETE FROM wizard_run_queue_rev WHERE public_run_id = OLD.public_run_id AND OLD.public_run_id <> NEW.public_run_id;
        INSERT OR REPLACE INTO wizard_run_queue_rev (public_run_id, session_id, runtime, rev)
          VALUES (NEW.public_run_id, NEW.session_id, NEW.runtime, (SELECT n FROM wizard_run_queue_rev_seq WHERE id = 1));
      END;
      CREATE TRIGGER IF NOT EXISTS wizard_run_queue_rev_delete AFTER DELETE ON wizard_run_queue BEGIN
        UPDATE wizard_run_queue_rev_seq SET n = n + 1 WHERE id = 1;
        DELETE FROM wizard_run_queue_rev WHERE public_run_id = OLD.public_run_id;
      END;`)
    if (!revTable) {
      this.database.exec(`INSERT OR REPLACE INTO wizard_run_queue_rev (public_run_id, session_id, runtime, rev)
          SELECT public_run_id, session_id, runtime, rowid FROM wizard_run_queue;
        UPDATE wizard_run_queue_rev_seq SET n = (SELECT COALESCE(MAX(rev), 0) FROM wizard_run_queue_rev) WHERE id = 1;`)
    }
    })
    if (this.database.prepare('SELECT 1 FROM wizard_run_queue WHERE agent_id <> ? LIMIT 1').get(this.agentId)) throw new Error('Wizard run queue belongs to another agent')
    this.database.exec('CREATE TABLE IF NOT EXISTS wizard_provider_signin_seen (public_run_id TEXT PRIMARY KEY REFERENCES wizard_run_queue(public_run_id) ON DELETE CASCADE);')
    if (this.keepOwnerTurns) this.database.exec(`CREATE TABLE IF NOT EXISTS wizard_owner_turn_ledger (
      public_run_id TEXT PRIMARY KEY, runtime TEXT NOT NULL, session_id TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL,
      upstream_run_id TEXT NOT NULL, admission_id TEXT NOT NULL DEFAULT '', retry_source_id TEXT NOT NULL DEFAULT '',
      retry_order_at REAL NOT NULL DEFAULT 0, admitted_at REAL NOT NULL, created_at REAL NOT NULL);
      CREATE INDEX IF NOT EXISTS wizard_owner_turn_ledger_session ON wizard_owner_turn_ledger(runtime, session_id, created_at);`)
    this.database.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;')
    } catch (error) {
      try { this.database.close() } catch { /* preserve original */ }
      throw error
    }
  }

  async initialize() {
    if (this.closed) throw new Error('Wizard run queue is closed')
    // Normalize older terminal receipts without replaying or changing saved requests.
    for (const record of this._rows("status IN ('completed','failed') AND runtime = 'direct' AND (payload_json LIKE '%Provider authentication failed:%' OR payload_json LIKE '%credentials%' OR payload_json LIKE '%Codex%')")) {
      const payload = normalizeProviderPreflightFailure(record.payload)
      if (payload !== record.payload) this._update(record.publicRunId, { status: 'failed', payload, updatedAt: record.updatedAt })
    }
    // Issue 874: Claude Fable turns that delivered their reply but failed Hermes' dotted/dashed model-id compare.
    for (const record of this._rows("status = 'failed' AND payload_json LIKE '%confirmed model lock runtime mismatch%'")) {
      const payload = healSpellingMismatch({ ...record.payload, status: 'failed' })
      if (payload) this._update(record.publicRunId, { status: 'completed', payload, updatedAt: record.updatedAt })
    }
    // Only failure-time admission creates provider_access intent. Enabling this
    // feature must not resurrect old failures; persisted waits resume in tick().
    await this.tick(true)
    if (!this.closed && this.pollIntervalMs > 0 && !this.timer) {
      this.timer = setInterval(() => void this.tick().catch(() => undefined), this.pollIntervalMs)
      this.timer.unref?.()
    }
    return this
  }

  quiesce() {
    this.closed = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
  close() {
    if (this.closePromise) return this.closePromise
    this.quiesce()
    // With no in-flight work preserve synchronous close for existing callers.
    if (!this.tickPromise && !this.refreshing.size && !this.launches.size) { this.database.close(); return this.closePromise = Promise.resolve() }
    return this.closePromise = Promise.allSettled([this.tickPromise, ...this.refreshing.values(), ...[...this.launches.values()].map(launch => launch.promise)])
      .then(() => this.database.close())
  }

  _record(row) {
    if (!row) return null
    return {
      publicRunId: row.public_run_id,
      runtime: row.runtime,
      sessionId: row.session_id,
      agent_id: row.agent_id ?? 'hermes',
      recoveryAuthorized: Boolean(row.recovery_authorized),
      idempotencyKey: row.idempotency_key,
      requestHash: row.request_hash,
      body: row.body,
      dispatchAttempted: Boolean(row.dispatch_attempted),
      dispatchBody: row.dispatch_body ?? null,
      workerDispatchBody: row.worker_dispatch_body ?? null,
      mergedInto: row.merged_into || '',
      foldBody: row.fold_body ?? null,
      continuation: parseJson(row.continuation_json, null),
      trustedPaths: parseJson(row.trusted_paths_json, []),
      status: row.status,
      upstreamRunId: row.upstream_run_id,
      workerRunId: row.worker_run_id,
      payload: parseJson(row.payload_json, {}),
      retrySourceId: row.retry_source_id || '', retryOrderAt: Number(row.retry_order_at) || 0,
      providerWaitDeadline: Number(row.provider_wait_deadline) || 0,
      providerRecoveryAttempted: Boolean(row.provider_recovery_attempted),
      waitingReason: row.waiting_reason,
      retryAfter: Number(row.retry_after) || 0,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      terminalAt: row.terminal_at === null ? null : Number(row.terminal_at),
    }
  }

  get(publicRunId) {
    if (!PUBLIC_ID.test(String(publicRunId ?? ''))) return null
    return this._record(this._statement('SELECT * FROM wizard_run_queue WHERE public_run_id = ?').get(publicRunId))
  }

  // Saved request bodies carry attachments (up to MB each; 3.3k rows ~128 MB on 8 Nov 2026). Status scans run every
  // 1.5 s tick and used to read every matching body into memory several times per tick (~0.3 core). Rows read for
  // status work (_rows, latestForSession) leave the body columns behind; record.body (and the dispatch bodies) load
  // on first access, while the queue is open. get() still returns a complete record for callers outside the queue.
  _lightColumns() {
    return this.lightColumns ??= this.database.prepare('PRAGMA table_info(wizard_run_queue)').all()
      .map((column) => column.name).filter((name) => !HEAVY_COLUMNS.has(name)).join(', ')
  }

  _statement(sql) {
    let statement = this.statements.get(sql)
    if (!statement) {
      if (this.statements.size > 200) this.statements.clear()
      statement = this.database.prepare(sql)
      this.statements.set(sql, statement)
    }
    return statement
  }

  _lazyRecord(row) {
    if (!row) return null
    const record = this._record({ ...row, body: '', dispatch_body: null, worker_dispatch_body: null, fold_body: null })
    let loaded = null
    const load = () => loaded ??= this._statement('SELECT body, dispatch_body, worker_dispatch_body, fold_body FROM wizard_run_queue WHERE public_run_id = ?').get(row.public_run_id)
      ?? { body: '', dispatch_body: null, worker_dispatch_body: null, fold_body: null }
    for (const [field, column, fallback] of [['body', 'body', ''], ['dispatchBody', 'dispatch_body', null], ['workerDispatchBody', 'worker_dispatch_body', null], ['foldBody', 'fold_body', null]]) {
      Object.defineProperty(record, field, { enumerable: true, configurable: true,
        get: () => load()[column] ?? fallback,
        set: (value) => Object.defineProperty(record, field, { value, writable: true, enumerable: true, configurable: true }) })
    }
    return record
  }

  // failureProjection parses the saved body; failed rows rarely change, so reuse the answer until the row does.
  _failureProjection(record) {
    if (record.status !== 'failed') return failureProjection(record)
    const key = `${record.updatedAt}:${record.providerRecoveryAttempted ? 1 : 0}`
    const cached = this.failureProjections.get(record.publicRunId)
    if (cached?.key === key) return cached.value
    const value = failureProjection(record)
    if (this.failureProjections.size > 1000) this.failureProjections.clear()
    this.failureProjections.set(record.publicRunId, { key, value })
    return value
  }

  admittedForSession(runtime, sessionId) {
    if (!['direct', 'operator'].includes(runtime) || typeof sessionId !== 'string' || !sessionId || sessionId.length > 512) return []
    return this._admitted(runtime, [sessionId]).get(sessionId) ?? []
  }

  /** admittedForSession for many threads in one read (issue 446, Chats Channels posts): Map sessionId -> records,
   *  each list exactly what admittedForSession(runtime, sessionId) returns. */
  admittedForSessions(runtime, sessionIds) {
    if (!['direct', 'operator'].includes(runtime)) return new Map()
    return this._admitted(runtime, (Array.isArray(sessionIds) ? sessionIds : []).filter((id) => typeof id === 'string' && id && id.length <= 512))
  }

  // Issue 761, round 8: each thread's admitted records are kept per row with the row's revision (wizard_run_queue_rev).
  // Before, they were kept against the whole queue's change mark, so any write anywhere (a running turn's 30 s
  // heartbeat, another chat's turn) threw every thread's records away, and the Chats list's first posts re-read and
  // parsed every saved request of each listed thread: 1.7 s for a scheduled chat with 30,000 runs (4 Dec live sample).
  // Now an unchanged thread (same row count and highest revision, same kept owner turns) is answered from memory, and
  // a changed one reads only its changed rows. Callers get their own array; the records in it are shared and read-only.
  _admitted(runtime, sessionIds) {
    const out = new Map(), ids = [...new Set(sessionIds)]
    if (!ids.length) return out
    const mark = this._changeMark()
    this.admittedMemo ??= new Map()
    const stamp = this._statement('SELECT count(*) AS n, max(rev) AS top FROM wizard_run_queue_rev WHERE session_id = ? AND runtime = ?')
    const ledgerStamp = this.keepOwnerTurns ? this._statement(`SELECT count(*) AS n, min(created_at) AS first, max(created_at) AS last
      FROM wizard_owner_turn_ledger WHERE runtime = ? AND session_id = ?`) : null
    for (const id of ids) {
      const key = `${runtime}\n${id}`
      let held = this.admittedMemo.get(key)
      if (held?.mark !== mark) {
        const revs = stamp.get(id, runtime), kept = ledgerStamp?.get(runtime, id)
        const rowsStamp = `${revs?.n ?? 0}:${revs?.top ?? 0}`, ledgerKey = kept ? `${kept.n}:${kept.first}:${kept.last}` : ''
        if (!held || held.rowsStamp !== rowsStamp) held = this._admittedRows(runtime, id, held, rowsStamp)
        if (this.keepOwnerTurns && held.ledgerKey !== ledgerKey) {
          held.ledger = this._ledgerTurns(runtime, id)
          held.ledgerKey = ledgerKey
          held.value = null
        }
        if (!held.value) {
          const live = [...held.rows.values()].map((row) => row.record).filter(Boolean).sort(byAdmission)
          held.value = held.ledger?.length ? [...held.ledger, ...live].sort(byAdmission) : live
        }
        held.mark = mark
      }
      this.admittedMemo.delete(key); this.admittedMemo.set(key, held)
      out.set(id, held.value.slice())
    }
    while (this.admittedMemo.size > ADMITTED_MEMO_THREADS) this.admittedMemo.delete(this.admittedMemo.keys().next().value)
    return out
  }

  // One thread's rows against its kept entry: rows whose revision moved (or new ones) are read again, gone ones dropped.
  _admittedRows(runtime, sessionId, held, rowsStamp) {
    const revs = this._statement(`SELECT public_run_id, rev FROM wizard_run_queue_rev INDEXED BY wizard_run_queue_rev_session
      WHERE session_id = ? AND runtime = ?`).all(sessionId, runtime)
    const rows = new Map(), stale = []
    for (const { public_run_id: id, rev } of revs) {
      const kept = held?.rows.get(id)
      if (kept && kept.rev === rev) rows.set(id, kept)
      else { rows.set(id, { rev, record: null }); stale.push(id) }
    }
    const fill = (row) => { const entry = rows.get(row.public_run_id); if (entry) entry.record = row.upstream_run_id ? this._record(row) : null }
    if (stale.length > 200) {
      const wanted = new Set(stale)
      for (const row of this._statement(`SELECT ${HISTORY_COLUMNS} FROM wizard_run_queue INDEXED BY wizard_run_queue_session_latest
        WHERE session_id = ? AND runtime = ?`).all(sessionId, runtime)) if (wanted.has(row.public_run_id)) fill(row)
    } else if (stale.length) {
      const marks = stale.map(() => '?').join(',')
      for (const row of this.database.prepare(`SELECT ${HISTORY_COLUMNS} FROM wizard_run_queue WHERE public_run_id IN (${marks})`).all(...stale)) fill(row)
    }
    return { rows, rowsStamp, ledger: held?.ledger ?? null, ledgerKey: held?.ledgerKey, value: null, mark: '' }
  }

  _ledgerTurns(runtime, sessionId) {
    return this._statement(`SELECT * FROM wizard_owner_turn_ledger WHERE runtime = ? AND session_id = ?
      ORDER BY created_at, public_run_id`).all(runtime, sessionId).map((row) => ({
      ...ledgerFold(row), publicRunId: row.public_run_id, runtime: row.runtime, sessionId: row.session_id, idempotencyKey: '',
      continuation: null, status: row.status, upstreamRunId: row.upstream_run_id,
      payload: { created_at: Number(row.admitted_at), ...(row.admission_id ? { admission_id: row.admission_id } : {}) },
      retrySourceId: row.retry_source_id || '', retryOrderAt: Number(row.retry_order_at) || 0,
      createdAt: Number(row.created_at), updatedAt: Number(row.created_at), terminalAt: Number(row.created_at), ownerTurnLedger: true }))
  }

  /** For each [sessionId, at]: how many sends (any runtime, also kept owner turns) the queue holds for that thread
   *  created at or before `at`. Read from the session indexes alone, never a record body (issue 446). */
  sendsUpTo(pairs) {
    const out = new Map()
    const live = this.database.prepare(`SELECT COUNT(*) AS n FROM wizard_run_queue INDEXED BY wizard_run_queue_session_latest
      WHERE session_id = ? AND created_at <= ?`)
    const kept = this.keepOwnerTurns ? this.database.prepare('SELECT COUNT(*) AS n FROM wizard_owner_turn_ledger WHERE runtime = ? AND session_id = ? AND created_at <= ?') : null
    for (const [sessionId, at] of Array.isArray(pairs) ? pairs.slice(0, 500) : []) {
      if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 512 || !Number.isFinite(at)) continue
      out.set(sessionId, Number(live.get(sessionId, at)?.n ?? 0) + (kept ? Number(kept.get('direct', sessionId, at)?.n ?? 0) : 0))
    }
    return out
  }

  // Keeps only what owner-turn matching reads: the input's words and the kind of each image (never its bytes).
  _keepOwnerTurns(doomed) {
    const insert = this.database.prepare(`INSERT OR IGNORE INTO wizard_owner_turn_ledger (public_run_id, runtime, session_id, body,
      status, upstream_run_id, admission_id, retry_source_id, retry_order_at, admitted_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    for (const row of doomed) {
      if (row.runtime !== 'direct' || !row.upstream_run_id || parseJson(row.continuation_json, null)
        || OWNER_LEDGER_SERVICE_KEY.test(String(row.idempotency_key ?? ''))) continue
      let body
      try { body = JSON.parse(row.body) } catch { continue }
      if (!body || typeof body !== 'object' || body._wizard_background_recovery || body.input === undefined) continue
      const payload = parseJson(row.payload_json, {})
      const admittedAt = Number(payload?.created_at)
      // Issue 804: a folded turn keeps what it sent (fold_input) and each folded message names its carrier, so its one
      // Hermes row still shows as the messages the owner sent once the queue rows are gone.
      const fold = row.fold_body ? parseJson(row.fold_body, null) : null
      const kept = { input: slimOwnerInput(body.input), ...(fold?.input !== undefined ? { fold_input: slimOwnerInput(fold.input) } : {}),
        ...(row.merged_into ? { merged_into: row.merged_into } : {}) }
      insert.run(row.public_run_id, row.runtime, row.session_id, JSON.stringify(kept), row.status,
        row.upstream_run_id, typeof payload?.admission_id === 'string' ? payload.admission_id : '', row.retry_source_id || '',
        Number(row.retry_order_at) || 0, Number.isFinite(admittedAt) ? admittedAt : Number(row.created_at), Number(row.created_at))
    }
    this.database.prepare(`DELETE FROM wizard_owner_turn_ledger WHERE public_run_id IN (
      SELECT public_run_id FROM wizard_owner_turn_ledger ORDER BY created_at DESC LIMIT -1 OFFSET ${OWNER_LEDGER_LIMIT})`).run()
  }

  /** Every queued row for a thread, including ones that have not reached Hermes (no upstream run yet). */
  /** Finished runs whose idempotency key starts with `prefix` (agent inbox worker runs, issue 549), terminal at or
   *  after `sinceSeconds`, newest first. Read by the agent inbox's nightly check. */
  finishedRunsWithKeyPrefix(prefix, sinceSeconds = 0, limit = 5000) {
    if (typeof prefix !== 'string' || !prefix) return []
    return this.database.prepare(`SELECT public_run_id, session_id, agent_id, terminal_at FROM wizard_run_queue
      WHERE terminal_at IS NOT NULL AND terminal_at >= ? AND substr(idempotency_key, 1, ?) = ?
      ORDER BY terminal_at DESC LIMIT ?`).all(Number(sinceSeconds) || 0, prefix.length, prefix, limit)
      .map(row => ({ run_id: row.public_run_id, session_id: row.session_id, agent: row.agent_id ?? this.agentId, terminal_at: Number(row.terminal_at) }))
  }

  queuedForSession(runtime, sessionId) {
    if (!['direct', 'operator'].includes(runtime) || typeof sessionId !== 'string' || !sessionId || sessionId.length > 512) return []
    return this.database.prepare(`SELECT * FROM wizard_run_queue
      WHERE runtime = ? AND session_id = ?
      ORDER BY created_at, public_run_id`).all(runtime, sessionId).map((row) => this._record(row))
  }

  /** queuedForSession without the saved requests (issue 761): the same rows in the same order, each with only
   *  publicRunId, sessionId, status, terminalAt, upstreamRunId, retrySourceId, idempotencyKey and createdAt. Read
   *  from the session turns index alone, so its cost does not grow with the size of the bodies. */
  sessionTurns(runtime, sessionId) {
    if (!['direct', 'operator'].includes(runtime) || typeof sessionId !== 'string' || !sessionId || sessionId.length > 512) return []
    return this._threadMemo('turns', runtime, sessionId, () => this.database.prepare(`SELECT public_run_id, session_id, status, terminal_at, upstream_run_id, retry_source_id, idempotency_key, created_at
      FROM wizard_run_queue INDEXED BY wizard_run_queue_session_turns
      WHERE session_id = ? AND runtime = ?
      ORDER BY created_at, public_run_id`).all(sessionId, runtime).map((row) => ({
      publicRunId: row.public_run_id, sessionId: row.session_id, status: row.status,
      terminalAt: row.terminal_at === null ? null : Number(row.terminal_at), upstreamRunId: row.upstream_run_id,
      retrySourceId: row.retry_source_id || '', idempotencyKey: row.idempotency_key, createdAt: Number(row.created_at),
    })))
  }

  /** Issue 761, round 6: one string that moves whenever anything an open chat's history shows from this thread's queue
   *  rows can have moved: each row's state, reason, retry and fold links, a queued row's last write (guidance is added
   *  only while queued, and changes its saved request), an unfinished row's status payload, the thread's accepted
   *  steers and its pruned owner turns kept in the ledger. Rows of other threads never move it, and neither does a running turn's 30 s heartbeat (it rewrites
   *  `updated_at` only), so a chat whose own turn is still running keeps its kept answer while the queue changes. */
  sessionStamp(runtime, sessionId) {
    if (!['direct', 'operator'].includes(runtime) || typeof sessionId !== 'string' || !sessionId || sessionId.length > 512) return ''
    return this._threadMemo('stamp', runtime, sessionId, () => {
      const rows = this._statement(`SELECT public_run_id, status, terminal_at, waiting_reason, upstream_run_id, worker_run_id,
          retry_source_id, retry_order_at, merged_into, dispatch_attempted, fold_body IS NULL AS no_fold,
          CASE WHEN status = 'queued' THEN updated_at ELSE 0 END AS queued_write,
          CASE WHEN terminal_at IS NULL THEN payload_json ELSE '' END AS live_payload
        FROM wizard_run_queue WHERE session_id = ? AND runtime = ? ORDER BY created_at, public_run_id`).all(sessionId, runtime)
      const steers = this._statement('SELECT count(*) AS n, max(id) AS last FROM wizard_accepted_steers WHERE session_id = ? AND at > ?')
        .get(sessionId, nowSeconds() - 6 * 3600)
      // Pruned owner turns kept for the history (admittedForSession reads them too): pruning anywhere can evict this
      // thread's oldest ones once the ledger is full (Codex P2).
      const ledger = this.keepOwnerTurns ? this._statement(`SELECT count(*) AS n, min(created_at) AS first, max(created_at) AS last
        FROM wizard_owner_turn_ledger WHERE runtime = ? AND session_id = ?`).get(runtime, sessionId) : null
      return [JSON.stringify([rows.map((row) => Object.values(row)), steers?.n ?? 0, steers?.last ?? 0, ledger ? Object.values(ledger) : null])]
    })[0] + this._otherChatMark(sessionId)
  }

  /** Full records for the given public run ids, in the order asked (missing ids are left out). */
  recordsByIds(ids) {
    const wanted = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && id))]
    const found = new Map()
    for (let start = 0; start < wanted.length; start += 200) {
      const chunk = wanted.slice(start, start + 200)
      for (const row of this.database.prepare(`SELECT * FROM wizard_run_queue WHERE public_run_id IN (${chunk.map(() => '?').join(',')})`).all(...chunk)) found.set(row.public_run_id, this._record(row))
    }
    return wanted.map((id) => found.get(id)).filter(Boolean)
  }

  _existing(runtime, idempotencyKey) {
    return this._record(this.database.prepare('SELECT * FROM wizard_run_queue WHERE runtime = ? AND idempotency_key = ?').get(runtime, idempotencyKey))
  }

  replay(runtime, sessionId, idempotencyKey, requestHash) {
    if (typeof idempotencyKey !== 'string' || !SAFE_KEY.test(idempotencyKey)) throw requestError('idempotency key required', 400)
    const existing = this._existing(runtime, idempotencyKey)
    if (!existing) return null
    if (existing.sessionId !== sessionId || existing.requestHash !== requestHash) throw requestError('idempotency key conflict', 409)
    return existing
  }

  /** Durable exact admission lookup: replay does not depend on which run is currently latest. */
  byIdempotencyKey(runtime, key) { return this._existing(runtime, key) }

  byBackgroundRecovery(id, sessionId) {
    const row = this.database.prepare(`SELECT * FROM wizard_run_queue
      WHERE runtime='direct' AND session_id=? AND json_extract(body,'$._wizard_background_recovery.id')=?
      ORDER BY created_at LIMIT 1`).get(sessionId, id)
    return row ? this._record(row) : null
  }

  admittedVoiceRun(runtime, sessionId, audioPaths) {
    const paths = new Set((Array.isArray(audioPaths) ? audioPaths : []).filter((path) => typeof path === 'string' && path))
    if (!paths.size || typeof sessionId !== 'string' || !sessionId) return null
    const rows = this.database.prepare(`SELECT * FROM wizard_run_queue
      WHERE runtime = ? AND session_id = ? AND status NOT IN ('failed', 'cancelled', 'interrupted')
      ORDER BY created_at DESC, public_run_id DESC`).all(runtime, sessionId)
    for (const row of rows) {
      const record = this._record(row)
      if (Array.isArray(record.trustedPaths) && record.trustedPaths.some((path) => paths.has(path))) return record
    }
    return null
  }

  _rows(where = '1=1', ...params) {
    // Folded messages (issue 804) are never work of their own: they follow the turn that carries them (_update).
    return this._statement(`SELECT ${this._lightColumns()} FROM wizard_run_queue WHERE (${where}) AND merged_into = '' ORDER BY CASE WHEN retry_order_at>0 THEN retry_order_at ELSE created_at END, CASE WHEN retry_source_id<>'' THEN retry_source_id ELSE public_run_id END, public_run_id`).all(...params).map((row) => this._lazyRecord(row))
  }

  _update(publicRunId, changes) {
    const allowed = {
      status: 'status', upstreamRunId: 'upstream_run_id', workerRunId: 'worker_run_id',
      payload: 'payload_json', waitingReason: 'waiting_reason', retryAfter: 'retry_after',
      retrySourceId: 'retry_source_id', retryOrderAt: 'retry_order_at',
      providerWaitDeadline: 'provider_wait_deadline', providerRecoveryAttempted: 'provider_recovery_attempted',
      body: 'body', trustedPaths: 'trusted_paths_json', terminalAt: 'terminal_at', updatedAt: 'updated_at',
      foldBody: 'fold_body', mergedInto: 'merged_into',
    }
    const entries = Object.entries(changes).filter(([key]) => allowed[key])
    if (!entries.length) return this.get(publicRunId)
    if (!entries.some(([key]) => key === 'updatedAt')) entries.push(['updatedAt', nowSeconds()])
    const values = entries.map(([key, value]) => {
      if (key === 'payload' || key === 'trustedPaths') return JSON.stringify(value)
      return value
    })
    this.database.prepare(`UPDATE wizard_run_queue SET ${entries.map(([key]) => `${allowed[key]} = ?`).join(', ')} WHERE public_run_id = ?`).run(...values, publicRunId)
    if (entries.some(([key]) => key === 'body')) this.projectionInputs.delete(publicRunId)
    if (entries.some(([key]) => FOLLOWED_FIELDS.has(key))) this._syncFolded(publicRunId)
    return this.get(publicRunId)
  }

  // Why a queued turn still waits. Issue 761, round 5: every queue tick (1.5 s) wrote each waiting turn's reason back,
  // also when it had not changed, so its updated_at and the queue's change mark moved on every tick while any turn
  // waited. Everything kept against that mark (the open chat's history, Sent, the Chats list's queue stamps and
  // revision) was then rebuilt on every read, all day on a busy Wizard. Write only a reason that changed.
  _wait(record, reason) {
    if (record.waitingReason !== reason) this._update(record.publicRunId, { waitingReason: reason })
  }

  // Issue 804: every message folded into a turn shows that turn's state (Working, the reply, a failure), so each
  // owner send's own run id reads and streams the one reply.
  _syncFolded(publicRunId) {
    this._statement(`UPDATE wizard_run_queue SET (status, upstream_run_id, worker_run_id, payload_json, waiting_reason, retry_after,
        terminal_at, updated_at) = (SELECT status, upstream_run_id, worker_run_id, payload_json, waiting_reason, retry_after, terminal_at,
        updated_at FROM wizard_run_queue WHERE public_run_id = ?)
      WHERE merged_into = ? AND merged_into <> ''`).run(publicRunId, publicRunId)
  }

  // A resend or Retry of a turn that carries folded messages carries them too: same request, and they follow it.
  _passFold(from, toId) {
    if (!from?.foldBody) return
    this.database.prepare('UPDATE wizard_run_queue SET fold_body = ? WHERE public_run_id = ?').run(from.foldBody, toId)
    this._statement("UPDATE wizard_run_queue SET merged_into = ? WHERE merged_into = ? AND merged_into <> ''").run(toId, from.publicRunId)
    this._syncFolded(toId)
  }

  /** Issue 804: fold the owner messages waiting behind `record` in its thread into the one turn `record` starts.
   *  Called right before `record` launches (its thread just became free). Only plain owner sends on the same route
   *  fold, in the order they were sent; the first one that can't fold ends the run of folded messages. One waiting
   *  message changes nothing. Returns the record to launch. */
  _foldWaitingTurns(record) {
    const own = foldShape(record)
    if (!own) return record
    const later = this.database.prepare(`SELECT public_run_id FROM wizard_run_queue
      WHERE session_id = ? AND runtime = ? AND status = 'queued' AND merged_into = '' AND public_run_id <> ?
        AND (created_at > ? OR (created_at = ? AND public_run_id > ?))
      ORDER BY created_at, public_run_id LIMIT 50`).all(record.sessionId, record.runtime, record.publicRunId, record.createdAt, record.createdAt, record.publicRunId)
    if (!later.length) return record
    const members = []
    let merged = null
    for (const { public_run_id: id } of later) {
      const next = this.get(id)
      const shape = next && next.agent_id === record.agent_id ? foldShape(next) : null
      if (!shape || shape.route !== own.route) break
      const candidate = foldedBody(own, [...members.map(member => member.shape), shape])
      if (!candidate) break
      members.push({ record: next, shape })
      merged = candidate
    }
    if (!members.length) return record
    const trustedPaths = [...new Set([record, ...members.map(member => member.record)].flatMap(item => item.trustedPaths ?? []))]
    this.database.exec('BEGIN IMMEDIATE')
    try {
      this.database.prepare('UPDATE wizard_run_queue SET fold_body = ?, trusted_paths_json = ?, updated_at = ? WHERE public_run_id = ?')
        .run(merged, JSON.stringify(trustedPaths), nowSeconds(), record.publicRunId)
      // dispatch_attempted: a folded message can no longer be withdrawn or have guidance added on its own (409), so
      // the shell sends a later word as a new message instead.
      const fold = this.database.prepare("UPDATE wizard_run_queue SET merged_into = ?, dispatch_attempted = 1, waiting_reason = '' WHERE public_run_id = ? AND status = 'queued' AND merged_into = ''")
      for (const member of members) fold.run(record.publicRunId, member.record.publicRunId)
      this._syncFolded(record.publicRunId)
      this.database.exec('COMMIT')
    } catch (error) {
      try { this.database.exec('ROLLBACK') } catch { /* keep the original error */ }
      throw error
    }
    try { this.onFolded(record, members.map(member => member.record)) } catch { /* logging only */ }
    return this.get(record.publicRunId)
  }

  _position(publicRunId) {
    const queued = this.database.prepare(`SELECT public_run_id FROM wizard_run_queue
      WHERE status = 'queued' AND waiting_reason <> 'provider_access'
      ORDER BY CASE WHEN retry_order_at>0 THEN retry_order_at ELSE created_at END,
        CASE WHEN retry_source_id<>'' THEN retry_source_id ELSE public_run_id END, public_run_id`).all()
    const index = queued.findIndex((record) => record.public_run_id === publicRunId)
    return index < 0 ? 0 : index + 1
  }

  freezeDispatchBody(publicRunId, body) {
    // The transport calls this after preflight, immediately before run admission.
    this.database.prepare('UPDATE wizard_run_queue SET dispatch_attempted=1, dispatch_body=COALESCE(dispatch_body, ?) WHERE public_run_id=?').run(String(body), publicRunId)
    return this.get(publicRunId).dispatchBody
  }

  freezeWorkerDispatchBody(publicRunId, body) {
    // Operator work can start before the parent acknowledgement is admitted.
    this.database.prepare('UPDATE wizard_run_queue SET dispatch_attempted=1, worker_dispatch_body=COALESCE(worker_dispatch_body, ?) WHERE public_run_id=?').run(String(body), publicRunId)
    return this.get(publicRunId).workerDispatchBody
  }

  publicPayload(record) {
    const current = typeof record === 'string' ? this.get(record) : record
    if (!current) return null
    if (current.status === 'queued' || current.status === 'launching') {
      return {
        object: 'run',
        run_id: current.publicRunId,
        session_id: current.sessionId,
        agent_id: current.agent_id,
        status: 'queued',
        queue_position: this._position(current.publicRunId),
        queue_reason: current.waitingReason || 'capacity',
        created_at: current.createdAt,
        updated_at: current.updatedAt,
      }
    }
    const payload = current.payload && typeof current.payload === 'object' && !Array.isArray(current.payload) ? { ...current.payload } : {}
    payload.run_id = current.publicRunId
    payload.session_id = current.sessionId
    payload.agent_id = current.agent_id
    if (!payload.status) payload.status = current.status
    payload.updated_at ??= current.updatedAt
    const failure = failureProjection(current)
    if (payload.wizard_claude_paused && current.status === 'failed') {
      delete payload.wizard_reconnect; delete payload.wizard_provider_auth
      payload.safe_error = failure.safeError
      payload.error = { type: 'wizard_claude_paused', message: failure.safeError }
      payload.output = ''; if ('final_response' in payload) payload.final_response = ''
    }
    if (current.providerRecoveryAttempted && current.status === 'failed'
        && annotateProviderSignOut({ ...payload, status: 'failed' }, parseJson(current.body, null)).wizard_reconnect) {
      delete payload.wizard_reconnect; delete payload.wizard_provider_auth
      payload.safe_error = failure.safeError
      payload.error = { type: 'provider_recovery_failed', message: failure.safeError }
      payload.output = ''; if ('final_response' in payload) payload.final_response = ''
    }
    return payload
  }

  projections() {
    const records = this.database.prepare(`
      SELECT current.*
      FROM wizard_run_queue current
      WHERE current.status IN ('queued','launching','running','waiting_for_approval','stopping','unknown')
        AND (current.status = 'unknown' OR NOT EXISTS (
          SELECT 1 FROM wizard_run_queue newer
          WHERE newer.session_id = current.session_id
            AND (newer.created_at > current.created_at
              OR (newer.created_at = current.created_at AND newer.public_run_id > current.public_run_id))
        ))
      ORDER BY current.created_at, current.public_run_id
    `).all().map((row) => this._record(row))
    return records.map((record) => ({
      sessionId: record.sessionId,
      status: record.status === 'queued' || record.status === 'launching' ? 'queued' : record.status,
      queuePosition: record.status === 'queued' ? this._position(record.publicRunId) : 0,
      queueReason: this._queueReason(record),
      preview: queuedInputPreview(record.body),
      ...this._failureProjection(record),
      publicRunId: record.publicRunId,
      idempotencyKey: record.idempotencyKey,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    }))
  }

  // Issue 761: the queue file changed since the last call? Every write on this connection moves total_changes() and
  // every commit by another connection moves PRAGMA data_version, so an unchanged pair means unchanged rows. Both are
  // O(1); the reads below walk every row (a 20,000-row queue: ~300 ms per Chats list build, every 30 s per open window).
  // The same mark for callers outside the queue (the open-chat history memo, issue 761 round 4).
  changeMark() { return this._changeMark() }

  _changeMark() {
    return `${this.database.prepare('SELECT total_changes() AS n').get().n}:${this.database.prepare('PRAGMA data_version').get().data_version}`
  }

  // Per-thread reads (issue 761): an open thread is read every few seconds and Sent asks the same threads again on
  // every refresh. Answers are kept until the queue changes, per kind for the threads asked last: 2,048 for the light
  // turn rows (a Sent page alone asks a hundred threads, so 64 thrashed and every refresh read them all again) and
  // 128 for full records. Callers get their own array; the records in it are shared and read-only.
  _threadMemo(name, runtime, sessionId, read) {
    const mark = this._changeMark()
    this.threadMemos ??= new Map()
    if (!this.threadMemos.has(name)) this.threadMemos.set(name, new Map())
    const memos = this.threadMemos.get(name)
    const key = `${runtime}\n${sessionId}`
    const held = memos.get(key)
    if (held?.mark === mark) {
      memos.delete(key); memos.set(key, held)
      return held.value.slice()
    }
    const value = read()
    this._threadMemoPut(name, runtime, sessionId, mark, value)
    return value.slice()
  }

  _threadMemoPut(name, runtime, sessionId, mark, value) {
    this.threadMemos ??= new Map()
    if (!this.threadMemos.has(name)) this.threadMemos.set(name, new Map())
    const memos = this.threadMemos.get(name), key = `${runtime}\n${sessionId}`
    memos.delete(key)
    memos.set(key, { mark, value })
    const cap = name === 'turns' ? 2048 : 128
    while (memos.size > cap) memos.delete(memos.keys().next().value)
  }

  _memo(name, read) {
    const mark = this._changeMark()
    this.memos ??= new Map()
    const held = this.memos.get(name)
    if (held?.mark === mark) return held.value
    const value = read()
    this.memos.set(name, { mark, value })
    return value
  }

  /** Cheap revision of the queue's unfinished rows (covering index only): changes on every admission or status move. */
  listRevision() { return this._memo('listRevision', () => this._listRevision()) + this._otherChatMark() }

  // Issue 1514: which waiting runs Hermes holds behind another chat (kept in memory), so a list or thread cached on the
  // queue's revision shows and clears "waiting for another chat" without a database write.
  _otherChatMark(sessionId = null) {
    const ids = [...this.behindOtherChat].filter(([, sid]) => sessionId === null || sid === sessionId).map(([id]) => id).sort()
    return ids.length ? `|other_chat=${ids.join(',')}` : ''
  }

  _listRevision() {
    const rows = this.database.prepare(`
      SELECT status, public_run_id FROM wizard_run_queue INDEXED BY wizard_run_queue_fifo
       WHERE status NOT IN ('completed','failed','cancelled','interrupted')
    `).all()
    const newest = this.database.prepare('SELECT MAX(rowid) AS id, COUNT(*) AS n FROM wizard_run_queue').get()
    return `${newest?.id ?? 0}:${newest?.n ?? 0}:${rows.map((row) => `${row.public_run_id}=${row.status}`).sort().join(',')}`
  }

  // Per-thread fingerprint of every queue row, for the Chats list cache: a thread whose rows were added, changed or
  // pruned by retention must be re-projected. Issue 761, round 8: one aggregate per thread over the row revisions
  // (wizard_run_queue_rev: any insert, update or delete moves it), instead of a string per row built from every row
  // of the queue (~250 ms on a queue with a 30,000-run scheduled chat, after every queue write).
  sessionStamps() {
    const stamps = new Map(this._memo('sessionStamps', () => this._sessionStamps()))
    for (const sid of new Set(this.behindOtherChat.values())) stamps.set(sid, `${stamps.get(sid) ?? ''}${this._otherChatMark(sid)}`)
    return stamps
  }

  _sessionStamps() {
    const rows = this._statement(`SELECT session_id, count(*) AS n, max(rev) AS top FROM wizard_run_queue_rev INDEXED BY wizard_run_queue_rev_session
      GROUP BY session_id`).all()
    return new Map(rows.map((row) => [String(row.session_id), `${row.n}:${row.top}`]))
  }

  // Sessions whose newest queued send is recent and never produced a finished answer here.
  // Lets the thread list keep a brand-new thread visible when its first send failed or waits.
  recentUnfinishedSessionIds(sinceSeconds, limit = 50) {
    return this.database.prepare(`
      SELECT session_id FROM wizard_run_queue
       WHERE created_at >= ?
       GROUP BY session_id
      HAVING SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) = 0
       ORDER BY MAX(created_at) DESC
       LIMIT ?
    `).all(Number(sinceSeconds), Number(limit)).map((row) => String(row.session_id))
  }

  // Same winner as latestProjections, including unknown's session fence and launching -> queued.
  // Background discovery needs only this status, not previews, payloads or queue positions.
  latestStatus(sessionId) {
    const row = this.database.prepare(`SELECT status FROM wizard_run_queue WHERE session_id = ?
      ORDER BY CASE WHEN status='unknown' THEN 0 ELSE 1 END, created_at DESC, public_run_id DESC LIMIT 1`).get(sessionId)
    return row?.status === 'launching' ? 'queued' : row?.status ?? null
  }

  _projectionInput(row) {
    const cached = this.projectionInputs.get(row.public_run_id)
    if (cached && cached.requestHash === row.request_hash) return cached
    const body = this.database.prepare('SELECT body FROM wizard_run_queue WHERE public_run_id = ?').get(row.public_run_id)?.body
    const value = parseJson(body, null)
    const provider = value?.provider
    const input = { requestHash: row.request_hash, preview: queuedInputPreview(value),
      body: JSON.stringify(typeof provider === 'string' ? { provider } : {}) }
    if (this.projectionInputs.size >= MAX_PROJECTION_INPUTS) this.projectionInputs.delete(this.projectionInputs.keys().next().value)
    this.projectionInputs.set(row.public_run_id, input)
    return input
  }

  latestProjections(sessionIds) {
    const ids = Array.isArray(sessionIds) ? [...new Set(sessionIds)] : null
    if (ids && !ids.length) return []
    // Another connection may edit a saved request. Our own edits invalidate the one entry in _update.
    const version = this.database.prepare('PRAGMA data_version').get().data_version
    if (version !== this.projectionDataVersion) this.projectionInputs.clear()
    this.projectionDataVersion = version
    // Rank narrow identities once. A correlated anti-join used to scan the
    // body-heavy queue for every row, blocking foreground reads on this loop.
    return this.database.prepare(`
      WITH ranked AS (
        SELECT public_run_id, ROW_NUMBER() OVER (
          PARTITION BY session_id ORDER BY CASE WHEN status='unknown' THEN 0 ELSE 1 END, created_at DESC, public_run_id DESC
        ) AS position
        FROM wizard_run_queue
        ${ids ? `WHERE session_id IN (${ids.map(() => '?').join(',')})` : ''}
      )
      SELECT current.public_run_id, current.session_id, current.status,
        current.waiting_reason, current.request_hash, current.provider_recovery_attempted, current.idempotency_key,
        json_object('status', json_extract(current.payload_json, '$.status'),
          'turn_exit_reason', json_extract(current.payload_json, '$.turn_exit_reason'),
          'failure_reason', json_extract(current.payload_json, '$.failure_reason'),
          'safe_error', json_extract(current.payload_json, '$.safe_error'),
          'wizard_reconnect', current.payload_json -> '$.wizard_reconnect',
          'wizard_claude_paused', json_extract(current.payload_json, '$.wizard_claude_paused'),
          'error', current.payload_json -> '$.error',
          'output', substr(json_extract(current.payload_json, '$.output'), 1, 4000),
          'final_response', substr(json_extract(current.payload_json, '$.final_response'), 1, 4000),
          'runtime', current.payload_json -> '$.runtime',
          'usage', json_object('runtime', current.payload_json -> '$.usage.runtime')) AS payload_json,
        current.created_at, current.updated_at
      FROM ranked JOIN wizard_run_queue current USING (public_run_id)
      WHERE ranked.position = 1
      ORDER BY current.created_at, current.public_run_id
    `).all(...(ids ?? [])).map((row) => {
      const input = this._projectionInput(row)
      return { ...this._record(row), body: input.body, preview: input.preview }
    }).map((record) => ({
      sessionId: record.sessionId,
      status: record.status === 'queued' || record.status === 'launching' ? 'queued' : record.status,
      queuePosition: record.status === 'queued' ? this._position(record.publicRunId) : 0,
      queueReason: this._queueReason(record),
      preview: record.preview,
      ...failureProjection(record),
      publicRunId: record.publicRunId,
      idempotencyKey: record.idempotencyKey,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    }))
  }

  // Durable insertion order rather than UUID order for same-millisecond admissions.
  latestForSession(sessionId) {
    const latest = this._statement('SELECT MAX(rowid) AS rowid FROM wizard_run_queue WHERE session_id=?').get(sessionId)
    const row = latest?.rowid == null ? null : this._statement(`SELECT ${this._lightColumns()} FROM wizard_run_queue WHERE rowid=?`).get(latest.rowid)
    return row ? this._lazyRecord(row) : null
  }

  // Issue 882: the reply the newest turn completed with, as the queue saved it (lost-reply.mjs decides if it is lost).
  savedReply(sessionId) {
    const record = this.latestForSession(sessionId)
    if (!record || record.status !== 'completed' || record.mergedInto || record.runtime !== 'direct') return null
    // Issue 1004: Hermes' no-reply notice is not a reply that went missing; it shows as a failed turn instead.
    if (noReplyRun(record.payload, record.status)) return null
    const output = savedReplyText(record.payload)
    if (!output) return null
    return { publicRunId: record.publicRunId, sessionId: record.sessionId, createdAt: record.createdAt,
      updatedAt: record.updatedAt, output, get body() { return record.body } }
  }

  /** Retry references are scoped to the original thread; the queue, not display history, owns bytes. */
  savedRetry(sessionId) {
    let record = this.latestForSession(sessionId)
    // The newest row may be a message folded into a turn (issue 804): Retry is that turn's.
    if (record?.mergedInto) record = this.get(record.mergedInto)
    // Issue 1004: a turn completed with only Hermes' no-reply notice is the owner's to Retry, read as failed.
    if (record && noReplyRun(record.payload, record.status) && !this._ownerStopped(record)) return { ...record, status: 'failed', storedStatus: record.status }
    return record && (['failed', 'interrupted'].includes(record.status) || record.waitingReason === 'provider_access') && !this._ownerStopped(record) ? record : null
  }

  _retrySavedRow(publicRunId, sessionId, route = {}, automatic = false) {
    let source = this.get(publicRunId)
    // Retry on a folded message (issue 804) retries the turn that carries it, with every folded message.
    if (source?.mergedInto) { source = this.get(source.mergedInto); publicRunId = source?.publicRunId ?? publicRunId }
    if (!source || source.sessionId !== sessionId || source.runtime !== 'direct') throw requestError('saved retry not found', 404)
    const key = `wizard-saved-retry-${publicRunId}`
    const existing = this.byIdempotencyKey(source.runtime, key)
    if (existing) {
      // Recovery or another device may have admitted this source first. Never
      // acknowledge a manual retry on a different route as the owner's choice;
      // the existing execution cannot be switched and must not be duplicated.
      const selected = parseJson(existing.body, {})
      if (!automatic && ((route.model && selected.model !== route.model) || (route.provider && selected.provider !== route.provider))) {
        throw requestError('This saved request already restarted on another model. Check the latest reply before retrying.', 412)
      }
      // Crash recovery: insertion always precedes releasing the waiting source.
      if (source.waitingReason === 'provider_access') this._releaseProviderSource(source)
      return { record: existing, replayed: true }
    }
    if ((!automatic && this.savedRetry(sessionId)?.publicRunId !== publicRunId)
        || (automatic && source.waitingReason !== 'provider_access' && !(source.status === 'failed' && (failureProjection(source).reconnect || unansweredSignInFailure(source, failureProjection(source))) && !source.providerRecoveryAttempted && this.savedRetry(sessionId)?.publicRunId === publicRunId)) || this._ownerStopped(source)) throw requestError('saved request is no longer current', 409)
    const value = parseJson(source.body, {})
    if (!value.input || (typeof value.input === 'string' && !value.input.trim()) || (Array.isArray(value.input) && !value.input.length)) throw requestError('saved request is empty', 409)
    if (route.model) Object.assign(value, { model: route.model, ...(route.provider ? { provider: route.provider } : {}), require_model_lock: true })
    if (automatic) {
      const runtime = source.payload?.runtime || source.payload?.usage?.runtime || {}
      value.model ||= runtime.model || runtime.requested?.model
      value.provider ||= runtime.provider || runtime.requested?.provider
      // Never permit provider fallback on a recovered owner request. A send that named no route (a reminder, whose
      // failure names none either) goes out again exactly as it was saved.
      if (value.model || value.provider) value.require_model_lock = true
    }
    const body = JSON.stringify(value)
    // One synchronous transaction: a process crash cannot insert a child without its inherited bounds.
    this.database.exec('BEGIN IMMEDIATE')
    let admitted
    try {
      admitted = this._admitRow({ runtime: source.runtime, sessionId, idempotencyKey: key,
        requestHash: queueRequestHash(source.runtime, body), body, trustedPaths: source.trustedPaths,
        continuation: source.continuation, recoveryAuthorized: source.recoveryAuthorized, agent_id: source.agent_id }, true)
      this._update(admitted.record.publicRunId, { retrySourceId: source.retrySourceId || source.publicRunId,
        retryOrderAt: source.retryOrderAt || source.createdAt, providerWaitDeadline: source.providerWaitDeadline,
        providerRecoveryAttempted: automatic || source.providerRecoveryAttempted ? 1 : 0 })
      if (source.foldBody) {
        const fold = parseJson(source.foldBody, {})
        if (route.model) Object.assign(fold, { model: route.model, ...(route.provider ? { provider: route.provider } : {}), require_model_lock: true })
        if (automatic) Object.assign(fold, { model: value.model, provider: value.provider, require_model_lock: true })
        this._passFold({ ...source, foldBody: JSON.stringify(fold) }, admitted.record.publicRunId)
      }
      if (source.waitingReason === 'provider_access') this._releaseProviderSource(source)
      this.database.exec('COMMIT')
    } catch (error) { this.database.exec('ROLLBACK'); throw error }
    return { ...admitted, record: this.get(admitted.record.publicRunId) }
  }

  async retrySaved(publicRunId, sessionId, route = {}) {
    const result = this._retrySavedRow(publicRunId, sessionId, route)
    if (!result.replayed) await this.tick()
    return { ...result, record: this.get(result.record.publicRunId) }
  }

  _releaseProviderSource(source) {
    this._update(source.publicRunId, { status: 'cancelled', waitingReason: '', retryAfter: 0,
      payload: { status: 'cancelled', superseded_by_retry: true }, terminalAt: nowSeconds() })
  }

  dismissProviderAccess(sessionId) {
    // Dismiss is session-scoped, including helper deliveries and queued rows
    // whose public run id is not the displayed external failure reference.
    for (const row of this.database.prepare("SELECT * FROM wizard_run_queue WHERE session_id=? AND status='queued' AND (waiting_reason='provider_access' OR (provider_recovery_attempted=1 AND retry_source_id<>''))").all(sessionId)) {
      this._releaseProviderSource(this._record(row))
    }
  }

  _waitForProvider(record) {
    if (!this.providerAccessRecovery || record.runtime !== 'direct' || record.status !== 'failed'
        || record.payload?.error?.type !== 'provider_preflight_failed' || record.providerRecoveryAttempted
        || this._ownerStopped(record) || this.providerFailureDismissed(record)) return record
    const value = parseJson(record.body, {})
    if (!value.input || (typeof value.input === 'string' && !value.input.trim()) || (Array.isArray(value.input) && !value.input.length)) return record
    if (!record.continuation && this.latestForSession(record.sessionId)?.publicRunId !== record.publicRunId) return record
    const deadline = record.providerWaitDeadline || record.createdAt + this.providerAccessWindowSeconds
    if (deadline <= nowSeconds()) return record
    // Negative failures extends the existing backoff row with an access fence, not a time-based blind resend.
    this.database.prepare('INSERT OR REPLACE INTO wizard_provider_backoff VALUES(?,?,?)').run(providerScope(record), deadline, -1)
    return this._update(record.publicRunId, { status: 'queued', waitingReason: 'provider_access',
      providerWaitDeadline: deadline, retryAfter: deadline, terminalAt: null })
  }

  _noteProviderSuccess(record) {
    if (!this.providerAccessRecovery || record.runtime !== 'direct' || record.status !== 'completed') return
    // Configured means this queue's own runtime, never another agent or provider.
    const provider = parseJson(record.body, {})?.provider || 'configured'
    for (const row of this.database.prepare('SELECT scope FROM wizard_provider_backoff WHERE failures=-1').all()) {
      const [runtime, savedProvider] = parseJson(row.scope, [])
      if (runtime === record.runtime && savedProvider === provider) this.database.prepare('DELETE FROM wizard_provider_backoff WHERE scope=?').run(row.scope)
    }
  }

  async _resumeDiagnosedSignIns() {
    if (!this.providerSignInReady && !this.claudePoolCheck) return
    // Exclude expired failures through the existing covering FIFO index before
    // SELECT * hydrates saved requests. Filtering them inside the loop rereads
    // every historical failure's attachment-bearing body on each queue tick.
    for (const source of this._rows(`public_run_id IN (
      SELECT public_run_id FROM wizard_run_queue INDEXED BY wizard_run_queue_fifo
      WHERE status='failed' AND created_at>?
    ) AND +runtime='direct' AND +provider_recovery_attempted=0`, nowSeconds() - this.providerAccessWindowSeconds)) {
      // The unary + keeps the planner on the id list above. Left bare, runtime='direct' picks the
      // (runtime, idempotency_key) index and walks every direct row (3.3k, ~110 MB of bodies) per tick.
      if (source.createdAt + this.providerAccessWindowSeconds <= nowSeconds()) continue
      const failure = this._failureProjection(source)
      const diagnosis = failure.reconnect
      const recheck = this._claudeRecheckable(source, failure)
      if (!recheck && (!diagnosis || this._ownerStopped(source) || this.savedRetry(source.sessionId)?.publicRunId !== source.publicRunId)) continue
      if (recheck && this._settleClaudeSignIn(source)) continue
      if (!diagnosis || !this.providerSignInReady) continue
      let ready
      try { ready = await this.providerSignInReady(diagnosis.provider) === true } catch { continue }
      if (!ready) {
        this.database.prepare('INSERT OR IGNORE INTO wizard_provider_signin_seen(public_run_id) VALUES(?)').run(source.publicRunId)
        continue
      }
      // A healthy but divergent app credential is not evidence that this failed sign-in was restored.
      if (!this.database.prepare('SELECT 1 FROM wizard_provider_signin_seen WHERE public_run_id=?').get(source.publicRunId)) continue
      try { this._retrySavedRow(source.publicRunId, source.sessionId, {}, true) } catch (error) { if (![404, 409].includes(error.status)) throw error }
    }
  }

  _claudeRecheckable(source, failure) {
    return Boolean(this.claudePoolCheck) && source.runtime === 'direct' && unansweredSignInFailure(source, failure)
      && !this._ownerStopped(source) && !this.providerFailureDismissed(source)
      && this.savedRetry(source.sessionId)?.publicRunId === source.publicRunId
  }

  // True while the first read of the sign-ins for this failed turn is out, for at most CLAUDE_CHECK_HOLD_SECONDS.
  _claudeSignInPending(failed) {
    if (!this.claudePoolCheck || failed.runtime !== 'direct' || this._ownerStopped(failed) || !unansweredSignInFailure(failed, failureProjection(failed))) return false
    const id = failed.publicRunId, since = this.claudeHeld.get(id) ?? nowSeconds()
    if (this.claudePoolCheck(failed) !== undefined || nowSeconds() - since > CLAUDE_CHECK_HOLD_SECONDS) { this.claudeHeld.delete(id); return false }
    this.claudeHeld.set(id, since)
    return true
  }

  // claude-connection issue 45: one refused sign-in doesn't mean Claude is signed out. Ask the agent's own sign-ins:
  // one that works gets the saved message once; one that is only held back is named as that, and the message goes when
  // it is back. False leaves the failure to the ordinary sign-in diagnosis.
  _settleClaudeSignIn(source) {
    const pool = this.claudePoolCheck(source)
    if (pool === undefined) return true
    // One automatic send per message: after it, a pool that reads ready again says nothing about why it failed.
    if (pool?.state === 'ready' && source.providerRecoveryAttempted) return Boolean(source.payload?.wizard_claude_paused)
    if (pool?.state === 'ready') {
      try { this._retrySavedRow(source.publicRunId, source.sessionId, {}, true) } catch (error) { if (![400, 404, 409].includes(error.status)) throw error }
      return true
    }
    if (!pool) return Boolean(source.payload?.wizard_claude_paused) // no evidence now: keep what was last known
    const paused = pool.state === 'paused' ? pool.why : undefined
    if (source.payload?.wizard_claude_paused !== paused) {
      const { wizard_claude_paused: _was, ...payload } = source.payload || {}
      this._update(source.publicRunId, { payload: paused ? { ...payload, wizard_claude_paused: paused } : payload })
    }
    return Boolean(paused)
  }

  _resumeProviderAccess() {
    if (!this.providerAccessRecovery) return
    for (const source of this._rows("status='queued' AND waiting_reason='provider_access'")) {
      if (this._ownerStopped(source) || this.providerFailureDismissed(source)
          || (!source.continuation && this.latestForSession(source.sessionId)?.publicRunId !== source.publicRunId)) { this._releaseProviderSource(source); continue }
      if (source.providerWaitDeadline <= nowSeconds()) {
        this._update(source.publicRunId, {status:'failed', waitingReason:'', retryAfter:0,
          payload:{...source.payload,status:'failed',safe_error:'The AI sign-in did not come back in time. Your message is saved. Tap Retry when you are signed in.'},terminalAt:nowSeconds()})
        continue
      }
      if (this.database.prepare('SELECT 1 FROM wizard_provider_backoff WHERE scope=? AND failures=-1').get(providerScope(source))) continue
      try { this._retrySavedRow(source.publicRunId, source.sessionId, {}, true) }
      catch (error) {
        // A malformed legacy row must not stop the queue or block unrelated requests.
        if (!Number.isInteger(error.status)) throw error
        this._update(source.publicRunId, { status: 'failed', waitingReason: '', retryAfter: 0, terminalAt: nowSeconds(),
          payload: { ...source.payload, status: 'failed', safe_error: 'This saved message could not be resent. Open the chat to try again.' } })
      }
    }
  }

  // Receipt insertion order is not lease ownership: a newer sibling completion
  // may be queued behind the running turn. Fail closed on ambiguous owners.
  mutationOwnerForSession(sessionId) {
    const rows = this.database.prepare("SELECT * FROM wizard_run_queue WHERE session_id=? AND status IN ('running','launching') AND merged_into = '' LIMIT 2").all(sessionId)
    return rows.length === 1 ? this._record(rows[0]) : null
  }

  // Launches Hermes has not answered yet. launch_waiting_s is the oldest one's wait: a large value
  // means Hermes is slow to accept new messages (they are saved and will send), not that Wizard is down.
  launchState() {
    const now = nowSeconds()
    const rows = this._rows("status = 'launching' AND upstream_run_id = ''")
    let oldest = 0
    for (const record of rows) {
      const inFlight = this.launches.get(record.publicRunId)
      const started = inFlight ? inFlight.startedAt / 1000 : record.updatedAt
      oldest = Math.max(oldest, now - started)
    }
    const waiting = Math.max(0, Math.round(oldest))
    return { launching: rows.length, launch_waiting_s: waiting, hermes_slow_to_accept: rows.length > 0 && oldest >= this.slowLaunchSeconds }
  }

  _held() {
    try { return Boolean(this.launchHold()) } catch { return false }
  }

  // Turns a restart would cut (issue 480): every admitted run that launched and has not finished.
  activeTurns() {
    return this._rows("public_run_id IN (SELECT public_run_id FROM wizard_run_queue INDEXED BY wizard_run_queue_fifo WHERE status IN ('launching','running','waiting_for_approval','stopping'))")
      .map(record => ({ sessionId: record.sessionId, agentId: record.agent_id ?? this.agentId, status: record.status, since: Number(record.createdAt) * 1000 }))
  }

  // Sends saved while a restart holds launches; the next process launches them.
  heldSends() {
    return this._rows("public_run_id IN (SELECT public_run_id FROM wizard_run_queue INDEXED BY wizard_run_queue_fifo WHERE status = 'queued')")
      .filter(record => record.waitingReason === RESTART_PENDING).length
  }

  async summary({ waitMs = this.summaryWaitMs } = {}) {
    // Never wait on a whole tick: it may be waiting on Hermes. Answer from the saved queue instead.
    let timer
    const fresh = await Promise.race([
      this.tick(false).then(() => true, () => false), // a failed refresh is not fresh
      new Promise((done) => { timer = setTimeout(done, waitMs, false); timer.unref?.() }),
    ])
    clearTimeout(timer)
    let external = []
    let livenessAvailable = true
    try { external = await this.activeSessionIds() }
    catch { livenessAvailable = false }
    if (!Array.isArray(external)) livenessAvailable = false
    const activeSessions = new Set((Array.isArray(external) ? external : []).filter((value) => typeof value === 'string' && value))
    for (const record of this._rows("status IN ('launching','running','waiting_for_approval','stopping')")) activeSessions.add(record.sessionId)
    for (const record of this._rows("status = 'unknown'")) activeSessions.delete(record.sessionId)
    let dispatchHealthy = false
    try { dispatchHealthy = Boolean(await this.canDispatch()) }
    catch { dispatchHealthy = false }
    return {
      max_active: this.maxActive,
      active: [...activeSessions].filter((id) => !this.ghostSessions.has(id)).length,
      ghost_slots_released: this.ghostSessions.size,
      queued: this._rows("status = 'queued' AND waiting_reason <> 'provider_access'").length,
      dispatch_paused: !dispatchHealthy,
      liveness_available: livenessAvailable,
      lane: 'interactive',
      interactive_reserved: this.reservedInteractive,
      provider_waiting: this._rows("status = 'queued' AND waiting_reason = 'provider_busy'").length,
      queue_stale: !fresh,
      ...this.launchState(),
      ...this.notStartedState(),
    }
  }

  // `continuation` is service authority (helper tokens; background recovery; quiet watcher launch semantics).
  // Never pass a caller-supplied value here.
  /** A created_at for a new admission in this thread: now, or just after the thread's newest one when the clock has not
   *  moved past it (same millisecond, or a clock stepped back), so admission order never rests on the random id. */
  _admissionTime(runtime, sessionId) {
    const now = nowSeconds()
    const last = Number(this._statement('SELECT MAX(created_at) AS last FROM wizard_run_queue WHERE session_id = ? AND runtime = ?')
      .get(sessionId, runtime)?.last)
    return Number.isFinite(last) && last >= now ? last + ADMISSION_STEP_SECONDS : now
  }

  async admit(request) {
    const result = this._admitRow(request)
    if (!result.replayed) await this.tick(true)
    return result.replayed ? result : { record: this.get(result.record.publicRunId), replayed: false }
  }

  _admitRow({ runtime, sessionId, idempotencyKey, requestHash, body, trustedPaths = [], continuation = null, agent_id = this.agentId, recoveryAuthorized = false }, inTransaction = false) {
    // A queue has one immutable agent authority. Main still rejects routed agents;
    // an isolated routed queue can admit only its own configured identity.
    if (agent_id !== this.agentId) throw requestError('invalid queue agent', 400)
    if (!['direct', 'operator'].includes(runtime) || typeof sessionId !== 'string' || !sessionId || sessionId.length > 512) throw requestError('invalid queued run', 400)
    if (typeof idempotencyKey !== 'string' || !SAFE_KEY.test(idempotencyKey)) throw requestError('idempotency key required', 400)
    if (typeof requestHash !== 'string' || !/^[0-9a-f-]{16,128}$/.test(requestHash)) throw requestError('invalid request hash', 400)
    if (typeof body !== 'string' || !body || body.length > 16 * 1024 * 1024) throw requestError('invalid queued body', 400)
    const existing = this._existing(runtime, idempotencyKey)
    if (existing) {
      if (existing.sessionId !== sessionId || existing.requestHash !== requestHash) throw requestError('idempotency key conflict', 409)
      return { record: existing, replayed: true }
    }
    const publicRunId = `wizardq_${randomUUID().replaceAll('-', '')}`
    if (!inTransaction) this.database.exec('BEGIN IMMEDIATE')
    try {
      const raced = this._existing(runtime, idempotencyKey)
      if (raced) {
        if (!inTransaction) this.database.exec('ROLLBACK')
        if (raced.sessionId !== sessionId || raced.requestHash !== requestHash) throw requestError('idempotency key conflict', 409)
        return { record: raced, replayed: true }
      }
      const createdAt = this._admissionTime(runtime, sessionId)
      this.database.prepare(`
        INSERT INTO wizard_run_queue (
          public_run_id, runtime, session_id, idempotency_key, request_hash, body,
          trusted_paths_json, status, created_at, updated_at, continuation_json, agent_id, recovery_authorized
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)
      `).run(publicRunId, runtime, sessionId, idempotencyKey, requestHash, body, JSON.stringify(trustedPaths), createdAt, createdAt, JSON.stringify(qualifyContinuation(continuation, sessionId)), agent_id, recoveryAuthorized ? 1 : 0)
      if (!inTransaction) this.database.exec('COMMIT')
    } catch (error) {
      if (!inTransaction) try { this.database.exec('ROLLBACK') } catch { /* already rolled back */ }
      throw error
    }
    return { record: this.get(publicRunId), replayed: false }
  }

  /** A reply sent into a running turn is held by Hermes until the agent reads it, so no other client can see it.
   *  Remember the exact text so every client's thread shows it right away (until Hermes shows it itself). */
  noteAcceptedSteer(runId, text) {
    const id = String(runId ?? '')
    const body = String(text ?? '').trim().slice(0, 20_000)
    if (!id || id.length > 256 || !body) return false
    const record = this.get(id) ?? this._record(this.database.prepare('SELECT * FROM wizard_run_queue WHERE upstream_run_id = ? OR worker_run_id = ?').get(id, id))
    if (!record || record.runtime !== 'direct') return false
    const now = nowSeconds()
    this.database.prepare('INSERT INTO wizard_accepted_steers(session_id, public_run_id, text, at) VALUES(?, ?, ?, ?)').run(record.sessionId, record.publicRunId, body, now)
    this.database.prepare('DELETE FROM wizard_accepted_steers WHERE at < ?').run(now - 24 * 3600)
    return true
  }

  /** Accepted replies on this thread whose run has not finished: [{ publicRunId, text, at, status }]. */
  acceptedSteersForSession(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 512) return []
    this.database.prepare('DELETE FROM wizard_accepted_steers WHERE at < ?').run(nowSeconds() - 24 * 3600)
    const rows = this.database.prepare('SELECT public_run_id, text, at FROM wizard_accepted_steers WHERE session_id = ? AND at > ? ORDER BY at, id').all(sessionId, nowSeconds() - 6 * 3600)
    const out = []
    for (const row of rows) {
      const record = this.get(row.public_run_id)
      if (record && !TERMINAL.has(record.status)) out.push({ publicRunId: row.public_run_id, text: row.text, at: row.at, status: record.status })
    }
    return out
  }

  /** The owner pressed Stop: a later `cancelled` for this run is deliberate, never resumed. */
  markOwnerStop(runId) {
    const id = String(runId ?? '')
    if (!id || id.length > 256) return
    const record = this.get(id) ?? this._record(this.database.prepare('SELECT * FROM wizard_run_queue WHERE upstream_run_id = ? OR worker_run_id = ?').get(id, id))
    const insert = this.database.prepare('INSERT OR IGNORE INTO wizard_owner_stops(run_id, at) VALUES(?, ?)')
    for (const value of new Set([id, record?.publicRunId, record?.upstreamRunId].filter(Boolean))) insert.run(value, nowSeconds())
    this.database.prepare('DELETE FROM wizard_owner_stops WHERE at < ?').run(nowSeconds() - 7 * 24 * 3600)
  }

  _clearOwnerStop(record) {
    const ids = [...new Set([record.publicRunId, record.upstreamRunId].filter(Boolean))]
    for (const id of ids) this.database.prepare('DELETE FROM wizard_owner_stops WHERE run_id = ?').run(id)
  }

  _ownerStopped(record) {
    return Boolean(this.database.prepare('SELECT 1 FROM wizard_owner_stops WHERE run_id IN (?, ?) LIMIT 1')
      .get(record.publicRunId, record.upstreamRunId || record.publicRunId))
  }

  interruptRecovery(publicRunId) {
    return this.database.prepare('SELECT * FROM wizard_interrupt_recovery WHERE public_run_id = ?').get(publicRunId) ?? null
  }

  _recoveryBody(record) {
    const original = parseJson(record.body, {})
    const value = { ...original }
    delete value._wizard_background_recovery
    // An interrupted run was already dispatched, so its request is already the owner's last message in
    // this thread. Quoting it in full (voice note, file block and all) put the same message in the thread
    // twice: the owner saw his voice note repeated and the model read it as a second, new request.
    // Name it by a short excerpt only, and say plainly that it is not a new message.
    const text = queuedInputText(original).split('[WIZARD_FILES_V1]')[0].replace(/\s+/g, ' ').trim()
    const excerpt = text.length > RECOVERY_EXCERPT_CHARS ? `${text.slice(0, RECOVERY_EXCERPT_CHARS).trimEnd()}…` : text
    value.input = '[Wizard follow-through] Wizard restarted while your previous turn in this thread was running, so it was '
      + 'cut off before you replied. Resume that request from where it stopped and give your final answer in this thread. '
      + 'Check what already happened before repeating any step with side effects. '
      + 'The request is the owner\'s last message above, unchanged: this note is not a new or repeated message from the owner.'
      + (excerpt ? `\n\nIt began: "${excerpt}"` : '')
    return JSON.stringify(value)
  }

  async _recoverInterrupted() {
    const pending = this.database.prepare("SELECT public_run_id FROM wizard_interrupt_recovery WHERE state = 'pending' ORDER BY at").all()
    for (const { public_run_id: id } of pending) {
      const record = this.get(id)
      const finish = (state, reason, recoveryRunId = '') => {
        this.database.prepare('UPDATE wizard_interrupt_recovery SET state = ?, reason = ?, recovery_run_id = ?, at = ? WHERE public_run_id = ?')
          .run(state, reason, recoveryRunId, nowSeconds(), id)
        try { this.onInterruptRecovery(record, { state, reason, recoveryRunId }) } catch { /* logging only */ }
      }
      if (!record || record.status !== 'interrupted') { finish('skipped', 'not_interrupted'); continue }
      if (record.idempotencyKey.startsWith(INTERRUPT_RECOVERY_PREFIX)) { finish('skipped', 'recovery_already_interrupted'); continue }
      if (nowSeconds() - record.createdAt > this.interruptRecoveryMaxAgeSeconds) { finish('skipped', 'too_old'); continue }
      const key = INTERRUPT_RECOVERY_PREFIX + record.publicRunId
      // Messages folded into this turn (issue 804) are part of it, not newer requests.
      const newer = this.database.prepare(`SELECT 1 FROM wizard_run_queue WHERE runtime = ? AND session_id = ?
        AND created_at > ? AND idempotency_key <> ? AND merged_into = '' LIMIT 1`).get(record.runtime, record.sessionId, record.createdAt, key)
      if (newer) { finish('skipped', 'newer_request'); continue }
      if (this.interruptOutcome) {
        let outcome = null
        try { outcome = await this.interruptOutcome(record) } catch { outcome = null }
        if (outcome === 'completed') {
          this._update(id, { status: 'completed', payload: { ...record.payload, status: 'completed', last_event: 'run.reconciled', reconciled_reason: 'answered_before_interrupt' } })
          finish('skipped', 'answered_before_interrupt')
          continue
        }
      }
      try {
        const body = this._recoveryBody(record)
        const { record: admitted } = this._admitRow({ runtime: record.runtime, sessionId: record.sessionId, idempotencyKey: key,
          requestHash: queueRequestHash(record.runtime, body), body, trustedPaths: record.trustedPaths ?? [] })
        finish('admitted', '', admitted.publicRunId)
      } catch (error) {
        finish('failed', String(error?.message ?? error).slice(0, 200))
      }
    }
  }

  _notePendingSteer(record, status, payload) {
    if (!TERMINAL.has(status) || !pendingSteerText(payload)) return
    this.database.prepare("INSERT OR IGNORE INTO wizard_pending_steer_replay(public_run_id, state, at) VALUES(?, 'pending', ?)")
      .run(record.publicRunId, nowSeconds())
  }

  pendingSteerReplay(publicRunId) {
    return this.database.prepare('SELECT * FROM wizard_pending_steer_replay WHERE public_run_id = ?').get(publicRunId) ?? null
  }

  _pendingSteerBody(record, text) {
    // Same thread, same model lock and client view context as the run the owner steered; only the
    // input changes. The text is the owner's message exactly as Hermes held it (files already resolved).
    const value = { ...parseJson(record.body, {}) }
    delete value._wizard_background_recovery
    delete value.wizard_file_ids
    value.input = text
    return JSON.stringify(value)
  }

  async _replayPendingSteers() {
    const pending = this.database.prepare("SELECT public_run_id FROM wizard_pending_steer_replay WHERE state = 'pending' ORDER BY at").all()
    for (const { public_run_id: id } of pending) {
      const record = this.get(id)
      const finish = (state, reason, replayRunId = '') => {
        this.database.prepare('UPDATE wizard_pending_steer_replay SET state = ?, reason = ?, replay_run_id = ?, at = ? WHERE public_run_id = ?')
          .run(state, reason, replayRunId, nowSeconds(), id)
        try { this.onPendingSteerReplay(record, { state, reason, replayRunId }) } catch { /* logging only */ }
      }
      const text = record ? pendingSteerText(record.payload) : ''
      if (!record || !TERMINAL.has(record.status)) { finish('skipped', 'not_terminal'); continue }
      if (!text) { finish('skipped', 'no_pending_steer'); continue }
      if (record.runtime !== 'direct') { finish('skipped', 'not_direct'); continue }
      if (this._ownerStopped(record)) { finish('skipped', 'owner_stopped'); continue }
      if (nowSeconds() - (record.terminalAt ?? record.updatedAt) > this.interruptRecoveryMaxAgeSeconds) { finish('skipped', 'too_old'); continue }
      const key = PENDING_STEER_REPLAY_PREFIX + record.publicRunId
      // The owner (or his phone's outbox) already resent it as a normal message in this thread.
      const probe = steerProbe(text)
      const resent = this.database.prepare(`SELECT body FROM wizard_run_queue WHERE runtime = ? AND session_id = ?
        AND created_at > ? AND idempotency_key <> ?`).all(record.runtime, record.sessionId, record.createdAt, key)
        .some(row => steerProbe(queuedInputText(parseJson(row.body, {}))) === probe)
      if (resent) { finish('skipped', 'already_resent'); continue }
      if (this.steerDelivered) {
        let delivered
        try { delivered = await this.steerDelivered(record, text) } catch { continue } // history unreadable: retry next tick
        if (delivered === true) { finish('skipped', 'already_in_thread'); continue }
      }
      try {
        const body = this._pendingSteerBody(record, text)
        const { record: admitted } = this._admitRow({ runtime: record.runtime, sessionId: record.sessionId, idempotencyKey: key,
          requestHash: queueRequestHash(record.runtime, body), body, trustedPaths: [...new Set([...(record.trustedPaths ?? []), ...hiddenFilePaths(text)])] })
        finish('admitted', '', admitted.publicRunId)
      } catch (error) {
        finish('failed', String(error?.message ?? error).slice(0, 200))
      }
    }
  }

  async cancel(publicRunId) {
    const record = this.get(publicRunId)
    if (!record) throw requestError('queued run not found', 404)
    if (TERMINAL.has(record.status)) return record
    // Issue 1828: a send whose every attempt Hermes refused never reached the agent, so Stop withdraws it like a
    // never-sent one. Without a clear refusal on the last attempt the outcome is unknown and Stop waits for it.
    // An operator request starts its worker before Hermes' acknowledgement, so a refused acknowledgement can still
    // leave a worker running: that one keeps the delivery guard.
    const refused = record.status === 'queued' && !record.mergedInto && !record.upstreamRunId && record.runtime !== 'operator'
      && !record.workerDispatchBody && Boolean(record.payload?.[REFUSED_MARK])
    if (record.dispatchAttempted && !refused) throw requestError('Delivery outcome is not yet confirmed; refresh before stopping', 409)
    if (record.status !== 'queued') throw requestError('queued run already started', 409)
    if (refused) {
      const { [REFUSED_MARK]: _lastRefusal, ...kept } = record.payload
      return this._update(publicRunId, { status: 'cancelled', payload: kept, waitingReason: '', terminalAt: nowSeconds() })
    }
    return this._update(publicRunId, { status: 'cancelled', waitingReason: '', terminalAt: nowSeconds() })
  }

  async appendGuidance(publicRunId, guidance, trustedPaths = []) {
    const record = this.get(publicRunId)
    if (!record) throw requestError('queued run not found', 404)
    if (record.dispatchAttempted) throw Object.assign(requestError('Delivery may already have started; this reply cannot be changed', 409), { code: 'dispatch_already_attempted' })
    if (record.status !== 'queued') throw requestError('queued run already started', 409)
    let guidanceContent = guidance
    if (Array.isArray(guidance) && guidance.length === 1 && guidance[0]?.role === 'user') guidanceContent = guidance[0].content
    const guidanceParts = Array.isArray(guidanceContent) ? guidanceContent : []
    const text = typeof guidanceContent === 'string'
      ? guidanceContent.trim()
      : guidanceParts.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n').trim()
    const mediaParts = guidanceParts.filter((part) => part?.type === 'image_url' && typeof part.image_url?.url === 'string')
    if (!text || text.length > 64_000) throw requestError('invalid queued guidance', 400)
    const value = parseJson(record.body, null)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw requestError('invalid queued body', 500)
    const marker = `\n\nGuidance added while queued:\n${text}`
    if (typeof value.input === 'string') {
      value.input = mediaParts.length
        ? [{ role: 'user', content: [{ type: 'text', text: value.input + marker }, ...mediaParts] }]
        : value.input + marker
    }
    else if (Array.isArray(value.input) && value.input.length === 1 && value.input[0] && typeof value.input[0] === 'object') {
      const message = { ...value.input[0] }
      if (typeof message.content === 'string') {
        message.content = mediaParts.length
          ? [{ type: 'text', text: message.content + marker }, ...mediaParts]
          : message.content + marker
      }
      else if (Array.isArray(message.content)) {
        const index = message.content.findIndex((part) => part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
        if (index < 0) throw requestError('queued text is unavailable', 409)
        message.content = message.content.map((part, partIndex) => partIndex === index ? { ...part, text: part.text + marker } : part)
        if (mediaParts.length) message.content.push(...mediaParts)
      } else throw requestError('queued text is unavailable', 409)
      value.input = [message]
    } else throw requestError('queued text is unavailable', 409)
    const allMediaParts = Array.isArray(value.input)
      ? value.input.flatMap((message) => Array.isArray(message?.content)
        ? message.content.filter((part) => part?.type === 'image_url' && typeof part.image_url?.url === 'string')
        : [])
      : []
    const inlineBytes = allMediaParts.reduce((sum, part) => {
      const url = part.image_url.url
      const comma = url.indexOf(',')
      return sum + (url.startsWith('data:image/') && comma >= 0
        ? Buffer.from(url.slice(comma + 1).replace(/\s+/g, ''), 'base64').length
        : 0)
    }, 0)
    const mergedBody = JSON.stringify(value)
    if (allMediaParts.length > MAX_QUEUED_IMAGES || inlineBytes > MAX_QUEUED_IMAGE_BYTES
        || Buffer.byteLength(mergedBody) > MAX_QUEUED_BODY_BYTES) {
      throw requestError('queued guidance exceeds the attachment limit', 413)
    }
    const nextPaths = [...new Set([...(record.trustedPaths ?? []), ...trustedPaths.filter((path) => typeof path === 'string')])]
    return this._update(publicRunId, { body: mergedBody, trustedPaths: nextPaths })
  }

  async tick(force = false) {
    if (this.closed) return
    if (this.tickPromise) return this.tickPromise
    const started = performance.now()
    this.tickPromise = trackWork('run-queue tick', () => this._tick(force)).finally(() => { this.tickPromise = null; this.logSlowTick(started) })
    return this.tickPromise
  }

  // Active status reads stay narrow. Queued/terminal reads must retain the
  // admission/recovery tick: they can reconcile lost acknowledgements, release
  // capacity, cancel superseded helpers and dispatch the next waiting run.
  async refreshRun(publicRunId) {
    const record = this.get(publicRunId)
    if (!record || this.closed) return record
    // A folded message (issue 804) reads the turn that carries it; that turn's refresh copies its state here.
    if (record.mergedInto) { await this.refreshRun(record.mergedInto); return this.get(publicRunId) }
    if (!record.upstreamRunId || TERMINAL.has(record.status)) {
      // A run that is already terminal has nothing of its own left to reconcile; the 1.5 s poll tick
      // owns admission and capacity. Re-reading a finished run (a client polling many old runs) must not
      // force a whole-queue tick each time, so those reads share one forced tick per few seconds. A queue
      // with no poll timer (pollIntervalMs 0: parity fixtures) has only these forced ticks, so it keeps them.
      if (record.upstreamRunId && TERMINAL.has(record.status) && this.pollIntervalMs > 0) {
        const at = performance.now()
        if (this.terminalReadTickAt !== undefined && at - this.terminalReadTickAt < TERMINAL_READ_TICK_MS) return this.get(publicRunId)
        this.terminalReadTickAt = at
      }
      await this.tick(true)
      return this.get(publicRunId)
    }
    const refreshed = await this._refresh(record, true)
    // An in-flight tick already owns reconciliation. Never join it from this
    // independent running-status read (it may be blocked on another provider).
    if (TERMINAL.has(refreshed.status) && !this.tickPromise) await this.tick(true)
    return this.get(publicRunId)
  }

  async _refresh(record, force) {
    const id = record.publicRunId
    if (this.refreshing.has(id)) return this.refreshing.get(id)
    const work = this._refreshOne(record, force).finally(() => this.refreshing.delete(id))
    this.refreshing.set(id, work)
    return work
  }

  async _refreshOne(record, force) {
    if (!record.upstreamRunId || TERMINAL.has(record.status) || record.mergedInto) return record
    if (!force && nowSeconds() - (this.refreshedAt.get(record.publicRunId) ?? record.updatedAt) < 0.7) return record
    this.refreshedAt.set(record.publicRunId, nowSeconds())
    if (this.refreshedAt.size > 256) this.refreshedAt.delete(this.refreshedAt.keys().next().value)
    try {
      const result = await this.lookup(record)
      const payload = record.runtime === 'direct' ? normalizeProviderPreflightFailure(result?.payload) : result?.payload
      if (payload !== result?.payload) { result.payload = payload; result.capacityStatus = 'failed' }
      let capacityStatus = safeStatus(result?.capacityStatus ?? result?.payload?.status)
      let nextPayload = result?.payload ?? record.payload
      if (record.runtime === 'direct' && ['cancelled', 'interrupted'].includes(capacityStatus)
          && record.status !== 'stopping' && !this._ownerStopped(record)) {
        capacityStatus = 'interrupted'
        nextPayload = { ...(nextPayload ?? {}), status: 'interrupted', interrupted_reason: 'transport_lost', safe_error: INTERRUPTED_SAFE_ERROR }
        this.database.prepare("INSERT OR IGNORE INTO wizard_interrupt_recovery(public_run_id, state, at) VALUES(?, 'pending', ?)")
          .run(record.publicRunId, nowSeconds())
      }
      this._notePendingSteer(record, capacityStatus, nextPayload)
      const workerRunId = result?.workerRunId ?? record.workerRunId
      // claude-connection issue 45: while the agent's other sign-ins are read, the turn is not failed yet, so the
      // thread never asks for a sign-in the owner may not need.
      if (capacityStatus === 'failed' && this._claudeSignInPending({ ...record, status: 'failed', payload: nextPayload })) return record
      // An UPDATE rewrites the whole row, saved request body included (up to ~6 MB with
      // attachments): ~30-70 ms and MBs of journal per running reply every 1.5 s. Write only
      // when something changed, plus a 30 s heartbeat so updated_at stays fresh.
      if (capacityStatus === record.status && !TERMINAL.has(capacityStatus) && workerRunId === record.workerRunId
          && !record.waitingReason && record.terminalAt === null && nowSeconds() - record.updatedAt < 30
          && JSON.stringify(nextPayload ?? null) === JSON.stringify(record.payload ?? null)) return record
      const refreshed = this._update(record.publicRunId, {
        status: capacityStatus,
        payload: nextPayload,
        workerRunId,
        waitingReason: '',
        terminalAt: TERMINAL.has(capacityStatus) ? nowSeconds() : null,
      })
      this._noteProviderSuccess(refreshed)
      if (this._claudeRecheckable(refreshed, this._failureProjection(refreshed)) && this._settleClaudeSignIn(refreshed)) return this.get(record.publicRunId)
      return this._waitForProvider(refreshed)
    } catch {
      return record
    }
  }

  // One admission per run at a time. A second caller (a later tick, a status read) shares the
  // in-flight request instead of sending the same message to Hermes again.
  _launch(record) {
    const id = record.publicRunId
    const inFlight = this.launches.get(id)
    if (inFlight) return inFlight.promise
    const entry = { promise: null, startedAt: Date.now() }
    this.launches.set(id, entry)
    entry.promise = this._launchOnce(record).finally(() => { if (this.launches.get(id) === entry) this.launches.delete(id) })
    entry.promise.catch(() => undefined) // a launch left running in the background must not crash the service
    return entry.promise
  }

  // Wait for a launch only while this tick's launch budget lasts. A launch Hermes has not answered by
  // then keeps running in the background (its row stays `launching`, holding its thread and a slot)
  // and the tick moves on, so status refresh and every other queued message keep going.
  async _launchWithin(record, deadline) {
    if (this.launches.has(record.publicRunId)) return this.get(record.publicRunId) ?? record
    const work = this._launch(record)
    const remaining = deadline - performance.now()
    const pending = Symbol('pending')
    let timer
    const outcome = await Promise.race([work,
      new Promise((done) => { timer = setTimeout(done, Math.max(0, remaining), pending); timer.unref?.() })])
    clearTimeout(timer)
    return outcome === pending ? (this.get(record.publicRunId) ?? record) : outcome
  }

  async _launchOnce(record) {
    const fresh = this.get(record.publicRunId)
    if (!fresh || !['queued', 'launching'].includes(fresh.status) || fresh.mergedInto) return fresh ?? record
    if (fresh.upstreamRunId) return this._refresh(fresh, true)
    // A restart hold raised while this tick awaited liveness or dispatch health still wins: never start a new
    // turn the restart would cut (issue 480). Checked synchronously right before the row turns `launching`.
    if (fresh.status === 'queued' && this._held()) return this._update(fresh.publicRunId, { waitingReason: RESTART_PENDING })
    // Recovery admission and dispatch can be separated by capacity/health awaits.
    // Recheck the original request so a Dismiss in that gap still wins.
    if (fresh.providerRecoveryAttempted && fresh.retrySourceId
        && this.providerFailureDismissed(this.get(fresh.retrySourceId) ?? fresh)) {
      this._releaseProviderSource(fresh)
      return this.get(fresh.publicRunId)
    }
    let current = this._update(record.publicRunId, { status: 'launching', waitingReason: '' })
    try {
      // A turn carrying folded messages (issue 804) sends the folded request; its own row keeps the owner's words.
      const result = await this.launch(current.foldBody ? { ...current, body: current.foldBody } : current)
      const payload = record.runtime === 'direct' ? normalizeProviderPreflightFailure(result?.payload) : result?.payload
      if (payload !== result?.payload) { result.payload = payload; result.capacityStatus = 'failed' }
      const status = safeStatus(result?.capacityStatus ?? result?.status ?? result?.payload?.status)
      // An idempotent re-admission can answer with the run already finished: never refreshed again.
      this._notePendingSteer(record, status, result?.payload)
      current = this._update(record.publicRunId, {
        status,
        upstreamRunId: String(result?.upstreamRunId ?? ''),
        workerRunId: String(result?.workerRunId ?? ''),
        payload: result?.payload ?? {},
        trustedPaths: result?.trustedPaths ?? current.trustedPaths,
        waitingReason: '',
        retryAfter: 0,
        terminalAt: TERMINAL.has(status) ? nowSeconds() : null,
      })
      if (current.payload?.error?.type !== 'provider_preflight_failed') this.database.prepare('DELETE FROM wizard_provider_backoff WHERE scope=? AND failures>=0').run(providerScope(current))
      this._noteProviderSuccess(current)
      return this._waitForProvider(current)
    } catch (error) {
      const status = Number(error?.status)
      if (status === 410 && (current.continuation || /^(wizard-helper-receipt-|wizard-follow-through-)/u.test(current.idempotencyKey))) {
        return this._update(record.publicRunId, { status: 'cancelled', payload: { status: 'cancelled', safe_error: 'The helper request is no longer current.' }, waitingReason: '', terminalAt: nowSeconds() })
      }
      // Permanent admission failures never enter provider backoff or capacity retry.
      const failure = permanentAdmissionFailure(error)
      const retry = !failure && (error instanceof TypeError || RETRIABLE.has(status))
      let delay = this.retryDelayMs / 1000
      if (retry && (status === 429 || error?.retryAfter)) {
        const scope = providerScope(current)
        const previous = this.database.prepare('SELECT failures, retry_after FROM wizard_provider_backoff WHERE scope=?').get(scope)
        const failures = Math.min(10, Number(previous?.failures || 0) + 1)
        // Bound only our exponential delay, never the provider's Retry-After.
        delay = Math.max(retryDelaySeconds(String(error?.retryAfter ?? ''), delay), Math.min(60, delay * 2 ** (failures - 1)), Number(previous?.retry_after || 0) - nowSeconds())
        if (Number(previous?.failures) !== -1) this.database.prepare('INSERT OR REPLACE INTO wizard_provider_backoff VALUES(?,?,?)').run(scope, nowSeconds() + delay, failures)
      }
      // Issue 1828: what the last attempt got back decides whether Stop may still withdraw the send (cancel()).
      const { [REFUSED_MARK]: _lastRefusal, ...kept } = current.payload && typeof current.payload === 'object' ? current.payload : {}
      const refusal = retry ? clearRefusal(error, status) : null
      return this._update(record.publicRunId, retry
        ? { status: 'queued', waitingReason: status === 429 || error?.retryAfter ? 'provider_busy' : 'admission_retry', retryAfter: nowSeconds() + delay,
          payload: refusal ? { ...kept, [REFUSED_MARK]: refusal } : kept }
        : { status: 'failed', payload: { status: 'failed', error: startError(error), safe_error: failure || NOT_STARTED_ERROR }, terminalAt: nowSeconds() })
    }
  }

  // A reply Hermes refused only because the gateway was restarting: accepted, never started, then failed with
  // `runtime_draining` when the drain began (8 Nov 13:50, 9 Nov 08:03 and 09:04: "Reply not sent" on every
  // queued thread, each needing Retry once Hermes came back).
  _restartRefused(record) {
    const error = record.payload?.error
    return record.status === 'failed' && Boolean(record.upstreamRunId) && !record.workerRunId
      && (error === RESTART_REFUSED_ERROR || error?.code === RESTART_REFUSED_ERROR)
  }

  // Send a restart-refused reply again by itself, in the not-started resend family (same key prefix, same cap,
  // first send time kept for ordering and display). Its launch then waits out the restart on the normal 503
  // admission retry instead of failing. Only a fresh failure is resent, and never past a later message in the
  // same thread that is not itself waiting on this restart (the owner moved on, or already tapped Retry).
  _resendRestartRefused() {
    const now = nowSeconds()
    const rows = this._rows(`public_run_id IN (SELECT public_run_id FROM wizard_run_queue INDEXED BY wizard_run_queue_terminal
      WHERE terminal_at IS NOT NULL AND terminal_at > ?) AND status = 'failed' AND upstream_run_id <> '' AND worker_run_id = ''`, now - RESTART_RESEND_WINDOW_SECONDS)
    for (const record of rows) {
      if (!this._restartRefused(record) || this._ownerStopped(record)) continue
      const generation = (record.idempotencyKey.match(/^wizard-not-started-requeue-(\d)-/)?.[1] ?? '0') | 0
      if (generation >= NOT_STARTED_MAX_RESENDS) continue
      const order = record.retryOrderAt || record.createdAt
      const sourceId = record.retrySourceId || record.publicRunId
      // Leave it to the owner when a resend or Retry of this message already exists, or a later message in the
      // thread already went to Hermes (a later one still waiting to launch is fine: the resend keeps its earlier place).
      const blocked = this._rows('session_id = ? AND runtime = ? AND public_run_id <> ?', record.sessionId, record.runtime, record.publicRunId)
        .some((other) => other.status !== 'cancelled' && !this._restartRefused(other)
          && ((other.retrySourceId || other.publicRunId) === sourceId
            || ((other.retryOrderAt || other.createdAt) > order && !WAITING_TO_LAUNCH.has(other.status))))
      if (blocked) continue
      const key = `${NOT_STARTED_REQUEUE_PREFIX}${generation + 1}-${record.publicRunId}`
      try {
        this.database.exec('BEGIN IMMEDIATE')
        let admitted
        try {
          admitted = this._admitRow({ runtime: record.runtime, sessionId: record.sessionId, idempotencyKey: key,
            requestHash: queueRequestHash(record.runtime, record.body), body: record.body, trustedPaths: record.trustedPaths ?? [],
            continuation: record.continuation, recoveryAuthorized: record.recoveryAuthorized, agent_id: record.agent_id }, true)
          this._update(admitted.record.publicRunId, { retrySourceId: sourceId, retryOrderAt: order })
          this._update(record.publicRunId, { status: 'cancelled', payload: { ...(record.payload ?? {}), status: 'cancelled', last_event: 'run.requeued', reconciled_reason: 'gateway_restart' }, waitingReason: '' })
          this._passFold(record, admitted.record.publicRunId)
          this.database.exec('COMMIT')
        } catch (error) { this.database.exec('ROLLBACK'); throw error }
        try { this.onRequeued(record, admitted.record) } catch { /* logging only */ }
      } catch { /* the next tick tries again */ }
    }
  }

  // The reason a waiting run shows: its own saved reason, or that Hermes holds it behind another chat (issue 1514).
  _queueReason(record) {
    return record.waitingReason || (this.behindOtherChat.has(record.publicRunId) ? WAITING_OTHER_CHAT : '')
  }

  // Sessions another turn is really working on right now: Hermes' live turns (state.db) and this queue's own runs
  // Hermes has started. Ghosts (accepted, no turn) and never-started replies never count. null when unreadable.
  async _workingSessions() {
    let external
    try { external = await this.activeSessionIds() } catch { return null }
    if (!Array.isArray(external)) return null
    const ids = new Set(external.filter((value) => typeof value === 'string' && value))
    for (const record of this._rows("status IN ('running','waiting_for_approval','stopping')")) {
      if (!this._hermesNotStarted(record)) ids.add(record.sessionId)
    }
    for (const id of this.ghostSessions) ids.delete(id)
    return ids
  }

  _hermesNotStarted(record) {
    return record.status === 'running' && Boolean(record.upstreamRunId) && !record.workerRunId && record.payload?.status === 'queued'
  }

  // Cancel-and-resend a reply Hermes accepted but never started (see the constructor note). Bounded: a resent
  // run that also never starts is resent at most twice more. 8 Nov 2026: after the third resend the row then
  // sat on "running" for good while nothing worked on it. The last resend that also never starts now fails
  // visibly, with the message saved and Retry, instead of pretending to work.
  async _requeueNotStarted() {
    if (!this.cancelUpstream || !this.leaseHeld) return
    const now = nowSeconds()
    const rows = this._rows("status = 'running' AND upstream_run_id <> '' AND worker_run_id = ''")
    const seen = new Set()
    let working // read once per pass, only when a never-started reply exists
    for (const record of rows) {
      if (!this._hermesNotStarted(record)) continue
      seen.add(record.publicRunId)
      if (!this.notStartedSince.has(record.publicRunId)) this.notStartedSince.set(record.publicRunId, now)
      if (working === undefined) working = await this._workingSessions()
      // Issue 1514: another chat holds the agent, so Hermes keeps this reply queued until it can take it. That is a
      // wait, not a stall: never stop, resend or fail it for it (each stop cancelled the admission and, after three
      // resends, showed "Not sent"). Its clock restarts so the rescue below only counts time the agent was free.
      const elsewhere = Boolean(working) && [...working].some((id) => id !== record.sessionId)
      if (elsewhere) {
        this.behindOtherChat.set(record.publicRunId, record.sessionId)
        this.notStartedSince.set(record.publicRunId, now)
        this.stalledSince.delete(record.publicRunId)
        continue
      }
      this.behindOtherChat.delete(record.publicRunId)
      const waitSeconds = this._notStartedWindow(record)
      if (now - this.notStartedSince.get(record.publicRunId) < waitSeconds) continue
      const generation = (record.idempotencyKey.match(/^wizard-not-started-requeue-(\d)-/)?.[1] ?? '0') | 0
      let held
      try { held = await this.leaseHeld(record) } catch { held = null }
      if (held !== false) { this.notStartedSince.set(record.publicRunId, now); this.stalledSince.delete(record.publicRunId); continue } // a turn is working on this thread: it is only waiting its turn
      // Confirmed: Hermes took it, nothing works on this thread, and it has not started. The stall clock
      // runs across resends so health reports how long the owner has really been waiting.
      if (!this.stalledSince.has(record.publicRunId)) this.stalledSince.set(record.publicRunId, this.notStartedSince.get(record.publicRunId))
      const stalledFor = now - this.stalledSince.get(record.publicRunId)
      const ownerStoppedBefore = this._ownerStopped(record) // the owner's own Stop wins: never cleared below
      let cancelled = false
      try { cancelled = (await this.cancelUpstream(record)) === true } catch { cancelled = false }
      // A cancel Hermes will not confirm cannot be resent safely; it must still not wait forever.
      const giveUp = generation >= NOT_STARTED_MAX_RESENDS || (!cancelled && stalledFor >= (NOT_STARTED_MAX_RESENDS + 1) * this.notStartedSeconds + (waitSeconds - this.notStartedSeconds))
      if (giveUp) {
        // Give up honestly. If Hermes does start it later, its answer lands in the thread and the failure stops
        // showing (the failure predates that answer).
        this._update(record.publicRunId, { status: 'failed', waitingReason: '', terminalAt: nowSeconds(),
          payload: { ...(record.payload ?? {}), status: 'failed', last_event: 'run.not_started', reconciled_reason: 'not_started_gave_up',
            upstream_cancelled: cancelled, safe_error: this._notStartedSafeError(record) } })
        // The production cancel marks the run owner-stopped so Hermes's `cancelled` is never resumed. This cancel
        // was Wizard's, not the owner's: clear that marker or savedRetry/Retry would refuse the row (409).
        if (!ownerStoppedBefore) this._clearOwnerStop(record)
        this.notStartedSince.delete(record.publicRunId)
        this.stalledSince.delete(record.publicRunId)
        this.gaveUpAt.push(now)
        try { this.onNotStartedGaveUp(record, cancelled, stalledFor) } catch { /* logging only */ }
        continue
      }
      if (!cancelled) continue
      const key = `${NOT_STARTED_REQUEUE_PREFIX}${generation + 1}-${record.publicRunId}`
      try {
        this.database.exec('BEGIN IMMEDIATE')
        let admitted
        try {
          admitted = this._admitRow({ runtime: record.runtime, sessionId: record.sessionId, idempotencyKey: key,
            requestHash: queueRequestHash(record.runtime, record.body), body: record.body, trustedPaths: record.trustedPaths ?? [],
            continuation: record.continuation, recoveryAuthorized: record.recoveryAuthorized, agent_id: record.agent_id }, true)
          this._update(admitted.record.publicRunId, { retrySourceId: record.retrySourceId || record.publicRunId, retryOrderAt: record.retryOrderAt || record.createdAt })
          this._update(record.publicRunId, { status: 'cancelled', payload: { ...(record.payload ?? {}), status: 'cancelled', last_event: 'run.requeued', reconciled_reason: 'not_started' }, waitingReason: '', terminalAt: nowSeconds() })
          this._passFold(record, admitted.record.publicRunId)
          this.database.exec('COMMIT')
        } catch (error) { this.database.exec('ROLLBACK'); throw error }
        this.notStartedSince.delete(record.publicRunId)
        // The owner is still waiting on the same message: the resend inherits the stall clock.
        this.stalledSince.set(admitted.record.publicRunId, this.stalledSince.get(record.publicRunId) ?? now)
        this.stalledSince.delete(record.publicRunId)
        try { this.onRequeued(record, admitted.record) } catch { /* logging only */ }
      } catch { /* the next tick tries again */ }
    }
    for (const id of this.notStartedSince.keys()) if (!seen.has(id)) this.notStartedSince.delete(id)
    for (const id of this.notStartedBytes.keys()) if (!seen.has(id)) this.notStartedBytes.delete(id)
    for (const id of [...this.behindOtherChat.keys()]) if (!seen.has(id)) this.behindOtherChat.delete(id)
    // Keep the stall clock only for a resend still waiting to launch; once Hermes leaves `queued` (or the row ends)
    // the reply has started and health stops counting it.
    for (const id of this.stalledSince.keys()) if (!seen.has(id) && !WAITING_TO_LAUNCH.has(this._statusOf(id))) this.stalledSince.delete(id)
    const horizon = now - 15 * 60
    while (this.gaveUpAt.length && this.gaveUpAt[0] < horizon) this.gaveUpAt.shift()
  }

  // Seconds a reply Hermes took may stay `queued` before it is cancelled and resent (see NOT_STARTED_SECONDS_PER_MB).
  // The size comes from SQLite, so the multi-MB body itself is never loaded for it.
  _notStartedWindow(record) {
    let bytes = this.notStartedBytes.get(record.publicRunId)
    if (bytes === undefined) {
      const row = this._statement('SELECT length(CAST(body AS BLOB)) AS body, length(CAST(fold_body AS BLOB)) AS fold FROM wizard_run_queue WHERE public_run_id = ?').get(record.publicRunId)
      bytes = Math.max(Number(row?.body) || 0, Number(row?.fold) || 0)
      this.notStartedBytes.set(record.publicRunId, bytes)
    }
    return this.notStartedSeconds + Math.min(NOT_STARTED_MAX_EXTRA_SECONDS, Math.floor(bytes / (1024 * 1024) * NOT_STARTED_SECONDS_PER_MB))
  }

  _notStartedSafeError(record) {
    let pictures = 0
    try {
      const input = JSON.parse(String(record.foldBody || record.body || '{}'))?.input
      for (const message of Array.isArray(input) ? input : []) {
        for (const part of Array.isArray(message?.content) ? message.content : []) if (part?.type === 'image_url') pictures++
      }
    } catch { pictures = 0 }
    return pictures >= 2 ? notStartedPicturesError(pictures) : NOT_STARTED_SAFE_ERROR
  }

  _statusOf(publicRunId) {
    return this.database.prepare('SELECT status FROM wizard_run_queue WHERE public_run_id = ?').get(publicRunId)?.status ?? ''
  }

  // Replies Hermes accepted and confirmed nothing is working on, that have still not started (across resends),
  // plus replies given up on in the last 15 minutes. Read by /wizard/health and the Troubleshooter's
  // "replies are starting" check: health can be green while no reply starts (8 Nov 2026).
  notStartedState() {
    const now = nowSeconds()
    let oldest = 0
    for (const since of this.stalledSince.values()) oldest = Math.max(oldest, now - since)
    const horizon = now - 15 * 60
    return { replies_not_started: this.stalledSince.size, replies_not_started_s: Math.max(0, Math.round(oldest)),
      replies_given_up_15m: this.gaveUpAt.filter((at) => at >= horizon).length }
  }

  async _reconcileStale() {
    if (!this.turnHeld || !this.confirmAbandoned) return
    const now = nowSeconds()
    const rows = this._rows("status IN ('running','stopping') AND upstream_run_id <> '' AND worker_run_id = ''")
    const seen = new Set(rows.map((record) => record.publicRunId))
    for (const id of this.leaselessSince.keys()) if (!seen.has(id)) this.leaselessSince.delete(id)
    for (const record of rows) {
      if (now - record.createdAt < this.staleAfterSeconds) continue
      let held
      try { held = await this.turnHeld(record) }
      catch { held = null }
      if (held !== false) { this.leaselessSince.delete(record.publicRunId); continue }
      // Hermes serialises a thread's turns: a message sent while a long reply is still running is accepted
      // but shows no agent until that reply ends, then it is delivered. Only a thread nothing else is
      // working on can have an abandoned run; an unreadable busy state is unknown, so the run stays.
      let busy
      try { const active = await this.activeSessionIds(); busy = !Array.isArray(active) || active.includes(record.sessionId) }
      catch { busy = true }
      if (busy) { this.leaselessSince.delete(record.publicRunId); continue }
      const since = this.leaselessSince.get(record.publicRunId) ?? now
      this.leaselessSince.set(record.publicRunId, since)
      if (now - since < this.staleAfterSeconds) continue
      let verdict
      try { verdict = await this.confirmAbandoned(record) }
      catch { verdict = null }
      if (!verdict || !TERMINAL.has(verdict.status)) continue
      const payload = { ...(record.payload ?? {}), status: verdict.status, last_event: 'run.reconciled', reconciled_reason: 'no_turn_held', ...(verdict.safeError ? { safe_error: verdict.safeError } : {}) }
      this._update(record.publicRunId, { status: verdict.status, payload, waitingReason: '', terminalAt: nowSeconds() })
      this.leaselessSince.delete(record.publicRunId)
      try { this.onReconciled(record, verdict, now - since) } catch { /* logging only */ }
    }
  }

  // Sessions whose only queue runs are accepted by Hermes but hold no turn (confirmed false, not unknown),
  // and that no other Hermes surface is working on. They keep their thread fenced but free their slot.
  async _findGhostSessions(external) {
    const ghosts = new Set()
    if (!this.turnHeld && !this.leaseHeld) return ghosts
    const now = nowSeconds()
    const bySession = new Map()
    for (const record of this._rows("status IN ('launching','running','waiting_for_approval','stopping')")) {
      const list = bySession.get(record.sessionId) ?? []
      list.push(record)
      bySession.set(record.sessionId, list)
    }
    const outside = new Set(external)
    for (const [sessionId, records] of bySession) {
      if (outside.has(sessionId)) continue
      const verdicts = await Promise.all(records.map(async (record) => {
        if (record.status !== 'running' || !record.upstreamRunId || record.workerRunId || now - record.createdAt < this.ghostGraceSeconds) return false
        if (this._hermesNotStarted(record) && this.leaseHeld) { try { if ((await this.leaseHeld(record)) === false) return true } catch { /* fall through */ } }
        if (!this.turnHeld) return false
        try { return (await this.turnHeld(record)) === false } catch { return false }
      }))
      if (verdicts.every(Boolean)) ghosts.add(sessionId)
    }
    return ghosts
  }

  async _tick(force) {
    // The status is stored after the request body, so a plain scan follows every saved body's
    // overflow pages each 1.5 s. Select the identities through the (status, …) index instead.
    const launchDeadline = performance.now() + this.launchWaitMs
    let activeRows = this._rows(`public_run_id IN (SELECT public_run_id FROM wizard_run_queue INDEXED BY wizard_run_queue_fifo WHERE ${NOT_QUEUED_OR_FINISHED})`)
    for (const record of activeRows) {
      if (record.status === 'launching' && !record.upstreamRunId) await this._launchWithin(record, launchDeadline)
      else await this._refresh(record, force)
    }
    await this._resumeDiagnosedSignIns()
    this._resumeProviderAccess()
    await this._reconcileStale()
    await this._requeueNotStarted()
    this._resendRestartRefused()
    await this._recoverInterrupted()
    await this._replayPendingSteers()
    if (this._held()) {
      for (const record of this._rows("status = 'queued' AND waiting_reason <> 'provider_access'")) {
        this._wait(record, RESTART_PENDING)
      }
      return
    }

    let external
    try { external = await this.activeSessionIds() }
    catch {
      for (const record of this._rows("status = 'queued' AND waiting_reason <> 'provider_access'")) this._wait(record, 'liveness_unavailable')
      return
    }
    if (!Array.isArray(external)) {
      for (const record of this._rows("status = 'queued' AND waiting_reason <> 'provider_access'")) this._wait(record, 'liveness_unavailable')
      return
    }
    const activeSessions = new Set(external.filter((value) => typeof value === 'string' && value))
    activeRows = this._rows("status IN ('launching','running','waiting_for_approval','stopping')")
    for (const record of activeRows) activeSessions.add(record.sessionId)
    const fenced = new Set(this._rows("status = 'unknown'").map(record => record.sessionId))
    for (const id of fenced) activeSessions.delete(id)
    this.ghostSessions = await this._findGhostSessions(external.filter((value) => typeof value === 'string' && value))
    const slotsUsed = () => { let used = 0; for (const id of activeSessions) if (!this.ghostSessions.has(id)) used += 1; return used }

    let dispatchHealthy = false
    try { dispatchHealthy = Boolean(await this.canDispatch()) }
    catch { dispatchHealthy = false }
    if (!dispatchHealthy) {
      for (const record of this._rows("status = 'queued' AND waiting_reason <> 'provider_access'")) this._wait(record, 'system_busy')
      return
    }

    const pending = this._rows("status = 'queued' AND waiting_reason <> 'provider_access'")
    if (this.reservedInteractive) pending.sort((a, b) => Number(Boolean(b.retrySourceId)) - Number(Boolean(a.retrySourceId))
      || (a.retrySourceId && b.retrySourceId ? 0 : Number(isBackgroundContinuation(a)) - Number(isBackgroundContinuation(b))))
    const blockedRecoveryProviders = new Set()
    const folded = new Set()
    for (let record of pending) {
      if (folded.has(record.publicRunId)) continue
      const recoveryProvider = record.retrySourceId ? parseJson(record.body, {})?.provider || 'configured' : ''
      if (record.retrySourceId && blockedRecoveryProviders.has(recoveryProvider)) continue
      const people = !isBackgroundContinuation(record)
      if (slotsUsed() >= this.maxActive + (people ? this.interactiveOverflow : 0)) { if (people || !this.interactiveOverflow) break; continue }
      // Background turns may consume only the nonreserved total occupancy.
      // Existing turns are never preempted; two slots stay reachable by people.
      if (this.reservedInteractive && isBackgroundContinuation(record)
          && slotsUsed() >= this.maxActive - this.reservedInteractive) {
        this._wait(record, 'interactive_reserve')
        if (record.retrySourceId) blockedRecoveryProviders.add(recoveryProvider)
        continue
      }
      const cooldown = this.database.prepare('SELECT retry_after FROM wizard_provider_backoff WHERE scope=? AND failures>=0').get(providerScope(record))
      if (Number(cooldown?.retry_after || 0) > nowSeconds()) {
        this._wait(record, 'provider_busy')
        if (record.retrySourceId) blockedRecoveryProviders.add(recoveryProvider)
        continue
      }
      if (record.retryAfter > nowSeconds()) {
        if (record.retrySourceId) blockedRecoveryProviders.add(recoveryProvider)
        continue
      }
      // Unknown holds only its session, not a global slot or the interactive reserve.
      if (activeSessions.has(record.sessionId) || fenced.has(record.sessionId)) {
        this._wait(record, 'capacity')
        if (record.retrySourceId) blockedRecoveryProviders.add(recoveryProvider)
        continue
      }
      // Issue 804: the thread is free and this is the owner's next message: any more of his messages waiting behind
      // it in this thread go with it, as one turn.
      if (this.foldWaitingTurns && !this._held()) {
        try {
          record = this._foldWaitingTurns(record)
          for (const row of this.database.prepare("SELECT public_run_id FROM wizard_run_queue WHERE merged_into = ? AND merged_into <> ''").all(record.publicRunId)) folded.add(row.public_run_id)
        } catch { /* folding is best effort: the message still starts on its own */ }
      }
      const launched = await this._launchWithin(record, launchDeadline)
      if (ACTIVE.has(launched.status)) activeSessions.add(launched.sessionId)
      if (launched.status === 'unknown') fenced.add(launched.sessionId)
    }
    for (const record of this._rows("status = 'queued' AND waiting_reason <> 'provider_access'")) {
      if (!record.waitingReason) this._update(record.publicRunId, { waitingReason: 'capacity' })
    }

    this._pruneTerminal()
  }

  // Retention: finished runs older than 7 days go, keeping the newest 128 of those. terminal_at
  // sits after the request body, so without wizard_run_queue_terminal this scanned every saved
  // body under a write lock each 1.5 s tick (~70 ms, ~20% of a core). Once a minute is plenty.
  _pruneTerminal(force = false) {
    const now = nowSeconds()
    if (!force && now - (this.lastPruneAt ?? 0) < 60) return
    this.lastPruneAt = now
    const doomed = `SELECT public_run_id FROM wizard_run_queue INDEXED BY wizard_run_queue_terminal
       WHERE terminal_at IS NOT NULL AND terminal_at < ?
          AND idempotency_key NOT LIKE 'schedule:%'
       ORDER BY terminal_at DESC LIMIT -1 OFFSET 128`
    const cutoff = now - 7 * 24 * 60 * 60
    if (this.keepOwnerTurns) {
      this.database.exec('BEGIN IMMEDIATE')
      try {
        this._keepOwnerTurns(this.database.prepare(`SELECT * FROM wizard_run_queue WHERE public_run_id IN (${doomed})`).all(cutoff))
        this.database.prepare(`DELETE FROM wizard_run_queue WHERE public_run_id IN (${doomed})`).run(cutoff)
        this.database.exec('COMMIT')
      } catch (error) {
        try { this.database.exec('ROLLBACK') } catch { /* keep the original error */ }
        throw error
      }
      return
    }
    this.database.prepare(`DELETE FROM wizard_run_queue WHERE public_run_id IN (${doomed})`).run(cutoff)
  }
}
