// The owner's one time zone (wizard-os issue 1948): settings.json `clock.timezone`. Schedules follow it (scheduler.mjs,
// system-jobs.mjs) and the App Manager hands it to every app (/wizard/owner-clock.json), so Calendar and the reports
// move with it. `owner_clock.source` says who set it: 'owner' here, 'calendar' or 'device' when the App Manager took
// over an earlier choice; the App Manager never replaces a zone the owner set.
import { readFileSync } from 'node:fs'
import { updateSettings, readSettings, validTimeZone } from './wizard-os-settings.mjs'

// What a box uses until the App Manager or the owner has set a zone.
export const FALLBACK_ZONE = 'Asia/Bangkok'

/** The usual name of an IANA zone ('america/new_york' -> 'America/New_York'), or '' (offsets such as '+07:00' too). */
export function zoneName(value) {
  if (typeof value !== 'string' || value.length > 64 || !/^[A-Za-z]/u.test(value)) return ''
  try { return new Intl.DateTimeFormat('en-US', { timeZone: value.trim().replace(/ /gu, '_') }).resolvedOptions().timeZone } catch { return '' }
}

/** The zone jobs were made in before the App Manager took over Calendar's or a device's, '' when it did not. */
export function zoneBefore(settingsPath) {
  try {
    const by = JSON.parse(readFileSync(settingsPath, 'utf8')).owner_clock
    return ['calendar', 'device'].includes(by?.source) ? validTimeZone(by.before) || FALLBACK_ZONE : ''
  } catch { return '' }
}

/** An app's door to this one setting, with its own app token (`PUT /wizard/v1/owner-clock`, wizard-calendar issue 139):
 * Calendar's Time zone picker and its agent tool. Only the apps named here, never another installed app. */
export const OWNER_CLOCK_PATH = '/wizard/v1/owner-clock'
export const OWNER_CLOCK_APPS = Object.freeze(['wizard-calendar'])

export function setOwnerZone(settingsPath, zone) {
  updateSettings(settingsPath, (raw) => {
    raw.clock = { ...(raw.clock && typeof raw.clock === 'object' ? raw.clock : {}), timezone: zone }
    raw.owner_clock = { source: 'owner' }
  })
}

const TOOL = {
  name: 'wizard_time_zone',
  description: "[WizardOS] The owner's time zone for the whole Wizard. No arguments: the zone and the local date and time now; use them for \"today\", report dates and every time you show. Pass time_zone to change it when the owner asks or says they moved or are travelling and want their day to follow: daily schedules, Calendar and reports then all use it. Never edit an app's settings or a schedule by hand for this.",
  inputSchema: { type: 'object', properties: { time_zone: { type: 'string', description: 'IANA name, e.g. America/New_York for Miami. Omit to read.' } }, additionalProperties: false },
}

const ok = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })
const bad = (text) => ({ isError: true, content: [{ type: 'text', text }] })

/** `zone()`: the zone in use; `mayChange(agentId)`: whose word counts as the owner's; `follow(agentId)`: moves
 * every schedule now and returns that agent's own moved ones (another agent's names stay its own). */
export function ownerZoneTool({ settingsPath, zone, mayChange = () => false, follow = () => [], now = Date.now }) {
  const answer = (more = {}) => {
    const name = zone()
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: name, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'long' })
      .formatToParts(now()).map((part) => [part.type, part.value]))
    return ok({ time_zone: name, date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, weekday: p.weekday,
      chosen: Boolean(readSettings(settingsPath).settings.clock.timezone), ...more })
  }
  return {
    /** The app's `{ time_zone, agent? }`: with `agent` an agent asked the app, so the same agents may as here. */
    fromApp(input) {
      if (!settingsPath) return { status: 503, body: { error: 'settings_unavailable' } }
      if (Object.hasOwn(input, 'agent') && !mayChange(input.agent)) return { status: 403, body: { error: 'agent_not_allowed' } }
      const wanted = zoneName(input.time_zone)
      if (!wanted) return { status: 400, body: { error: 'invalid_time_zone' } }
      try { setOwnerZone(settingsPath, wanted) } catch { return { status: 500, body: { error: 'settings_not_saved' } } }
      follow('')
      return { status: 200, body: { time_zone: wanted } }
    },
    list: () => (settingsPath ? [TOOL] : []),
    call(name, args = {}, agentId) {
      if (name !== TOOL.name) return undefined
      if (!settingsPath) return bad('This Wizard has no settings file, so its time zone can\'t be read.')
      if (args?.time_zone === undefined) return answer()
      if (!mayChange(agentId)) return bad("Only the owner's main or default agent changes the time zone. Ask the owner to tell that agent.")
      const wanted = zoneName(args.time_zone)
      if (!wanted) return bad('time_zone must be an IANA name such as America/New_York or Asia/Bangkok.')
      try { setOwnerZone(settingsPath, wanted) } catch { return bad('The time zone could not be saved. Try again.') }
      if (zone() !== wanted) return answer({ note: "Saved, but this Wizard's service is set to a fixed zone (WIZARD_SCHEDULER_TIMEZONE), so schedules stay on it." })
      return answer({ moved_schedules: follow(agentId).filter((job) => job.when.cron).map((job) => ({ name: job.name, next_run: job.nextRun })),
        note: 'Every daily schedule that follows the owner moved; yours are listed. Calendar and other apps follow within a minute or two. Schedules kept in another zone on purpose, and scheduled app checks, stay as they were.' })
    },
  }
}
