// Follow main (issue 514, on for everyone on a box whose follow-main timer runs). The host step
// ops/wizard-agent-service-follow-main.py prepares the newest green main and deploys it, writing follow-main.json
// beside the releases. This side only reads that file: /wizard/health gains `follow_main`, and once the box has been behind main for 30 min the owner gets one notification, but only when
// there is a step he can take, named in it (issue 638): the timer stopped, or a prepare/deploy still fails after its
// retry. A red check on main, checks still running or GitHub unreachable is CI's and the builder's (the "Red main"
// workflow reruns it once, then files a bug), so it shows in health and tells nobody. One notice per cause until
// the box catches up, never one per merge. A box whose timer never ran (no status file) carries no field.
// A deploy that only waits for the heavy queue (issue 644) is `heavy-busy`: shown in health, sent to nobody. Only a
// wait longer than any heavy job may run is `heavy-stuck`, and that notice names the job holding the queue.
// Each notice carries the key `follow-main:<cause>`; once the box is current again the Service takes those notices back,
// so they leave the owner's inbox by themselves (notifications issue 73, its switch alerts-self-check).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const FOLLOW_MAIN_SCHEMA = 'wizard.follow-main/1'
export const FOLLOW_MAIN_NOTICE_MS = 30 * 60_000
// The timer runs every 5 min; a status this old means the host step is not running. A pass that is preparing or
// deploying may take up to its 60 min unit limit, so those states read stale only after that.
export const FOLLOW_MAIN_STALE_MS = 30 * 60_000
export const FOLLOW_MAIN_BUSY_STALE_MS = 75 * 60_000
const STATES = new Set(['current', 'waiting', 'preparing', 'deploying', 'behind', 'unknown'])
const CAUSES = new Set(['red-main', 'checks-pending', 'github', 'prepare', 'deploy', 'heavy-busy', 'heavy-stuck'])
// The owner hears only about these, and only once the try has failed again after its 30-min retry.
const OWNER_CAUSES = new Set(['prepare', 'deploy'])
// The deploy helper's refusal while a heavy job runs: a wait, never a failure (an older host step filed it as deploy).
const HEAVY_REFUSAL = /heavy queue not idle/
export const FOLLOW_MAIN_OWNER_FAILURES = 2
const SHA = /^[0-9a-f]{40}$/
const text = (v, max = 300) => typeof v === 'string' ? v.replace(/[\x00-\x1f]/g, ' ').slice(0, max) : undefined
const iso = v => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : undefined

