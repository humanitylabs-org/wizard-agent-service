// Thread status: what a finished thread asks of its owner, written by the agent at the end of its
// final reply and shown on the Wizard chat list (Ready: needs you / test this / done / FYI).
//
// The agent ends a final reply with one hidden line:
//   [WIZARD_STATUS_V1]{"state":"needs_you","ask":"Decide whether to ship desks","subject":"WizardOS"}[/WIZARD_STATUS_V1]
// Clients never see the marker: it is stripped from history and previews and served as
// `wizard_attention` on the session list. Threads answered before the tag existed can carry a
// one-off backfill record that applies only while that exact reply is still the latest one.

import { existsSync, readFileSync, statSync } from 'node:fs'
import { isSilentResult, isScheduleInput } from './scheduler.mjs'
import { heavyJobsForSession, heavyResultOwed } from './heavy-wait.mjs'
export { SUPERVISOR_SPELL } from './supervisor.mjs'
import { migrateOptionalJson, qualifyRawThreadRecords, sideKey } from './thread-reference.mjs'
import { TITLE_INSTRUCTIONS, normalizeTitle } from './thread-titles.mjs'
import { spellProductName } from './product-name.mjs'
import { SUBJECT_RULE } from './thread-subjects.mjs'
import { normalizeAppId, metadataAppId } from './thread-app-provenance.mjs'
import { normalizeSpaceId, SPACE_INSTRUCTIONS } from './thread-spaces.mjs'
import { normalizeItems } from './thread-items.mjs'
import { nothingToDoStatus } from './nothing-to-do.mjs'

export const STATUS_STATES = new Set(['needs_you', 'check', 'done', 'fyi'])
const MARKER = /\[WIZARD_STATUS_V1\]\s*([\s\S]*?)\s*\[\/WIZARD_STATUS_V1\]/giu
const OPEN_MARKER = /\[WIZARD_STATUS_V1\][\s\S]*$/u

// Keep the reply-length rule before status instructions in both runtime prompts: the status
// marker still governs the final line. Replies are concise prose, not a fixed report template.
export const CONCISE_REPLY_INSTRUCTIONS = 'Keep final replies as short as the content allows. Lead with the answer or result in plain prose; mention what was verified, what is still open, or what the user must do only when it matters. Never use a fixed template or labelled sections (such as What I did / Does it work / Still open); add lists, tables or headings only when the content genuinely needs them.'

export const SUMMARY_REPLY_INSTRUCTIONS = 'When a final reply finishes, fixes, ships or stages work (state done, check, or needs_you after work), format it as a finish report: first one plain verdict sentence in bold, with no label; then short paragraphs of one to three sentences, each starting with a bold label, in this order, leaving out any label with nothing to say: **What was wrong:** (fixes only), **What I did:**, **Does it work:** (the check that actually ran and what it returned, never "should work"), **What you need to do:** (one action; the same as the status ask when state is needs_you), **Still open:** (at most three bullets, each naming who owns it). No other headings, tables or recap; links sit inside the paragraph they belong to. Conversation, quick answers, ideation, interim progress and background-handoff messages stay free-form, and a reply that fits in three sentences never uses this format.' + ' Briefly restate what we are doing so someone opening the thread cold understands the original request and the result.'

// Existing installs and callers without a preference keep the Summary contract.
export const FINISH_REPORT_INSTRUCTIONS = SUMMARY_REPLY_INSTRUCTIONS
// Own: Wizard adds no reply-shape rule at all; the agent keeps the style its owner already set up.
export const finishReportInstructions = style => style === 'own' ? '' : style === 'concise' ? CONCISE_REPLY_INSTRUCTIONS : SUMMARY_REPLY_INSTRUCTIONS

// Hermes-only extension: callers for other agents retain the shared finish contract verbatim.
export const OWNED_OPEN_WORK_INSTRUCTIONS = 'State each owned follow-up plainly as either started (name its live handle and when it lands) or a clear question to the owner, such as "Want me to start X? Reply yes". Do not leave ambiguous offers such as "mine to finish" with nothing moving, "say the word", or "if you want" without a clear question. Once the requested outcome is verified, use done (or fyi for an update); started follow-ups do not delay that reply or its done alert. When using Still open, identify started optional follow-ups as follow-ups and name their handles. Work the requested outcome itself depends on is not an optional follow-up: keep a background handoff in working until that outcome is verified. This applies regardless of reply style and does not require headings or a fixed format.'

