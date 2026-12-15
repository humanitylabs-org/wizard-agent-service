// Change number (wizard-ux issue 2332, docs/changes.md): one cheap long-poll that tells a client WHICH kind of
// owner state moved, so the phone holds one request instead of re-reading the Chats list every 15 s.
//
//   GET /wizard/v1/changes?since=<rev>&wait=<seconds>   ->   { rev, parts: { sessions, seen, inbox, ... } }
//
// Every part is the first 16 hex chars of a sha256 over that part's internal signature (file stats, the run
// queue's list revision), so no path, mtime or size ever leaves the box. `rev` hashes all parts in a fixed order.
// One shared checker serves every waiter: while at least one request waits, the signatures are recomputed every
// `checkMs` by a single unref'd timer; with nobody waiting there is no timer and no work at all.
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'

export const CHANGE_PARTS = Object.freeze(['sessions', 'seen', 'inbox', 'schedules', 'preferences', 'workspaces', 'agents', 'channels', 'restart'])
export const CHANGES_MAX_WAIT_S = 30
export const CHANGES_SINCE_MAX = 64

const hash16 = text => createHash('sha256').update(String(text)).digest('hex').slice(0, 16)

// `${mtimeMs}:${size}` of one file, '-' when it is missing, unreadable or not configured.
export function fileSignature(path) {
  if (!path) return '-'
  try { const st = statSync(path); return `${st.mtimeMs}:${st.size}` } catch { return '-' }
}

// A SQLite file: the database and its write-ahead log (a commit in WAL mode touches only the -wal file).
export function sqliteSignature(path) {
  return path ? `${fileSignature(path)}+${fileSignature(`${path}-wal`)}` : '-'
}

// since: opaque, at most 64 chars (missing = ''); wait: seconds, clamped to 0..30. null = invalid query.
export function parseChangesQuery(params) {
  const since = params.get('since') ?? ''
  const rawWait = params.get('wait')
  const wait = rawWait === null || rawWait === '' ? 0 : Number(rawWait)
  if (since.length > CHANGES_SINCE_MAX || !Number.isFinite(wait)) return null
  return { since, wait: Math.max(0, Math.min(CHANGES_MAX_WAIT_S, wait)) }
}

export function createChangeFeed({ parts, checkMs = 2000, log = line => console.warn(`[changes] ${line}`) } = {}) {
  if (typeof parts !== 'function') throw new TypeError('parts must be a function')
  const waiters = new Set()
  let timer = null, last = null

  function snapshot() {
    let raw = {}
    try { raw = parts() || {} } catch (error) { log(`signature failed: ${String(error?.message || error).slice(0, 160)}`) }
    const out = {}
    // A part made only of missing sources ('-|-|-') is the same as one that is not configured: the hash of '-'.
    for (const name of CHANGE_PARTS) out[name] = hash16(typeof raw[name] === 'string' && !/^[-|+]*$/u.test(raw[name]) ? raw[name] : '-')
    last = { rev: hash16(CHANGE_PARTS.map(name => `${name}=${out[name]}`).join('\n')), parts: out }
    return last
  }
  function stop() { if (timer) { clearInterval(timer); timer = null } }
  function check() {
    if (!waiters.size) { stop(); return }
    const now = snapshot()
    for (const w of [...waiters]) if (now.rev !== w.since) w.done(now)
  }
  function start() {
    if (timer) return
    timer = setInterval(check, checkMs)
    timer.unref?.()
  }

  return {
    snapshot,
    // Answers at once when `since` is not the current rev or `wait` <= 0; otherwise when the rev changes, after
    // `waitSeconds`, or when `signal` aborts (a closed client connection), whichever comes first.
    wait(since, waitSeconds, signal) {
      const now = snapshot()
      const seconds = Math.max(0, Math.min(CHANGES_MAX_WAIT_S, Number(waitSeconds) || 0))
      if (now.rev !== since || seconds <= 0 || signal?.aborted) return Promise.resolve(now)
      return new Promise(resolve => {
        const w = {
          since,
          done(value) {
            if (!waiters.delete(w)) return
            clearTimeout(t); signal?.removeEventListener?.('abort', onAbort)
            if (!waiters.size) stop()
            resolve(value)
          },
        }
        const onAbort = () => w.done(last)
        const t = setTimeout(() => w.done(snapshot()), seconds * 1000)
        waiters.add(w); signal?.addEventListener?.('abort', onAbort, { once: true })
        start()
      })
    },
    // Check now instead of at the next tick: a change that must reach waiting apps before the service stops (a
    // restart notice, wizard-os#1650) answers them at once.
    poke() { if (waiters.size) check() },
    waiting: () => waiters.size,
    ticking: () => timer !== null,
    close() { for (const w of [...waiters]) w.done(last); stop() },
  }
}