/** The host step's status file, keeping only the fields Wizard shows; null when absent or not ours. */
export function readFollowMainStatus(path) {
  let data
  try { data = JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
  if (!data || data.schema !== FOLLOW_MAIN_SCHEMA || !STATES.has(data.state)) return null
  const out = { state: data.state }
  for (const key of ['live', 'main']) if (SHA.test(data[key] ?? '')) out[key] = data[key]
  if (Number.isSafeInteger(data.behind_by) && data.behind_by >= 0) out.behind_by = data.behind_by
  for (const key of ['behind_since', 'checked_at', 'deployed_at', 'heavy_since']) if (iso(data[key])) out[key] = data[key]
  if (text(data.reason)) out.reason = text(data.reason)
  if (text(data.heavy_job, 120)) out.heavy_job = text(data.heavy_job, 120)
  let cause = CAUSES.has(data.cause) ? data.cause : causeOf(out)
  if (cause === 'deploy' && HEAVY_REFUSAL.test(out.reason ?? '')) cause = 'heavy-busy'
  if (cause) out.cause = cause
  if (cause !== 'heavy-busy' && Number.isSafeInteger(data.failures) && data.failures > 0) out.failures = data.failures
  return out
}

/** The cause a host step older than issue 638 meant, read from its reason (it wrote no `cause`). */
function causeOf({ state, reason = '' }) {
  if (state === 'current') return undefined
  if (reason.startsWith('the newest change on main failed its checks')) return 'red-main'
  if (reason.startsWith("waiting for main's checks")) return 'checks-pending'
  if (reason.startsWith("couldn't read main")) return 'github'
  if (reason.startsWith("couldn't prepare the release")) return 'prepare'
  if (reason.startsWith('the deploy')) return 'deploy'
  return undefined
}

/** The owner-notice key for this status, or '' when nothing in it is the owner's to act on. */
export function ownerCause(status) {
  if (status.state === 'stale') return 'stale'
  if (status.state === 'behind' && status.cause === 'heavy-stuck') return 'heavy-stuck'
  if (status.state !== 'behind' || !OWNER_CAUSES.has(status.cause)) return ''
  return (status.failures ?? 0) >= FOLLOW_MAIN_OWNER_FAILURES ? status.cause : ''
}

/** The condition a behind notice is about, as the notifications app keeps it. */
export const followMainKey = cause => `follow-main:${cause}`

/** Plain words for the owner: how far behind, since when, why, and the one step he can take. */
export function behindMessage(status) {
  if (status.state === 'stale') {
    return `This Wizard has stopped following main: ${status.reason}. Merged changes won't go live until it runs again. ` +
      'To restart it, run: systemctl --user enable --now wizard-agent-service-follow-main.timer'
  }
  if (status.cause === 'heavy-stuck') {
    const job = status.heavy_job ? `heavy job ${status.heavy_job}` : 'a heavy job'
    const since = status.heavy_since ? ` since ${status.heavy_since.slice(0, 16).replace('T', ' ')} UTC` : ''
    return `Updates can't install on this Wizard: ${job} has held the heavy queue${since}, longer than any heavy job may run. ` +
      'Ask your agent to check that job and cancel it if it is stuck; the update then installs by itself.'
  }
  const count = status.behind_by ? `${status.behind_by} merged change${status.behind_by === 1 ? '' : 's'}` : 'The newest merged changes'
  const since = status.behind_since ? ` since ${status.behind_since.slice(0, 16).replace('T', ' ')} UTC` : ''
  const why = status.reason ? `: ${status.reason}` : ''
  return `${count} on main ${status.behind_by === 1 ? "hasn't" : "haven't"} gone live on this Wizard${since}${why}. ` +
    `It failed again after a retry. Ask your agent to run wizard-agent-service-deploy ${status.main ?? 'with the newest main'} on this Wizard and fix what it reports.`
}

export function createFollowMain({ statusPath, notifier = null, now = Date.now, noticeMs = FOLLOW_MAIN_NOTICE_MS, staleMs = FOLLOW_MAIN_STALE_MS, busyStaleMs = FOLLOW_MAIN_BUSY_STALE_MS, log = console.error } = {}) {
  const enabled = () => Boolean(statusPath)
  const sentPath = statusPath ? join(dirname(statusPath), 'follow-main-notified.json') : ''
  // The causes the owner already heard about in this behind episode (cleared once the box is current again).
  let sent = null
  // The causes of an ended episode whose notice is still to be taken back (the notifications app was not reachable).
  let over = new Set()
  const sentKeys = () => {
    if (sent !== null) return sent
    const names = list => new Set((Array.isArray(list) ? list : []).map(String))
    try {
      const data = JSON.parse(readFileSync(sentPath, 'utf8'))
      sent = names(data.keys)
      over = names(data.over)
    } catch { sent = new Set() }
    return sent
  }
  const remember = (keys, ended = over) => {
    sent = keys
    over = ended
    try {
      mkdirSync(dirname(sentPath), { recursive: true })
      const tmp = `${sentPath}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({ keys: [...keys], ...(over.size ? { over: [...over] } : {}), at: new Date(now()).toISOString() }) + '\n')
      renameSync(tmp, sentPath)
    } catch { /* kept in memory; at worst one repeat after a restart */ }
  }
  /** The status as health shows it, null when the timer never ran here; an old one reads stale. */
  function status() {
    const found = readFollowMainStatus(statusPath)
    if (!found) return null
    const checked = Date.parse(found.checked_at ?? '')
    const limit = ['preparing', 'deploying'].includes(found.state) ? Math.max(staleMs, busyStaleMs) : staleMs
    if (!Number.isFinite(checked) || now() - checked > limit) {
      return { ...found, state: 'stale', reason: `the follow-main timer has not run since ${found.checked_at ?? 'an unknown time'}`, last_state: found.state }
    }
    return found
  }
  /** Take back the notices of an ended episode; what fails stays in `over` for the next tick. */
  async function retract(s) {
    if (!over.size || !notifier?.resolve || !notifier.available?.('main')) return
    const note = `This Wizard caught up with main${s.main ? ` (${s.main.slice(0, 7)})` : ''}.`
    for (const cause of [...over]) {
      try {
        await notifier.resolve({ agent: 'main', key: followMainKey(cause), note })
        remember(sentKeys(), new Set([...over].filter(c => c !== cause)))
      } catch {
        log('[follow-main] behind notice not taken back yet: notifications unavailable')
        return
      }
    }
  }
  return {
    /** null on a box that does not follow main; otherwise { state, live, main, behind_by, behind_since, reason }. */
    health() {
      return enabled() ? status() : null
    },
    /** Tell the owner once per cause, after the box has been behind for noticeMs, and only when it is his to act on. */
    async tick() {
      if (!enabled()) return null
      const s = status()
      if (!s) return null
      if (s.state === 'current') {
        // Caught up: the next episode of the same cause is news again, and this one's notices are no longer true.
        if (sentKeys().size) remember(new Set(), new Set([...over, ...sentKeys()]))
        await retract(s)
        return null
      }
      const behindAt = Date.parse(s.behind_since ?? '')
      const late = s.state === 'stale' || (Number.isFinite(behindAt) && now() - behindAt >= noticeMs)
      const key = ownerCause(s)
      if (!late || !key) return null
      if (sentKeys().has(key) || !notifier?.available?.('main')) return null
      try {
        await notifier.send({ agent: 'main', title: 'Wizard is behind', message: behindMessage(s), resolveKey: followMainKey(key) })
        // Behind again with the same key before the old notice was taken back: that would now take back this one too.
        remember(new Set([...sentKeys(), key]), new Set([...over].filter(c => c !== key)))
        log('[follow-main] owner told the box is behind main')
        return key
      } catch {
        log('[follow-main] behind notice pending: notifications unavailable')
        return null
      }
    },
  }
}