export const STATUS_INSTRUCTIONS = 'End every final reply with one status line for the Wizard chat list, alone on the last line, exactly in this form: [WIZARD_STATUS_V1]{"state":"needs_you","ask":"Decide whether to ship the desks preview","subject":"WizardOS","title":"WizardOS · Desktop"}[/WIZARD_STATUS_V1]. Wizard hides it from the user. state is one of: needs_you (only when the user\'s request cannot move forward until they do one specific thing: decide, approve, reply, install, scan, or act; an optional next step or an idea you could pursue is not needs_you, use done or fyi; work waiting on a build, release, another person or a later step is fyi, never needs_you; an ask that says there is nothing to do is never needs_you; implementing requested work is never an optional next step), done (the request is finished and you verified it yourself, including a bug the user reported that you fixed and tested; a suggestion to try it never makes it check; a plan, diagnosis, audit or proposal for a fix or feature the user wants is not done while the work itself is unbuilt: start it in the same turn, then use fyi and name the verified running mechanism in the reply, or use needs_you with one reply word that starts it ("Fix plan is ready. Reply build to implement it"). An explicit "do not implement or change anything" limits the request to research-only. Only an explicitly research-only or hypothetical request may end done or fyi without starting the work or asking to start it), check (only when the user\'s own judgment is the missing piece: whether a new feature or design is what they meant, whether they like it (look, feel, wording, taste), or a real-device behaviour you could not verify yourself; and only once the change is already running where the user will try it: live on the server they use, or for a phone or desktop app update, confirmed installed on their device. While a build, publish or self-update is still on its way, use fyi, keep checking, and send check only after it has landed), fyi (an answer, report, or update with no action). ask is what the Ready list shows, read cold by someone who has not opened the thread: one or two short plain sentences, at most 140 characters. For needs_you, first say what is waiting in everyday words, then the exact thing to do (\"Phone update for everyone is ready. Reply ship to send it\", \"Two desk layouts to choose from. Pick A or B\"); if the action is a reply word, the sentence says what that word does. For check, say what changed and what to judge (\"New chat groups are live. Say if the 11 groups feel right\"), never \"Test that X works\". For done and fyi, state the outcome in plain words. Never put internal words in ask: no PR, issue or version numbers, branch, flag, script, job, file or app IDs, and no team jargon such as lane, gate, waive, receipt, cutover, soak, parity or unblock; never a vague \"Review this\" or \"Let me know\". The reply itself ends with the same ask in plain words. ' + SUBJECT_RULE + ' ' + TITLE_INSTRUCTIONS + ' ' + SPACE_INSTRUCTIONS + ' Every final reply ends with a status line, including replies that hand work to a helper. Use needs_you when the user has a concrete step to take now that moves their request along, even if a helper continues; say the helper continues in the reply text, not in the ask. Use check for a live change to try. Use fyi for progress notes and handoffs with nothing for the user yet; they never cancel an earlier ask. Never claim needs_you for something a running helper will replace. A background handoff is still agent-owned work; its fyi status is progress, not a finished request. Before saying work is running, verify the actual worker and its continuation/delivery handle. If a terminal tool says completion notifications are unsupported, stay in the owning turn and wait for its result or arrange and verify a durable continuation; an untracked background process does not finish the request. Return to the owner with a self-contained verified outcome or one concrete owner-only gate, not a promise to resume.'

// WizardOS protocol only: the status marker, its fields and when to omit it. Drops the parts of
// STATUS_INSTRUCTIONS that steer how the agent writes or follows through (for the Own reply style).
export const STATUS_ECHO_RULE = 'The reply itself ends with the same ask in plain words. '
export const STATUS_PROTOCOL_INSTRUCTIONS = (() => {
  const cut = STATUS_INSTRUCTIONS.indexOf(' A background handoff is still agent-owned work')
  return STATUS_INSTRUCTIONS.slice(0, cut).replace(STATUS_ECHO_RULE, '')
})()
// Own: the one style source is the agent's own persona, so the owner's "reply like this from now on" lands there.
export const OWN_STYLE_SOURCE = 'Wizard adds no reply-style rules: how you write comes from your own persona and memory. When the owner asks to change how you reply from now on, record it in your own persona file (SOUL.md in your home for Hermes) so it holds on every surface.'

