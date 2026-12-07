// Attention votes (issue 746; the shell's footer is wizard-ux issue 2112, switch wizard/attention-votes).
//
// At the end of a thread the owner can say, with one tap, that an Inbox thread "Didn't need me" (not_needed) or that a
// Sent thread "Should've notified me" (needed). A vote is feedback, never an action: it is stored next to the agent
// inbox and only ever read back as a labelled example for the result reader. Writing one changes nothing else.
//
// This module holds the pure parts: input checks, the stored shape, the example lines and the reader's window rule.

export const ATTENTION_VOTES = new Set(['not_needed', 'needed'])
export const ATTENTION_SHOWN_IN = new Set(['inbox', 'sent'])
// The newest votes kept on the box; older ones fall off (they stop mattering to an 8-slot example window long before).
export const MAX_ATTENTION_VOTES = 500
// A `needed` vote is the costly miss: the newest few stay in the reader's examples whatever else is newer.
export const PINNED_NEEDED = 3
export const READER_WINDOW = 8

const TURN_ID = /^[A-Za-z0-9._:-]{1,128}$/u
const clip = (value, max) => (typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim().slice(0, max) : '')

/** The vote body checked: { turn, vote, shown_in } or a 400 error. A numeric message id is taken as its string. */
export function voteInput(input = {}) {
  const turn = typeof input?.turn === 'number' && Number.isFinite(input.turn) ? String(input.turn) : input?.turn
  if (typeof turn !== 'string' || !TURN_ID.test(turn)) throw Object.assign(new Error('invalid turn'), { status: 400, code: 'invalid_turn' })
  if (!ATTENTION_VOTES.has(input?.vote)) throw Object.assign(new Error('invalid vote'), { status: 400, code: 'invalid_vote' })
  const shownIn = input?.shown_in ?? (input.vote === 'needed' ? 'sent' : 'inbox')
  if (!ATTENTION_SHOWN_IN.has(shownIn)) throw Object.assign(new Error('invalid shown_in'), { status: 400, code: 'invalid_shown_in' })
  return { turn, vote: input.vote, shown_in: shownIn }
}

/** A turn id from a query string, or '' when it is not one. */
export const voteTurn = value => (typeof value === 'string' && TURN_ID.test(value) ? value : '')

/** What the thread looked like when the owner voted, so the example still means something after it changes. */
export function voteSnapshot({ attention = null, title = '' } = {}) {
  const state = typeof attention?.state === 'string' ? clip(attention.state, 24) : ''
  return {
    attention_state: state || 'none',
    subject: clip(attention?.subject, 80),
    title: clip(title, 120) || clip(attention?.title, 120),
    ask: clip(attention?.ask, 140),
  }
}

/** The stored row. */
export function voteRow(thread, { turn, vote, shown_in: shownIn }, snapshot, at) {
  return { thread_id: thread, turn_id: turn, vote, shown_in: shownIn, ...voteSnapshot(), ...snapshot, at }
}

/** The vote as the API returns it. */
export const voteView = row => ({ ...(row.agent ? { agent: row.agent } : {}), thread_id: row.thread_id, turn: row.turn_id, vote: row.vote, shown_in: row.shown_in,
  attention_state: row.attention_state, subject: row.subject, title: row.title, ask: row.ask, at: row.at })

/** The newest vote of each thread (wizard-ux issue 2182: a vote moves the thread between Inbox and Sent, so every
 *  device's lists need it, not only the open thread's), newest first, at most `limit`. Only what the lists need: since
 *  wizard-ux issue 2340 (Smart inbox learns from the votes: later threads of the same kind follow them) also what the
 *  voted thread was, so the shell can tell its kind after the thread left its list: its title when he voted and
 *  `said(row)`, his newest words in that thread up to the vote (the Sent log), each only when there is one. Since
 *  wizard-ux issue 2524 (it learns the kind of reply too: "filed for the builder" on any topic) also the reply he
 *  voted on: the status line's ask when he voted. */
