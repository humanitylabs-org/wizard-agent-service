// What an earlier version's Send to inbox left on a box (wizard-ux issue 3383 lists those chats again): a worker record
// with `sent_at` on a thread Hermes hides.
import { createHash } from 'node:crypto'

export function legacySent(store: any, thread: string, title = thread, agent = 'hermes') {
  const made = store.capture({ agent, thread_id: thread, source: 'chats:send', title, dedupe_hash: createHash('sha256').update(`${agent}\n${thread}`).digest('hex').slice(0, 32) }, { ready: true, fields: { worker: true, sent_at: store.now() } })
  if (made.created) return made.record
  for (const r of Object.values<any>(store.data.records)) if (r.agent === agent && r.thread_id === thread) { delete r.owner_turn_at; delete r.listed_at; r.sent_at = store.now() }
  return made.record
}