// Smart inbox (issue 667, owner switch `wizard/smart-inbox`, off by default; the same switch as the shell's Inbox rule,
// wizard-ux issue 1883): needs_you is the only state that asks the owner for anything, and the list's amber dot and the
// thread's banner both read it. Issue 802 (James, 2 Dec 2026: "just don't have the agent prompt me with a your call if
// it doesn't actually need a response"): finished, verified, live work ends done with no "try it" ask; an answer the
// agent really needs (a choice, taste, a real-device behaviour it could not check) is needs_you; check is no longer
// offered for confirm / QA / "try it" asks. A leftover check line is still filed in the agent inbox for catch me up.
// The definitions are swapped inside the contract every agent gets (Wizard and Own reply styles alike), so no agent
// persona needs the rule.
export const SMART_INBOX_SWITCH = 'wizard/smart-inbox'
const NEEDS_YOU_RULE = 'needs_you (only when the user\'s request cannot move forward until they do one specific thing: decide, approve, reply, install, scan, or act; an optional next step or an idea you could pursue is not needs_you, use done or fyi; work waiting on a build, release, another person or a later step is fyi, never needs_you; an ask that says there is nothing to do is never needs_you; implementing requested work is never an optional next step)'
const SMART_NEEDS_YOU_RULE = 'needs_you (a blocker only: the work cannot move until the user decides, approves, answers an unclear instruction, or gives missing information, access or a step only they can take, or until you hear their judgment where it is the missing piece: a choice between options, taste only they can judge (look, feel, wording), or a real-device behaviour you could not verify yourself, asked only once the change is running where they will try it; if you have what you need to file, build or finish, do it now and never bounce it back; an optional next step or an idea you could pursue is not needs_you, use done or fyi; work waiting on a build, release, another person or a later step is fyi, never needs_you; an ask that says there is nothing to do is never needs_you; implementing requested work is never an optional next step)'
const CHECK_RULE_START = 'check (only when the user\'s own judgment is the missing piece'
const CHECK_RULE_END = 'send check only after it has landed)'
const SMART_CHECK_RULE = 'check (do not use it: finished work you verified that is live is done, with no ask to try, test or confirm it; when you need the user\'s answer, use needs_you; while a build, publish or self-update is still on its way, use fyi and keep checking)'
const CHECK_ASK_START = 'For check, say what changed and what to judge'
const CHECK_ASK_END = 'Test that X works'
const USE_CHECK = 'Use check for a live change to try. '
const SMART_USE_CHECK = 'Finished live work is done; an answer you need from the user is needs_you. '
const cut = (text, from, to, replacement) => {
  const start = text.indexOf(from)
  const end = start < 0 ? -1 : text.indexOf(to, start)
  return end < 0 ? text : `${text.slice(0, start)}${replacement}${text.slice(end + to.length)}`
}
// Answers in Inbox (issue 962, owner switch `wizard/answers-in-inbox`, off by default): the final answer to a question
// the owner himself asked carries "answer": true on its done / fyi status, so the shell's Smart inbox puts it in Inbox
// once with the verdict as its ask; progress notes, handoffs and agent-started updates never do. Only while the switch
// is on are agents told about the key, so with it off no status carries it. Added after the done / fyi ask rule, which
// both contracts (Wizard and Own reply styles) carry.
export const ANSWERS_INBOX_SWITCH = 'wizard/answers-in-inbox'
const ANSWER_ANCHOR = 'For done and fyi, state the outcome in plain words.'
export const ANSWER_RULE = ' When a done or fyi reply is the answer to a question or research request the owner himself asked you (typed or by voice), add "answer":true to the status line and make ask the one-line verdict followed by "Read the answer" ("Tinfoil would likely only need account ID checks. Read the answer"); that puts it in his Inbox once. Never add answer to progress notes, handoffs, build, ship or filing confirmations, or updates you started yourself, and never use needs_you only so an answer gets seen.'
/** The status contract with the Answers in Inbox rule (`on` false: the text unchanged). */
export const withAnswers = (text, on) => on !== true || typeof text !== 'string' || !text.includes(ANSWER_ANCHOR) || text.includes(ANSWER_RULE) ? text : text.replace(ANSWER_ANCHOR, ANSWER_ANCHOR + ANSWER_RULE)
/** The status contract with the Smart inbox definitions of needs_you and check (`on` false: the text unchanged), and
 * the Answers in Inbox rule when `answers` is true (issue 962). */
