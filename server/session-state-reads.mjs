// What a thread is now (archived, hidden), read one session at a time from an agent runtime's HTTP API
// (`GET /api/sessions/<id>`), for when its state.db can't be read: privately routed agents (wizard-ux issue 2254)
// and a main agent without WIZARD_HERMES_STATE_PATH (issue 922). State flags only, never content.
//
// Reads are kept for `ttlMs`, so the shell's Sent poll and the chat list ask each thread at most that often, and one
// page waits at most `pageMs`: what isn't read by then is left out of this page and lands in the kept reads for the
// next one. Every thread of the page is asked (4 at a time); a runtime that stops answering (a read throws) is asked
// nothing more for this page. A thread the runtime no longer has (404) is kept as unknown; a failed read is asked
// again next time.

/** @param {any} row */
export function sessionStateOf(row) {
  if (!row || typeof row !== 'object') return null
  return { archived: row.archived === true || row.archived === 1, hidden: row.hidden === true || row.hidden === 1 }
}

/**
 * @param {{ ttlMs?: number, pageMs?: number, max?: number, now?: () => number }} [options]
 */
export function createSessionStateReads({ ttlMs = 10_000, pageMs = 3000, max = 2000, now = Date.now } = {}) {
  /** @type {Map<string, { at: number, row: Record<string, any> | null }>} */
  const cache = new Map()
  const key = (scope, id) => `${scope}\u0000${id}`
  const fresh = (scope, id) => {
    const hit = cache.get(key(scope, id))
    return hit && now() - hit.at < ttlMs ? hit : null
  }
  /**
   * Reads the ids not already in `out` and not kept fresh. `fetchRow(id)` resolves `{ ok, status, row }` (row: the
   * session object) and throws when the runtime can't be reached. Returns Map id → kept session row (fresh reads only).
   * @param {string} scope
   * @param {string[]} ids
   * @param {(id: string) => Promise<{ ok: boolean, status: number, row?: any }>} fetchRow
   * @param {Set<string>} [skip]
   */
  const rows = async (scope, ids, fetchRow, skip = new Set()) => {
    const ask = []
    for (const id of new Set(ids)) if (!skip.has(id) && !fresh(scope, id)) ask.push(id)
    let stalled = false, timer
    const readOne = async (id) => {
      try {
        const { ok, status, row } = await fetchRow(id)
        const value = ok && row && typeof row === 'object' ? row : null
        if (ok || status === 404) cache.set(key(scope, id), { at: now(), row: value })
      } catch { stalled = true }
    }
    const queue = [...ask]
    const work = Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => { while (queue.length && !stalled) await readOne(queue.shift()) }))
      .finally(() => { while (cache.size > max) cache.delete(cache.keys().next().value) })
    await Promise.race([work, new Promise(resolve => { timer = setTimeout(resolve, pageMs); timer.unref?.() })])
    clearTimeout(timer)
    const out = new Map()
    for (const id of new Set(ids)) {
      if (skip.has(id)) continue
      const hit = fresh(scope, id)
      if (hit?.row) out.set(id, hit.row)
    }
    return out
  }
  return {
    rows,
    /** Map id → { archived, hidden }, added to `out` (ids already in it are not asked). */
    async states(scope, ids, fetchRow, out = new Map()) {
      for (const [id, row] of await rows(scope, ids, fetchRow, new Set(out.keys()))) {
        const state = sessionStateOf(row)
        if (state) out.set(id, state)
      }
      return out
    },
    /** A thread changed here (archived, restored): its next read asks the runtime again. */
    forget(scope, id) { cache.delete(key(scope, id)) },
  }
}
