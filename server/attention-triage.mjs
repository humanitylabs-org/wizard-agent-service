// Attention triage (issue 771, the box half of wizard-ux issue 2195; owner switch `wizard/attention-triage`, off by
// default and independent of `wizard/smart-inbox`).
//
// The box keeps one continuously re-ranked "needs attention" list of the main agent's threads, sends at most one
// "N things need your attention" ping an hour during the owner's day, and lets only the urgent tiers interrupt before
// the hour, at most 2 per clock hour. Ranking is rule based (status lines, failures, votes, presence): no model call.
//
//   list      GET /wizard/v1/attention -> { top: [3], waiting: [rest], count, next_batch_at }, each item
//             { thread, rank, tier, why } (why <= 80 characters, plain words).
//   presence  POST /wizard/v1/attention/presence { thread, typed_at, spoke_at } from the shell: the thread open in front
//             (tier 1) and when he last typed or spoke (the break line).
//   feed      GET /wizard/v1/attention/feed: finished results that are not in the list, one line + link each, newest
//             first. It is a view, never a notification: no badge, no sound.
//
// Tiers (1 first): in this chat now -> a failure in something he waits on -> a deadline before the next batch ->
// money / health / safety / a person waiting today -> a blocking ask (needs_you, an approval) -> a result he asked for
// -> a check -> the rest. Newest first inside a tier.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { normalizeFull } from './session-list-view.mjs'
import { archiveCandidate } from './session-list-window.mjs'
import { trackWork } from './speed-meter.mjs'

export const ATTENTION_TRIAGE_SWITCH = 'wizard/attention-triage'
export const TOP_SIZE = 3
export const INTERRUPTS_PER_HOUR = 2
export const URGENT_TIERS = 4
export const WHY_MAX = 80
// The owner's day runs 08:30 to 03:00 owner time; 03:00-08:30 nothing notifies.
export const NIGHT_START_MIN = 3 * 60
export const NIGHT_END_MIN = 8 * 60 + 30
// He is "in" a chat he sent to in the last 20 minutes once the answer landed.
export const IN_CHAT_MS = 20 * 60_000
// The front thread from presence counts while presence is this fresh.
export const PRESENCE_FRESH_MS = 10 * 60_000
// A batch ping goes out in the first minutes of the hour (the engine ticks every 30 s).
export const BATCH_WINDOW_MS = 10 * 60_000
// At switch-on, threads quiet for longer than this are the existing pile: ranked, but never an interrupt.
export const SEED_GRACE_MS = 5 * 60_000
export const FEED_MAX = 50
const HANDLED_MAX = 2000
const HANDLED_KEEP_MS = 3 * 86_400_000

const WORKING = new Set(['submitting', 'queued', 'accepted', 'launching', 'running', 'stopping'])
const FAILED = new Set(['failed', 'interrupted'])
const TIER_NAMES = Object.freeze({ 1: 'now', 2: 'failed', 3: 'deadline', 4: 'today', 5: 'blocking', 6: 'requested', 7: 'check', 8: 'rest' })

const flat = value => String(value ?? '').replace(/\s+/gu, ' ').trim()
export function clipWhy(text, max = WHY_MAX) {
  const t = flat(text)
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}
const ms = iso => { const t = Date.parse(iso ?? ''); return Number.isFinite(t) ? t : NaN }

// ---------- owner time ----------

