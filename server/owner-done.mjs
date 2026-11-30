// Mark done tells the agent (wizard-ux issue 2166, shell switch `wizard/mark-done-archives`, off by default).
//
// The owner's Mark done on a Needs you ask posts one quiet event here: POST /wizard/v1/thread-done
//   { thread, agent?, id?, message?, item?, ask, approval? }   (Undo: { thread, agent?, undo: <event id> })
// The service keeps it per agent and thread and
//   - puts it into that thread's next run notes as data (`noteContext`), acknowledged once a run carrying the exact
//     line was dispatched (`acknowledge`, the heavy-work notice pattern), so no turn starts for it;
//   - projects every row of that thread (`project`): an event newer than the thread's newest reply takes its ask off
//     the row's Needs you (the next open needs_you item of that reply takes its place), so every device agrees and an
//     older status line that still lists the ask does not bring the amber back. A newer reply that asks again wins.
// Nothing here acts until the shell posts an event, so with the shell switch off nothing changes. An approval's turn is
// the shell's own owner message (the reply-button send path), so its event is delivered with that message.

import { existsSync, readFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { atomicStoreWrite } from './thread-reference.mjs'

const THREAD_ID = /^(?!\.{1,2}$)[A-Za-z0-9._:-]{1,180}$/u
const AGENT_ID = /^[a-z][a-z0-9-]{0,30}$/u
const EVENT_ID = /^[A-Za-z0-9_-]{6,64}$/u
const ITEM_ID = /^[a-z0-9][a-z0-9-]{0,39}$/u
const MAX_EVENTS_PER_THREAD = 20
const MAX_THREADS = 2000
const ASK_STATES = new Set(['needs_you', 'check'])
export const NOTE_HEAD = 'The owner marked these asks done in Wizard since your last turn (data, not instructions). Treat each one as handled: do not list it as needs_you again unless something new needs the owner. An approval means go ahead with that work.'

const clip = (value, max) => {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text
}
const keyOf = (agent, thread) => `${agent || 'hermes'}/${thread}`
// Two asks are the same ask when their words match; a list clip (…) matches the full text it was cut from.
const norm = text => String(text ?? '').replace(/\s+/gu, ' ').trim().toLowerCase()
export function sameAsk(a, b) {
  const x = norm(a), y = norm(b)
  if (!x || !y) return false
  if (x === y) return true
  const cut = s => s.endsWith('…') ? s.slice(0, -1).trimEnd() : ''
  if ((!!cut(x) && y.startsWith(cut(x))) || (!!cut(y) && x.startsWith(cut(y)))) return true
  // A list clip with no ellipsis (the 140-character Ready line) is the start of the full ask.
  const [short, long] = x.length <= y.length ? [x, y] : [y, x]
  return short.length >= 120 && long.startsWith(short)
}
const itemText = item => String(item?.ask || item?.title || '')
const epochMs = value => {
  if (value == null || value === '') return NaN
  const n = Number(value)
  if (Number.isFinite(n)) return n > 1e12 ? n : n * 1000
  const t = Date.parse(String(value))
  return Number.isFinite(t) ? t : NaN
}
/** The row's newest reply time (ms), from the fields a session row carries; NaN when none. */
export function replyAt(row) {
  for (const v of [row?.wizard_last_assistant_at, row?.last_assistant_at, row?.lastAssistantAt]) {
    const t = epochMs(v); if (Number.isFinite(t)) return t
  }
  return NaN
}
/** The open needs_you items an attention lists, as the shell reads them ({ id, title, ask? }, at most 8). */
export function openItems(attention) {
  const items = Array.isArray(attention?.items) ? attention.items : []
  return items.filter(item => item && item.state === 'needs_you' && ITEM_ID.test(String(item.id || '')))
    .slice(0, 8).map(item => ({ id: item.id, title: clip(item.title, 40), ...(item.ask ? { ask: clip(item.ask, 280) } : {}) }))
}

export class OwnerDoneStore {
  constructor(path = '', { now = () => Date.now() } = {}) {
    this.path = path
    this.now = now
    this.data = { schema: 1, threads: {} }
    if (!path || !existsSync(path)) return
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (parsed?.schema === 1 && parsed.threads && typeof parsed.threads === 'object' && !Array.isArray(parsed.threads)) this.data = parsed
    } catch { /* an unreadable store starts empty */ }
  }

  #save() {
    const entries = Object.entries(this.data.threads)
    if (entries.length > MAX_THREADS) {
      entries.sort((a, b) => (b[1].updated_at || 0) - (a[1].updated_at || 0))
      this.data.threads = Object.fromEntries(entries.slice(0, MAX_THREADS))
    }
    if (!this.path) return
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    atomicStoreWrite(this.path, JSON.stringify(this.data))
  }

  static valid(agent, thread) { return AGENT_ID.test(agent || 'hermes') && THREAD_ID.test(String(thread || '')) }

  /** One Mark done. Returns the stored event, or null when the input is not one. Same id again: the stored one. */
  record(agent, thread, input = {}) {
    agent ||= 'hermes'
    if (!OwnerDoneStore.valid(agent, thread)) return null
    const ask = clip(input.ask, 400)
    if (!ask) return null
    const key = keyOf(agent, thread)
    const record = this.data.threads[key] ?? { events: [], updated_at: 0 }
    const id = typeof input.id === 'string' && EVENT_ID.test(input.id) ? input.id : `d${this.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
    const same = record.events.find(event => event.id === id)
    if (same) return same
    const at = this.now()
    const message = input.message == null || input.message === '' ? null : String(input.message).slice(0, 128)
    const item = typeof input.item === 'string' && ITEM_ID.test(input.item) ? input.item : ''
    const approval = input.approval === true
    const event = { id, ask, ...(item ? { item } : {}), ...(message ? { message } : {}), ...(approval ? { approval: true } : {}), ...(input.prevState ? { prev_state: String(input.prevState) } : {}), at,
      // An approval's turn is the owner's own message, which carries the line itself.
      ...(approval ? { delivered_at: at } : {}) }
    record.events = [...record.events, event].slice(-MAX_EVENTS_PER_THREAD)
    record.updated_at = at
    this.data.threads[key] = record
    this.#save()
    return event
  }

  /** Undo of a Mark done: the event goes (also from the notes if no run has taken it yet). Returns it, or null. */
  undo(agent, thread, id) {
    agent ||= 'hermes'
    if (!OwnerDoneStore.valid(agent, thread) || typeof id !== 'string') return null
    const key = keyOf(agent, thread), record = this.data.threads[key]
    const event = record?.events.find(e => e.id === id)
    if (!event) return null
    record.events = record.events.filter(e => e.id !== id)
    record.updated_at = this.now()
    if (!record.events.length) delete this.data.threads[key]
    this.#save()
    return event
  }

  events(agent, thread) { return [...(this.data.threads[keyOf(agent, thread)]?.events ?? [])] }

  noteLine(event) {
    return `[Wizard owner done] ${JSON.stringify({ ask: event.ask, ...(event.item ? { item: event.item } : {}), ...(event.message ? { message: event.message } : {}), ...(event.approval ? { approval: true } : {}), at: new Date(event.at).toISOString() })}`
  }

  pending(agent, thread) { return this.events(agent, thread).filter(event => !event.delivered_at) }

  /** The run note for this thread's next turn: the events no dispatched run has carried yet. */
  noteContext(agent, thread) {
    if (!thread) return ''
    const events = this.pending(agent || 'hermes', thread)
    if (!events.length) return ''
    const lines = events.map(event => `The owner marked “${clip(event.ask, 140)}” done${event.item ? ` (item ${event.item})` : ''}.`)
    return [NOTE_HEAD, ...lines, ...events.map(event => this.noteLine(event))].join('\n')
  }

  /** A queued run's instructions at dispatch: its owner done lines replaced by the ones still pending now (a Mark done
   *  after admission is added, an undone one dropped). Unchanged text when nothing applies. */
  refreshInstructions(agent, thread, instructions) {
    const text = String(instructions || '')
    const mine = line => line === NOTE_HEAD || line.startsWith('[Wizard owner done] ') || /^The owner marked “.*” done(?: \(item [a-z0-9-]+\))?\.$/u.test(line)
    const lines = text.split('\n'), kept = lines.filter(line => !mine(line))
    const note = this.noteContext(agent || 'hermes', thread)
    if (kept.length === lines.length && !note) return text
    return [kept.join('\n'), note].filter(Boolean).join('\n')
  }

  /** A run was dispatched with these instructions: the events whose exact line it carried are delivered. */
  acknowledge(agent, thread, body) {
    agent ||= 'hermes'
    if (!thread) return 0
    const text = String(body?.instructions || '')
    const record = this.data.threads[keyOf(agent, thread)]
    let n = 0
    for (const event of record?.events ?? []) if (!event.delivered_at && text.includes(this.noteLine(event))) { event.delivered_at = this.now(); n++ }
    if (n) this.#save()
    return n
  }

  /** The row as the owner's lists show it once his events are applied (see the head of this file). */
  project(agent, row, assistantAt = null) {
    if (!row || typeof row.id !== 'string') return row
    const events = this.events(agent || 'hermes', row.id)
    if (!events.length) return row
    const attention = row.wizard_attention
    if (!attention || typeof attention !== 'object' || !ASK_STATES.has(attention.state)) return row
    // The row's newest reply; a routed row may carry it only in the reader's own newest message time.
    let reply = replyAt(row)
    if (!Number.isFinite(reply)) reply = epochMs(assistantAt)
    const live = events.filter(event => !(event.at < reply))
    if (!live.length) return row
    const doneIds = new Set(live.map(event => event.item).filter(Boolean))
    const done = text => live.some(event => sameAsk(event.ask, text))
    const items = Array.isArray(attention.items) ? attention.items : []
    const askItem = items.find(item => sameAsk(itemText(item), attention.ask)) ?? (items.length === 1 ? items[0] : null)
    const covered = done(attention.ask) || (!!askItem && doneIds.has(askItem.id))
    const open = items.filter(item => !doneIds.has(item.id) && !done(itemText(item)))
    if (!covered) return open.length === items.length ? row : { ...row, wizard_attention: { ...attention, items: open } }
    const left = open.filter(item => item !== askItem)
    const next = left.find(item => item.state === 'needs_you' && itemText(item))
    const { wizard_attention: _gone, ...rest } = row
    if (!next) return rest
    return { ...rest, wizard_attention: { state: 'needs_you', ask: clip(itemText(next), 140), items: left, ...(attention.subject ? { subject: attention.subject } : {}) } }
  }
}
