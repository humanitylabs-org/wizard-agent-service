// Issue 938: a snoozed chat comes back when the agent posts a visible reply in it, and only then.
// Machine turns (scheduled runs, watcher checks, helper follow-ups) no longer clear a snooze when they are admitted;
// their finished answer decides: a visible reply wakes the chat to Inbox, a [SILENT] or empty one leaves it snoozed.
// Owner sends, archive/restore and Boomerang returns clear the snooze where they always did.

const WOKEN_KEEP = 2000

/** A run time as ms: seconds (Hermes and the queue), ms, or an ISO string; 0 when unknown. */
export function runTimeMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value
  if (typeof value === 'string' && value) { const ms = Date.parse(value); return Number.isFinite(ms) ? ms : 0 }
  return 0
}

/**
 * store: ThreadDispositionStore; isSilent(output) -> true for a [SILENT] answer.
 * Direct (chat) threads only; the Operator has no snooze. Returns noteRun(agent, sessionId, run, runId, finishedAt?) -> true when it woke the chat.
 */
export function createSnoozeWake({ store, isSilent, now = Date.now, log = () => {} }) {
  const woken = new Set() // a reply wakes its chat once; reading it again after a new snooze never does
  return function noteRun(agent, sessionId, run, runId = '', finishedAt = 0) {
    if (typeof sessionId !== 'string' || !sessionId || run?.status !== 'completed') return false
    const output = typeof run.output === 'string' ? run.output : ''
    if (!output.trim() || isSilent(output)) return false
    const snoozedAt = store.deferredAt('direct', sessionId, agent)
    if (!snoozedAt) return false
    const id = String(runId || run.run_id || run.id || '')
    const key = id ? `${agent}\n${sessionId}\n${id}` : ''
    if (key && woken.has(key)) return false
    // The reply must land after the snooze: an answer the owner already had when he snoozed never wakes it. The run's
    // own completion time comes first; when the queue saw it finish (finishedAt) or now are only fallbacks.
    const at = runTimeMs(run.completed_at) || runTimeMs(run.finished_at) || runTimeMs(run.updated_at) || runTimeMs(finishedAt) || now()
    if (at <= snoozedAt) return false
    store.clearSession('direct', sessionId, agent)
    if (key) {
      woken.add(key)
      if (woken.size > WOKEN_KEEP) woken.delete(woken.values().next().value)
    }
    log(`[threads] snooze ended ${sessionId}: agent reply ${id || 'unknown run'}`)
    return true
  }
}
