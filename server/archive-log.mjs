// Who archived a chat (issue 764). Every archive or unarchive the Service makes or passes on to Hermes is printed as one
// `[threads] archived <id> source=<source>` line and kept in a small rotating JSON-lines file in the Service state, so
// "why did my chat disappear?" can be answered after a container restart too.
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

export const ARCHIVE_SOURCE_HEADER = 'x-wizard-archive-source'
const SOURCE = /^[a-z0-9][a-z0-9:_.-]{0,63}$/u
const MAX_BYTES = 256 * 1024

/** A clean source name (`owner-tap`, `catch-up`, `watch:preserve`), or `unknown`. */
export function archiveSource(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return SOURCE.test(text) ? text : 'unknown'
}

/**
 * The archive change a sessions PATCH body asks for, with `source` taken off: Hermes refuses unknown session fields
 * (400 unsupported_session_field), so the client's source never reaches it. Returns null for anything else.
 * @param {unknown} value parsed JSON body
 * @param {Record<string, unknown>} [headers] request headers (node:http lower-case names)
 */
export function archivePatch(value, headers = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const header = headers?.[ARCHIVE_SOURCE_HEADER]
  const hasSource = Object.hasOwn(value, 'source')
  const { source, ...rest } = /** @type {Record<string, unknown>} */ (value)
  const archived = typeof rest.archived === 'boolean' ? rest.archived : undefined
  if (archived === undefined && !hasSource) return null
  return {
    archived,
    source: archiveSource(typeof source === 'string' && source ? source : Array.isArray(header) ? header[0] : header),
    body: hasSource ? rest : value,
    stripped: hasSource,
  }
}

/** @param {{ path?: string, now?: () => number, log?: (line: string) => void, maxBytes?: number }} [options] */
export function createArchiveLog({ path = '', now = Date.now, log = line => console.log(line), maxBytes = MAX_BYTES } = {}) {
  const write = (entry) => {
    if (!path) return
    try {
      mkdirSync(dirname(path), { recursive: true })
      let size = 0
      try { size = statSync(path).size } catch { size = 0 }
      if (size >= maxBytes) renameSync(path, `${path}.1`)
      appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
    } catch { /* the line above is still in the Service log */ }
  }
  return {
    path,
    /** @param {{ session: string, archived: boolean, source?: string, agent?: string, by?: string }} change */
    record({ session, archived, source, agent = '', by = '' }) {
      if (!session || typeof archived !== 'boolean') return null
      const entry = { at: new Date(now()).toISOString(), session: String(session), archived, source: archiveSource(source),
        ...(agent ? { agent: String(agent) } : {}), ...(by ? { by: String(by) } : {}) }
      log(`[threads] ${archived ? 'archived' : 'unarchived'} ${entry.session} source=${entry.source}${by ? ` by=${by}` : ''}${agent ? ` agent=${agent}` : ''}`)
      write(entry)
      return entry
    },
    /** Newest last; the rotated copy first. */
    read(session = '') {
      if (!path) return []
      const rows = []
      for (const file of [`${path}.1`, path]) {
        let text = ''
        try { text = readFileSync(file, 'utf8') } catch { continue }
        for (const line of text.split('\n')) {
          if (!line) continue
          try { const row = JSON.parse(line); if (!session || row.session === session) rows.push(row) } catch { /* a torn line */ }
        }
      }
      return rows
    },
  }
}

/**
 * Issue 922: what this Service knows about its main agent's archived chats when it can't read Hermes' state.db. Wraps
 * an archive log: every change recorded through it (and, read once on first use, the log's file from before a
 * restart) is kept as the newest change per chat. Changes made for another agent (`agent` set) are left out.
 * `lastActive(id)` names the chat's last activity (seconds) when it is recorded, if known; `changed(id)` hears each
 * main-agent change.
 * @param {ReturnType<typeof createArchiveLog>} log
 * @param {{ lastActive?: (id: string) => number, changed?: (id: string) => void, max?: number, now?: () => number }} [options]
 */
export function createArchiveMemory(log, { lastActive = () => 0, changed = () => {}, max = 500, now = Date.now } = {}) {
  /** @type {Map<string, { archived: boolean, at: number, last_active: number }>} */
  const known = new Map()
  let loaded = false
  const put = (entry, active = 0) => {
    if (!entry || entry.agent || !entry.session || typeof entry.archived !== 'boolean') return
    const at = Date.parse(entry.at) || now(), had = known.get(entry.session)
    if (had && had.at > at) return
    known.set(entry.session, { archived: entry.archived, at, last_active: active || (had && had.at === at ? had.last_active : 0) })
    if (known.size > max) {
      const oldest = [...known].sort((a, b) => a[1].at - b[1].at).slice(0, known.size - max)
      for (const [id] of oldest) known.delete(id)
    }
  }
  const load = () => {
    if (loaded) return
    loaded = true
    try { for (const entry of log.read()) put(entry) } catch { /* a log that can't be read knows nothing */ }
  }
  return {
    ...log,
    /** @param {Parameters<ReturnType<typeof createArchiveLog>['record']>[0]} change */
    record(change) {
      const entry = log.record(change)
      if (entry && !entry.agent) {
        let active = 0
        try { active = Number(lastActive(entry.session)) || 0 } catch { active = 0 }
        put(entry, active)
        try { changed(entry.session) } catch { /* a listener never breaks the record */ }
      }
      return entry
    },
    /** The chats whose newest change archived them, newest change first: [{ id, at (ms), last_active (s, 0 = unknown) }]. */
    archivedChats(limit = 100) {
      load()
      return [...known].filter(([, k]) => k.archived).sort((a, b) => b[1].at - a[1].at).slice(0, limit)
        .map(([id, k]) => ({ id, at: k.at, last_active: k.last_active }))
    },
    /** True when the newest change this Service knows for the chat archived it. */
    archived(id) { load(); return known.get(id)?.archived === true },
  }
}
