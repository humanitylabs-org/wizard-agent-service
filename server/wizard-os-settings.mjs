// WizardOS settings, the bootstrap payload and the app list for Wizard front ends.
//
// One small file, $WIZARD_OS_HOME/settings.json (default ~/.wizard-os/settings.json), holds the
// few facts every WizardOS piece needs and no agent stores for us: who the user is, what they
// call their agent, their clock. The Agent Service owns the format; front ends read it through
// GET /wizard/v1/bootstrap and never hardcode any of it.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { appView } from './app-views.mjs'
import { chatsView, CHATS_DEFAULT } from './chats-views.mjs'

export const BOOTSTRAP_VERSION = 1
export const DEFAULT_AGENT_NAME = 'Wizard'

export function wizardOsHome(env = process.env) {
  return resolve(env.WIZARD_OS_HOME || resolve(env.HOME || homedir(), '.wizard-os'))
}

function cleanText(value, max) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, max) : ''
}

export function validTimeZone(value) {
  if (typeof value !== 'string' || !value || value.length > 64) return ''
  try { new Intl.DateTimeFormat('en-US', { timeZone: value }); return value } catch { return '' }
}

/** One https origin, no path ('https://wizard.example.ts.net'); anything else is ''. Loopback http is allowed for a box with no tailnet yet. */
export function validOrigin(value) {
  if (typeof value !== 'string' || !value || value.length > 300) return ''
  let u
  try { u = new URL(value) } catch { return '' }
  const loopback = u.protocol === 'http:' && /^(?:localhost|127\.0\.0\.1|\[::1\])$/u.test(u.hostname)
  if ((u.protocol !== 'https:' && !loopback) || u.username || u.password || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) return ''
  return u.origin
}

function validHost(value) {
  return typeof value === 'string' && /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/iu.test(value) ? value.toLowerCase() : ''
}

/** The exact Tailscale HTTPS origin of this box ('https://wizard.tail1234.ts.net'), or ''. */
export function validTailnetOrigin(value) {
  const origin = validOrigin(value)
  if (!origin) return ''
  const u = new URL(origin)
  return u.protocol === 'https:' && /^[a-z0-9.-]+\.ts\.net$/u.test(u.hostname) ? origin : ''
}

/** A Tailscale login name as Serve reports it (lower-cased), or ''. */
export function validLogin(value) {
  if (typeof value !== 'string') return ''
  const login = value.trim().toLowerCase()
  return login && login.length <= 320 && !/[\s\x00-\x1f\x7f,]/u.test(login) ? login : ''
}

function validStamp(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(value) && Number.isFinite(Date.parse(value)) ? value : ''
}

function validDayStart(value) {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value) ? value : '00:00'
}

