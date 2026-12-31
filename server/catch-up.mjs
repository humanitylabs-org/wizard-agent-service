// Catch me up (issue 668; on for everyone, the wizard/catch-me-up switch was removed). James, 26 Nov 2026: things
// that do not need him wait in the agent inbox until he says "catch me up", and Miguel's catch-up prompt (tried by
// James on 25 Nov) is the baseline every owner gets.
//
// When the owner says or types "catch me up" (or "signal sweep", the older name) to his main agent, the Service:
//  - builds the catch-up before the turn is admitted: the chats waiting on him (last 7 days, not archived, his last
//    message and the last reply of each), the agent inbox records that finished or are waiting since the last
//    catch-up (hard caps 7 waiting / 10 finished, overflow as "N more"), and the deferred list he asked to skip;
//  - marks what it showed as seen in the same step (waiting records are stamped `caught_up_at`; finished ones are only
//    remembered, issue 1062), so the next catch-up starts from there and one right after says nothing new;
//  - gives the turn one run note: Miguel's prompt verbatim, then that data.
// The agent acts through one gateway tool, `wizard_catch_up`: `clear` archives chats the way the shell's Archive does
// (Hermes archive + snooze cleared + saved result dismissed) and archives agent inbox records; `defer` keeps the
// "not now" list. Both refuse until the owner has answered in that catch-up's thread, and only for what it showed,
// so nothing is archived without his yes. Pull-only: nothing here is scheduled or pushed.
//
// Catch me up clears Sent (issue 710; on for everyone, the wizard/catch-up-sent switch was removed; James, 27 Nov 2026:
// "Sent becomes a record of things you've sent to the agent that are either in progress or have been handled ... but
// will get cleared when you do a catch me up"). Every finished thread in Sent, whatever its age, is one count line in
// Clear all, and "clear" (`sent: true`, `keep` for "clear except N") archives them the way Archive does. Running
// threads, threads waiting on him, snoozed and archived ones are never offered.
// Without a Sent log (no agent inbox, `sentOn()` false) the catch-up has no Sent line.
//
// Answers are buttons (issue 812): step one ends with one Clear all row (Clear all / Keep some), step two has one row
// per item, and his tap ("Tapped <label> · <group>", one ordinary owner message) is his answer like a typed one.
//
// Clear all means everything the list counts (issue 1062): the catch-up keeps the id behind every line and every count
// ("N more") in `last.open`, archives nothing itself, and `clear {all: true, keep: [ids]}` clears that whole set but the
// kept ones. Hermes drops a run's note after the run, so every later turn in that thread gets the open items with their
// ids again (answerNote). A main agent without the tool: the Service does a plain Clear all itself (serviceClear), and
// carries out the `catch_up` field of the agent's hidden status line for the rest (applyReply).

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicStoreWrite } from './thread-reference.mjs'
import { parseStatus, parseStatusCatchUp } from './thread-status.mjs'
import { isSweepPhrase, WAITING_CAP, DONE_CAP } from './agent-sweep.mjs'
import { retryDelaySeconds } from './hermes-compat.mjs'

export const CATCH_UP_TOOL = 'wizard_catch_up'
export const CHAT_DAYS = 7
export const CHAT_CAP = 15
// At most this many chats are read per catch-up (newest first); past the first CHAT_READS_SURE only while half the read
// budget lasts. The ones left unread are counted, and Clear all checks each of them (issue 1062).
export const CHAT_READS = 100
export const CHAT_READS_SURE = 30
const EXCERPT = 300
const MAX_DEFERRED = 100
const DEFERRED_KEEP_MS = 30 * 86400_000
const MAX_SHOWN_RECORDS = 3000
// Issue 1062: a Clear all is answered within this time; what is left goes on in the background.
export const CLEAR_WAIT_MS = 20_000
// Open items named (with their ids) on the owner's answer turn, and waiting ones for step two.
const ANSWER_ITEMS = 400
const ANSWER_WAITING = 40
const MAX_KEEP = 2000
const MAX_APPLIED = 200
const MAX_HISTORY = 10
// A clear or defer must come within this time of the catch-up it answers.
export const ANSWER_WINDOW_MS = 24 * 3600_000
// Issue 710: at most this many finished Sent threads are offered per catch-up (newest first); the rest wait for the next.
export const SENT_READS = 200
// Titles named on the Sent count line (the rest are a count).
export const SENT_TITLES = 20
// No catch-up reads more Sent threads than this while looking for finished ones.
export const SENT_MAX_READS = 600
// Issue 889: no catch-up spends longer than this reading Sent; the threads left unread are on its "not checked" line.
export const READ_BUDGET_MS = 25_000
// Issue 891: one transient Hermes error on the chat listing (a 503 "Session database unavailable") emptied the
// catch-up. The listing is tried LISTING_TRIES times, LISTING_BACKOFF_MS apart (longer when Hermes sends Retry-After,
// up to LISTING_RETRY_AFTER_MAX_MS), before the catch-up says the chat list or Sent can't be read.
export const LISTING_TRIES = 3
export const LISTING_BACKOFF_MS = [500, 1000]
export const LISTING_RETRY_AFTER_MAX_MS = 3000
/** A Hermes error worth asking again: a 5xx, `session_db_unavailable`, or no answer at all (no HTTP status). */
export const transientListingError = error => !(Number(error?.status) > 0) || Number(error.status) >= 500 || error?.code === 'session_db_unavailable'

/** `read()` retried on a transient error (see LISTING_TRIES); a 4xx, or the last failure, is thrown. */
export async function readListingWithRetry(read, { tries = LISTING_TRIES, backoffMs = LISTING_BACKOFF_MS, sleep = ms => new Promise(r => setTimeout(r, ms)), log = () => {} } = {}) {
  for (let attempt = 1; ; attempt++) {
    try { return await read() } catch (error) {
      if (attempt >= tries || !transientListingError(error)) throw error
      const base = backoffMs[Math.min(attempt - 1, backoffMs.length - 1)] ?? 0
      const wait = Math.min(LISTING_RETRY_AFTER_MAX_MS, retryDelaySeconds(String(error?.retryAfter ?? ''), base / 1000) * 1000)
      log(`chat listing failed (${error?.message || error}); trying again in ${Math.round(wait)} ms`)
      await sleep(wait)
    }
  }
}
const MAX_CLEARED = 2000

// Issue 812 (James, 3 Dec 2026: "give me buttons for those next time ... Don't make me type the words"): reply buttons
// are on for every owner (reply-buttons.mjs), so the catch-up answers are buttons, not a typed "clear or clear except N".
// Step one ends with this one row under the Clear all list; the owner's tap comes back as "Tapped Clear all · Clear all".
export const CLEAR_GROUP = 'Clear all'
export const CLEAR_BUTTONS = `[WIZARD_BUTTONS_V1]${JSON.stringify({ group: CLEAR_GROUP, buttons: [{ id: 'clear', label: 'Clear all' }, { id: 'keep', label: 'Keep some' }] })}[/WIZARD_BUTTONS_V1]`

// Issue 892: the prompt's app step. A main agent with no `wizard` gateway (Agent Service WIZARD_AGENT_BRIDGE=gateway or
// off) has no app tools, so its catch-up leaves this step out instead of sending it looking for tools that aren't there.
const APP_STEP = ' Then list my installed apps and, for each one that has tools for reading my data, check whether anything there is waiting on me: messages or drafts to send, mail that needs an answer, tasks or items that name me, bills, offers or deadlines coming up. Skip apps with nothing for me without mentioning them.'
// The prompt's step-two lines, repeated on the turns that answer the catch-up (issue 1062).
const STEP_TWO = [
  'Step two, after I answer: the needs-you items in batches of up to 3, one app at a time. Each is one numbered line with a bold short name, two sentences of real context, and a yes/no question with your pick in italics, then directly under it one button row whose group is that short name: your pick first, the other answer, and "Not now" (for example [WIZARD_BUTTONS_V1]{"group":"Sam\'s invoice","buttons":[{"id":"pay","label":"Pay it"},{"id":"skip","label":"Don\'t pay"},{"id":"later","label":"Not now"}]}[/WIZARD_BUTTONS_V1]).',
  'Act only on what I say yes to, then show the next batch. Never send, archive, pay or reply without my yes.',
]
// Miguel's prompt (the issue's baseline; James, 26 Nov: "could be our baseline and you would just be adding the agent
// inbox to it"), verbatim except where issue 812 swapped the typed answers for buttons.
export const BASELINE_PROMPT = [
  `Catch me up. First, look at my recent Wizard chats (last 7 days, not archived) and keep the ones whose last reply is waiting on me or finished but not archived; read each one's last reply and my last message before describing it.${APP_STEP} Check the source before calling anything open or stuck, and never describe something you haven't read.`,
  'Answer in two steps, phone-friendly, no tables or headings, only bold app names and numbered lines, as short as possible.',
  'Step one: one "Clear all" list of things that need nothing from me (finished chats to archive, chatter or promos to mark read, obvious approvals), numbered continuously across apps, bulk items as one count line. Videos and links people sent me go on a separate "to watch" line and stay unread.',
  `End step one with this one button row on its own line, directly under the Clear all list, and nothing after it (never ask me to reply or type "clear"):\n${CLEAR_BUTTONS}`,
  ...STEP_TWO,
].join('\n')
/** Issue 892: the same prompt for a main agent without app tools: no app step. */
export const CHATS_ONLY_PROMPT = BASELINE_PROMPT.replace(APP_STEP, '')

