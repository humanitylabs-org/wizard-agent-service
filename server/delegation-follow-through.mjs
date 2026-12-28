// Delegation follow-through for agents that cannot join delegated work inside a run.
//
// Stock Hermes runs delegate_task in the background for a stateful API session: the run ends with
// "the subagent is working", and the subagent's result is saved into the thread as a user-role
// "[ASYNC DELEGATION BATCH COMPLETE …]" row that the agent only reads on the next turn. Hermes
// deliberately never wakes the model by itself for API sessions; the client owns the next turn.
//
// The Agent Service is that client. This watcher finds Wizard threads whose newest message is such a
// completion row, with no turn running, and starts one continuation run so the agent finishes the
// original request without the person having to say anything. Each completion row is followed up
// at most once (delegation identity when available, otherwise session + row id). Portable installs
// inject the HTTP finder; an explicitly configured Hermes state path also enables receipt recovery.
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { readUndeliveredHelperReceipts, completionDelegationId, receiptKey, ownerGate, receiptConsumed, RECEIPT_PREFIX } from './delegation-receipts.mjs'
import { readHelperWork } from './helper-reads.mjs'
import { trackWork } from './speed-meter.mjs'

export const FOLLOW_THROUGH_PREFIX = '[ASYNC DELEGATION BATCH COMPLETE'
// Wizard app threads and phone-intake (Wizard Inbox) threads both show in Wizard, so both get the next turn.
export const FOLLOW_THROUGH_SESSION_PREFIXES = ['wizard_', 'wizard-assistant-']
export const FOLLOW_THROUGH_INPUT = '[Wizard follow-through] The delegated results above have arrived. Finish the original request now.'

// Newest active message per eligible thread, when it is a recent completion row. Grouping MAX(id)
// over every message took ~250 ms of the shared loop every 5 s (3 M rows). Instead, walk the
// distinct prefixed session ids with index seeks (a loose index scan) and seek each one's newest
// row through (session_id, id). Same rows, a fraction of the cost; unprefixed threads were always
// filtered out below, so they are never read.
const prefixUpperBound = (prefix) => prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)
function newestFollowThroughRows(database, sessionPrefixes, cutoffSeconds) {
  const prefixes = [...new Set(sessionPrefixes.filter((prefix) => typeof prefix === 'string' && prefix))]
  const distinct = database.prepare(`
    WITH RECURSIVE ids(id) AS (
      SELECT MIN(session_id) FROM messages WHERE session_id >= ? AND session_id < ?
      UNION ALL
      SELECT (SELECT MIN(session_id) FROM messages WHERE session_id > ids.id AND session_id < ?) FROM ids WHERE ids.id IS NOT NULL
    ) SELECT id FROM ids WHERE id IS NOT NULL
  `)
  const newest = database.prepare(`
    SELECT session_id, id AS message_id, role, timestamp AS at, content
      FROM messages
     WHERE session_id = ? AND COALESCE(active, 1) = 1
     ORDER BY id DESC LIMIT 1
  `)
  const sessionIds = new Set()
  for (const prefix of prefixes) {
    const upper = prefixUpperBound(prefix)
    for (const { id } of distinct.all(prefix, upper, upper)) sessionIds.add(String(id))
  }
  const rows = []
  followThroughReadStats.walks++
  for (const id of sessionIds) {
    followThroughReadStats.seeks++
    const row = completionRow(newest.get(id), cutoffSeconds)
    if (row) rows.push(row)
  }
  return rows
}
const completionRow = (row, cutoffSeconds) => row?.role === 'user' && Number(row.at) >= cutoffSeconds && typeof row.content === 'string'
  && row.content.slice(0, FOLLOW_THROUGH_PREFIX.length) === FOLLOW_THROUGH_PREFIX ? row : null

