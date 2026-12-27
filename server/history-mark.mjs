// An open chat's history mark (history-memo.mjs `threadMark`): one value that moves whenever a row of the chat, or of a
// session below it, is added, removed, edited or compacted in Hermes' state.db, so an unchanged chat is served again
// without asking Hermes for the page.
//
// Issue 1039: working it out is not cheap. The columns it sums sit after `content` in a row, so SQLite reads the text of
// every message on the way to them; on a large state.db that is not in memory one walk took 32-57 s. It ran on the HTTP
// thread, where every phone request waited for it. Now the walk (createHistoryMarkReader) runs in a worker, and the
// HTTP side (createHistoryMarks) waits only briefly: no mark just means Hermes is asked for the page.
import { createReadOnlySqlite, preparedRead } from './read-only-sqlite.mjs'

const MARKS_KEPT = 64
const NONE = Object.freeze({ mark: '', live: false })

/** The walk itself. Synchronous and possibly very slow: worker only. */
export function createHistoryMarkReader(path) {
  const connection = createReadOnlySqlite(path)
  // Issue 761, round 7: the mark also counts the rows' sizes, order and compaction (Hermes edits rows in place: display
  // metadata, a merged or cleared message, a compaction) and the messages of the thread's child sessions (a compression
  // continues the chat in a child), so a chat whose turn is running can skip Hermes while its rows are as they were.
  // Columns a state.db lacks are left out. `live`: Hermes holds a turn lease on the thread.
  const markSql = new WeakMap()
  const queries = (db) => {
    let sql = markSql.get(db)
    if (sql) return sql
    const columns = (table) => { try { return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name)) } catch { return new Set() } }
    const messageColumns = columns('messages'), sessionColumns = columns('sessions')
    const parts = (m) => {
      const out = ['count(*) AS n', `max(${m}id) AS last`, `total(${m}active) AS live`, `max(${m}timestamp) AS at`, `total(${m}timestamp) AS times`]
      for (const column of ['content', 'tool_calls', 'reasoning', 'reasoning_content', 'display_kind', 'display_metadata']) {
        if (messageColumns.has(column)) out.push(`total(octet_length(${m}${column}) * (${m}id % 9973 + 1)) AS size_${column}`)
      }
      for (const column of ['compacted', 'display_order']) if (messageColumns.has(column)) out.push(`total(${m}${column} * (${m}id % 9973 + 1)) AS sum_${column}`)
      return out.join(', ')
    }
    sql = {
      own: `SELECT ${parts('')} FROM messages WHERE session_id = ?`,
      // The same over every session below it (a compressed chat goes on in a child, and again in the child's child after
      // the next compression; Hermes edits those rows in place too). Depth capped at 32, as Hermes' own resolver.
      children: sessionColumns.has('parent_session_id')
        ? `WITH RECURSIVE below(id, depth) AS (SELECT id, 1 FROM sessions WHERE parent_session_id = ?
            UNION SELECT s.id, below.depth + 1 FROM sessions s JOIN below ON s.parent_session_id = below.id WHERE below.depth < 32)
          SELECT ${parts('m.')} FROM below CROSS JOIN messages m ON m.session_id = below.id` : '',
    }
    markSql.set(db, sql)
    return sql
  }
  // Issue 761, round 14: the shell reads a long chat in pages of 500, oldest first (wizard-ux live.js messages()), so
  // one re-read of a 2,000-row chat asks for this mark four times within a few milliseconds. The rows' part of the mark
  // is kept per thread while no other connection has committed to state.db since (PRAGMA data_version moves on every
  // commit Hermes makes), so it is exactly what a fresh walk would give. The lease part is read every time (it ends by
  // the clock, not by a write).
  const keptMarks = new WeakMap()
  return {
    close: () => connection.close(),
    /** { mark, live, walked, ms }: `mark` '' when it cannot be read; `ms`: how long the walk took. */
    read(sessionId) {
      const db = connection.get()
      if (!db || !sessionId) return { ...NONE, walked: false, ms: 0 }
      const started = performance.now()
      let walked = false
      try {
        let rows = null
        let kept = keptMarks.get(db)
        let version = null
        try { version = preparedRead(db, 'PRAGMA data_version').get()?.data_version ?? null } catch { version = null }
        if (version != null) {
          if (!kept || kept.version !== version) { kept = { version, marks: new Map() }; keptMarks.set(db, kept) }
          rows = kept.marks.get(sessionId) ?? null
        }
        if (!rows) {
          walked = true
          const sql = queries(db)
          const row = preparedRead(db, sql.own).get(sessionId)
          const children = sql.children ? preparedRead(db, sql.children).get(sessionId) : null
          rows = [...Object.values(row), ...(children ? Object.values(children) : [])]
          if (version != null) {
            kept.marks.set(sessionId, rows)
            while (kept.marks.size > MARKS_KEPT) kept.marks.delete(kept.marks.keys().next().value)
          }
        }
        // Hermes running a turn in this thread (from any surface).
        let live = false
        try { live = Boolean(preparedRead(db, 'SELECT 1 FROM session_turn_leases WHERE conversation_id = ? AND expires_at > ? LIMIT 1').get(sessionId, Date.now() / 1000)) } catch { /* no lease table */ }
        return { mark: JSON.stringify([...rows, live]), live, walked, ms: performance.now() - started }
      } catch { return { ...NONE, walked, ms: performance.now() - started } }
    },
  }
}