export function withSmartInbox(text, on, answers = false) {
  if (answers === true) text = withAnswers(text, true)
  if (on !== true || typeof text !== 'string') return text
  let out = cut(text, CHECK_RULE_START, CHECK_RULE_END, SMART_CHECK_RULE)
  // The check ask example ("Say if the 11 groups feel right") goes with the check rule; the sentence ends `X works\". `.
  const ask = out.indexOf(CHECK_ASK_START)
  const askEnd = ask < 0 ? -1 : out.indexOf(CHECK_ASK_END, ask)
  const stop = askEnd < 0 ? -1 : out.indexOf('. ', askEnd)
  if (stop >= 0) out = `${out.slice(0, ask)}${out.slice(stop + 2)}`
  return out.replace(USE_CHECK, SMART_USE_CHECK).replace(NEEDS_YOU_RULE, SMART_NEEDS_YOU_RULE)
}
// Words in the owner's message that ask to be told when the work is finished (let me know when it's ready).
const NOTIFY_LEAD = /\b(?:let me know|tell me|ping me|notify me|message me|text me|update me|get back to me|keep me posted|report back)\b[\s,]*(?:when|once|as soon as|after|if)\b/iu
const NOTIFY_TAIL = /\b(?:when|once|as soon as)\b[^.?!\n]{1,80}?[\s,]+(?:let me know|tell me|ping me|notify me|message me|text me)\b/iu
/** Did the owner's words ask to be told when the work is done? Whole phrases only. */
export const asksToBeTold = text => typeof text === 'string' && (NOTIFY_LEAD.test(text) || NOTIFY_TAIL.test(text))

export const statusInstructions = style => style === 'own' ? STATUS_PROTOCOL_INSTRUCTIONS : STATUS_INSTRUCTIONS

const clip = (value, max) => {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text
}

// Issue 702 (auto tags): a status line may name several channels; the Service takes them as hints. Agents are told
// about `channels` only while the switch is on, so with it off no status carries the field.
const statusChannels = v => Array.isArray(v) ? [...new Set(v.filter(x => normalizeSpaceId(x)))].slice(0, 8) : []
export function normalizeStatus(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const state = String(value.state ?? '').trim().toLowerCase().replace(/[\s-]+/gu, '_')
  const named = state === 'needs' || state === 'needsyou' ? 'needs_you' : state === 'test' || state === 'qa' ? 'check' : state
  if (!STATUS_STATES.has(named)) return null
  // Issue 1106: an ask that says there is nothing for the owner to do is an update.
  const mapped = named === 'needs_you' && nothingToDoStatus(value) ? 'fyi' : named
  const ask = clip(spellProductName(String(value.ask ?? value.line ?? value.summary ?? '')), 140)
  if (!ask) return null
  const subject = clip(spellProductName(String(value.subject ?? value.project ?? '')), 40)
  const title = normalizeTitle(value.title)
  const appId = normalizeAppId(value.app_id)
  const items = normalizeItems(value.items)
  // Issue 962: an answer to the owner's own question (done / fyi only; never on a blocker or a check).
  const answer = value.answer === true && (mapped === 'done' || mapped === 'fyi')
  // wizard-ux issue 3349: a project coordinator says whether a done / fyi reply only recaps threads it opened.
  const recap = typeof value.recap === 'boolean' && (mapped === 'done' || mapped === 'fyi')
  return { state: mapped, ask, ...(answer ? { answer: true } : {}), ...(recap ? { recap: value.recap } : {}), ...(items.length ? { items } : {}), ...(subject ? { subject } : {}), ...(title ? { title } : {}), ...(appId ? { app_id: appId } : {}), ...(normalizeSpaceId(value.space) ? { space: value.space } : {}), ...(normalizeSpaceId(value.channel) ? { channel: value.channel } : {}), ...(statusChannels(value.channels).length ? { channels: statusChannels(value.channels) } : {}) }
}

// The last status marker in a reply, or null.
export function parseStatus(text) {
  if (typeof text !== 'string' || !text.includes('[WIZARD_STATUS_V1]')) return null
  let found = null
  for (const match of text.matchAll(MARKER)) {
    found = null
    try { found = normalizeStatus(JSON.parse(match[1])) } catch { /* malformed: ignore */ }
  }
  if (text.replace(MARKER, '').match(OPEN_MARKER)) return null
  return found
}