export const LATEST_VOTES_LIMIT = 300
export function latestVotes(rows = [], limit = LATEST_VOTES_LIMIT, { said = null } = {}) {
  const seen = new Set(), out = []
  for (const row of [...rows].sort((a, b) => (b.at || 0) - (a.at || 0))) {
    const key = `${row.agent || ''}\n${row.thread_id}`
    if (seen.has(key)) continue
    seen.add(key)
    const title = clip(row.title, 120), ask = clip(row.ask, 140), words = typeof said === 'function' ? clip(said(row), 280) : ''
    out.push({ ...(row.agent ? { agent: row.agent } : {}), thread_id: row.thread_id, turn: row.turn_id, vote: row.vote, at: row.at,
      ...(title ? { title } : {}), ...(ask ? { ask } : {}), ...(words ? { said: words } : {}) })
    if (out.length >= limit) break
  }
  return out
}

/** `said` for latestVotes from the Sent log's rows (any order): his newest send in the vote's thread at or before the
 *  vote, by the agent it went to (the log names the main agent by its id `main`, a vote by ''). */
export function saidBefore(sentRows = [], main = 'hermes') {
  const by = new Map()
  for (const r of sentRows) {
    if (!r || typeof r.thread_id !== 'string' || typeof r.text !== 'string' || !r.text.trim()) continue
    // A privately routed send keeps agent: main and names where it went in agent_id (wizard-ux issue 2254).
    const dest = typeof r.agent_id === 'string' && r.agent_id ? r.agent_id : r.agent
    const key = `${dest && dest !== main ? dest : ''}\n${r.thread_id}`
    if (!by.has(key)) by.set(key, [])
    by.get(key).push(r)
  }
  for (const list of by.values()) list.sort((a, b) => (b.at || 0) - (a.at || 0))
  return row => {
    const list = by.get(`${row.agent || ''}\n${row.thread_id}`) || []
    return list.find(r => !row.at || (r.at || 0) <= row.at)?.text || ''
  }
}

/** One vote as a reader example line. */
export function voteExample(row) {
  const name = row.title || row.subject || row.ask || 'A thread'
  const text = row.vote === 'needed'
    ? `"${name}" stayed out of Inbox (${row.attention_state || 'none'}); the owner said it should have notified him.`
    : `"${name}" was put in Inbox (${row.attention_state || 'none'}); the owner said it didn't need him.`
  return { at: row.at || 0, text, needed: row.vote === 'needed' }
}

/** The reader's example window: the newest `pinned` needed votes always, then the newest of everything else, up to
 *  `size`, shown newest first. `examples` are { at, text } from every source, votes marked `needed`. */
export function readerWindow(examples = [], { size = READER_WINDOW, pinned = PINNED_NEEDED } = {}) {
  const all = [...examples].sort((a, b) => (b.at || 0) - (a.at || 0))
  const keep = new Set(all.filter(e => e.needed === true).slice(0, Math.min(pinned, size)))
  for (const e of all) { if (keep.size >= size) break; keep.add(e) }
  return all.filter(e => keep.has(e)).map(({ at, text }) => ({ at, text }))
}

/** The result reader's examples (issue 630), newest first in an 8-slot window: the owner's alert corrections (Not
 *  urgent / Should have alerted, issue 552), his Open / Send to inbox taps (wizard-ux issue 1570) and his attention
 *  votes. With no votes this is exactly the window it was before votes existed. */
export function readerExamplesFrom({ alertExamples = null, routeExamples = [], votes = [] } = {}) {
  const out = []
  for (const e of alertExamples?.not_urgent ?? []) out.push({ at: e.at || 0, text: `"${e.title || e.sender}" was filed as an alert; the owner said it was not urgent.` })
  for (const e of alertExamples?.should_alert ?? []) out.push({ at: e.at || 0, text: `"${e.title || e.sender}" waited for the sweep; the owner said it should have alerted.` })
  for (const e of routeExamples ?? []) {
    out.push({ at: e.at || 0, text: e.wanted === 'agent' ? `"${e.utterance}" went to the background; the owner opened it, he wanted to see it now.` : `"${e.utterance}" was shown in Chats; the owner sent it to the inbox, it could wait.` })
  }
  for (const vote of votes ?? []) out.push(voteExample(vote))
  return readerWindow(out)
}