/** Normalised settings. Unknown fields are ignored; nothing here is secret. */
export function normalizeSettings(raw, { canStartAgent = (id) => id === 'hermes' } = {}) {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const owner = value.owner && typeof value.owner === 'object' ? value.owner : {}
  const agent = value.agent && typeof value.agent === 'object' ? value.agent : {}
  const clock = value.clock && typeof value.clock === 'object' ? value.clock : {}
  const voice = value.voice && typeof value.voice === 'object' ? value.voice : {}
  const fastRouter = value.fast_router && typeof value.fast_router === 'object' ? value.fast_router : {}
  const network = value.network && typeof value.network === 'object' && !Array.isArray(value.network) ? value.network : {}
  const access = value.access && typeof value.access === 'object' && !Array.isArray(value.access) ? value.access : {}
  const tailscale = access.tailscale && typeof access.tailscale === 'object' && !Array.isArray(access.tailscale) ? access.tailscale : {}
  const setup = value.setup && typeof value.setup === 'object' && !Array.isArray(value.setup) ? value.setup : {}
  const links = value.links && typeof value.links === 'object' && !Array.isArray(value.links) ? value.links : {}
  const tailnetOrigin = validTailnetOrigin(tailscale.origin)
  const ownerLogins = tailnetOrigin && Array.isArray(tailscale.owner_logins)
    ? [...new Set(tailscale.owner_logins.map(validLogin).filter(Boolean))].slice(0, 1) : []
  const vocabulary = Array.isArray(voice.vocabulary)
    ? voice.vocabulary.map((word) => cleanText(word, 40)).filter(Boolean).slice(0, 80)
    : []
  return {
    schema: 1,
    // Retired choice: every owner is on Own (Wizard adds no reply style); older shells may still PUT a value.
    response_style: 'own',
    agents: { default_agent_id: typeof value.agents?.default_agent_id === 'string' && canStartAgent(value.agents.default_agent_id) ? value.agents.default_agent_id : 'hermes' },
    owner: {
      name: cleanText(owner.name, 80),
      place: cleanText(owner.place, 80),
    },
    agent: {
      name: cleanText(agent.name, 40) || DEFAULT_AGENT_NAME,
      // 'hermes-plugin': the wizard-os Hermes plugin puts the WizardOS kernel in the agent's system prompt, so
      // runs carry only app changes. '' (any other harness): every run carries the full kernel.
      adapter: agent.adapter === 'hermes-plugin' ? 'hermes-plugin' : '',
    },
    clock: {
      // Empty means "use the device's own time zone"; that is right for a person carrying a phone.
      timezone: validTimeZone(clock.timezone),
      day_starts_at: validDayStart(clock.day_starts_at),
    },
    voice: {
      language: cleanText(voice.language, 12) || '',
      vocabulary,
    },
    // The fast model that sorts orb utterances into phone commands vs agent requests. It is not the
    // agent: these calls never go through Hermes. `account` names which connected account pays for
    // it (claude, chatgpt, tinfoil, ...); until WizardOS has a shared accounts service, `endpoint`
    // + `key_env` say how to reach it. The key itself never lives in this file.
    fast_router: {
      account: cleanText(fastRouter.account, 40),
      model: cleanText(fastRouter.model, 120),
      endpoint: typeof fastRouter.endpoint === 'string' && /^https?:\/\/[^\s]+$/u.test(fastRouter.endpoint) ? fastRouter.endpoint.slice(0, 300) : '',
      key_env: typeof fastRouter.key_env === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/u.test(fastRouter.key_env) ? fastRouter.key_env : '',
    },
    // How this box is reached. Inside Wizard every link is a path ("/cinequeue/"), so it opens on whatever
    // address the device already uses (localhost on the Mac, the tailnet name on a phone) and none of this
    // is needed. base_url is only for links that leave Wizard (a message, an email, a QR code): '' until the
    // box has a reachable address (e.g. after "Connect your phone" turns on Tailscale), then its https origin.
    // aliases are this box's former hostnames; front ends fold links to them back into paths.
    network: {
      base_url: validOrigin(network.base_url),
      aliases: Array.isArray(network.aliases) ? [...new Set(network.aliases.map(validHost).filter(Boolean))].slice(0, 8) : [],
    },
    // Who may use this box through Tailscale Serve (tailnet-access.mjs), written by "Connect your phone"
    // (phone-setup.mjs) once the box is signed in and serving: the exact https origin and the one Tailscale
    // login that owns this node. Both or neither: an origin without an owner authorizes nobody. This is an
    // authorization input: settings.json must be writable only by the Service and owner-trusted box tools.
    access: {
      tailscale: tailnetOrigin && ownerLogins.length ? { origin: tailnetOrigin, owner_logins: ownerLogins } : { origin: '', owner_logins: [] },
    },
    // Setup app progress (ISO times, '' = not yet): the first-run checklist was seen, phone setup was
    // started, and the owner's phone was first seen.
    setup: {
      seen_at: validStamp(setup.seen_at),
      phone_started_at: validStamp(setup.phone_started_at),
      phone_seen_at: validStamp(setup.phone_seen_at),
    },
    // How the shell opens links that leave Wizard. reader (off unless an exact `true`) routes them into the
    // installed Browser Reader. panel is core (James, 9 Nov 2026: "make this part of core"): on unless an exact
    // `false` opts out; the WizardOS Android app opens them in a browser panel over Wizard (a Custom Tab drawn by
    // the phone's default browser). Desktop, PWA and Mac ignore panel.
    // The off-by-default trial release (9 Nov 2026) wrote exactly {reader:false, panel:false} on every settings PUT
    // for owners who never chose: that shape is "not chosen", so panel stays on. ownerLinks() keeps PUTs from
    // writing it again.
    links: {
      reader: links.reader === true,
      panel: links.panel !== false || trialDefaultLinks(links),
    },
  }
}