// Issue 761: the watcher ticks every 5 s and the walk above seeks every Wizard thread's newest message, so a box with
// thousands of threads spent seconds a minute on it while nothing happened. A thread's newest message only changes
// when a message is written to it, so after one full walk only threads with messages past the last seen rowid are
// read again, plus the few threads already waiting. A full walk still runs every 15 minutes (and whenever the
// database looks replaced), so a row made active again or another out-of-order change is never missed for long.
const FULL_WALK_MS = 15 * 60_000
const followThroughMemo = new Map()
/** Read counters (tests): full walks and per-thread newest-message seeks. */
export const followThroughReadStats = { walks: 0, seeks: 0 }
function newestFollowThroughRowsIncremental(database, path, sessionPrefixes, cutoffSeconds, nowMs) {
  const prefixes = [...new Set(sessionPrefixes.filter((prefix) => typeof prefix === 'string' && prefix))]
  // The age window is part of the key: a wider window must walk once to find the older rows it admits.
  const key = `${path}\u0000${Math.round(nowMs / 1000 - cutoffSeconds)}\u0000${prefixes.join('\u0000')}`
  const maxRow = Number(database.prepare('SELECT MAX(rowid) AS id FROM messages').get()?.id ?? 0)
  const memo = followThroughMemo.get(key)
  if (!memo || nowMs - memo.walkedAt >= FULL_WALK_MS || nowMs < memo.walkedAt || maxRow < memo.maxRow) {
    const rows = newestFollowThroughRows(database, prefixes, cutoffSeconds)
    followThroughMemo.set(key, { walkedAt: nowMs, maxRow, waiting: new Set(rows.map(row => String(row.session_id))) })
    return rows
  }
  const newest = database.prepare(`
    SELECT session_id, id AS message_id, role, timestamp AS at, content
      FROM messages
     WHERE session_id = ? AND COALESCE(active, 1) = 1
     ORDER BY id DESC LIMIT 1
  `)
  const check = new Set(memo.waiting)
  if (maxRow > memo.maxRow) {
    // No DISTINCT: SQLite then walks a whole session index instead of seeking past the rowid.
    for (const { session_id: id } of database.prepare('SELECT session_id FROM messages WHERE rowid > ?').all(memo.maxRow)) {
      if (typeof id === 'string' && prefixes.some(prefix => id.startsWith(prefix))) check.add(id)
    }
  }
  const rows = [], waiting = new Set()
  for (const id of check) {
    followThroughReadStats.seeks++
    const row = completionRow(newest.get(id), cutoffSeconds)
    if (row) { rows.push(row); waiting.add(id) }
  }
  followThroughMemo.set(key, { walkedAt: memo.walkedAt, maxRow, waiting })
  return rows
}

/** Sessions waiting on a follow-through: newest active message is a completion row, no live turn. */
export function findPendingFollowThroughs(sessionDbPath, { now = Date.now(), maxAgeSeconds = 2 * 3600, sessionPrefixes = FOLLOW_THROUGH_SESSION_PREFIXES } = {}) {
  if (!sessionDbPath || !existsSync(sessionDbPath)) return []
  const database = new DatabaseSync(sessionDbPath, { readOnly: true })
  try {
    const nowSeconds = now / 1000
    const rows = newestFollowThroughRowsIncremental(database, sessionDbPath, sessionPrefixes, nowSeconds - maxAgeSeconds, now)
    let leased = new Set()
    try {
      leased = new Set(database.prepare('SELECT conversation_id FROM session_turn_leases WHERE expires_at > ?').all(nowSeconds).map((row) => String(row.conversation_id)))
    } catch { /* older Hermes without leases */ }
    return rows
      .filter(row => sessionPrefixes.some(prefix => String(row.session_id).startsWith(prefix))
        && !leased.has(String(row.session_id)) && !ownerGate(database, String(row.session_id)))
      .map(row => {
        const sessionId = String(row.session_id), delegationId = completionDelegationId(row.content)
        if (delegationId && receiptConsumed(database, sessionId, delegationId)) return null
        const receipt = delegationId ? readUndeliveredHelperReceipts(sessionDbPath, { now, delegationId, includeDelivered: true })
          .find(r => r.sessionId === sessionId) : null
        return { agent_id: 'hermes', session_id: sessionId, sessionId, messageId: Number(row.message_id), at: Number(row.at),
          ...(delegationId ? { delegationId, key: receiptKey(delegationId), input: receipt?.input
            ?? RECEIPT_PREFIX + delegationId + '\nThe saved helper findings below arrived. Finish the original request under its latest instructions and release authority.\n\n' + row.content } : {}) }
      }).filter(Boolean)
  } finally {
    database.close()
  }
}