/** The wall clock in `timeZone` at `at`: { y, m, d, h, min, offset } (offset = local minus UTC in ms). */
export function localParts(at, timeZone = 'UTC') {
  let parts
  try {
    parts = new Intl.DateTimeFormat('en-US', { timeZone: timeZone || 'UTC', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(at))
  } catch { return localParts(at, 'UTC') }
  const get = type => Number(parts.find(p => p.type === type)?.value)
  const y = get('year'), m = get('month'), d = get('day'), h = get('hour') % 24, min = get('minute'), s = get('second')
  const offset = Date.UTC(y, m - 1, d, h, min, s) - Math.floor(at / 1000) * 1000
  return { y, m, d, h, min, offset }
}
/** Epoch ms of a wall-clock time on the local day of `at` in `timeZone`. */
export function localTime(at, timeZone, h, min = 0) {
  const p = localParts(at, timeZone)
  const guess = Date.UTC(p.y, p.m - 1, p.d, h, min) - p.offset
  // One correction step for a day whose offset changes (summer time).
  const again = localParts(guess, timeZone)
  return Date.UTC(p.y, p.m - 1, p.d, h, min) - again.offset
}
const minuteOfDay = (at, tz) => { const p = localParts(at, tz); return p.h * 60 + p.min }
/** Is `at` inside the owner's day (08:30-03:00 owner time)? */
export const inOwnerDay = (at, tz) => { const m = minuteOfDay(at, tz); return !(m >= NIGHT_START_MIN && m < NIGHT_END_MIN) }
/** The owner's clock hour of `at` as a key (the interrupt budget and the one batch per hour). */
export const hourKey = (at, tz) => { const p = localParts(at, tz); return `${p.y}-${p.m}-${p.d}T${p.h}` }
/** Epoch ms of the top of the owner's clock hour that holds `at`. */
export const hourStart = (at, tz) => { const p = localParts(at, tz); return at - ((p.min * 60_000) + (at % 60_000)) }
/** The next :00 after `at` that falls in the owner's day. */
export function nextBatchAt(at, tz) {
  let slot = hourStart(at, tz) + 3600_000
  for (let i = 0; i < 30; i++, slot += 3600_000) if (inOwnerDay(slot, tz)) return slot
  return slot
}

// ---------- rules ----------

const DUE_AT = /\b(?:by|before|until|till|at|due(?: at| by)?|starts? at|from)\s+(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?(?![\d:])/giu
const DUE_IN = /\bin\s+(\d{1,3})\s*(min(?:ute)?s?|h(?:ou)?rs?|hours?)\b/iu
/** When the words name a time due on the reply's day (or `in N minutes` from the reply), epoch ms; else NaN. */
export function dueTime(text, replyAt, tz) {
  const words = flat(text)
  if (!words || !Number.isFinite(replyAt)) return NaN
  const rel = DUE_IN.exec(words)
  if (rel) return replyAt + Number(rel[1]) * (/^h/iu.test(rel[2]) ? 3600_000 : 60_000)
  for (const m of words.matchAll(DUE_AT)) {
    let h = Number(m[1]); const min = m[2] ? Number(m[2]) : 0
    if (h > 23 || min > 59) continue
    const mer = (m[3] || '').toLowerCase().replace(/\./gu, '')
    if (!m[2] && !mer) continue // "at 3" alone is too loose (a count, a place)
    if (mer === 'pm' && h < 12) h += 12
    if (mer === 'am' && h === 12) h = 0
    if (!mer && h < 7) h += 12 // "by 4:30" during the day means the afternoon
    return localTime(replyAt, tz, h, min)
  }
  return NaN
}

const MONEY = /(?:\b(?:payments?|paid|pay|invoices?|bills?|refunds?|charged?|charges|card|bank|transfer|wire|overdraft|salary|rent|tax(?:es)?|debit|deposit|subscription renew\w*)\b|[$€£]\s?\d)/iu
const HEALTH = /\b(?:doctor|hospital|clinic|medic(?:ine|ation|al)|prescriptions?|pharmacy|symptoms?|health|dentist|vaccin\w*|injur\w*|sick|blood|surgery|therapy)\b/iu
const SAFETY = /\b(?:safety|emergency|alarm|fire|leak|fraud|scam|stolen|hack(?:ed)?|breach|suspicious|police|accident|locked out|security alert)\b/iu
const PERSON = /\b(?:(?:is|are) waiting (?:on|for) you|waiting for your (?:reply|answer|ok|okay|go)|(?:asked|asks|messaged|texted|emailed|called|wrote to) you|wants? (?:to know|an answer|a reply|your)|reply to [A-Z][a-z]+|replied)\b/u
/** Which of money / health / safety / person the words are about, or ''. */
export function todayKind(text) {
  const t = flat(text)
  if (!t) return ''
  if (SAFETY.test(t)) return 'Safety'
  if (HEALTH.test(t)) return 'Health'
  if (MONEY.test(t)) return 'Money'
  if (PERSON.test(t)) return 'Person'
  return ''
}
const sameLocalDay = (a, b, tz) => { const x = localParts(a, tz), y = localParts(b, tz); return x.y === y.y && x.m === y.m && x.d === y.d }

/** The newest time anything happened in a normalized row (the sort key and the interrupt signature). */
export function activityAt(s) {
  const all = [s.lastAssistantAt, s.previewAt, s.activityAt, s.lastUserAt, s.updatedAt].map(ms).filter(Number.isFinite)
  return all.length ? Math.max(...all) : 0
}
const agentAt = s => { const a = ms(s.lastAssistantAt); if (Number.isFinite(a)) return a; return s.previewRole === 'assistant' ? ms(s.previewAt) : NaN }

/**
 * Where one list row goes: { place: 'waiting', tier, why } | { place: 'feed', line } | null.
 * ctx: { now, tz, presence: {thread, at}, nextBatch, smart, vote(thread) -> {vote, at} | null }
 */
export function classifyRow(s, ctx) {
  const { now, tz = 'UTC', presence = null, nextBatch = now + 3600_000, smart = false, vote = () => null } = ctx
  const att = s.attention
  const ask = flat(att?.ask) || ''
  const label = ask || flat(s.preview).slice(0, 140) || s.title
  const status = String(s.status || '')
  const agentReplyAt = agentAt(s)
  const userAt = ms(s.lastUserAt)
  const agentSpokeLast = Number.isFinite(agentReplyAt) && (!Number.isFinite(userAt) || agentReplyAt >= userAt)
  const failed = FAILED.has(status) || Boolean(s.runError) || Boolean(s.safeError) || FAILED.has(String(s.lastRunStatus || ''))
  const approval = status === 'waiting_for_approval'
  // Nothing new from the agent since the owner last wrote, and nothing wrong: not in Inbox (his answer is on its way).
  if (!failed && !approval && !agentSpokeLast) return null
  const v = vote(s.id)
  const freshVote = v && Number(v.at) >= (Number.isFinite(agentReplyAt) ? agentReplyAt : 0)
  if (freshVote && v.vote === 'not_needed' && !failed && !approval) return { place: 'feed', line: feedLine(s, label) }
  const front = presence?.thread === s.id && now - Number(presence.at || 0) <= PRESENCE_FRESH_MS
  const sentNow = Number.isFinite(userAt) && now - userAt <= IN_CHAT_MS && agentSpokeLast
  if (freshVote && v.vote === 'needed') return { place: 'waiting', tier: 1, why: clipWhy(`You said this should reach you: ${label}`) }
  if ((front || sentNow) && (agentSpokeLast || failed)) return { place: 'waiting', tier: 1, why: clipWhy(`You're in this chat now: ${label}`) }
  if (failed) return { place: 'waiting', tier: 2, why: clipWhy(`Something you're waiting on failed: ${s.runError?.message || s.safeError || s.title}`) }
  const words = [ask, s.title, att?.subject].filter(Boolean).join(' · ')
  const due = dueTime(ask || s.title, Number.isFinite(agentReplyAt) ? agentReplyAt : now, tz)
  const blocking = approval || att?.state === 'needs_you'
  const open = blocking || att?.state === 'check' || agentSpokeLast
  if (open && Number.isFinite(due) && due >= now - 3600_000 && due <= nextBatch) {
    const p = localParts(due, tz)
    return { place: 'waiting', tier: 3, why: clipWhy(`Due ${String(p.h).padStart(2, '0')}:${String(p.min).padStart(2, '0')}, before the next batch: ${label}`) }
  }
  const kind = (blocking || att?.state === 'check' || agentSpokeLast) && Number.isFinite(agentReplyAt) && sameLocalDay(agentReplyAt, now, tz) ? todayKind(words) : ''
  if (kind) return { place: 'waiting', tier: 4, why: clipWhy(`${kind} today: ${label}`) }
  if (approval) return { place: 'waiting', tier: 5, why: clipWhy(`Waiting for your approval: ${s.title}`) }
  if (att?.state === 'needs_you') return { place: 'waiting', tier: 5, why: clipWhy(`Needs you: ${label}`) }
  const requested = Number.isFinite(userAt) && agentSpokeLast
  const result = !att || att.state === 'done' || att.state === 'fyi'
  if (result && requested && !s.quietReply) return { place: 'waiting', tier: 6, why: clipWhy(`Result you asked for: ${label}`) }
  if (att?.state === 'check') return { place: 'waiting', tier: 7, why: clipWhy(`To check: ${label}`) }
  // A finished result nobody asked for here. Smart inbox keeps it in Sent (it is the feed), and so is a quiet reply;
  // without Smart inbox everything with new agent activity stays in Inbox, so it waits at the end of the list.
  if (s.quietReply || (smart && !s.hermesPinned && !/^wizard_schedule_/u.test(s.id))) return { place: 'feed', line: feedLine(s, label) }
  return { place: 'waiting', tier: 8, why: clipWhy(label) }
}
function feedLine(s, label) {
  const title = flat(s.title)
  const said = flat(label)
  return clipWhy(said && said !== title ? `${title}: ${said}` : title || said, 120)
}

/**
 * The ranked list over the Chats list rows (raw projected rows, as the window serves them).
 * opts: { now, tz, presence, smart, vote, snoozed(id), archiveDays, hidden(id) }
 * Returns { items: [{ thread, rank, tier, why, title, at }], feed: [{ thread, line, title, at }] }.
 */
export function rankAttention(rows = [], opts = {}) {
  const now = opts.now ?? Date.now()
  const tz = opts.tz || 'UTC'
  const nextBatch = opts.nextBatch ?? nextBatchAt(now, tz)
  const ctx = { now, tz, nextBatch, presence: opts.presence ?? null, smart: opts.smart === true, vote: opts.vote ?? (() => null) }
  const waiting = [], feed = []
  for (const raw of Array.isArray(rows) ? rows : []) {
    if (!raw || typeof raw !== 'object') continue
    const s = normalizeFull(raw)
    if (!s || s.hidden || WORKING.has(String(s.status || ''))) continue
    if (s.agent && s.agent !== 'hermes') continue // main agent threads only
    if (opts.hidden?.(s.id)) continue
    if (opts.snoozed?.(s.id)) continue // snoozed (in any owner scope)
    if (archiveCandidate(s, now, opts.archiveDays ?? 7)) continue
    const placed = classifyRow(s, ctx)
    if (!placed) continue
    const at = activityAt(s)
    const reply = agentAt(s)
    // The answer this item is about: the agent's newest reply, or for a failure the newest activity (a later request that
    // failed before any new reply is a new failure, not the old answer).
    const replyAt = placed.tier === 2 || !Number.isFinite(reply) ? at : reply
    if (placed.place === 'feed') feed.push({ thread: s.id, line: placed.line, title: s.title, at })
    else waiting.push({ thread: s.id, tier: placed.tier, why: placed.why, title: s.title, at, reply_at: replyAt })
  }
  waiting.sort((a, b) => a.tier - b.tier || b.at - a.at || a.thread.localeCompare(b.thread))
  feed.sort((a, b) => b.at - a.at || a.thread.localeCompare(b.thread))
  return { items: waiting.map((item, i) => ({ ...item, rank: i + 1 })), feed: feed.slice(0, FEED_MAX) }
}

/** The API shape of one item. */
export const itemView = item => ({ thread: item.thread, rank: item.rank, tier: item.tier, tier_name: TIER_NAMES[item.tier], why: item.why, title: item.title, at: item.at ? new Date(item.at).toISOString() : null })
/** The batch ping's words. */
export function batchNote(count, { breakLine = false } = {}) {
  const head = `${count} ${count === 1 ? 'thing needs' : 'things need'} your attention`
  return { title: head, message: breakLine ? `${head}. Good moment for a 5-minute break.` : `${head}.` }
}
/** Was he active the whole hour before `top`? At least one typed or spoken moment in each quarter of it. */
export function activeHour(moments = [], top) {
  const quarters = new Set()
  for (const t of moments) if (t >= top - 3600_000 && t < top) quarters.add(Math.floor((t - (top - 3600_000)) / 900_000))
  return quarters.size === 4
}

// ---------- the engine ----------

/**
 * on() -> the switch; loadRows() -> raw list rows; tz() -> the owner's time zone; notifier { available(agent),
 * send(note) }; shellUrl() -> https shell address; votes() -> latest vote rows; smart() -> Smart inbox switch;
 * dispositions() -> snooze map; archiveDays() -> auto-archive days.
 */
export function createAttentionTriage(options = {}) {
  const { statePath = '', on = () => false, loadRows = async () => [], tz: tzOf = () => 'UTC', notifier = null, shellUrl = () => '',
    votes = () => [], smart = () => false, snoozed = () => false, archiveDays = () => 7, now = Date.now, tickMs = 60_000,
    log = () => {} } = options
  const blank = () => ({ version: 1, seeded_at: 0, handled: {}, notified: {}, interrupts: [], last_ping: null, batch_hour: '', activity: [], held: 0 })
  let state = blank()
  if (statePath) {
    try {
      const doc = JSON.parse(readFileSync(statePath, 'utf8'))
      if (doc?.version === 1) state = { ...blank(), ...doc }
    } catch { /* first start */ }
  }
  let presence = { thread: '', at: 0 }
  let wasOn = false
  let timer = null, poked = null, busy = null
  const save = () => {
    if (!statePath) return
    try {
      mkdirSync(dirname(statePath), { recursive: true })
      const tmp = `${statePath}.${process.pid}.tmp`
      writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 })
      renameSync(tmp, statePath)
    } catch (error) { log(`state not saved: ${error?.message || error}`) }
  }
  const tz = () => { try { return tzOf() || 'UTC' } catch { return 'UTC' } }
  const voteMap = () => {
    const map = new Map()
    try { for (const v of votes() || []) if (!v.agent && !map.has(v.thread_id)) map.set(v.thread_id, v) } catch { /* no votes */ }
    return map
  }

  async function rank({ hidden = null } = {}) {
    const t = now(), zone = tz()
    const vm = voteMap()
    const rows = await loadRows()
    let days = 7
    try { days = archiveDays() } catch { days = 7 }
    return { at: t, ...rankAttention(rows, { now: t, tz: zone, presence, smart: (() => { try { return smart() === true } catch { return false } })(), vote: id => vm.get(id) ?? null, snoozed: id => { try { return snoozed(id) === true } catch { return false } }, archiveDays: days, hidden }) }
  }

  async function list({ hidden = null, opened = false } = {}) {
    const ranked = await rank({ hidden })
    if (opened) markOpened(ranked.at)
    const items = ranked.items.map(itemView)
    return { on: true, top: items.slice(0, TOP_SIZE), waiting: items.slice(TOP_SIZE), count: items.length,
      next_batch_at: new Date(nextBatchAt(ranked.at, tz())).toISOString(), interrupts_left: interruptsLeft(ranked.at),
      last_batch_at: state.last_ping?.at ? new Date(state.last_ping.at).toISOString() : null }
  }
  async function feed({ hidden = null } = {}) {
    const ranked = await rank({ hidden })
    const link = id => threadLink(shellUrl(), id)
    return { on: true, feed: ranked.feed.map(f => ({ thread: f.thread, line: f.line, title: f.title, link: link(f.thread), at: f.at ? new Date(f.at).toISOString() : null })) }
  }
  function markOpened(at = now()) {
    if (state.last_ping && !state.last_ping.opened && at >= state.last_ping.at) { state.last_ping.opened = true; save() }
  }
  function notePresence(input = {}) {
    const t = now()
    const thread = typeof input.thread === 'string' && /^(?!\.{1,2}$)[A-Za-z0-9._:-]{1,180}$/u.test(input.thread) ? input.thread : ''
    if (input.thread !== undefined && input.thread !== null && input.thread !== '' && !thread) throw Object.assign(new Error('invalid thread'), { status: 400, code: 'invalid_thread' })
    presence = { thread, at: t }
    for (const key of ['typed_at', 'spoke_at']) {
      if (input[key] === undefined || input[key] === null) continue
      const at = typeof input[key] === 'number' ? input[key] : Date.parse(String(input[key]))
      if (!Number.isFinite(at)) throw Object.assign(new Error(`invalid ${key}`), { status: 400, code: `invalid_${key}` })
      // Never from the future (a phone's clock may run ahead) and never older than two hours.
      const clamped = Math.min(at, t)
      if (clamped >= t - 2 * 3600_000) state.activity.push(clamped)
    }
    state.activity = [...new Set(state.activity)].filter(at => at >= t - 2 * 3600_000).sort((a, b) => a - b).slice(-400)
    markOpened(t)
    save()
    poke()
    return { thread, at: new Date(t).toISOString() }
  }
  const budgetHour = at => hourKey(at, tz())
  function interruptsLeft(at = now()) {
    const key = budgetHour(at)
    return Math.max(0, INTERRUPTS_PER_HOUR - state.interrupts.filter(i => i.hour === key).length)
  }
  // An interrupt another sender wants to make (the phone's chat-reply note) while the switch is on: allowed only in the
  // owner's day and within the budget; a refused one waits for the batch. Switch off: always allowed (unchanged).
  // Returns false (held), or a slot: { release() } gives it back when the send then fails, so a failed send never
  // spends the budget.
  function allowInterrupt({ thread = '' } = {}) {
    if (!isOn()) return { release: () => {} }
    const t = now()
    if (!inOwnerDay(t, tz()) || interruptsLeft(t) <= 0) { state.held += 1; save(); log(`interrupt held for the batch${thread ? ` (${thread})` : ''}`); return false }
    const slot = { at: t, hour: budgetHour(t), thread, by: 'reply-note' }
    const before = thread ? state.notified[thread] : undefined
    state.interrupts.push(slot)
    if (thread) state.notified[thread] = t
    save()
    return {
      release: () => {
        state.interrupts = state.interrupts.filter(i => i !== slot)
        if (thread) { if (before === undefined) delete state.notified[thread]; else state.notified[thread] = before }
        save()
      },
    }
  }
  const isOn = () => { try { return on() === true } catch { return false } }
  const send = async note => {
    if (!notifier) return false
    try {
      if (notifier.available && !notifier.available('main')) return false
      await notifier.send({ agent: 'main', ...note })
      return true
    } catch (error) { log(`notify failed: ${error?.message || error}`); return false }
  }

  async function step() {
    if (!isOn()) { wasOn = false; return { ran: false } }
    const ranked = await rank()
    const t = ranked.at, zone = tz()
    // One answer is one signature: a later tier change of the same answer (he opened it, he voted) never interrupts,
    // except a deadline that comes close (its own key).
    const sig = item => `${item.thread}@${item.reply_at}`
    const dueKey = item => `${sig(item)}#due`
    const out = { ran: true, interrupts: 0, held: 0, batch: false }
    // Switch-on (or a restart): the existing pile is ranked, never an interrupt; anything newer than a few minutes is new.
    if (!wasOn) {
      for (const item of ranked.items) if (item.reply_at < t - SEED_GRACE_MS) { state.handled[sig(item)] = t; if (item.tier === 3) state.handled[dueKey(item)] = t }
      state.seeded_at = t
      wasOn = true
    }
    for (const item of ranked.items) {
      const known = Boolean(state.handled[sig(item)])
      if (item.tier > URGENT_TIERS) { if (!known) state.handled[sig(item)] = t; continue }
      // A deadline that came close on an answer already seen at another tier has its own key; otherwise one answer is
      // one chance to interrupt.
      const key = item.tier === 3 && known ? dueKey(item) : sig(item)
      if (state.handled[key]) continue
      state.handled[key] = t
      if (!known && item.tier === 3) state.handled[dueKey(item)] = t
      // An older answer seen for the first time (switch-on, a restart, an unarchive): ranked, never an interrupt.
      if (key === sig(item) && item.reply_at < t - SEED_GRACE_MS) continue
      // Already told by the phone's reply note for this answer: no second ping.
      if (key === sig(item) && state.notified[item.thread] && state.notified[item.thread] >= item.reply_at - 120_000) continue
      if (!inOwnerDay(t, zone) || interruptsLeft(t) <= 0) { state.held += 1; out.held += 1; continue }
      const sent = await send({ title: item.title || 'Wizard', message: item.why, link: threadLink(shellUrl(), item.thread) })
      if (!sent) { delete state.handled[key]; continue }
      state.interrupts.push({ at: t, hour: budgetHour(t), thread: item.thread, tier: item.tier, by: 'triage' })
      state.notified[item.thread] = t
      out.interrupts += 1
    }
    // The hourly batch: once per clock hour, in its first minutes, in the owner's day, only when something new reached
    // the top 3 since the last ping. An unopened ping is never stacked: the next waits until he has looked.
    const hour = hourKey(t, zone)
    if (state.batch_hour !== hour && t - hourStart(t, zone) < BATCH_WINDOW_MS && inOwnerDay(t, zone)) {
      state.batch_hour = hour
      const top = ranked.items.slice(0, TOP_SIZE).map(sig)
      const before = new Set(state.last_ping?.top || [])
      const changed = top.some(key => !before.has(key))
      const unopened = state.last_ping && !state.last_ping.opened
      if (top.length && changed && !unopened) {
        const note = batchNote(ranked.items.length, { breakLine: activeHour(state.activity, hourStart(t, zone)) })
        const link = shellLink(shellUrl())
        if (await send({ ...note, ...(link ? { link } : {}) })) {
          state.last_ping = { at: t, top, count: ranked.items.length, opened: false, break: note.message.includes('break') }
          out.batch = true
        } else state.batch_hour = '' // try again on the next tick of this hour
      } else if (top.length && changed && unopened) log('batch held: the last ping is still unopened')
    }
    const keep = t - HANDLED_KEEP_MS
    state.handled = Object.fromEntries(Object.entries(state.handled).filter(([, at]) => at >= keep).slice(-HANDLED_MAX))
    state.notified = Object.fromEntries(Object.entries(state.notified).filter(([, at]) => at >= keep).slice(-HANDLED_MAX))
    state.interrupts = state.interrupts.filter(i => i.at >= t - 2 * 3600_000)
    save()
    return out
  }
  // One step at a time; a tick during a step runs one more right after it, and that caller gets the later step's result
  // (issue 1012: it used to get the running step's, which read the clock and the list before the call).
  function tick() {
    if (busy) {
      busy.next ??= Promise.withResolvers()
      return busy.next.promise
    }
    const run = { next: null }
    run.promise = (async () => {
      try { return await trackWork('attention-triage tick', () => step()) } catch (error) { log(`step failed: ${error?.message || error}`); return { ran: false, error: true } }
      finally { busy = null; if (run.next) run.next.resolve(tick()) }
    })()
    busy = run
    return run.promise
  }
  function poke() {
    if (!isOn() || poked) return
    poked = setTimeout(() => { poked = null; void tick() }, 300)
    poked.unref?.()
  }
  function start() {
    if (timer) return
    timer = setInterval(() => void tick(), tickMs)
    timer.unref?.()
    const first = setTimeout(() => void tick(), Math.min(5_000, tickMs))
    first.unref?.()
  }
  function stop() { if (timer) clearInterval(timer); timer = null; if (poked) clearTimeout(poked); poked = null }
  return { list, feed, notePresence, allowInterrupt, poke, tick, start, stop, on: isOn, state: () => state, presence: () => presence }
}

/** The thread's link on the shell (https), or '' when unknown. */
export function threadLink(shellUrl, session) {
  let u
  try { u = new URL(String(shellUrl || '')) } catch { return '' }
  if (u.protocol !== 'https:' || u.username || u.password) return ''
  u.search = ''; u.hash = ''
  u.searchParams.set('session', session)
  return u.href
}
/** The shell's Inbox (the batch ping's tap). */
export function shellLink(shellUrl) {
  let u
  try { u = new URL(String(shellUrl || '')) } catch { return '' }
  if (u.protocol !== 'https:' || u.username || u.password) return ''
  u.search = '?view=chats'; u.hash = ''
  return u.href
}