/** The exact `links` block the off-by-default trial release auto-wrote on any settings PUT: not an owner choice. */
function trialDefaultLinks(links) {
  return Boolean(links) && typeof links === 'object' && !Array.isArray(links) && links.reader === false && links.panel === false
    && Object.keys(links).length === 2
}

/**
 * The `links` block a settings PUT writes: only keys an owner wrote (stored, then this request), never the defaults
 * (so a later default change reaches them), minus a default-valued reader and the trial release's auto-written block.
 * Returns undefined when nothing is left, so settings.json carries no `links` key.
 */
export function ownerLinks(stored, input) {
  const block = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const merged = { ...(trialDefaultLinks(stored) ? {} : block(stored)), ...block(input) }
  const out = {}
  for (const key of ['reader', 'panel']) if (typeof merged[key] === 'boolean') out[key] = merged[key]
  if (out.reader === false) delete out.reader
  return Object.keys(out).length ? out : undefined
}

/** An absolute link for use outside Wizard: base_url + path. '' when this box has no outside address yet. */
export function externalUrl(settings, path = '/') {
  const base = settings?.network?.base_url || ''
  if (!base) return ''
  const p = String(path || '/')
  if (!p.startsWith('/') || p.startsWith('//') || p.startsWith('/\\')) return ''
  return base + p
}

/** The router to call for this request: settings first, then the service's env defaults. */
export function resolveFastRouter(settings, fallback = null, env = process.env) {
  const r = settings?.fast_router
  if (r?.endpoint && r?.model) return { url: r.endpoint, model: r.model, key: r.key_env ? String(env[r.key_env] || '') : '', account: r.account || '' }
  return fallback && fallback.url && fallback.model ? { ...fallback, account: fallback.account || '' } : null
}

/** Read settings.json on every call (it is tiny), so edits apply without a restart. */
export function readSettings(path, options = {}) {
  if (!path || !existsSync(path)) return { settings: normalizeSettings({}, options), source: 'default' }
  try {
    if (statSync(path).size > 64 * 1024) throw new Error('too large')
    return { settings: normalizeSettings(JSON.parse(readFileSync(path, 'utf8')), options), source: 'file' }
  } catch {
    return { settings: normalizeSettings({}, options), source: 'invalid' }
  }
}

/**
 * Change settings.json: `mutate(raw)` edits the parsed file in place. Fields this service does not
 * know survive (other WizardOS pieces write their own keys); the result must still normalise. Writes
 * are atomic (temp file + rename). A file that exists but is not valid JSON is never overwritten.
 * Returns the normalised settings.
 */
export function updateSettings(path, mutate) {
  if (!path) throw Object.assign(new Error('settings path not configured'), { code: 'settings_unavailable' })
  let raw = { schema: 1 }
  if (existsSync(path)) {
    if (statSync(path).size > 64 * 1024) throw Object.assign(new Error('settings too large'), { code: 'settings_invalid' })
    try { raw = JSON.parse(readFileSync(path, 'utf8')) } catch { throw Object.assign(new Error('settings unreadable'), { code: 'settings_invalid' }) }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Object.assign(new Error('settings unreadable'), { code: 'settings_invalid' })
  }
  mutate(raw)
  const text = `${JSON.stringify(raw, null, 1)}\n`
  if (Buffer.byteLength(text) > 64 * 1024) throw Object.assign(new Error('settings too large'), { code: 'settings_invalid' })
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, text, { mode: 0o644 })
  renameSync(temporary, path)
  return normalizeSettings(raw)
}

