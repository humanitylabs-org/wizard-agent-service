// Installed apps that keep restarting (wizard-troubleshooter issue 78). An agent on a
// standard box has no Docker access, so the Troubleshooter's guardian watches the app containers on the host and writes
// app-health.json beside apps.json every minute. Without a recent file nothing here says anything, so with the guardian
// stopped (or an older Troubleshooter) `wizard_apps` gives only its app list.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const FRESH_MS = 10 * 60_000

/** Map of app id -> last log line for the apps that keep restarting now; null when nobody is watching. */
export function readAppHealth(appsJsonPath, now = Date.now()) {
  if (!appsJsonPath) return null
  let doc
  try { doc = JSON.parse(readFileSync(join(dirname(appsJsonPath), 'app-health.json'), 'utf8')) } catch { return null }
  if (!Array.isArray(doc?.restarting) || !(Math.abs(now - Date.parse(doc.checked_at)) < FRESH_MS)) return null
  return new Map(doc.restarting.filter((app) => typeof app?.id === 'string').map((app) => [app.id, String(app.last_log_line ?? '')]))
}
