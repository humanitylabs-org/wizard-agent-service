// Issue 761, round 4: an open chat's history read (GET /api/sessions/:id/messages?view=wizard) is asked every 3.5-15 s
// by each open window, and the live box served ~160 a minute. Each one re-ran a dozen whole-history projections over
// the same upstream page (parse, rewrite, stringify, ~100 ms of the Service's one thread for a long chat). Nearly all of
// them answered exactly what the last one did. This memo keeps the finished answer per thread and query, and serves it
// again while everything it was built from is the same:
// - the upstream page itself (its bytes, by digest: Hermes still answers every read, so a new message always shows);
// - the thread's run queue state (the queue's change mark; when other threads moved it, this thread's own turns,
//   and only while every one of them has finished, so a queued, running or steered turn is always projected afresh);
// - whatever else the caller names in `extra` (switches, the sweep card);
// - at most `ttlMs` old, so anything read from disk along the way (media files, markers) is checked again soon.
// An answer also carries an ETag; a client that sends it back gets 304 with no body.
import { createHash } from 'node:crypto'

export const HISTORY_MEMO_TTL_MS = 30_000
export const historyMemoStats = { hits: 0, misses: 0, notModified: 0 }

const digest = (bytes) => createHash('sha256').update(bytes).digest('base64url')
const turnsSignature = (turns) => JSON.stringify((Array.isArray(turns) ? turns : []).map((turn) => [turn?.publicRunId, turn?.status, turn?.terminalAt ?? null,
  turn?.upstreamRunId ?? '', turn?.retrySourceId ?? '', turn?.idempotencyKey ?? '']))
const allFinished = (turns) => (Array.isArray(turns) ? turns : []).every((turn) => turn?.terminalAt != null)

/**
 * queue: { mark(): string, turns(): array of { publicRunId, status, terminalAt, ... } } for this thread, or null.
 */
export function createHistoryMemo({ max = 48, maxBytes = 4 * 1024 * 1024, ttlMs = HISTORY_MEMO_TTL_MS, now = Date.now } = {}) {
  const held = new Map()
  return {
    /** The kept answer for `key` when `upstream` and the thread's state are unchanged, else null. */
    get(key, upstream, { queue = null, extra = '' } = {}) {
      const entry = held.get(key)
      if (!entry || now() - entry.at > ttlMs || entry.extra !== extra || entry.upstream !== digest(upstream)) { historyMemoStats.misses++; return null }
      let mark
      try { mark = queue ? String(queue.mark()) : '-' } catch { historyMemoStats.misses++; return null }
      if (mark !== entry.mark) {
        // The queue moved, perhaps only for other threads: this thread's turns decide, and only finished ones can be
        // trusted to project the same (an unfinished turn's reason, steers and fold can change without a new turn).
        let turns
        try { turns = queue ? queue.turns() : [] } catch { historyMemoStats.misses++; return null }
        if (!allFinished(turns) || turnsSignature(turns) !== entry.turns) { historyMemoStats.misses++; return null }
        entry.mark = mark
      }
      held.delete(key); held.set(key, entry)
      historyMemoStats.hits++
      return entry
    },
    /** Keeps `body` (the finished answer) for `key`. Returns the entry, with its ETag. */
    set(key, upstream, body, { queue = null, extra = '' } = {}) {
      const entry = { at: now(), upstream: digest(upstream), extra, mark: '-', turns: '[]', body, etag: `"h${digest(body)}"` }
      if (body.length > maxBytes) return entry
      try {
        if (queue) { entry.mark = String(queue.mark()); entry.turns = turnsSignature(queue.turns()) }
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