export const HISTORY_MARK_WAIT_MS = 500
// A walk this slow is not worth repeating on every read of the chat: the chat then rests for REST_FACTOR times as long as
// the walk took (at most REST_MAX_MS), so a busy box does not read a big chat from disk over and over.
const SLOW_WALK_MS = 1000
const REST_FACTOR = 10
const REST_MAX_MS = 10 * 60_000
const RESTING_MAX = 500

/**
 * The HTTP side. `read(thread)` asks the worker. A mark is only ever used by the read that asked for it, so it is never
 * older than the page it stands for; one that comes too late is dropped. The worker does one read at a time, so only one
 * is ever asked for: others take their turn here, and those whose wait runs out first are never asked.
 * @param {{ read: (thread: string) => Promise<any>, waitMs?: number, now?: () => number, stats?: Record<string, number> }} options
 */
export function createHistoryMarks({ read, waitMs = HISTORY_MARK_WAIT_MS, now = Date.now, stats = {} }) {
  const resting = new Map()
  const count = (name) => { stats[name] = (stats[name] ?? 0) + 1 }
  const rests = (thread) => (resting.get(thread) ?? 0) > now()
  const ask = async (thread) => {
    const got = await read(thread)
    count(got?.walked ? 'mark_walks' : 'marks_kept')
    resting.delete(thread)
    if (got?.ms > SLOW_WALK_MS) {
      resting.set(thread, now() + Math.min(REST_MAX_MS, got.ms * REST_FACTOR))
      while (resting.size > RESTING_MAX) resting.delete(resting.keys().next().value)
    }
    return got?.mark ? { mark: got.mark, live: got.live === true } : NONE
  }
  let late = false, turn = Promise.resolve()
  return {
    /** @returns {Promise<{ mark: string, live: boolean }>} */
    async mark(thread) {
      if (late || rests(thread)) { count('marks_late'); return NONE }
      let waiting = true, asking = false, done = false, timer
      const answer = turn.then(async () => {
        if (!waiting || rests(thread)) return null
        asking = true
        try { return await ask(thread) } catch { return NONE } finally { done = true; late = false }
      })
      turn = answer
      const got = await Promise.race([answer, new Promise((resolve) => { timer = setTimeout(resolve, waitMs, null) })])
      clearTimeout(timer)
      waiting = false
      if (got) return got
      count('marks_late')
      if (asking && !done) late = true
      return NONE
    },
  }
}