// One completion keeps one stable admission identity, but an attempt that ended failed/interrupted
// before the agent took the results must not pin that key forever: the retry body differs (fresh run
// instructions), so reusing the key was an "idempotency key conflict" and the thread never woke.
// A queued/running/completed attempt stands ("already running: fine"); cancelled stays stale;
// a failed/interrupted attempt whose upstream run is still live stands too (no double wake).
export const HELPER_RETRY_STATUSES = new Set(['failed', 'interrupted'])
export const MAX_HELPER_ATTEMPTS = 3
export const helperAttemptKey = (key, attempt) => attempt <= 1 ? key : `${key}~attempt-${attempt}`
export async function resolveHelperAttempt(key, { lookup, upstreamLive = async () => false }) {
  for (let attempt = 1; attempt <= MAX_HELPER_ATTEMPTS; attempt++) {
    const attemptKey = helperAttemptKey(key, attempt)
    const record = lookup(attemptKey)
    if (!record) return { key: attemptKey, attempt }
    if (!HELPER_RETRY_STATUSES.has(record.status)) return { key: attemptKey, attempt, record }
    // Unknown upstream liveness is not permission to start a second turn.
    let live
    try { live = await upstreamLive(record) } catch { live = null }
    if (live !== false) return { key: attemptKey, attempt, record, live: live ?? 'unknown' }
  }
  return { exhausted: true }
}

/**
 * Start the watcher. `find()` returns the pending threads ({ sessionId, messageId }); without it they are read from state.db.
 * `read(input)` runs one helper-reads.mjs read of state.db; the Service passes its slow-reads worker (issue 1041),
 * so no tick reads state.db on the HTTP thread.
 * `admit(sessionId, input, idempotencyKey)` submits one run through the service's normal admission
 * path. `enabled()` is checked every tick so it turns itself off on agents that join delegated work
 * inside the run.
 */
export function startDelegationFollowThrough({ sessionDbPath = '', read: readState = async input => readHelperWork(sessionDbPath, input),
  find, admit, enabled, allowSession = () => true, eligible = async () => true, busySession = async () => false, intervalMs = 5000, log = () => {} }) {
  const done = new Set()
  let busy = false, stopped = false, pending
  const runTick = async (idle) => {
    const read = (input) => idle(readState(input))
    if (busy || stopped) return
    busy = true
    try {
      if (!(await enabled())) return
      const completions = find ? await find() : sessionDbPath ? await read({ op: 'completions' }) : []
      const completionSessions = new Set(completions.map(row => row.sessionId))
      const receipts = (sessionDbPath ? await read({ op: 'receipts' }) : []).filter(row => !completionSessions.has(row.sessionId))
      const touchedSessions = new Set()
      for (const pending of [...completions, ...receipts].filter(row => allowSession(row.sessionId))) {
        if (!await eligible(pending.sessionId) || await busySession(pending.sessionId)) continue
        if (touchedSessions.has(pending.sessionId)) continue
        const key = pending.key ?? `wizard-follow-through-${pending.sessionId}-${pending.messageId}`
        // Portable HTTP installations have no receipt DB. Preserve the exact observed
        // completion identity; the service revalidates it over HTTP at admission/dispatch.
        const { allowed, token } = sessionDbPath ? await read({ op: 'capture', pending })
          : { allowed: true, token: { kind: 'http-completion', sessionId: pending.sessionId, messageId: pending.messageId, at: pending.at } }
        if (stopped) return
        if (!allowed) continue
        touchedSessions.add(pending.sessionId)
        if (!token || done.has(key)) continue
        done.add(key)
        try {
          await admit(pending.sessionId, pending.input ?? FOLLOW_THROUGH_INPUT, key, token)
          log(`follow-through started for ${pending.sessionId} (${pending.delegationId ?? `row ${pending.messageId}`})`)
        } catch (error) {
          done.delete(key)
          // A turn can win the race after the preflight. This is a deferred receipt,
          // not a failed continuation; retain it for revalidation after that turn ends.
          if (error?.code === 'helper_session_busy') continue
          // Every attempt failed: say so once and leave the thread for the owner's Resume, not a retry storm.
          if (error?.code === 'helper_attempts_exhausted') done.add(key)
          log(`follow-through failed for ${pending.sessionId}: ${error?.message ?? error}`)
        }
      }
    } catch (error) {
      if (!stopped) log(`follow-through scan failed: ${error?.message ?? error}`)
    } finally {
      busy = false
    }
  }
  const tick = () => {
    if (stopped) return Promise.resolve()
    if (!pending) pending = trackWork('follow-through tick', runTick).finally(() => { pending = null })
    return pending
  }
  const timer = setInterval(tick, intervalMs)
  timer.unref?.()
  return { stop: () => { stopped = true; clearInterval(timer); return pending }, tick }
}
