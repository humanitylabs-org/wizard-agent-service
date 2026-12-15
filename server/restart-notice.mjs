// Restart notice (humanitylabs-org/wizard-os#1650): whoever is about to restart part of the box (the App Manager
// around a Hermes gateway restart, its shutdown hook before a reboot, an operator) says so first, so an open app can
// tell the owner "Oscar is restarting · System update · usually back in about 2 min" instead of a bare
// "Reconnecting…" while everything is gone.
//
//   POST   /wizard/v1/restart-notice  {"what": "system", "reason": "System update", "expect_s": 120}
//   DELETE /wizard/v1/restart-notice  the restart is over (or called off)
//   GET    /wizard/v1/restart-notice  the notice, or {"notice": null}
//
// The notice lives only in this process: a restart of the Agent Service itself ends it, which is right, because
// the app then knows the box is back. It also lapses on its own (three times the expected time, at least 10 and at
// most 30 minutes), so a restarter that never says "done" can't leave it up. /wizard/health carries it as
// `restart_notice`, and the change long-poll's `restart` part moves when it is set or cleared, so an open app hears
// it within a couple of seconds. It is inert: nothing changes for anyone until something posts one, and the shell
// shows it only with the switch wizard/restart-notice on.

export const RESTART_NOTICE_WHAT = Object.freeze(['system', 'hermes', 'agent-service', 'wizardos', 'app'])
const DEFAULT_EXPECT_S = 120
const MAX_EXPECT_S = 3600
const MIN_KEEP_MS = 10 * 60_000
const MAX_KEEP_MS = 30 * 60_000

function invalid(code) { return Object.assign(new Error(code), { status: 400, code }) }

// Plain words only: one line, no markup, at most 80 characters.
function cleanReason(value) {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value !== 'string') throw invalid('invalid_reason')
  const text = value.replace(/\s+/gu, ' ').trim()
  if (text.length > 80 || /[<>]/u.test(text) || /[\u0000-\u001f\u007f]/u.test(text)) throw invalid('invalid_reason')
  return text
}

export function createRestartNotice({ now = () => Date.now(), log = line => console.log(line) } = {}) {
  let notice = null

  const current = () => {
    if (notice && now() > notice.until) {
      log(`[restart-notice] notice for ${notice.what} lapsed`)
      notice = null
    }
    return notice
  }

  const view = () => {
    const n = current()
    return n ? { what: n.what, reason: n.reason, expect_s: n.expectS, at: new Date(n.at).toISOString(), until: new Date(n.until).toISOString() } : null
  }

  return {
    set(input = {}) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('invalid_request')
      const what = input.what ?? 'system'
      if (!RESTART_NOTICE_WHAT.includes(what)) throw invalid('invalid_what')
      const reason = cleanReason(input.reason)
      let expectS = DEFAULT_EXPECT_S
      if (input.expect_s !== undefined) {
        expectS = Number(input.expect_s)
        if (!Number.isFinite(expectS) || expectS < 1 || expectS > MAX_EXPECT_S) throw invalid('invalid_expect_s')
        expectS = Math.round(expectS)
      }
      const at = now()
      notice = { what, reason, expectS, at, until: at + Math.min(MAX_KEEP_MS, Math.max(MIN_KEEP_MS, expectS * 3000)) }
      log(`[restart-notice] ${what} restarting${reason ? ` (${reason})` : ''}, about ${expectS} s`)
      return { notice: view() }
    },
    clear() {
      if (current()) log(`[restart-notice] ${notice.what} restart over`)
      notice = null
      return { notice: null }
    },
    status() { return { notice: view() } },
    // For /wizard/health: the notice or null.
    current: view,
    // For the change feed's `restart` part: moves when a notice is set, replaced or cleared.
    signature() { const n = current(); return n ? `notice|${n.what}|${n.at}|${n.expectS}|${n.reason}` : '' },
  }
}
