// Issue 761, round 4: an open chat's history read (GET /api/sessions/:id/messages?view=wizard) is asked every 3.5-15 s
// by each open window, and the live box served ~160 a minute. Each one re-ran a dozen whole-history projections over
// the same upstream page (parse, rewrite, stringify, ~100 ms of the Service's one thread for a long chat). Nearly all of
// them answered exactly what the last one did. This memo keeps the finished answer per thread and query, and serves it
// again while everything it was built from is the same:
// - the upstream page itself (its bytes, by digest: Hermes still answers every read, so a new message always shows);
// - the thread's run queue state (the queue's change mark; when other threads moved it, this thread's own turns
//   while all of them have finished, or, with a turn still queued, running or steered, this thread's own rows exactly
//   as they were: round 6);
// - whatever else the caller names in `extra` (switches, the sweep card);
// - at most `ttlMs` old, so anything read from disk along the way (media files, markers) is checked again soon.
// `peek` serves it without asking Hermes at all when the thread's own rows in state.db (count, newest id, live rows,
// newest time, their sizes: `threadMark`) are also unchanged since it was built. An answer carries an ETag; a client
// that sends it back gets 304 with no body.
// Issue 761, round 7: Hermes builds this page from state.db only (GET /api/sessions/:id/messages reads the stored
// transcript; nothing a running turn holds in memory is in it), so a chat whose turn is still going (`live`: a queued,
// running or steered turn of ours, or a Hermes turn lease) may skip Hermes too, but only for `liveMs` after Hermes last
// answered the same page. That caps anything the mark can't see (a same-size edit of an old row) at 15 s on a chat
// that is busy, where before every 3.5 s re-read of every Working chat fetched and hashed the whole page.
import { createHash } from 'node:crypto'

// Issue 761, round 5: 60 s, the same as the shell's own safety re-read of a quiet chat. At 20 s each open long chat was
// rebuilt three times a minute with nothing new in it.
export const HISTORY_MEMO_TTL_MS = 60_000
// Issue 761, round 7: the shell's re-read pace for a chat with any unfinished status.
export const HISTORY_LIVE_PEEK_MS = 15_000
// mark_walks / marks_kept (round 14): how often history-mark.mjs walked a thread's state.db rows for its mark, and how often
// it reused the walk because state.db had no new commit since.
// marks_late (issue 1039): reads that went on without the mark because its walk was slow.
// bare (round 20): history reads without view=wizard that the memo now covers too (a helper app polling a chat).
export const historyMemoStats = { hits: 0, misses: 0, unchanged: 0, mark_walks: 0, marks_kept: 0, marks_late: 0, skipped: 0, plain: 0, reads: 0, bare: 0 }
// Issue 761, round 16: the same counters for routed agents' open chats (agents-http.mjs proxyToAgent), kept apart so a
// box's /wizard/list-cache shows which side its history reads land on.
// Round 17: `skipped` counts open-chat reads the memo was asked for but could not use (not a 200 JSON page; a routed
// page naming too many files), `plain` history reads it does not cover at all (no view=wizard, the operator surface),
// so every history read a box serves shows up in one of the counters. `reads` (main stats only) counts every history
// read that reached the proxy, on any agent.
export const routedHistoryMemoStats = { hits: 0, misses: 0, unchanged: 0, skipped: 0, plain: 0, bare: 0 }

const digest = (bytes) => createHash('sha256').update(bytes).digest('base64url')
const turnsSignature = (turns) => JSON.stringify((Array.isArray(turns) ? turns : []).map((turn) => [turn?.publicRunId, turn?.status, turn?.terminalAt ?? null,
  turn?.upstreamRunId ?? '', turn?.retrySourceId ?? '', turn?.idempotencyKey ?? '']))
const allFinished = (turns) => (Array.isArray(turns) ? turns : []).every((turn) => turn?.terminalAt != null)

/**
 * queue: { mark(): string, turns(): array of { publicRunId, status, terminalAt, ... }, stamp?(): string } for this thread,
 * or null.
 */