// "catch me up" said or typed on its own: an optional greeting or "please" around it, punctuation, any case.
const PHRASE = /^\s*(?:(?:hey|hi|ok(?:ay)?)[\s,]+)?(?:wizard[\s,]+)?(?:(?:please|can you|could you|would you)\s+)?catch\s+me\s+up(?:[\s,]+(?:please|wizard))*[\s.!?]*$/iu
export const isCatchUpPhrase = text => typeof text === 'string' && text.length <= 80 && PHRASE.test(text)
// The owner's whole answer is Clear all: the button's tap, or the same words typed. Anything more ("clear except ...") is
// the agent's to read.
const CLEAR_ALL = /^\s*(?:tapped\s+clear all\s*·\s*clear all|(?:(?:yes|yep|yeah|ok|okay|sure)[\s,.!]+)?(?:please\s+)?clear(?:\s+(?:it|them|this|these|everything))?(?:\s+all)?(?:\s+of\s+(?:it|them))?(?:[\s,]+please)?)[\s.!]*$/iu
export const isClearAll = text => typeof text === 'string' && text.length <= 80 && CLEAR_ALL.test(text)
/** The phrases that start a catch-up: "catch me up", and "signal sweep" as its alias. */
export const startsCatchUp = text => isCatchUpPhrase(text) || isSweepPhrase(text)

