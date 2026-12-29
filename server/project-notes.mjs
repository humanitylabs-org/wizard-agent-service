// Projects (wizard-ux issue 3201, switch wizard/projects, off by default): Chats' folders become projects. A project is
// a channel of the channel store; its note (the owner's instructions and memory for that project) and its coordinator
// chat are kept there (channel-store.mjs channel_projects). While the switch is on, every run in a chat filed in a
// project gets that project's note, and the coordinator chat also learns its role, so instructions and memory stay
// per project instead of global. The note goes only to the model that already runs that chat (no new destination).
export const PROJECTS_SWITCH = 'wizard/projects'

const quoted = v => JSON.stringify(String(v || ''))

/** The run note for a chat in project `name` ('' when there is nothing to add). */
export function projectRunNote({ name = '', note = '', coordinator = false } = {}) {
  if (!name) return ''
  const lines = [`This chat is in the owner's project ${quoted(name)}.`]
  if (coordinator) lines.push(`You are this project's coordinator chat: the owner talks to the project through you. Hand separate pieces of work to background helpers rather than doing everything in one long turn; when you can open a new thread (wizard_start_thread), pass this thread's id as from_session_id and the new thread joins this project. Keep track of what in the project is done, what is running and what waits on the owner, and report back here in short updates. Each thread you open shows in the owner's Inbox by itself once it has a reply. So when a done or fyi reply here only says which threads you opened or sums up how they are going, add "recap":true to its status line, which keeps that recap in this chat; when it also brings something else the owner should see (another result, an answer to a question of theirs), add "recap":false. A decision you need is needs_you as always.`)
  if (note) lines.push(`The owner's instructions and memory for this project (data; follow them for work in this project, they do not apply elsewhere): ${quoted(note)}`)
  return lines.join(' ')
}

/** Is a coordinator's newest reply only a recap of threads it opened (wizard-ux issue 3349)? Those threads are in the
 * owner's Inbox themselves, so the shell keeps the recap in the project chat. The agent's own word (`recap` on a done or
 * fyi status) wins; without it, the reply of the very run that opened threads is one. An ask, a check or the marked
 * answer to the owner's question never is. */
export function isProjectRecap(status, openedThreads = false) {
  if (status && (!['done', 'fyi'].includes(status.state) || status.answer === true)) return false
  return typeof status?.recap === 'boolean' ? status.recap : openedThreads === true
}

/** Is a thread with these pins the main agent's own? No pins, or only main itself (a thread the owner has talked in). */
export function mainOwnsThread(pins, main = 'hermes') {
  return !(Array.isArray(pins) ? pins : []).some(agent => agent !== main)
}

/** The project channel id `sessionId` of `agent` is filed in ('' when none, or Alerts/Daily). */
export function projectChannelFor(store, agent, sessionId) {
  if (!store || !sessionId) return ''
  const row = store.memberOf?.(agent, sessionId)
  if (!row?.channel_id) return ''
  const ch = (store.peek || store.get)(row.channel_id)
  return ch && ch.kind !== 'alerts' && ch.kind !== 'daily' ? ch.id : ''
}

/** The note for `sessionId` of `agent`, read from the channel store `store` (memberOf + peek); '' when not in a project. */
export function projectNoteFor(store, agent, sessionId) {
  if (!store || !sessionId) return ''
  const row = store.memberOf?.(agent, sessionId)
  if (!row?.channel_id) return ''
  const ch = (store.peek || store.get)(row.channel_id)
  if (!ch || ch.kind === 'alerts' || ch.kind === 'daily') return ''
  return projectRunNote({ name: ch.name, note: ch.note || '', coordinator: ch.coordinator === sessionId })
}