// The thread's queue state is as it was: the queue did not move at all, or only other threads moved it and this thread's
// turns are unchanged and all finished (an unfinished turn's reason, steers and fold can change without a new turn).
function sameQueue(entry, queue) {
  let mark
  try { mark = queue ? String(queue.mark()) : '-' } catch { return false }
  if (mark === entry.mark) return true
  let turns
  try { turns = queue ? queue.turns() : [] } catch { return false }
  if (allFinished(turns) && turnsSignature(turns) === entry.turns) { entry.mark = mark; return true }
  // Issue 761, round 6: a chat whose own turn is still going (the chats people watch, re-read every 3.5 s) holds its
  // answer while this thread's own queue rows are as they were (`stamp`: their state, reason, fold, steers and last
  // write). On a busy box the queue's mark moves every few seconds (another chat's turn, a heartbeat), so before this
  // every Working chat was rebuilt on every read.
  let stamp
  try { stamp = typeof queue?.stamp === 'function' ? String(queue.stamp()) : '' } catch { return false }
  if (!stamp || stamp !== entry.stamp) return false
  entry.mark = mark
  return true
}

export function createHistoryMemo({ max = 48, maxBytes = 4 * 1024 * 1024, ttlMs = HISTORY_MEMO_TTL_MS, liveMs = HISTORY_LIVE_PEEK_MS, now = Date.now, stats = historyMemoStats } = {}) {
  const held = new Map()
  return {
    /** The kept answer for `key` when `upstream` and the thread's state are unchanged, else null. */
    get(key, upstream, { queue = null, extra = '', threadMark = '' } = {}) {
      const entry = held.get(key)
      if (!entry || now() - entry.at > ttlMs || entry.extra !== extra || entry.upstream !== digest(upstream)) { stats.misses++; return null }
      if (!sameQueue(entry, queue)) { stats.misses++; return null }
      // The page itself is unchanged: from here the thread's rows as they are now stand for it.
      entry.threadMark = threadMark
      entry.checkedAt = now()
      held.delete(key); held.set(key, entry)
      stats.hits++
      return entry
    },
    /** The kept answer for `key` without the page: only when the thread's state.db rows are unchanged too. */
    peek(key, { queue = null, extra = '', threadMark = '', live = false } = {}) {
      const entry = held.get(key)
      if (!entry || !threadMark || entry.threadMark !== threadMark || now() - entry.at > ttlMs || entry.extra !== extra || !sameQueue(entry, queue)) return null
      // A turn still going (round 7): served only while Hermes answered this same page in the last `liveMs`.
      let going = live
      try { going ||= Boolean(queue) && !allFinished(queue.turns()) } catch { return null }
      if (going && now() - (entry.checkedAt ?? entry.at) > liveMs) return null
      held.delete(key); held.set(key, entry)
      stats.unchanged++
      return entry
    },
    /** Keeps `body` (the finished answer) for `key`. Returns the entry, with its ETag. */
    set(key, upstream, body, { queue = null, extra = '', threadMark = '', contentType = 'application/json' } = {}) {
      const at = now()
      const entry = { at, checkedAt: at, upstream: digest(upstream), extra, threadMark, contentType, mark: '-', turns: '[]', stamp: '', body, etag: `"h${digest(body)}"` }
      if (body.length > maxBytes) return entry
      try {
        if (queue) {
          entry.mark = String(queue.mark()); entry.turns = turnsSignature(queue.turns())
          entry.stamp = typeof queue.stamp === 'function' ? String(queue.stamp() ?? '') : ''
        }
      } catch { return entry }
      held.delete(key); held.set(key, entry)
      while (held.size > max) held.delete(held.keys().next().value)
      return entry
    },
    clear() { held.clear() },
    get size() { return held.size },
  }
}

/** True when the request's If-None-Match names `etag`. */
export function etagMatches(request, etag) {
  const asked = String(request?.headers?.['if-none-match'] ?? '')
  return Boolean(etag) && asked.split(',').map((tag) => tag.trim().replace(/^W\//, '')).includes(etag)
}