const clip = (value, max) => {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text
}
// Wizard's hidden markers ([WIZARD_STATUS_V1]...[/WIZARD_STATUS_V1] and the like) never reach the note.
const visible = text => String(text ?? '').replace(/\[WIZARD_[A-Z0-9_]+\][\s\S]*?\[\/WIZARD_[A-Z0-9_]+\]/gu, ' ').replace(/\[WIZARD_[A-Z0-9_]+\][\s\S]*$/u, ' ')
const textOf = content => {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(part => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '')).filter(Boolean).join('\n')
  return ''
}
const count = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`
const split = chats => { const waiting = chats.filter(c => c.waiting).length; return { waiting, finished: chats.length - waiting } }
const seconds = value => {
  const n = Number(value)
  if (Number.isFinite(n) && n > 0) return n > 1e12 ? n / 1000 : n
  const t = Date.parse(String(value ?? ''))
  return Number.isFinite(t) ? t / 1000 : 0
}
const ago = (ms, now) => {
  const minutes = Math.max(0, Math.round((now - ms) / 60000))
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  if (minutes < 1440) return `${Math.round(minutes / 60)} h ago`
  return `${Math.round(minutes / 1440)} days ago`
}

/** The last owner message and last reply of one chat page (`{data|messages|items}`), newest last or first. */
export function lastTurns(page) {
  const rows = (['data', 'messages', 'items'].map(k => page?.[k]).find(Array.isArray) || [])
    .filter(row => row && (row.role === 'user' || row.role === 'assistant') && textOf(row.content).trim())
    .map((row, index) => ({ row, index, at: seconds(row.timestamp ?? row.created_at) }))
    .sort((a, b) => a.at - b.at || a.index - b.index)
  const last = rows.at(-1)
  const lastOf = role => rows.filter(r => r.row.role === role).at(-1)
  const reply = lastOf('assistant'), mine = lastOf('user')
  return {
    // A chat whose newest message is the owner's is still with the agent: not waiting on him, not finished.
    answered: last?.row.role === 'assistant',
    reply: reply ? clip(visible(textOf(reply.row.content)), EXCERPT) : '',
    status: reply ? parseStatus(textOf(reply.row.content)) : null,
    mine: mine ? clip(visible(textOf(mine.row.content)), EXCERPT) : '',
    at: last?.at || 0,
  }
}

const isWaitingRecord = r => (r.kind === 'needs_you' || r.kind === 'confirm') && (r.state === 'new' || r.state === 'surfaced')
const isFinishedRecord = r => (r.kind === 'result' || r.kind === 'fyi' || r.kind === 'note') && (r.state === 'new' || r.state === 'surfaced')
const byNewest = (a, b) => (b.updated_at || 0) - (a.updated_at || 0) || String(a.id).localeCompare(String(b.id))

// Issue 710: a Sent thread is finished when the last word is the agent's and it waits on nothing from the owner.
const finishedTurns = turns => Boolean(turns?.answered) && turns.status?.state !== 'needs_you' && turns.status?.state !== 'check'

// Smart inbox on (wizard/smart-inbox): "not in Inbox" is the shell's own rule, mirrored here from the same facts (wizard-ux
// web/core/chats-list-model.js smartPlace, issues 1883, 1927 and 1977): his newest Sent row (the Sent log's view of it)
// and the last reply. A finished answer to his words is Inbox unless they wanted no answer, set a reminder that has not
// fired, or went to the background or a command; a thread with no Sent row is Sent unless it is a delivery he set up
// (a scheduled run or a pinned thread). The shell has no row for a thread past the chat listing, so that one is Sent.
const TAPS = /\[WIZARD_TAPS_V1\]/u
const SILENT = /^\s*\[SILENT\]/iu
const REMIND = /\bremind me\b/iu
const FIRED_AFTER_MS = 5 * 60_000
const ASK_WORDS = /\b(?:answer me|tell me|let me know|get back to me|ping me|update me|keep me posted|what do you think)\b/iu
const ACK_WORDS = ['thank you so much', 'thank you', 'thanks a lot', 'sounds good', 'no worries', 'all good', 'got it', 'very much', 'so much', 'a lot', 'ok', 'okay', 'k', 'kk', 'thanks', 'thank', 'thx', 'ty', 'cheers',
  'great', 'perfect', 'nice', 'cool', 'awesome', 'good', 'np', 'lovely', 'brilliant', 'excellent', 'noted', 'ta', 'alright', 'many']
const ACK_MARKS = /[\p{Extended_Pictographic}\u200d\ufe0f\u{1F3FB}-\u{1F3FF}!.,;:~-]/gu
function ackOnly(text) {
  let t = String(text || '').replace(ACK_MARKS, ' ').toLowerCase().split(/\s+/u).filter(Boolean).join(' ')
  while (t) {
    const w = ACK_WORDS.find(a => t === a || t.startsWith(`${a} `))
    if (!w) return false
    t = t.slice(w.length).trim()
  }
  return true
}
const firstRule = r => String((Array.isArray(r?.rules_matched) && r.rules_matched[0]) || '')
const shouldReply = r => (typeof r?.corrected?.should_reply === 'boolean' ? r.corrected.should_reply : undefined)
const noAnswer = r => {
  if (!r || shouldReply(r) === false || /^no_reply:/u.test(firstRule(r))) return true
  const t = String(r.text || '').trim()
  return !t || TAPS.test(t) || ackOnly(t)
}
const askedForAnswer = r => {
  if (!r || r.quiet === true) return false
  if (shouldReply(r) !== undefined) return shouldReply(r)
  const first = firstRule(r)
  if (/^no_reply:/u.test(first)) return false
  if (/^wants_reply:/u.test(first) || first === 'short_question' || first === 'question' || (r.route === 'thread' && first === 'voice')) return true
  const t = String(r.text || '')
  return t.includes('?') || ASK_WORDS.test(t)
}
const reminderSet = r => r?.route === 'reminder' || r?.would_route === 'reminder' || REMIND.test(String(r?.text || ''))
/** Smart inbox: 'inbox' or 'sent' for a finished, listed thread. `last` is his newest Sent row (sent log view) or null,
 *  `turns` the thread's lastTurns, `delivery` a scheduled run or a pinned thread, `started` a thread his project opened
 *  (wizard-ux issue 3349). Pure. */
export function smartPlace({ last = null, turns = null, delivery = false, answers = false, started = false } = {}) {
  if (last?.state === 'failed') return 'inbox'
  // Issue 962 (Answers in Inbox, wizard/answers-in-inbox): a readable reply the agent marked as the answer to his own
  // question is Inbox (wizard-ux smartPlace, same switch).
  if (answers === true && turns?.answered && turns.status?.answer === true && ['done', 'fyi'].includes(turns.status.state) && !SILENT.test(turns.reply || '')) return 'inbox'
  if (last && ['done', 'needs_you'].includes(last.state) && !noAnswer(last) && askedForAnswer(last)) return 'inbox'
  const readable = !SILENT.test(turns?.reply || '') && (!turns?.status || ['done', 'fyi'].includes(turns.status.state))
  if (!readable) return 'sent'
  if (!last) return delivery || started ? 'inbox' : 'sent'
  if (last.state !== 'done' && last.state !== 'needs_you') return 'sent'
  const after = (seconds(turns?.at) - seconds(last.at)) * 1000
  if ((reminderSet(last) || delivery) && after > FIRED_AFTER_MS) return 'inbox'
  if (noAnswer(last) || reminderSet(last) || ['dump', 'command'].includes(last.route)) return 'sent'
  return 'inbox'
}
// Issue 710: on the Sent line only when the Sent tab shows it (Smart inbox on: not in Inbox).
const inSentTab = (row, listed, turns) => !(row?.smart && listed && smartPlace({ last: row.last || null, turns, delivery: Boolean(row.delivery), answers: row.answers === true, started: row.started === true }) === 'inbox')

function emptyState() { return { schema: 1, last: null, history: [], shown_records: {}, deferred: { chats: {}, items: [] }, cleared: {}, kept_records: {}, applied: [] } }

/**
 * The catch-up store and builder. `inbox` is the AgentInboxStore (or null when the agent inbox is off), `readChats`
 * lists the main agent's chats (rows with id, title, last_active, archived), `readTurns(id)` reads one chat's newest
 * page, `archiveChat(id)` archives one chat the way the shell's Archive does, `skipThreads()` names threads that are
 * never part of a catch-up (Daily, Alerts).
 * Issue 710 (`sentOn()` true): `readSent()` lists the threads Sent shows, any age, as rows `{ id, title, at (ms),
 * listed, archived, hidden, snoozed, working, smart, last, delivery }` (`listed`: inside the chat listing the shell
 * reads; `archived` is only known for those; `smart`: Smart inbox is on, `last` his newest Sent row, `delivery` a
 * scheduled or pinned thread), and `readSession(id)` reads one unlisted thread's Hermes row (null when it is gone).
 * Issue 1062: `chatNow(id)` tells a chat's `{ snoozedAt (ms, 0 when not), working }` right now, Sent log or not.
 * Issue 891 (`readListing()` given): one chat listing per catch-up, read with a retry (readListingWithRetry), shared
 * by both reads: `readChats(listing)` and `readSent(listing)` get `listing()`, which resolves to its rows.
 */
export function createCatchUp({ statePath = '', now = Date.now, inbox = null, readChats, readTurns, archiveChat, skipThreads = () => [], sentOn = () => false, readSent = async () => [], readSession = async () => null, chatNow = () => ({}), readListing = null, sleep = undefined, readBudgetMs = READ_BUDGET_MS, clock = () => performance.now(), clearWaitMs = CLEAR_WAIT_MS, appTools = true, log = line => console.warn(`[catch-up] ${line}`) } = {}) {
  let state = emptyState()
  if (statePath && existsSync(statePath)) {
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
      if (parsed?.schema === 1) state = { ...emptyState(), ...parsed, deferred: { chats: { ...(parsed.deferred?.chats || {}) }, items: Array.isArray(parsed.deferred?.items) ? parsed.deferred.items : [] },
        kept_records: { ...(parsed.kept_records || {}) }, applied: Array.isArray(parsed.applied) ? parsed.applied : [],
        cleared: parsed.cleared && typeof parsed.cleared === 'object' && !Array.isArray(parsed.cleared) ? parsed.cleared : {} }
    } catch { /* an unreadable file starts empty; its bytes stay on disk until the next write */ }
  }
  const save = () => {
    if (!statePath) return
    mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 })
    atomicStoreWrite(statePath, JSON.stringify(state))
  }
  const pruneDeferred = t => {
    state.deferred.items = state.deferred.items.filter(item => t - (item.at || 0) < DEFERRED_KEEP_MS).slice(-MAX_DEFERRED)
    for (const [id, entry] of Object.entries(state.deferred.chats)) if (t - (entry.at || 0) >= DEFERRED_KEEP_MS) delete state.deferred.chats[id]
  }

  /** The chats a catch-up lists: answered (not still with the agent), last 7 days, not archived, not Daily/Alerts,
   *  not the catch-up thread itself, not deferred (unless a newer reply came since). Newest first. */
  async function chats(threadId, t, listing, deadline) {
    let rows = []
    try { rows = await readChats(listing) } catch (error) { log(`chats unreadable: ${error?.message || error}`); return { list: [], unread: [], failed: true } }
    // Earlier catch-up threads are the catch-up itself, never something it reports.
    const skip = new Set([threadId, ...(state.history || []).map(h => h.thread_id), ...(skipThreads() || [])])
    const cutoff = t / 1000 - CHAT_DAYS * 86400
    const candidates = (Array.isArray(rows) ? rows : [])
      .filter(row => row?.id && !row.archived && !row.hidden && !skip.has(String(row.id)) && seconds(row.last_active ?? row.updated_at) >= cutoff)
      .sort((a, b) => seconds(b.last_active ?? b.updated_at) - seconds(a.last_active ?? a.updated_at))
    const out = []
    let read = 0
    while (read < candidates.length && read < CHAT_READS && (read < CHAT_READS_SURE || clock() < deadline)) {
      const slice = candidates.slice(read, read + 5)
      read += slice.length
      const batch = await Promise.all(slice.map(async row => {
        try { return { row, turns: lastTurns(await readTurns(String(row.id))) } } catch { return null }
      }))
      for (const item of batch) {
        if (!item?.turns.answered) continue
        const id = String(item.row.id)
        const at = item.turns.at || seconds(item.row.last_active)
        const deferred = state.deferred.chats[id]
        if (deferred && at <= (deferred.last_at || 0)) continue
        const waiting = item.turns.status?.state === 'needs_you' || item.turns.status?.state === 'check'
        out.push({ id, title: clip(item.row.title || item.turns.mine || 'Untitled chat', 80), at, waiting,
          ask: clip(item.turns.status?.ask || '', 160), mine: item.turns.mine, reply: item.turns.reply })
      }
    }
    const unread = candidates.slice(read).filter(row => { const d = state.deferred.chats[String(row.id)]; return !(d && seconds(row.last_active ?? row.updated_at) <= (d.last_at || 0)) })
      .map(row => ({ id: String(row.id), title: clip(row.title || 'Untitled chat', 80), listed: true }))
    return { list: out, unread, failed: false }
  }

  const isOn = () => { try { return sentOn() === true } catch { return false } }
  /** Issue 710: the finished threads in Sent, any age, newest first: not archived, hidden, snoozed or running, not
   *  waiting on the owner (his message is the newest, or the last reply needs him or asks for a check), not Daily/Alerts
   *  or a catch-up, not kept or deferred (unless it changed since).
   *  `{ list: [{ id, title, at, listed }], unread: [{ id, title, listed }], failed }`. */
  async function sentChats(threadId, deadline = Infinity, signal = null, listing = undefined) {
    let rows = []
    try { rows = await readSent(listing) } catch (error) { log(`sent unreadable: ${error?.message || error}`); return { list: [], unread: [], failed: true } }
    const skip = new Set([threadId, ...(state.history || []).map(h => h.thread_id), ...(skipThreads() || [])])
    const seen = new Set()
    const candidates = (Array.isArray(rows) ? rows : [])
      .filter(row => {
        const id = row?.id ? String(row.id) : ''
        if (!id || seen.has(id) || skip.has(id)) return false
        seen.add(id)
        // Back in the listing and not archived (revived, or unarchived by hand): the Sent log shows its sends again.
        if (row.listed && !row.archived && Object.hasOwn(state.cleared, id)) delete state.cleared[id]
        if (row.archived || row.hidden || row.snoozed || row.working) return false
        // A thread the catch-up archived that is still outside the listing has not come back: no read needed.
        if (!row.listed && Object.hasOwn(state.cleared, id) && seconds(row.at) <= seconds(state.cleared[id].at)) return false
        return true
      })
      .sort((a, b) => seconds(b.at) - seconds(a.at))
    // Kept or deferred and unchanged since: skipped without a read.
    const fresh = candidates.filter(row => { const d = state.deferred.chats[String(row.id)]; return !(d && seconds(row.at) <= (d.last_at || 0)) })
    const out = []
    let read = 0
    // Read newest first until SENT_READS finished threads are found; threads that turn out not to be finished never
    // use up the room, but no catch-up reads more than SENT_MAX_READS, nor past its read budget (issue 889).
    while (read < fresh.length && out.length < SENT_READS && read < SENT_MAX_READS && clock() < deadline && !signal?.aborted) {
      const slice = fresh.slice(read, read + 5)
      read += slice.length
      const batch = await Promise.all(slice.map(async row => {
        const id = String(row.id)
        try {
          let title = row.title, listed = row.listed === true, at = seconds(row.at)
          if (!listed) {
            const session = await readSession(id)
            // Archived outside the listing (by hand, or gone): remembered, so it is not read again until it changes.
            if (session?.archived) { state.cleared[id] = { at: now() }; return null }
            if (!session || session.hidden) return null
            title = session.title || title
            at = Math.max(at, seconds(session.last_active ?? session.updated_at))
          }
          return { row, id, title, listed, at, turns: lastTurns(await readTurns(id)) }
        } catch { return null }
      }))
      for (const item of batch) {
        if (!finishedTurns(item?.turns) || !inSentTab(item.row, item.listed, item.turns)) continue
        const at = Math.max(item.at, item.turns.at || 0)
        const deferred = state.deferred.chats[item.id]
        if (deferred && at <= (deferred.last_at || 0)) continue
        if (out.length < SENT_READS) out.push({ id: item.id, title: clip(item.title || item.turns.mine || 'Untitled chat', 80), at, listed: item.listed })
      }
    }
    return { list: out, unread: fresh.slice(read).map(row => ({ id: String(row.id), title: clip(row.title || 'Untitled chat', 80), listed: row.listed === true })), failed: false }
  }

  /** Records new since the last catch-up (never shown, or changed after they were shown), plus every one still open:
   *  `open` the finished ones Clear all covers (not the ones he kept), `asks` the ids of all that wait on him. */
  function records() {
    if (!inbox) return { waiting: [], finished: [], open: [], asks: [], running: 0 }
    // Open states only: archived records stay 30 days and would push old open ones out of the list.
    const all = inbox.list({ state: 'new,surfaced,running,stale', limit: 1000 })
    const open = all.filter(r => isFinishedRecord(r) && !(state.kept_records[r.id] >= (r.updated_at || 0))).sort(byNewest)
    const fresh = r => !Object.hasOwn(state.shown_records, r.id) || (r.updated_at || 0) > state.shown_records[r.id]
    return {
      waiting: all.filter(r => isWaitingRecord(r) && fresh(r)).sort((a, b) => (a.created_at || 0) - (b.created_at || 0) || String(a.id).localeCompare(String(b.id))),
      finished: open.filter(fresh),
      open,
      asks: all.filter(isWaitingRecord).map(r => r.id),
      running: all.filter(r => r.state === 'running' || r.state === 'stale').length,
    }
  }

  /**
   * Build one catch-up for the owner's turn in `threadId`, mark what it shows as seen, and return
   * `{ id, note, nothing_new, chats, records }`. Never sends, archives anything or replies.
   */
  async function compose({ threadId, signal = null }) {
    const t = now()
    const budget = Math.max(0, Number(readBudgetMs) || 0), started = clock(), deadline = started + budget
    pruneDeferred(t)
    const prev = state.last
    // Issue 891: one listing for this build, read once (with its retries) and shared by the chat and Sent reads.
    let shared = null
    const listing = readListing ? () => (shared ??= readListingWithRetry(readListing, { ...(sleep ? { sleep } : {}), log })) : undefined
    const listed = await chats(threadId, t, listing, started + budget / 2)
    // Issue 710 (switch on): every finished chat in Sent is on the one Sent count line, not listed on its own.
    const sent = isOn() ? await sentChats(threadId, deadline, signal, listing) : null
    if (sent) { const inSent = new Set(sent.list.map(c => c.id)); listed.list = listed.list.filter(c => !inSent.has(c.id)) }
    const shownBefore = prev?.chats || {}
    const newChats = listed.list.filter(c => !Object.hasOwn(shownBefore, c.id) || c.at > shownBefore[c.id])
    const oldChats = listed.list.filter(c => !newChats.includes(c))
    const shownChats = newChats.slice(0, CHAT_CAP)
    const sentNew = sent ? sent.list.filter(c => !((prev?.sent || {})[c.id] >= c.at) && !(shownBefore[c.id] >= c.at)) : []
    // Issue 889: a build its caller gave up on (the run already went with the honest note) marks nothing seen.
    if (signal?.aborted) throw new Error('catch-up abandoned')
    const recs = records()
    const waiting = recs.waiting.slice(0, WAITING_CAP), finished = recs.finished.slice(0, DONE_CAP)
    const waitingMore = recs.waiting.length - waiting.length, finishedMore = recs.finished.length - finished.length
    const finishedOld = recs.open.length - recs.finished.length
    const nothingNew = Boolean(prev) && !shownChats.length && !waiting.length && !finished.length && !listed.failed && !sentNew.length && !sent?.failed
    // Marked seen in the same step, so a later catch-up lists them again only when they change. Nothing is archived before
    // his answer (issue 1062): finished and FYI records stay open, and count in every catch-up until he clears or keeps them.
    const marked = Object.fromEntries(finished.map(r => [r.id, r.updated_at || t]))
    for (const r of waiting) {
      const after = inbox?.update(r.id, { caught_up_at: t, ...(r.state === 'new' ? { state: 'surfaced', surfaced_at: t } : {}) })
      if (after) marked[r.id] = after.updated_at
    }
    const id = `catchup_${randomUUID().replaceAll('-', '').slice(0, 20)}`
    const chatMap = Object.fromEntries([...oldChats, ...shownChats].map(c => [c.id, c.at]))
    state.shown_records = Object.fromEntries(Object.entries({ ...state.shown_records, ...marked }).slice(-MAX_SHOWN_RECORDS))
    // Everything Clear all covers, the counted overflow included, and what waits on him (step two).
    const open = { chats: {}, records: Object.fromEntries(recs.open.map(r => [r.id, r.updated_at || 0])), sent: {}, unchecked: {}, waiting: [], asks: recs.asks }
    for (const c of listed.list) if (c.waiting) open.waiting.push({ id: c.id, title: c.title, ask: c.ask, at: c.at }); else open.chats[c.id] = { at: c.at, title: c.title }
    for (const c of sent?.list || []) open.sent[c.id] = c.title
    const known = new Set([...listed.list, ...(sent?.list || [])].map(c => c.id))
    for (const [rows, inSent] of [[listed.unread, false], [sent?.unread || [], true]]) for (const c of rows) if (!known.has(c.id)) { known.add(c.id); open.unchecked[c.id] = { title: c.title, listed: c.listed, sent: inSent } }
    const kept = Object.entries(state.kept_records), openIds = new Set(kept.length ? inbox?.list({ state: 'new,surfaced', limit: 1000 }).map(r => r.id) : [])
    state.kept_records = Object.fromEntries(kept.filter(([id]) => openIds.has(id)))
    state.last = { id, at: t, thread_id: threadId, chats: chatMap, records: Object.keys(marked), answered_at: null, nothing_new: nothingNew, open, done: {}, kept: {},
      ...(sent ? { sent: Object.fromEntries(sent.list.map(c => [c.id, c.at])), sent_unlisted: sent.list.filter(c => !c.listed).map(c => c.id) } : {}) }
    state.history = [{ id, at: t, thread_id: threadId, chats: shownChats.length, records: Object.keys(marked).length, nothing_new: nothingNew }, ...(state.history || [])].slice(0, MAX_HISTORY)
    save()
    const note = catchUpNote({ prev, t, nothingNew, shownChats, moreChats: split(newChats.slice(CHAT_CAP)), oldChats: split(oldChats), unreadChats: listed.unread.length, chatsFailed: listed.failed,
      waiting, waitingMore, finished, finishedMore, finishedOld, running: recs.running, inboxOn: Boolean(inbox), deferred: state.deferred.items, sent, appTools })
    return { id, note, nothing_new: nothingNew, chats: shownChats.map(c => c.id), records: Object.keys(marked), ...(sent ? { sent: sent.list.map(c => c.id) } : {}) }
  }

  /** An owner turn in a thread: once he answers in the latest catch-up's thread, clear and defer may act on it. */
  function ownerTurn(threadId, text = '') {
    const last = state.last
    if (!last || last.thread_id !== threadId || startsCatchUp(String(text))) return false
    if (now() - last.at > ANSWER_WINDOW_MS) return false
    last.answered_at = now()
    save()
    return true
  }

  const refuse = text => ({ isError: true, content: [{ type: 'text', text }] })
  const okText = text => ({ content: [{ type: 'text', text }] })
  const answered = () => {
    const last = state.last
    if (!last) return 'There is no catch-up yet. Only act after a catch-up and the owner\'s yes.'
    if (!last.answered_at || last.answered_at < last.at) return 'The owner has not answered this catch-up yet. Show it and wait for his answer (his tap on Clear all or Keep some, or a typed clear, a yes, or not now); never clear or defer anything before he says so.'
    if (now() - last.at > ANSWER_WINDOW_MS) return 'That catch-up is more than a day old. Run a new catch-up first.'
    return ''
  }
  const ids = (value, max = 1000) => (Array.isArray(value) ? [...new Set(value.filter(v => typeof v === 'string' && v && v.length <= 180))].slice(0, max) : [])
  const has = (map, id) => Boolean(map) && Object.hasOwn(map, id)

  // --- Issue 1062: what Clear all covers in the latest catch-up, and what of it is still open.
  const isOpenChat = (last, id) => has(last.open?.chats, id) || has(last.open?.unchecked, id)
  const waitingChat = (last, id) => (last.open?.waiting || []).find(c => c.id === id)
  /** The moment (seconds) a listed chat was seen at; an unread one counts as seen when the catch-up was made. */
  const openAt = (last, id) => last.open?.chats?.[id]?.at ?? last.sent?.[id] ?? waitingChat(last, id)?.at ?? last.at / 1000
  /** `[{ id, kind: record|chat|sent|unchecked, title }]`, without what was cleared, kept or deferred since. */
  function openItems(last) {
    const open = last.open || {}
    const left = id => !has(last.done, id) && !has(last.kept, id)
    return [
      ...Object.keys(open.chats || {}).filter(left).map(id => ({ id, kind: 'chat', title: open.chats[id].title })),
      ...Object.keys(open.records || {}).filter(left).map(id => ({ id, kind: 'record', record: inbox?.get(id) })).filter(r => r.record && isFinishedRecord(r.record)).map(({ id, kind, record }) => ({ id, kind, title: clip(record.title, 80) })),
      ...Object.keys(open.sent || {}).filter(left).map(id => ({ id, kind: 'sent', title: open.sent[id] })),
      ...Object.keys(open.unchecked || {}).filter(left).map(id => ({ id, kind: 'unchecked', title: open.unchecked[id].title })),
    ]
  }
  /** The owner keeps these: Clear all leaves them, and later catch-ups offer them again only once they change. */
  function keepItems(last, keep, t) {
    const sent = [], other = []
    for (const id of keep) {
      const isSent = has(last.sent, id)
      if (has(last.open?.records, id)) { state.kept_records[id] = inbox?.get(id)?.updated_at ?? t; other.push(id) }
      else if (isSent || isOpenChat(last, id)) { state.deferred.chats[id] = { at: t, last_at: openAt(last, id) }; (isSent ? sent : other).push(id) }
      else continue
      last.kept = { ...last.kept, [id]: 1 }
    }
    return `${sent.length ? ` Kept in Sent: ${sent.join(', ')}.` : ''}${other.length ? ` Kept: ${other.join(', ')}.` : ''}`
  }

  /** Is this chat still what the catch-up showed? 'ok', 'gone' (archived or deleted since), 'changed' (running, snoozed,
   *  waiting on him or a new reply) or, for one the catch-up never read, 'open' (not finished: it stays). */
  async function checkChat(last, { id, kind }, rows) {
    const row = rows?.get(id)
    const unread = kind === 'unchecked' ? last.open.unchecked[id] : null
    const needsRow = kind === 'sent' || unread?.sent
    const no = unread ? 'open' : 'changed'
    if (row?.archived) return 'gone'
    if (needsRow && !row) return no
    if (row && (row.hidden || row.working || (kind !== 'chat' && row.snoozed))) return no
    // A listed chat may have been snoozed all along; only a snooze since the catch-up keeps it.
    const current = chatNow(id)
    if (current.working || current.snoozedAt > last.at) return no
    if (unread && !unread.listed) {
      const session = await readSession(id)
      if (session?.archived) { state.cleared[id] = { at: now() }; return 'gone' }
      if (!session || session.hidden) return 'gone'
    }
    const turns = lastTurns(await readTurns(id))
    if (!finishedTurns(turns) || (needsRow && !inSentTab(row, row.listed === true, turns)) || (turns.at || 0) > seconds(openAt(last, id))) return no
    return 'ok'
  }
  const sentRows = async () => new Map((await readSent() || []).map(row => [String(row?.id), row]))
  const markDone = (last, id) => { last.done = { ...last.done, [id]: 1 } }
  const trimCleared = () => {
    const clearedIds = Object.keys(state.cleared)
    if (clearedIds.length > MAX_CLEARED) for (const id of clearedIds.slice(0, clearedIds.length - MAX_CLEARED)) delete state.cleared[id]
  }

  // One Clear all at a time per catch-up: a second one while it runs joins it (its `keep` counts at once).
  let clearing = null
  function clearEverything(last) {
    if (clearing?.last === last && !clearing.finished) return clearing
    const job = clearing = { last, finished: false, left: 0, chats: 0, sent: 0, records: 0, changed: [], failed: [] }
    const items = openItems(last)
    // The records first, in one write.
    const fresh = [], records = items.filter(i => i.kind === 'record')
    for (const item of records) if ((inbox.get(item.id)?.updated_at || 0) > last.open.records[item.id]) job.changed.push(item); else fresh.push(item.id)
    for (const id of inbox?.archiveMany(fresh) || []) { markDone(last, id); state.shown_records[id] = inbox.get(id)?.updated_at ?? now(); job.records += 1 }
    save()
    const chatItems = items.filter(i => i.kind !== 'record')
    job.left = chatItems.length
    const one = async (item, rows) => {
      if (has(last.kept, item.id) || has(last.done, item.id)) return
      try {
        const verdict = await checkChat(last, item, rows)
        if (verdict === 'gone') { markDone(last, item.id); return }
        if (verdict !== 'ok') { if (verdict === 'changed') job.changed.push(item); return }
        if (has(last.kept, item.id)) return
        await archiveChat(item.id)
        markDone(last, item.id)
        const inSent = item.kind === 'sent' || last.open.unchecked[item.id]?.sent === true
        job[inSent ? 'sent' : 'chats'] += 1
        // A Sent thread outside the listing: the shell can't see it archived, so the Sent log leaves its sends out.
        if ((last.sent_unlisted || []).includes(item.id) || last.open.unchecked[item.id]?.listed === false) state.cleared[item.id] = { at: now() }
      } catch (error) { log(`clear all: ${item.id}: ${error?.message || error}`); job.failed.push(item) }
    }
    job.promise = (async () => {
      if (!chatItems.length) return
      let rows = null
      if (isOn()) { try { rows = await sentRows() } catch (error) { log(`sent unreadable: ${error?.message || error}`) } }
      for (let i = 0; i < chatItems.length; i += 5) {
        await Promise.all(chatItems.slice(i, i + 5).map(item => one(item, rows)))
        job.left = Math.max(0, chatItems.length - i - 5)
        trimCleared()
        save()
      }
    })().catch(error => log(`clear all stopped: ${error?.message || error}`)).finally(() => { job.finished = true })
    return job
  }
  const names = list => `${list.slice(0, 20).map(i => `"${i.title}" (${i.id})`).join(', ')}${list.length > 20 ? ` and ${list.length - 20} more` : ''}`
  /** Clear all of the latest catch-up; answers within `clearWaitMs`, with what is left going on in the background. */
  async function clearAll(last) {
    const job = clearEverything(last)
    let timer
    await Promise.race([job.promise, new Promise(done => { timer = setTimeout(done, clearWaitMs) })])
    clearTimeout(timer)
    const parts = [job.chats ? count(job.chats, 'chat') : '', job.records ? count(job.records, 'agent inbox record') : '', job.sent ? `${count(job.sent, 'chat')} in Sent` : ''].filter(Boolean)
    return `Cleared ${job.chats + job.records + job.sent}${parts.length ? `: ${parts.join(', ')}` : ''}.`
      + (job.finished ? '' : ` The Wizard Agent Service goes on clearing the other ${job.left} by itself; do not call this again for them.`)
      + (job.changed.length ? ` Not cleared, changed since the catch-up (running, snoozed, waiting on him or a new reply): ${names(job.changed)}.` : '')
      + (job.failed.length ? ` Not cleared, could not be read or archived: ${names(job.failed)}.` : '')
  }

  async function clear(args) {
    const why = answered()
    if (why) return refuse(why)
    const last = state.last
    const all = args.all === true
    const sentShown = isOn() && last.sent ? last.sent : null
    const keepIds = ids(args.keep, MAX_KEEP)
    if (all) {
      if (!last.open) return refuse('That catch-up was made before an update of WizardOS and does not know everything it counted. Run a new catch-up first; nothing was cleared.')
      // A keep that can't be matched would clear what he asked to keep: nothing is cleared then.
      if (args.keep != null && (!Array.isArray(args.keep) || args.keep.length > MAX_KEEP || args.keep.some(v => typeof v !== 'string' || !v || v.length > 180))) return refuse('keep must be a list of ids from this catch-up. Nothing was cleared.')
      const unknown = keepIds.filter(id => !has(last.chats, id) && !has(last.sent, id) && !isOpenChat(last, id) && !has(last.open.records, id) && !waitingChat(last, id) && !(last.open.asks || []).includes(id))
      if (unknown.length) return refuse(`Nothing was cleared: keep takes ids from this catch-up, and these are not in it: ${unknown.slice(0, 20).map(id => clip(id, 60)).join(', ')}. Use the ids on the list of open items that came with the owner's answer.`)
    }
    const keep = new Set(keepIds.filter(id => has(sentShown, id) || isOpenChat(last, id) || has(last.open?.records, id)))
    // Issue 710: `sent: true` is every finished chat in Sent this catch-up offered, except the ones in `keep`.
    const sentIds = sentShown && args.sent === true && !all ? Object.keys(sentShown).filter(id => !keep.has(id)) : []
    // A Sent thread is checked again right before it is archived: one that runs, waits on him, was snoozed or got a new
    // reply since the catch-up showed it stays.
    let sentNow = null
    const changedSince = async chat => {
      if (has(last.chats, chat) || has(last.open?.chats, chat) || waitingChat(last, chat)) return false
      const kind = has(sentShown, chat) ? 'sent' : 'unchecked'
      try {
        if (isOn()) sentNow ??= await sentRows()
        return await checkChat(last, { id: chat, kind }, sentNow) !== 'ok'
      } catch { return true }
    }
    const chatIds = [...new Set([...ids(args.chats), ...sentIds])].filter(id => !keep.has(id)), recordIds = ids(args.records).filter(id => !keep.has(id))
    if (!all && !chatIds.length && !recordIds.length && !keep.size) return refuse(sentShown ? 'Name the chats (ids) and/or agent inbox records (ids) the owner said yes to clearing, all: true for everything the catch-up counted, or sent: true for the finished chats in Sent.' : 'Name the chats (ids) and/or agent inbox records (ids) the owner said yes to clearing, or all: true for everything the catch-up counted.')
    const shownRecords = new Set(Object.keys(state.shown_records))
    const done = [], skipped = []
    const t = now()
    // "clear except N": a kept item is not offered again until it changes.
    const kept = keepItems(last, keep, t)
    for (const chat of chatIds) {
      if (!has(last.chats, chat) && !has(sentShown, chat) && !isOpenChat(last, chat) && !waitingChat(last, chat)) { skipped.push(`${chat} (not in this catch-up)`); continue }
      if (await changedSince(chat)) { skipped.push(`${chat} (changed since the catch-up: running, waiting on him or a new reply)`); continue }
      try {
        await archiveChat(chat); done.push(`chat ${chat}`)
        markDone(last, chat)
        // A Sent thread outside the listing: the shell can't see it archived, so the Sent log leaves its sends out.
        if (sentShown && (last.sent_unlisted || []).includes(chat)) state.cleared[chat] = { at: t }
      } catch (error) { skipped.push(`${chat} (archive failed: ${clip(error?.message || 'error', 60)})`) }
    }
    trimCleared()
    for (const record of recordIds) {
      if ((!shownRecords.has(record) && !has(last.open?.records, record) && !(last.open?.asks || []).includes(record)) || !inbox) { skipped.push(`${record} (not in a catch-up)`); continue }
      const after = inbox.patch(record, { action: 'archive' })
      if (after) { done.push(`record ${record}`); markDone(last, record); state.shown_records[record] = after.updated_at } else skipped.push(`${record} (not found)`)
    }
    save()
    const named = !all || chatIds.length || recordIds.length ? `Cleared ${done.length}${done.length ? `: ${done.join(', ')}` : ''}.` : ''
    return okText(`${[named, all ? await clearAll(last) : ''].filter(Boolean).join(' ')}${kept}${skipped.length ? ` Not cleared: ${skipped.join('; ')}.` : ''}`)
  }

  /** His answer may be acted on in this thread now (it is the latest catch-up's, he answered, within a day). */
  const answering = threadId => Boolean(state.last?.open) && state.last.thread_id === threadId && !answered()

  /** Issue 1062: the open items with their ids for a turn after his answer, since the catch-up's own note is gone by
   *  then. '' before his answer, in any other thread and once nothing is left. */
  function answerNote(threadId) {
    if (!answering(threadId)) return ''
    const last = state.last
    const items = openItems(last)
    const gone = id => has(last.done, id) || has(last.kept, id)
    const waiting = [...(last.open.waiting || []).filter(c => !gone(c.id)).map(c => `- id ${c.id} | chat | "${c.title}"${c.ask ? ` | ${c.ask}` : ''}`),
      ...(last.open.asks || []).filter(id => !gone(id)).map(id => inbox?.get(id)).filter(r => r && isWaitingRecord(r)).map(recordLine)]
    const error = last.reply_error || ''
    if (!items.length && !waiting.length && !error) return ''
    const busy = clearing?.last === last && !clearing.finished
    if (error) { delete last.reply_error; save() } // said once
    const out = ['Catch me up, continued: the owner is answering the catch-up above. Its open items, with the ids to act on (never show him an id):']
    if (error) out.push(`Your last catch_up line was not carried out: ${error} Tell him, and send it again if he still wants it.`)
    if (busy) out.push('The Wizard Agent Service is clearing the Clear all list right now; the items below are the ones not reached yet.')
    out.push(`Clear all covers (${items.length}):`, ...(items.length ? [] : ['- None left.']))
    const place = { chat: 'chat', record: 'agent inbox', sent: 'chat in Sent', unchecked: 'older chat, not read' }
    for (const item of items.slice(0, ANSWER_ITEMS)) out.push(`- id ${item.id} | "${item.title}" | ${place[item.kind]}`)
    if (items.length > ANSWER_ITEMS) out.push(`- and ${items.length - ANSWER_ITEMS} more not named here (Clear all clears them too). If he wants to keep something you can't find above, say so and ask before clearing.`)
    out.push(`Waiting on him, for step two (${waiting.length}):`, ...(waiting.length ? waiting.slice(0, ANSWER_WAITING) : ['- None.']))
    if (waiting.length > ANSWER_WAITING) out.push(`- and ${waiting.length - ANSWER_WAITING} more.`)
    out.push(...STEP_TWO, '', appTools ? TOOL_ACTING : NO_TOOLS_ACTING)
    return out.join('\n')
  }

  /** Issue 1062, a main agent without the tool: his plain Clear all is done here, before the agent's turn, and the turn is
   *  told what happened. null when there is nothing for the Service to do (the agent has the tool, or it is no Clear all). */
  function serviceClear(threadId, text) {
    if (appTools || !isClearAll(text) || !answering(threadId)) return null
    return clear({ all: true }).then(result => `Catch me up: the owner chose Clear all, and the Wizard Agent Service ${result.isError ? 'could not do it' : 'has done it for you'}. ${result.content[0].text} Tell him in one short line (counts, never ids), then show step two.`)
  }

  /** Issue 1062, a main agent without the tool: carry out the `catch_up` field of its finished reply's status line, once
   *  per run: {"clear":"all"|[ids],"keep":[ids],"defer":[chat ids]}. The same rules as the tool: only after his answer. */
  async function applyReply(threadId, runId, output) {
    if (appTools || !runId || state.last?.thread_id !== threadId) return null
    const asked = parseStatusCatchUp(output)
    if (!asked || state.applied.includes(runId)) return null
    // Remembered also when refused, so a reply from before his answer is never carried out by a later read of that run.
    state.applied = [...state.applied, runId].slice(-MAX_APPLIED)
    save()
    const last = state.last, results = []
    if (Array.isArray(asked.defer) && asked.defer.length) results.push(defer({ chats: asked.defer }))
    if (asked.clear === 'all') results.push(await clear({ all: true, keep: asked.keep }))
    else if (Array.isArray(asked.clear) && asked.clear.length) {
      const isRecord = id => String(id).startsWith('inbox_')
      results.push(await clear({ chats: asked.clear.filter(id => !isRecord(id)), records: asked.clear.filter(isRecord), keep: asked.keep }))
    }
    if (!results.length) return null
    const errors = results.filter(r => r.isError).map(r => r.content[0].text)
    if (errors.length) last.reply_error = errors.join(' '); else delete last.reply_error
    save()
    log(`${threadId}: answer carried out: ${results.map(r => r.isError ? 'refused' : r.content[0].text.split(':')[0]).join(', ')}`)
    return results
  }

  function defer(args) {
    const why = answered()
    if (why) return refuse(why)
    const last = state.last
    const t = now()
    const chatIds = ids(args.chats)
    const items = (Array.isArray(args.items) ? args.items : []).map(item => clip(item, 120)).filter(Boolean).slice(0, 20)
    if (!chatIds.length && !items.length) return refuse('Name the chats (ids) and/or the other items (short labels, e.g. "Mail: Sam\'s invoice") the owner said not now to.')
    const done = [], skipped = []
    for (const chat of chatIds) {
      const sentAt = isOn() && last.sent && Object.hasOwn(last.sent, chat) ? last.sent[chat] : isOpenChat(last, chat) || waitingChat(last, chat) ? openAt(last, chat) : null
      if (!Object.hasOwn(last.chats || {}, chat) && sentAt == null) { skipped.push(`${chat} (not in this catch-up)`); continue }
      state.deferred.chats[chat] = { at: t, last_at: Object.hasOwn(last.chats || {}, chat) ? last.chats[chat] : sentAt }
      last.kept = { ...last.kept, [chat]: 1 }
      done.push(`chat ${chat}`)
    }
    for (const label of items) {
      if (!state.deferred.items.some(item => item.label.toLowerCase() === label.toLowerCase())) state.deferred.items.push({ label, at: t })
      done.push(`"${label}"`)
    }
    pruneDeferred(t)
    save()
    return okText(`Deferred ${done.length}: later catch-ups skip ${done.join(', ') || 'nothing'} (a deferred chat comes back when it gets a new reply).${skipped.length ? ` Not deferred: ${skipped.join('; ')}.` : ''}`)
  }

  // Issue 710 (switch on): clear also takes `sent` and `keep` for the finished chats in Sent.
  const SENT_TOOL_TEXT = ' sent: true clears only the finished chats in Sent the catch-up offered.'
  const SENT_PROPS = {
    sent: { type: 'boolean', description: 'Clear only: true archives every finished chat in Sent this catch-up offered (all: true includes them).' },
  }
  const TOOL = {
    name: CATCH_UP_TOOL,
    description: '[WizardOS] Act on the owner\'s answer to a catch-up ("catch me up"), only after he answered it and only on what he said yes to. action clear: archive the chats (ids from the catch-up) and agent inbox records (ids) he cleared, the same way Archive in Chats does (snoozes clear too); all: true clears everything the catch-up counted, its "N more" lines included, except the ids in keep ("clear except N"). action defer: chats (ids) and other items (short labels) he said "drop" or "not now" to; later catch-ups skip them. Never use it to send, pay or reply.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['clear', 'defer'] },
        chats: { type: 'array', items: { type: 'string' }, description: 'Chat ids from the catch-up.' },
        records: { type: 'array', items: { type: 'string' }, description: 'Agent inbox record ids from the catch-up (clear only).' },
        items: { type: 'array', items: { type: 'string' }, description: 'Other things to skip next time, as short labels (defer only).' },
        all: { type: 'boolean', description: 'Clear only: true clears everything on the catch-up\'s Clear all list, the counted items it did not name included.' },
        keep: { type: 'array', items: { type: 'string' }, description: 'Clear only: ids (chats, chats in Sent, agent inbox records) the owner wants to keep.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  }

  const tool = () => (isOn() ? { ...TOOL, description: TOOL.description + SENT_TOOL_TEXT, inputSchema: { ...TOOL.inputSchema, properties: { ...TOOL.inputSchema.properties, ...SENT_PROPS } } } : TOOL)
  return {
    compose,
    ownerTurn,
    answerNote,
    serviceClear,
    applyReply,
    /** Issue 710: Sent threads outside the listing the catch-up archived: `{ id: { at } }`. */
    cleared: () => structuredClone(state.cleared || {}),
    latest: () => (state.last ? structuredClone(state.last) : null),
    deferred: () => structuredClone(state.deferred),
    history: () => structuredClone(state.history || []),
    tools: {
      list: () => [tool()],
      async call(name, args = {}) {
        if (name !== TOOL.name) return undefined
        if (!args || typeof args !== 'object' || Array.isArray(args)) return refuse('Arguments must be an object.')
        if (!isOn() && Object.hasOwn(args, 'sent')) args = Object.fromEntries(Object.entries(args).filter(([k]) => k !== 'sent'))
        if (args.action === 'clear') return clear(args)
        if (args.action === 'defer') return defer(args)
        return refuse('action must be clear or defer.')
      },
    },
  }
}

const recordLine = r => `- id ${r.id}${r.agent && r.agent !== 'hermes' ? ` (agent ${r.agent})` : ''}: ${clip(r.title, 80)}${r.ask && r.ask !== r.title ? ` | ${clip(r.ask, 140)}` : ''}${r.recommendation ? ` | recommendation: ${clip(r.recommendation, 140)}` : ''}${r.kind === 'confirm' || r.confirm ? ' | needs a sure yes' : ''}`

/** Issue 710: the note's lines for the finished chats in Sent (switch on). */
function sentLines(sent) {
  if (sent.failed) return ['Finished chats in Sent: the Sent list could not be read right now. Say so in one line; do not guess.']
  const n = sent.list.length
  const out = [`Finished chats in Sent (any age: the owner sent them, they finished and need nothing from him; none is running, waiting on him or snoozed). They go in "Clear all" as ONE count line, "${n} finished chat${n === 1 ? '' : 's'} in Sent"; name the titles only if he asks:`]
  if (!n) out.push('- None.')
  for (const c of sent.list.slice(0, SENT_TITLES)) out.push(`- id ${c.id} | "${c.title}"`)
  if (n > SENT_TITLES) out.push(`- and ${n - SENT_TITLES} more (Clear all clears them too).`)
  // Issue 889: also when none of the ones read was finished (a read budget that ran out still says what it left).
  if (sent.unread.length) out.push(`- ${sent.unread.length} older Sent chats were not checked this time; the next catch-up offers them. Say "and up to ${sent.unread.length} older ones" on the count line: Clear all checks each of them and clears the finished ones.`)
  return out
}

// Issue 892: the lines a main agent without the `wizard` gateway gets instead of the app step and the wizard_catch_up calls.
const NO_TOOLS_LINE = 'This Wizard gives you no app tools and no wizard_catch_up tool (its app gateway serves container agents only): the catch-up is the chats and agent inbox below. Do not look for those tools and do not tell the owner they are missing.'
// (issue 1062: a plain Clear all is the Service's; the rest goes through the `catch_up` field of the status line).
const NO_TOOLS_ACTING = 'Acting on his answer (his taps arrive as one message with lines like "Tapped Clear all · Clear all"; a tap is his answer, and typed answers still count). The Wizard Agent Service does the clearing for you:'
  + `\n- "Tapped Clear all · ${CLEAR_GROUP}" (or he types "clear"): the Service clears everything on the Clear all list, the count lines included, before your turn and tells you what it cleared. Say that in one line, then show step two.`
  + '\n- "Clear except ...": find every item he wants to keep on the list of open items that comes with his answer (a group such as "the travel chats" is every item that fits it), then add "catch_up":{"clear":"all","keep":[ids]} to the JSON of the [WIZARD_STATUS_V1] line that ends your reply. The Service clears the rest when your reply ends; say in one line what you are clearing and what stays, then show step two. If you can\'t tell which items he means, ask first and clear nothing.'
  + `\n- "Tapped Keep some · ${CLEAR_GROUP}": ask in one line which ones he wants to keep; his answer is a "clear except ...".`
  + '\n- Step two: act on each tapped answer as his yes or no to that item. A chat or record he is done with: "catch_up":{"clear":[ids]} in the same status line. "Not now": "catch_up":{"defer":[chat ids]}.'
  + '\nNever add "catch_up" before he answers, never change or archive chats any other way, and never send, archive, pay or reply without his yes.'
const TOOL_ACTING = 'Acting on his answer (his taps arrive as one message with lines like "Tapped Clear all · Clear all"; a tap is his answer, and typed answers still count):'
  + `\n- "Tapped Clear all · ${CLEAR_GROUP}" (or he types "clear"): call wizard_catch_up {"action":"clear","all":true}. It clears every chat and record this catch-up counted, the "N more" lines included. Then do the app items on the list and show step two.`
  + '\n- "Clear except ...": find every item he wants to keep on the list of open items that comes with his answer (a group such as "the travel chats" is every item that fits it), then call wizard_catch_up {"action":"clear","all":true,"keep":[their ids]}. If you can\'t tell which items he means, ask first and clear nothing.'
  + `\n- "Tapped Keep some · ${CLEAR_GROUP}": show the Clear all items again, each numbered line followed by its own button row (group = the item's short name, buttons "Clear it" / "Keep it"), at most three rows per reply; clear what he tapped Clear it on (its ids in "chats" or "records") before the next three, and once every item is answered, show step two. If he names what to keep instead, that is a "clear except ...".`
  + '\n- Step two: act on each tapped answer as his yes or no to that item. "Not now" (or a typed "drop" / "not now, will mention"): call wizard_catch_up {"action":"defer"} with those chat ids, or short labels for app items.'
  + '\nNever call it before he answers, and never send, archive, pay or reply without his yes.'

/** The run note for one catch-up turn: Miguel's prompt, then the data the Service read for it. */
export function catchUpNote({ prev, t, nothingNew, shownChats, moreChats, oldChats, unreadChats = 0, chatsFailed, waiting, waitingMore, finished, finishedMore, finishedOld = 0, running, inboxOn, deferred, sent = null, appTools = true }) {
  const out = ['Catch me up (built into WizardOS): the owner asked for a catch-up. Follow this prompt exactly; the Wizard Agent Service has already read his chats and agent inbox for you below.', '', appTools ? BASELINE_PROMPT : CHATS_ONLY_PROMPT, '']
  // Issue 892: no `wizard` gateway for this agent, so no app tools and no wizard_catch_up: say so once, so it doesn't hunt.
  if (!appTools) out.push(NO_TOOLS_LINE, '')
  out.push(prev ? `Last catch-up: ${ago(prev.at, t)}. Only what is new since then is listed below.` : 'This is the first catch-up.')
  const old = oldChats.finished + oldChats.waiting
  if (nothingNew) {
    out.push('Nothing new since the last catch-up: no chat got a new reply and nothing new reached the agent inbox.')
    const still = [oldChats.finished ? count(oldChats.finished, 'finished chat') : '', finishedOld ? count(finishedOld, 'finished update') : '', sent?.list.length ? `${count(sent.list.length, 'finished chat')} in Sent` : ''].filter(Boolean)
    out.push(`${appTools ? 'Check the apps as the prompt says. If they have nothing new either, answer' : 'Answer'} only: "Nothing new since your last catch-up."${oldChats.waiting ? ` You may add one line: "${count(oldChats.waiting, 'chat')} from it still waiting on you."` : ''}${still.length ? ` Then one Clear all line for what is still open: "${still.join(', ')}", and under it the Clear all button row:\n${CLEAR_BUTTONS}\n` : ''} Do not repeat the earlier catch-up.`)
  }
  out.push('', 'Wizard chats (already read for you: the owner\'s last message and the last reply; id is for wizard_catch_up):')
  if (chatsFailed) out.push('- The chat list could not be read right now. Say so in one line; do not guess.')
  else if (!shownChats.length) out.push('- None new.')
  for (const c of shownChats) {
    out.push(`- id ${c.id} | "${c.title}" | ${c.waiting ? `waiting on the owner${c.ask ? `: ${c.ask}` : ''}` : 'finished, not archived'}`)
    if (c.mine) out.push(`  Owner said: ${c.mine}`)
    if (c.reply) out.push(`  Last reply: ${c.reply}`)
  }
  if (moreChats.finished) out.push(`- ${count(moreChats.finished, 'more finished chat')} not listed: one count line "${count(moreChats.finished, 'more finished chat')}" in Clear all (it clears them too).`)
  if (moreChats.waiting) out.push(`- ${count(moreChats.waiting, 'more chat')} waiting on the owner not listed: one line "${count(moreChats.waiting, 'more chat')} waiting on you" with step two.`)
  if (unreadChats) out.push(`- ${count(unreadChats, 'older chat')} not read this time: say "and up to ${unreadChats} older ones"; Clear all checks each and clears the finished ones.`)
  if (old && !nothingNew) {
    out.push(`- ${count(old, 'chat')} ${old === 1 ? 'was' : 'were'} already in the last catch-up and did not change, not listed again: ${[
      oldChats.finished ? `one count line "${count(oldChats.finished, 'finished chat')} from before" in Clear all (it clears them too)` : '',
      oldChats.waiting ? `one closing line "${count(oldChats.waiting, 'chat')} from before still waiting on you"` : ''].filter(Boolean).join(', and ')}.`)
  }
  out.push('', 'Agent inbox (background results, quiet replies and confirm asks since the last catch-up; record id is for wizard_catch_up):')
  if (!inboxOn) out.push('- The agent inbox is off on this Wizard.')
  else {
    out.push('Finished and FYI (each goes in "Clear all", one line each, or one count line when there are many):')
    if (!finished.length) out.push('- None.')
    for (const r of finished) out.push(recordLine(r))
    if (finishedMore > 0) out.push(`- ${finishedMore} more: show as "${finishedMore} more" in Clear all (it clears them too).`)
    if (finishedOld > 0 && !nothingNew) out.push(`- ${finishedOld} from earlier catch-ups still open: one count line "${finishedOld} from before" in Clear all (it clears them too).`)
    out.push('Waiting on the owner (confirm asks; these go in the step-two batches):')
    if (!waiting.length) out.push('- None.')
    for (const r of waiting) out.push(recordLine(r))
    if (waitingMore > 0) out.push(`- ${waitingMore} more: show as "${waitingMore} more".`)
    if (running) out.push(`Still running in the background: ${running} (one count line at most).`)
  }
  if (sent) out.push('', ...sentLines(sent))
  if (deferred?.length) out.push('', `The owner said not now to these; skip them: ${deferred.map(item => `"${item.label}"`).join(', ')}.`)
  out.push('', appTools ? TOOL_ACTING : NO_TOOLS_ACTING)
  return out.join('\n')
}
