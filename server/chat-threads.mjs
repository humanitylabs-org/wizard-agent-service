// Chat threads (issue 1000, the Service half of wizard-ux issue 3113; owner switch `wizard/chat-tab`, off by default).
// The shell's Chat view keeps its own thread and marks every run in it with `wizard_chat: true` on POST /v1/runs. Such
// a thread is a chat like the Claude or ChatGPT apps, not a tracked thread: its turns get one short chat note instead
// of the thread contract (status line, tracker items, reply buttons, plan, Reporter), and its replies never reach
// Inbox, Ready, the agent inbox, channels or a phone notification. The Service remembers a marked thread here, so its
// follow-up turns (helper results, retries) stay chat too. The field never reaches the agent.
//
// Switch off: the field is dropped and the store is never read, so every thread behaves exactly as before.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const CHAT_TAB_SWITCH = 'wizard/chat-tab'
export const CHAT_FIELD = 'wizard_chat'
const SESSION = /^[A-Za-z0-9._:-]{1,160}$/u
const KEEP = 2000

export const CHAT_NOTE = 'This is a chat, like the Claude or ChatGPT apps: answer conversationally and briefly (usually 1–4 sentences, longer only if asked), no headings or reports, no status line. If the request becomes real work (a build, a helper, a multi-step task, a decision to track), start a new normal thread for it and reply here with one line and its link.'

/** The run instructions for one chat turn: who the agent serves and how Wizard shows things, the agent's own style,
 * then the chat note. `extras` (the apps kernel, the screen notes) ride after it; nothing else of the thread contract. */
export function chatRunInstructions(base, extras = []) {
  return [String(base || '').trim(), CHAT_NOTE, ...extras.map(part => String(part || '').trim())].filter(Boolean).join('\n\n')
}

/** The run body without the chat mark, and whether it asked for a chat. */
export function takeChatMark(value) {
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, CHAT_FIELD)) return { value, marked: false }
  const { [CHAT_FIELD]: mark, ...rest } = value
  return { value: rest, marked: mark === true }
}

/**
 * The chat-thread store. `on()` is the owner's switch; while it is off `has` is false and `mark` writes nothing.
 * @param {{ path?: string, on?: () => boolean, now?: () => number }} [options]
 */
export function createChatThreads({ path = '', on = () => false, now = Date.now } = {}) {
  /** @type {Map<string, number>} session id -> marked at (ms) */
  let threads = new Map()
  if (path && existsSync(path)) {
    try {
      const saved = JSON.parse(readFileSync(path, 'utf8'))
      if (saved?.version === 1 && saved.threads && typeof saved.threads === 'object') {
        threads = new Map(Object.entries(saved.threads).filter(([id, at]) => SESSION.test(id) && Number.isFinite(at)))
      }
    } catch (error) { console.warn(`[chat-threads] unreadable store kept aside: ${error?.message || error}`) }
  }
  const save = () => {
    if (!path) return
    try {
      mkdirSync(dirname(path), { recursive: true })
      const temporary = `${path}.${process.pid}.tmp`
      writeFileSync(temporary, `${JSON.stringify({ version: 1, threads: Object.fromEntries(threads) })}\n`, { mode: 0o600 })
      renameSync(temporary, path)
    } catch (error) { console.warn(`[chat-threads] not saved: ${error?.message || error}`) }
  }
  const switchOn = () => { try { return on() === true } catch { return false } }
  const has = sessionId => typeof sessionId === 'string' && threads.size > 0 && threads.has(sessionId) && switchOn()
  return {
    on: switchOn,
    /** Is this thread a chat (switch on and marked)? */
    has,
    /** Every chat thread (none while the switch is off). */
    list: () => threads.size && switchOn() ? [...threads.keys()] : [],
    /** Remember a thread as a chat (switch on only). True when it is one now. */
    mark(sessionId) {
      if (typeof sessionId !== 'string' || !SESSION.test(sessionId) || !switchOn()) return false
      if (threads.has(sessionId)) return true
      threads.set(sessionId, now())
      if (threads.size > KEEP) {
        const oldest = [...threads.entries()].sort((a, b) => a[1] - b[1]).slice(0, threads.size - KEEP)
        for (const [id] of oldest) threads.delete(id)
      }
      save()
      return true
    },
    /** A list or detail row of a chat thread: marked `wizard_chat`, with no attention (no Ready card, no Inbox). */
    projectRow(row) {
      if (!row || typeof row !== 'object' || !has(String(row.id ?? row.session_id ?? ''))) return row
      const { wizard_attention: _attention, ...rest } = row
      return { ...rest, [CHAT_FIELD]: true }
    },
  }
}
