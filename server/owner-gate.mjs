// The one gate in front of every route (issue 1083): a caller with no key gets nothing but the short public list.
//
// The Service always knew the owner from a stranger (principals.mjs), but each route had to remember to check, and
// with WIZARD_AUTH_MODE=none many answered anyone on the box. Here a route is closed until it is opened: a new route
// needs no check of its own to be safe from a caller without a key. WIZARD_AUTH_MODE=none only skips the outer browser
// sign-in, never this.
//
// Who passes: the owner, the Service itself, an agent (its own scope follows), a machine route with its own valid
// credential (service.mjs `machineCredential`), and the public list below. Loopback, Host and peer address never count.

const HEALTH_PATH = '/wizard/health' // queue counts and versions: no owner data, no action
const READ = new Set(['GET', 'HEAD'])

/** Routes anyone on the box may read: the health probe and the shell's own static files (`staticFile`). */
export function publicRoute(method, pathname, { staticFile = false } = {}) {
  return READ.has(method) && (staticFile || pathname === HEALTH_PATH)
}

const LOG_EVERY_MS = 60 * 60 * 1000
const LOG_KEYS_MAX = 200

/** One log line an hour per method, route and client, so the box's owner can see which program still calls without a
 *  key. Only the first three path segments are written: later ones can be thread or file ids. */
export function createRefusalLog({ log = line => console.warn(line), now = () => Date.now() } = {}) {
  const logged = new Map()
  return (request, pathname) => {
    const route = `/${String(pathname).split('/').filter(Boolean).slice(0, 3).join('/')}`.slice(0, 80)
    const client = String(request.headers?.['user-agent'] || 'unnamed client').replace(/[^\x20-\x7e]/gu, '').slice(0, 60)
    const key = `${request.method} ${route} (${client})`
    const at = now()
    if (at - (logged.get(key) ?? -Infinity) < LOG_EVERY_MS) return
    if (logged.size >= LOG_KEYS_MAX) logged.delete(logged.keys().next().value)
    logged.delete(key)
    logged.set(key, at)
    log(`[auth] refused a caller without a key: ${key}`)
  }
}
