// Every Hermes state.db read behind a helper follow-up (delegation-follow-through.mjs's tick, helper-resume.mjs, and the
// re-check before a follow-up is queued and sent), as one plain-data request, so the Service runs them in its slow-reads
// worker. Issue 1041: they walk every Wizard thread's newest message and read whole transcripts; on the HTTP thread a
// large, cold state.db held every request for up to 12 s. Synchronous and possibly very slow: worker only on a box.
import { findPendingFollowThroughs } from './delegation-follow-through.mjs'
import { continuationAllowed, findIdleUndeliveredHelperReceipts } from './delegation-receipts.mjs'
import { captureContinuation, continuationCurrent, requireCurrentContinuation } from './helper-continuation.mjs'
import { readHelperStatuses } from './helper-status.mjs'

export function readHelperWork(path, { op, pending, token, sessionId, now = Date.now() } = {}) {
  // Threads whose newest message is a completion the agent has not answered.
  if (op === 'completions') return findPendingFollowThroughs(path, { now })
  // Saved helper results that never reached their idle thread.
  if (op === 'receipts') return findIdleUndeliveredHelperReceipts(path, { now })
  // One of those, checked again right before it is followed up: { allowed, token }. `allowed`: the thread is free for a
  // continuation; `token`: null when this result is no longer current.
  if (op === 'capture') {
    if (!continuationAllowed(path, pending.sessionId, pending.delegationId, now)) return { allowed: false, token: null }
    const captured = captureContinuation(path, pending)
    return { allowed: true, token: continuationCurrent(path, captured, now) ? captured : null }
  }
  // The re-check at admission and at dispatch: null, or why the follow-up may not go out.
  if (op === 'require') {
    try { requireCurrentContinuation(path, token, now); return null }
    catch (error) { return { message: String(error?.message ?? error), status: Number(error?.status) || 503 } }
  }
  // The owner's own "continue" on one thread: { pending, token }, or null when nothing can be resumed.
  if (op === 'resume') {
    if (!readHelperStatuses(path, [sessionId], { now }).get(sessionId)?.resumeEligible) return null
    // Delivery is not an answer: a later FYI can hide the completion from the watcher.
    // Reuse its receipt identity, but skip answered/stale candidates before selecting one.
    for (const candidate of [...findPendingFollowThroughs(path, { now }), ...findIdleUndeliveredHelperReceipts(path, { now, includeDelivered: true })]) {
      if (candidate.sessionId !== sessionId) continue
      const captured = captureContinuation(path, candidate)
      if (continuationCurrent(path, captured, now)) return { pending: candidate, token: captured }
    }
    return null
  }
  throw new Error('unknown helper read')
}