// The last status marker's raw JSON object when it is a valid status (parseStatus would not return null), for
// readers of optional keys normalizeStatus drops (the agent inbox: recommendation, options, deadline, confirm).
export function parseStatusObject(text) {
  if (!parseStatus(text)) return null
  let found = null
  for (const match of text.matchAll(MARKER)) {
    found = null
    try { found = JSON.parse(match[1]) } catch { /* malformed: ignore */ }
  }
  return found && typeof found === 'object' && !Array.isArray(found) ? found : null
}

// Short-answer length (ui-preferences replySummary, set from the shell's reply-summary view): the character budget
// of the status ask, only while that view is on. Protocol only: one number for one field. The chat list still clips
// at 140 (parseStatus); the history row keeps up to 400 (fullStatusAsk).
export const ASK_LENGTHS = Object.freeze({ line: 80, sentences: 140, paragraph: 300 })
const ASK_RULE = 'at most 140 characters'
export const askMaxFor = prefs => { const r = prefs?.replySummary; return r?.on === true && Object.hasOwn(ASK_LENGTHS, r.length ?? '') ? ASK_LENGTHS[r.length] : 140 }
export const withAskMax = (text, max) => typeof text !== 'string' || !Number.isInteger(max) || max === 140 ? text : text.replaceAll(ASK_RULE, `at most ${max} characters`)