// Own: Wizard sends only WizardOS facts and protocol, no reply-style rules.
export const RESPONSE_STYLES = ['summary', 'concise', 'own']

// Bounded, local-only experiment counters. No timestamps, identifiers, content or network sink.
const counter = n => Number.isSafeInteger(n) && n >= 0 ? n : 0
export function recordResponseStyleSwitch(raw, before, after) {
  if (before === after) return
  const prior = raw.response_style_experiment || {}
  raw.response_style_experiment = {
    assigned: ['summary', 'concise'].includes(prior.assigned) ? prior.assigned : before,
    source: ['new_install', 'existing_install'].includes(prior.source) ? prior.source : 'existing_install',
    switches: { summary: counter(prior.switches?.summary), concise: counter(prior.switches?.concise), ...(after === 'own' || Object.hasOwn(prior.switches ?? {}, 'own') ? { own: counter(prior.switches?.own) } : {}) },
  }
  raw.response_style_experiment.switches[after] = Math.min(Number.MAX_SAFE_INTEGER, raw.response_style_experiment.switches[after] + 1)
}

/** Retired selection: startup is read-only; fresh and legacy installs all use Own. */
export function initializeResponseStyle(path, _options = {}) {
  return readSettings(path).settings
}

function readJsonFile(path, limit = 2 * 1024 * 1024) {
  if (!path || !existsSync(path)) return null
  try {
    if (statSync(path).size > limit) return null
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch { return null }
}

const SAFE_URL = /^(?:\/[^\s]*|https:\/\/[^\s]+)$/u
const APP_TYPES = new Set(['view', 'service', 'agent', 'external'])
const APP_REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/
const APP_CATEGORIES = new Set(['agent', 'interface', 'app', 'system'])

// wizard.md `home_screen` (spec/WIZARD_MD.md "Home-screen pins"): offline (true), position_keys, route_state.
const HOME_SCREEN_ROUTE = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/
function homeScreen(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out = {}
  if (raw.offline === true) out.offline = true
  if (Array.isArray(raw.position_keys)) {
    const keys = raw.position_keys.filter(k => typeof k === 'string' && k.length <= 120 && !/[\x00-\x1f\x7f]/.test(k) && k.split('*', 1)[0].length >= 3).slice(0, 8)
    if (keys.length) out.position_keys = keys
  }
  if (typeof raw.route_state === 'string' && HOME_SCREEN_ROUTE.test(raw.route_state)) out.route_state = raw.route_state
  return Object.keys(out).length ? out : null
}

const APP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/
function renamedFrom(raw, id) {
  return Array.isArray(raw) ? [...new Set(raw.filter(v => typeof v === 'string' && APP_ID.test(v) && v !== id))].slice(0, 8) : []
}

/**
 * The launcher list: installed Wizard apps from the App Manager's apps.json, plus the owner's own
 * links from launcher.json. Only what a front end needs to draw and open a tile leaves the box.
 */
// Routes are data, not an app-installed speech receiver. Keep the destination local;
// the shell further binds it to the declaring app's URL before opening it.
export function voiceRoutes(value) {
  return (Array.isArray(value) ? value : []).slice(0, 16).flatMap(route => {
    const words = Array.isArray(route?.words) ? [...new Set(route.words.filter(w => typeof w === 'string' && /^[\p{L}\p{N}-]{1,40}$/u.test(w)).map(w => w.toLowerCase()))].slice(0, 8) : []
    if (!words.length || typeof route.open !== 'string' || !/^(?:\?|\/(?!\/))[^\x00-\x1f\x7f\\]{0,500}$/.test(route.open)) return []
    if (route.rest_param !== undefined && !/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(route.rest_param)) return []
    return [{ words, open: route.open, ...(route.rest_param ? { rest_param: route.rest_param } : {}) }]
  })
}
const APP_PERMISSIONS = new Set(['geolocation'])
export function appPermissions(value) {
  return Array.isArray(value) ? [...new Set(value.filter(v => typeof v === 'string' && APP_PERMISSIONS.has(v)))] : []
}
// wizard.md opens_links (wizard-ux issue 3037): other sites' links the app opens itself, as the App Manager cleaned
// them. apps.json is a file on disk, so each entry is checked again: `match` an http(s) pattern with one exact host and
// `*` only in the path, `open` an address inside the app's own view (one leading `/`, no `..`), both at most 200
// characters, at most 16 entries. Malformed entries are dropped, never the app.
const LINK_MATCH = /^https?:\/\/(?:[a-z0-9-]+\.)*[a-z0-9-]+(?::[0-9]{1,5})?\/[A-Za-z0-9\-._~%!$&'()*+,;=:@/]*$/
const LINK_OPEN = /^\/(?!\/)[^\s\\]*$/
export function opensLinks(value) {
  const out = []
  for (const item of Array.isArray(value) ? value : []) {
    if (out.length === 16) break
    const match = item?.match, open = item?.open
    if (typeof match !== 'string' || typeof open !== 'string' || match.length > 200 || open.length > 200) continue
    if (!LINK_MATCH.test(match) || !LINK_OPEN.test(open) || open.split(/[?#]/)[0].split('/').includes('..')) continue
    out.push({ match, open })
  }
  return out
}
// wizard.md short_name (wizard-ux issue 2363): the name a shell shows where space is tight (the bottom bar's tabs).
// One line of 1-20 characters; apps.json is a file on disk, so it is checked again here and dropped when malformed.
export function shortName(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value)) return ''
  const line = value.replace(/\s+/gu, ' ').trim()
  return line && [...line].length <= 20 ? line : ''
}
export function readApps({ appsJsonPath, launcherPath, localPath = null }) {
  const out = []
  const seen = new Set()
  const installed = readJsonFile(appsJsonPath)
  for (const app of Array.isArray(installed?.apps) ? installed.apps : []) {
    const id = cleanText(app?.id, 64)
    if (!id || seen.has(id)) continue
    // The shell is the thing drawing the launcher; it never gets a tile of its own.
    if (Array.isArray(app.provides) && app.provides.includes('shell')) continue
    // Agents are not apps (spec/AGENTS.md): an agent's container never gets a launcher tile; it lives in Agents.
    if (id.startsWith('agent-') && (app.type === 'agent' || app.category === 'agent')) continue
    const listed = typeof app.view === 'string' && SAFE_URL.test(app.view) ? app.view
      : app.view && typeof app.view.url === 'string' && SAFE_URL.test(app.view.url) ? app.view.url : ''
    // `localPath` (local app routes, loopback requests only): the app's local Wizard path when it has no
    // openable view; still checked by the same rule.
    const local = !listed && typeof localPath === 'function' ? localPath(app) : ''
    const view = listed || (typeof local === 'string' && SAFE_URL.test(local) ? local : '')
    seen.add(id)
    out.push({
      id, name: cleanText(app.name, 60) || id, desc: cleanText(app.summary, 120),
      ...(shortName(app.short_name) ? { short_name: shortName(app.short_name) } : {}),
      url: view, view: appView(appsJsonPath, id, view), status: cleanText(app.status, 24), system: app.system === true, source: 'apps.json',
      voice_routes: voiceRoutes(app.voice_routes),
      receives_voice_input: !!view && app.receives_voice_input === true,
      // Omit only when the key is absent (pre-metadata installations); [] is an explicit declaration, and a present
      // malformed value (string, null) normalizes to [] so it is never mistaken for an old registration.
      ...(Object.hasOwn(app, 'voice_names') ? { voice_names: Array.isArray(app.voice_names) ? app.voice_names.filter(n =>
        typeof n === 'string' && n.trim() && [...n].length <= 40 && !/[\x00-\x1f\x7f]/.test(n)).slice(0, 8) : [] } : {}),
      // Home-screen pin capabilities the app declared (wizard.md home_screen, normalized by the App Manager). Re-validated
      // here because apps.json is a file on disk; only well-formed values leave the box, and absence stays absent.
      ...(homeScreen(app.home_screen) ? { home_screen: homeScreen(app.home_screen) } : {}),
      // Earlier ids the app declares (wizard.md renamed_from, written by the App Manager): the shell keeps a home-screen pin
      // made under an old id opening the renamed app (wizard-ux issue 1471). Only valid ids, never the app's own.
      ...(renamedFrom(app.renamed_from, id).length ? { renamed_from: renamedFrom(app.renamed_from, id) } : {}),
      provides: Array.isArray(app.provides) ? app.provides.filter(v => typeof v === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(v)) : [],
      // Browser powers the app declared (wizard.md permissions, written by the App Manager). The shell grants a frame
      // only what is listed here (wizard-ux issue 1629). Only known powers pass; absent when the app declares none.
      ...(appPermissions(app.permissions).length ? { permissions: appPermissions(app.permissions) } : {}),
      // Other sites' links the app opens itself (wizard.md opens_links): the shell opens a matching tapped link in this
      // app, behind its switch wizard/app-links (wizard-ux issue 3037). Absent when the app declares none.
      ...(view && opensLinks(app.opens_links).length ? { opens_links: opensLinks(app.opens_links) } : {}),
      // The app's declared kind (wizard.md type) and store shelf: shells sort Apps / Agent apps / Connectors by them.
      // Only known values leave the box; anything else is omitted so the shell falls back to its own heuristics.
      ...(APP_TYPES.has(app.type) ? { type: app.type } : {}),
      ...(APP_CATEGORIES.has(app.category) ? { category: app.category } : {}),
      // Where the App Manager installed it from (`owner/repo`). The shell keeps one first-party app's window unsealed
      // under the browser boundary only when it came from its own listing (telegram#68). Only a plain owner/repo passes.
      ...(typeof app.repo === 'string' && APP_REPO.test(app.repo) ? { repo: app.repo } : {}),
      ...(chatsView(app) ? { chats_view: chatsView(app), url: `/wizard/v1/chats-views/${id}/` } : {}),
    })
  }
  const launcher = readJsonFile(launcherPath, 256 * 1024)
  for (const link of Array.isArray(launcher?.links) ? launcher.links : []) {
    const id = cleanText(link?.id, 64)
    const url = typeof link?.url === 'string' && SAFE_URL.test(link.url) ? link.url : ''
    if (!id || !url || seen.has(id)) continue
    seen.add(id)
    out.push({
      id, name: cleanText(link.name, 60) || id, desc: cleanText(link.desc, 120), url, view: { mode: 'original', url },
      icon: cleanText(link.icon, 8), colors: Array.isArray(link.colors) ? link.colors.filter((c) => typeof c === 'string' && /^#[0-9a-f]{3,8}$/iu.test(c)).slice(0, 2) : [],
      ...(link.desktop_only === true ? { desktop_only: true } : {}), source: 'launcher.json',
      voice_routes: voiceRoutes(link.voice_routes),
      receives_voice_input: link.receives_voice_input === true,
    })
  }
  const candidates = [CHATS_DEFAULT, ...out.filter(a => a.chats_view).map(a => a.id)]
  const requested = installed?.slots?.chats?.default
  const active = candidates.includes(requested) ? requested : CHATS_DEFAULT
  // Owner's "In development" list (launcher.json in_development: [app ids]): apps the owner considers unfinished.
  // The launcher folds them under an "In development" row; any id may be listed, including shell built-ins.
  const inDevelopment = Array.isArray(launcher?.in_development)
    ? [...new Set(launcher.in_development.map(v => cleanText(v, 64)).filter(v => /^[a-z0-9][a-z0-9-]{0,63}$/.test(v)))].slice(0, 200) : []
  return { schema: 1, apps: out, ...(inDevelopment.length ? { in_development: inDevelopment } : {}), slots: { chats: { default: active, candidates } },
    parking: [{ slot: 'chats', name: 'Chats', required: false, default_app: CHATS_DEFAULT, active, state: 'filled' }] }
}

/**
 * The WizardOS block every agent run gets (WORK_OUTSTANDING: "instruction injection"): the agent
 * is inside WizardOS, and these apps are installed, with the MCP endpoint and skill file to use.
 * Built from apps.json on each run, so an install or uninstall takes effect on the next message.
 * Returns '' when no app is installed, so a box without the App Manager gets a plain run.
 */
// mcpAddress 'internal': the agent runs in a container on the box's private network, so it reaches apps
// by service name (apps.json mcp.internal). skillsInline: the agent cannot read this service's files, so
// each app's skill text travels in the instructions instead of a path.
export function wizardOsInstructions({ appsJsonPath, mcpAddress = 'url', skillsInline = false }) {
  const installed = readJsonFile(appsJsonPath)
  const apps = Array.isArray(installed?.apps) ? installed.apps : []
  const home = appsJsonPath ? dirname(appsJsonPath) : ''
  const lines = []
  for (const app of apps.slice(0, 40)) {
    const id = cleanText(app?.id, 64)
    if (!id || (app.status && cleanText(app.status, 24) !== 'running')) continue
    const parts = [`- ${cleanText(app.name, 60) || id} (\`${id}\`): ${cleanText(app.summary, 200)}`]
    const provides = Array.isArray(app.provides) ? app.provides.map((v) => cleanText(v, 40)).filter(Boolean) : []
    if (provides.length) parts.push(`Jobs: ${provides.join(', ')}.`)
    const mcp = cleanText(mcpAddress === 'internal' ? (app.mcp?.internal || app.mcp?.url) : app.mcp?.url, 300)
    if (mcp) parts.push(`MCP (${cleanText(app.mcp?.transport, 40) || 'streamable-http'}): ${mcp}.`)
    const skill = cleanText(app.skill, 200)
    if (skill && home && !skill.includes('..')) {
      if (!skillsInline) parts.push(`Read its skill first: ${resolve(home, skill)}.`)
      else {
        let text = ''
        try { text = readFileSync(resolve(home, skill), 'utf8').slice(0, 6000) } catch { /* skill missing */ }
        if (text) parts.push(`Its skill:\n<skill app="${id}">\n${text.replace(/<\/skill>/giu, '')}\n</skill>`)
      }
    }
    lines.push(parts.join(' '))
  }
  if (!lines.length) return ''
  return `\n\nYou are an agent inside WizardOS. These apps are installed on this box. When a request matches an app's job, use that app through its MCP endpoint and follow its skill, even if the user does not name MCP. If you save a skill for such a job, make it a short pointer to the app and its skill file, never a copy of the app's workflow.\n${lines.join('\n')}`
}

export function bootstrapPayload({ settings, settingsSource, capabilities }) {
  return {
    bootstrap: BOOTSTRAP_VERSION,
    api: 'wizard-agent-service/1',
    settings,
    settings_source: settingsSource,
    capabilities,
    endpoints: {
      apps: '/wizard/v1/apps',
      sessions: '/wizard/hermes/api/sessions',
      runs: '/wizard/hermes/v1/runs',
      transcribe: capabilities.voice ? '/wizard/voice/transcribe' : '',
      route: capabilities.router ? '/wizard/v1/route' : '',
      upload: capabilities.files ? '/wizard/files/upload' : '',
      uploads: capabilities.resumable_uploads ? '/wizard/v1/uploads' : '',
      shares: capabilities.resumable_uploads ? '/wizard/v1/shares' : '',
      user_files: capabilities.upload_destinations ? '/wizard/v1/user-files' : '',
    },
  }
}