// The last marker's ask in full (up to 400 chars, cut at a word), for the reply-summary lead on a history row.
// The 140-char clip above is for the chat list; a lead that ends in "eve…" hides the very outcome it summarises.
export function fullStatusAsk(text, max = 400) {
  if (typeof text !== 'string' || !text.includes('[WIZARD_STATUS_V1]')) return ''
  let ask = ''
  for (const match of text.matchAll(MARKER)) {
    try { const v = JSON.parse(match[1]); ask = spellProductName(String(v?.ask ?? v?.line ?? v?.summary ?? '')).replace(/\s+/gu, ' ').trim() } catch { ask = '' }
  }
  if (ask.length <= max) return ask
  const cut = ask.slice(0, max - 1), sp = cut.lastIndexOf(' ')
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).trimEnd()}…`
}

// Apply after parsing/backfill, including cached rows: heavy work can change
// independently of the assistant's final reply. An owner decision still wins.
export function guardHeavyStatus(status, { jobs = [], agentId = 'hermes', sessionId = '', isDelivered = () => false, nonHoldingIds = new Set() } = {}) {
  if (!['done', 'check'].includes(status?.state)) return status
  const pending = jobs?.some(job => (job.agent_id ?? 'hermes') === agentId
    && (job.sessionId ?? job.session_id) === sessionId && heavyResultOwed(job, isDelivered)
    && !(agentId === 'hermes' && status.state === 'done' && nonHoldingIds.has(job.job_id ?? job.id)))
  return pending ? { ...status, state: 'fyi', ask: 'Background work is still running or waiting to report back.' } : status
}

/** heavyStatus(agentId, sessionId, status, jobs?) for list projections. Only done and check can
 * change, so other states return before any ledger read. `jobs` is one ledger snapshot shared by
 * every row of a list; without it the queue's (cached) snapshot is read. Either way the guard sees
 * only this thread's jobs through a per-snapshot index, never a scan of the whole ledger per row.
 * `nonHolding(agentId, sessionId)` is read only for a done main-agent row that owns a job. */
export function createHeavyStatusGuard({ rows = () => [], isDelivered = () => false, nonHolding = () => new Set() } = {}) {
  return (agentId, sessionId, status, jobs) => {
    if (!['done', 'check'].includes(status?.state)) return status
    const own = heavyJobsForSession(jobs ?? rows(), agentId, sessionId)
    if (!own.length) return status
    return guardHeavyStatus(status, { agentId, sessionId, jobs: own,
      nonHoldingIds: agentId === 'hermes' && status.state === 'done' ? nonHolding(agentId, sessionId) : new Set(),
      isDelivered: job => isDelivered(agentId, sessionId, job) })
  }
}

// Provenance is independent of attention: publishers may send an app-only marker.
// Only the last marker counts; a malformed/omitted final app_id must not revive an older one.
export function parseStatusAppId(text) {
  if (typeof text !== 'string' || !text.includes('[WIZARD_STATUS_V1]')) return null
  let id = null
  for (const match of text.matchAll(MARKER)) {
    id = null
    try { id = normalizeAppId(JSON.parse(match[1])?.app_id) } catch { /* malformed: ignore */ }
  }
  if (text.replace(MARKER, '').match(OPEN_MARKER)) return null
  return id
}

// Issue 1062: a catch-up answer carried by a main agent that has no wizard_catch_up tool (catch-up.mjs applyReply).
// Only the last marker counts, and only when nothing is left open after it.
export function parseStatusCatchUp(text) {
  if (typeof text !== 'string' || !text.includes('[WIZARD_STATUS_V1]')) return null
  const last = [...text.matchAll(MARKER)].at(-1)
  if (!last || text.replace(MARKER, '').match(OPEN_MARKER)) return null
  try {
    const value = JSON.parse(last[1])?.catch_up
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch { return null }
}

export function replyAppId(text, metadata) {
  const publisher = metadataAppId(metadata)
  return publisher.present ? publisher.id : parseStatusAppId(text)
}

// Remove status markers (and a trailing unterminated one) from user-visible text.
export function stripStatus(text) {
  if (typeof text !== 'string' || !text.includes('[WIZARD_STATUS_V1]')) return text
  return text.replace(MARKER, '').replace(OPEN_MARKER, '').replace(/[ \t]+\n/gu, '\n').replace(/\n{3,}/gu, '\n\n').trimEnd()
}

// Strip markers from any string inside a JSON-like value (message history rows).
export function stripStatusDeep(value, depth = 0) {
  if (depth > 6) return value
  if (typeof value === 'string') return isSilentResult(value) || isScheduleInput(value) ? '' : stripStatus(value)
  if (Array.isArray(value)) return value.map((item) => stripStatusDeep(item, depth + 1))
  if (value && typeof value === 'object') {
    const role = value.role ?? value.author
    const content = value.content ?? value.text ?? value.output
    if ((role === 'assistant' && isSilentResult(content)) || (role === 'user' && isScheduleInput(content))) {
      return { ...(value.id ? { id: value.id } : {}), role: 'system', display_kind: 'hidden', content: '', display_content: '', shareable: false }
    }
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = stripStatusDeep(item, depth + 1)
    return out
  }
  return value
}

export function projectStatusMarkers(result) {
  if (!Buffer.isBuffer(result) || !['WIZARD_STATUS_V1', '[SILENT]', '[Wizard schedule]'].some(marker => result.includes(marker))) return result
  try { return Buffer.from(JSON.stringify(stripStatusDeep(JSON.parse(result.toString('utf8'))))) } catch { return result }
}

// One-off classifications for replies written before the tag existed:
// { "threads": { "<session id>": { "state", "ask", "subject", "assistant_at": <epoch seconds> } } }
export class StatusBackfill {
  constructor(path) {
    this.path = path || ''
    this.migrationReady = migrateOptionalJson(this.path, value => value.threads && typeof value.threads === 'object' && !Array.isArray(value.threads) ? { ...value, threads: qualifyRawThreadRecords(value.threads) } : value)
    this.mtime = -1
    this.threads = {}
  }

  load() {
    if (!this.migrationReady || !this.path || !existsSync(this.path)) { this.threads = {}; return this.threads }
    try {
      const { mtimeMs } = statSync(this.path)
      if (mtimeMs === this.mtime) return this.threads
      const parsed = JSON.parse(readFileSync(this.path, 'utf8'))
      this.threads = parsed && typeof parsed.threads === 'object' && parsed.threads ? parsed.threads : {}
      this.mtime = mtimeMs
    } catch { this.threads = {} }
    return this.threads
  }

  // Applies only while the reply it classified is still the thread's latest assistant reply.
  lookup(sessionId, latestAssistantAt, agentId = 'hermes') {
    const record = this.load()[sideKey(agentId, sessionId)]
    if (!record) return null
    const at = Number(record.assistant_at)
    if (!Number.isFinite(at) || !Number.isFinite(Number(latestAssistantAt)) || Math.abs(at - Number(latestAssistantAt)) > 2) return null
    return normalizeStatus(record)
  }
}
