// WizardOS agent bridge (spec/AGENT_BRIDGE.md in humanitylabs-org/wizard-os).
//
// One source, apps.json, turned into what every agent on the box needs:
//   1. tools:       one MCP gateway (/wizard/mcp) that proxies every running app's tools as <app>__<tool>,
//                   plus the wizard_apps meta tool, and says tools/list_changed when apps.json changes;
//   2. orientation: a FIXED kernel (GET /wizard/v1/agent-context), under 1300 characters, no app list;
//   3. discovery:   one pointer skill per job (`provides`), <WIZARD_OS_HOME>/skills/wizard-job-<job>/SKILL.md,
//                   which skills.external_dirs puts into the agent's normal skills index.
// The Hermes plugin (hermes-plugin/wizard-os) renders the same kernel and pointers in Python;
// tests/agent-bridge.test.ts keeps the two renderers byte-identical.
import { constants, opendirSync, openSync, closeSync, fstatSync, lstatSync, realpathSync, readSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unwatchFile, watchFile, writeFileSync } from 'node:fs'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { isPrivateApp } from './agents.mjs'
import { readAppHealth } from './app-health.mjs'
import { CAPABILITY_TOOL } from './capabilities.mjs'

export const MCP_SERVER_NAME = 'wizard'
export const META_TOOL = 'wizard_apps'
export const KERNEL_LIMIT = 1300
export const JOB_SKILL_PREFIX = 'wizard-job-'
export const JOB_MAP_LINES = 12
export const DEFAULT_FILES_ROOT = '~/runtipi/media'
const JOB_STAMP = '.wizard-jobs'
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
// How long the gateway itself reuses one app's tools/list before asking the app again.
const APP_TOOLS_CACHE_MS = 60_000
// How long a client may reuse a COMPLETE tools/list (SEP-2549 ttlMs, read by Hermes `lazy: true` from its schema
// cache at chat start). apps.json changes still send list_changed; an incomplete list is sent with ttlMs 0.
export const TOOLS_LIST_TTL_MS = 24 * 60 * 60 * 1000
// wizard-os issue 2076: an app that answers tools/list with `_meta: {"wizard/per_agent": true}` lists by the calling
// agent's own level, which the owner can change at any time. A list holding such an app is only good this long, so the
// agent's next chat sees the change.
export const PER_AGENT_META = 'wizard/per_agent'
export const PER_AGENT_TTL_MS = APP_TOOLS_CACHE_MS
// Issue 623: a session that was served a tools/list without a running app's tools is rechecked on this backoff
// (then every last step) until the app answers, and is sent tools/list_changed when its tools (re)appear.
export const TOOLS_RECHECK_MS = [10_000, 30_000, 60_000, 120_000, 300_000]
const TOOLS_RECHECK_TRIES = 12
const SKIP_PROVIDES = new Set(['shell', 'agent-service', 'agent'])
// Everyday jobs whose owner words differ from the job id (wizard-os issue 800: "draft a WhatsApp to ..." never matched
// a pointer that said "messaging", so the agent wrote the draft into the chat). For these the pointer description
// and rule say what the owner says, the job map lists them first (so its line cap never cuts them) and the tools that
// do it come first in the pointer. Twin: JOB_ASKS in hermes-plugin/wizard-os/kernel.py.
export const JOB_ASKS = {
  messaging: {
    ask: 'to draft, write, reply to or message anyone (WhatsApp, LINE, Telegram, Instagram, Slack, Signal); save it as a draft in the app, never only in chat',
    map: 'messaging, drafting a message (save it as a draft there, never only in chat)',
    rule: 'Draft a message = save it with the app\'s draft tool (a draft in an existing chat, or start one for a new number, LINE ID or @username). Text in chat is not a draft.',
    tools: ['create_draft', 'start_draft', 'update_draft', 'list_chats', 'read_thread'],
  },
  // The onboarding has no Feedback step (Miguel, 16 Dec 2026): an owner tells the agent about a bug or a wish, and the
  // agent files it through the Feedback app; Feedback is where he follows its status.
  feedback: {
    ask: 'to report a bug or something broken in Wizard, or asks for a feature, an idea or how his feedback is doing; file it with the Feedback app, never only in chat',
    map: 'feedback, reporting a bug or asking for a feature (file it there, never only in chat)',
    rule: "Bug or feature = file it with the app's send tool (his words plus useful context, no private content), then tell the owner he can check its status in Feedback any time.",
    tools: ['feedback_send', 'feedback_list', 'feedback_get'],
  },
}

function clean(value, max) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, max) : ''
}

/** `photo-tools` -> `photo_tools`: the gateway prefix of an app's tools. */
export function toolPrefix(appId) {
  return String(appId || '').replace(/[^A-Za-z0-9_]/gu, '_')
}

/** `short-form-video` -> `short-form video`; the words an owner would say. */
export function jobWords(job) {
  return clean(String(job || '').replace(/[-_]+/gu, ' '), 60).replace(/^short form /u, 'short-form ')
}

function readJson(path, limit = 2 * 1024 * 1024) {
  try {
    if (!path || !existsSync(path) || statSync(path).size > limit) return null
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch { return null }
}

/**
 * The apps an agent can use: running, with an MCP endpoint, not the shell/agent itself. Sorted by id so the
 * kernel is byte-stable (prompt caching). `mcpAddress` 'internal' picks mcp.internal (agent in a container).
 */
export function bridgeApps(registry, { mcpAddress = 'url' } = {}) {
  const out = []
  const seen = new Set()
  for (const app of Array.isArray(registry?.apps) ? registry.apps : []) {
    const id = clean(app?.id, 64)
    if (!id || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(id) || seen.has(id)) continue
    const provides = Array.isArray(app.provides) ? app.provides.map((v) => clean(v, 40)).filter(Boolean) : []
    if (provides.some((p) => SKIP_PROVIDES.has(p))) continue
    const mcp = app.mcp && typeof app.mcp === 'object' ? app.mcp : null
    const url = clean(mcpAddress === 'internal' ? (mcp?.internal || mcp?.url) : (mcp?.url || mcp?.internal), 300)
    if (!url || !/^https?:\/\//u.test(url)) continue
    seen.add(id)
    out.push({
      id, prefix: toolPrefix(id), name: clean(app.name, 60) || id, summary: clean(app.summary, 200),
      status: clean(app.status, 24) || 'unknown', jobs: provides.filter((p) => !SKIP_PROVIDES.has(p)),
      url, address: url.replace(/^(https?:\/\/[^/]+).*$/u, '$1'), transport: clean(mcp?.transport, 40) || 'streamable-http',
      skill: typeof app.skill === 'string' && app.skill && !app.skill.includes('..') ? app.skill : '',
      // private apps (tagged, or recognised by their private-data slots, as the registry decides) stay unnamed to an
      // agent that may not use them (#58/#59 seal)
      ...(isPrivateApp(app) ? { private: true } : {}),
    })
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/** The full name an agent sees for a gateway tool. Hermes prefixes MCP tools with mcp__<server>__. */
export function agentToolName(prefix, tool, harness = 'hermes') {
  const base = `${prefix}__${tool}`
  return harness === 'hermes' ? `mcp__${MCP_SERVER_NAME}__${base}` : base
}

/** The pointer skill name for a job: what the owner's words match in the skills index. */
export function jobSkillName(job) {
  return `${JOB_SKILL_PREFIX}${job}`
}

/** Jobs (provides) the apps offer, each with the apps that do it, sorted (byte-stable). */
function jobsOf(apps) {
  const byJob = new Map()
  for (const app of apps) for (const job of app.jobs) {
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/u.test(job)) continue
    if (!byJob.has(job)) byJob.set(job, [])
    byJob.get(job).push(app)
  }
  return [...byJob.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
}

/** Jobs for the job map: the everyday JOB_ASKS jobs first (in JOB_ASKS order: messaging leads), then the rest in name order. */
function mapJobs(apps) {
  const jobs = jobsOf(apps), asks = Object.keys(JOB_ASKS)
  return [...asks.flatMap((ask) => jobs.filter(([job]) => job === ask)), ...jobs.filter(([job]) => !JOB_ASKS[job])]
}

/** An app's tools with the ones that do an everyday job first (in JOB_ASKS order), the rest as listed. */
function jobTools(job, list) {
  const want = JOB_ASKS[job]?.tools || []
  const rank = (t) => {
    const name = typeof t === 'string' ? t : String(t?.name || '')
    const i = want.findIndex((w) => name === w || name.endsWith(`_${w}`))
    return i < 0 ? want.length : i
  }
  return list.map((t, i) => [rank(t), i, t]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2])
}

const CAPABILITY_SLOT = '\u0000capabilities'

/** Job names joined with ', ' within `budget` characters; cut ones end in '…'; nothing fits = '…'. */
export function capabilityIndex(jobs, budget) {
  const names = [...new Set((Array.isArray(jobs) ? jobs : []).map((j) => jobWords(j)).filter(Boolean))]
  let out = ''
  for (let i = 0; i < names.length; i += 1) {
    const next = out ? `${out}, ${names[i]}` : names[i]
    const more = i < names.length - 1 ? ', …'.length : 0
    if (next.length + more > budget) return out ? `${out}, …` : '…'
    out = next
  }
  return out || 'see the tool'
}

/**
 * The kernel (spec v2): FIXED and short, the same text on every box, with no per-app list. Discovery
 * happens through the wizard-job-* pointer skills in the agent's normal skills index. Keep this function
 * and hermes-plugin/wizard-os/kernel.py in lockstep (the parity test compares them).
 * `jobMap` adds the fallback job -> app map (max 12 lines); the generic harness, which has no skills index,
 * always gets it.
 */
export function renderKernel(apps = [], { harness = 'hermes', filesRoot = DEFAULT_FILES_ROOT, jobMap = false, skillsIndex, capabilities = null } = {}) {
  const hermes = harness === 'hermes'
  // Only the main agent's skills index holds wizard-job-* pointers (#58). Any other agent on the gateway is told the
  // jobs directly, limited to the apps on its own list.
  const pointers = hermes && skillsIndex !== false
  const meta = hermes ? `mcp__${MCP_SERVER_NAME}__${META_TOOL}` : META_TOOL
  const name = hermes ? `mcp__${MCP_SERVER_NAME}__<app>__<tool>` : '<app>__<tool>'
  const idNote = ' (<app> = app id, - as _)'
  const text = [
    'WizardOS: you are the owner\'s agent on this box. Its apps do jobs for them.',
    ...(hermes ? ['To build, port, redesign or modify an app for WizardOS, first load `wizard-builder` with skill_view; follow its coding and wam workflow.',
      'Help, reminders, tips: load `wizard-guide`.'] : []),
    `Files root: ${filesRoot}; app tool paths are relative to it.`,
    pointers
      ? 'When a request matches a wizard-job-<job> skill in your skills:'
      : 'When a request matches a job below:',
    ...(pointers ? ['1. Load it with skill_view for tool names and purposes.'] : ['1. Use the app named for that job.']),
    `2. Call the app's tool on the \`${MCP_SERVER_NAME}\` MCP server, named \`${name}\`${idNote}. Use registered exact names only.${hermes ? ' Use tool_call if needed.' : ''}`,
    '3. For ordinary app use: Never search the disk, read apps.json, run wam or write a client to reach it.',
    'Use the installed app for its job.',
    'Never ask the owner what an installed app can answer: call its tools first; if missing, list apps, retry once, never blame access. Never guess from old chats or call app URLs.',
    'Answer from the source of truth: owning app for data, live checks for box state, release records for what shipped. Say none found only after checking. Report tool errors.',
    ...(Array.isArray(capabilities) ? [CAPABILITY_SLOT] : [
      `"What apps do I have?": call \`${meta}\`. Report unreachable ones (\`wam doctor\`).`,
      'Prefer Wizard tools to installing software; never install speech models.',
    ]),
    'Save routing-only app-job skills.',
  ]
  if (Array.isArray(capabilities)) {
    // Issue 463: one generated index line instead of a hand-written line per capability, capped so the kernel stays
    // within KERNEL_LIMIT however many jobs the box has (the lookup tool holds the rest).
    const tool = hermes ? `mcp__${MCP_SERVER_NAME}__${CAPABILITY_TOOL}` : CAPABILITY_TOOL
    const tail = `For "what can you do?" and before installing software or downloading a model, call \`${tool}\`.`
    const rest = text.filter((line) => line !== CAPABILITY_SLOT).join('\n').length + 1
    const index = capabilityIndex(capabilities, KERNEL_LIMIT - rest - 'Built in: . '.length - tail.length)
    text[text.indexOf(CAPABILITY_SLOT)] = `Built in: ${index}${index.endsWith('…') ? ' ' : '. '}${tail}`
  }
  if (jobMap || !pointers) {
    const rows = mapJobs(apps).slice(0, JOB_MAP_LINES).map(([job, owners]) =>
      `- ${JOB_ASKS[job]?.map || jobWords(job)} -> ${owners.map((a) => `${a.name} (\`${agentToolName(a.prefix, '*', harness)}\`)`).join(', ')}`)
    text.push('', 'Jobs on this box:', ...(rows.length ? rows : ['- (no apps installed yet)']))
  }
  return text.join('\n')
}

/** Apps installed or changed since `before` (a map id -> status), for the per-run delta. */
export function appsDelta(apps, before) {
  return apps.filter((app) => before?.[app.id] !== app.status)
}

/** Mid-thread installs: one line per new or changed app, pointing at its wizard-job skill. */
export function renderDelta(apps, { harness = 'hermes' } = {}) {
  if (!apps.length) return ''
  return apps.map((app) => {
    const job = app.jobs.find((j) => /^[a-z0-9][a-z0-9-]{0,39}$/u.test(j))
    const state = app.status === 'running' ? 'new app' : `app ${app.status}`
    const how = job && harness === 'hermes' ? `load \`${jobSkillName(job)}\`` : `tools \`${agentToolName(app.prefix, '*', harness)}\``
    return `WizardOS, ${state}: ${app.name} for ${job ? jobWords(job) : 'other jobs'}; ${how}.`
  }).join('\n')
}

// ---------- pointer skills ----------

/**
 * One tiny skill per job, so the job words the owner says match a skill description in the agent's
 * normal skills index. Routing only: which app, its skill, its tool names. `tools` maps app id -> tool
 * names when the gateway knows them; without it the pointer names the app's tool prefix.
 */
/** A tool as the pointer shows it: name plus the first sentence of its description (max 100 chars). */
function toolEntry(tool) {
  if (typeof tool === 'string') return { name: tool, purpose: '' }
  const first = clean(String(tool?.description || '').split(/(?<=[.!?])\s/u)[0], 100)
  return { name: String(tool?.name || ''), purpose: first.replace(/\.$/u, '') }
}

export function pointerSkills(apps, { harness = 'hermes', tools = {} } = {}) {
  const out = {}
  for (const [job, owners] of jobsOf(apps)) {
    const words = jobWords(job)
    const names = owners.map((a) => a.name).join(' or ')
    const lines = owners.flatMap((a) => {
      const known = jobTools(job, tools[a.id] || []).slice(0, 8).map(toolEntry)
      const down = a.status === 'running' ? '' : ` It is ${a.status} right now: tell the owner (\`wam doctor\`).`
      const how = a.skill
        ? `load its skill \`${a.id}\` with skill_view first (it holds the app's workflow and model rules), then call the tool whose purpose matches the request.`
        : 'pick the tool whose purpose matches the request and call it.'
      const head = `- ${a.name}: ${how}${down}`
      const rows = known.length
        ? known.map((t) => `  - \`${agentToolName(a.prefix, t.name, harness)}\`${t.purpose ? `: ${t.purpose}` : ''}`)
        : [`  - \`${agentToolName(a.prefix, '*', harness)}\``]
      const address = [`  Its address (for files it serves): ${a.address}`]
      return [head, ...rows, ...address]
    })
    out[jobSkillName(job)] = [
      '---',
      `name: ${jobSkillName(job)}`,
      `description: Use when the owner asks ${JOB_ASKS[job]?.ask || `for ${words}`}. The installed ${names} app does it; call its tools, never search files.`,
      '---',
      '',
      `# ${words}`,
      '',
      ...(JOB_ASKS[job]?.rule ? [JOB_ASKS[job].rule, ''] : []),
      ...lines,
      '',
      `Tools are on the \`${MCP_SERVER_NAME}\` MCP server.${harness === 'hermes' ? ' If one is not in your tool list, run it with tool_call and that exact name.' : ''} Paths are relative to the owner's Files root.`,
      '',
      'Written by WizardOS from apps.json and rebuilt when apps change. Do not edit.',
      '',
    ].join('\n')
  }
  return out
}

/**
 * Write <osHome>/skills/wizard-job-<job>/SKILL.md and delete stale ones (and the v1 `_jobs` folder).
 * The App Manager rewrites <osHome>/skills on every install, so this runs after each apps.json change.
 * Returns the skill names written, or null when the folder is read-only.
 */
export function writePointerSkills(osHome, apps, opts = {}) {
  const root = join(osHome, 'skills')
  try {
    mkdirSync(root, { recursive: true })
    const skills = pointerSkills(apps, opts)
    for (const entry of readdirSync(root)) {
      if ((entry.startsWith(JOB_SKILL_PREFIX) && !skills[entry]) || entry === '_jobs') rmSync(join(root, entry), { recursive: true, force: true })
    }
    for (const [name, text] of Object.entries(skills)) {
      const file = join(root, name, 'SKILL.md')
      let current = ''
      try { current = readFileSync(file, 'utf8') } catch { /* new */ }
      if (current === text) continue
      mkdirSync(join(root, name), { recursive: true })
      writeFileSync(`${file}.tmp`, text)
      renameSync(`${file}.tmp`, file)
    }
    writeFileSync(join(root, JOB_STAMP), `${Date.now()}\n`)
    return Object.keys(skills)
  } catch {
    return null
  }
}

/**
 * The apps' own skills where the agent's skills index reads them. A pointer skill says "load its skill `<id>`", and
 * the App Manager writes those skills next to apps.json (<registry>/skills/<id>/SKILL.md). When this service shares
 * that folder (WIZARD_OS_HOME = the App Manager's home) they are already there. When it runs as a container app its
 * <osHome> is its own data folder, the one mounted into the agent at /opt/wizard-os/skills, and the App Manager's
 * copy (read-only beside apps.json) never reached the agent: skill_view said "not found" for every app. So copy each
 * app's skill there, for the apps the main agent may see (a private app only when it may use it, #58), and remove
 * the ones this wrote for apps that are gone. Skill-only apps (the shell's interface manual) count too.
 * Returns the app ids written, or null when nothing was to be done (same folder) or the folder is read-only.
 * A listed app whose SKILL.md is not there yet (the App Manager publishes apps.json first) keeps any copy written
 * earlier and is added to `pending`, so the caller can try again once the file lands.
 */
const APP_SKILLS_STAMP = '.wizard-app-skills'
const APP_SKILL_MAX = 256 * 1024
const APP_SKILL_RETRIES = 150
export function writeAppSkills(osHome, registryDir, apps, { allowed = null, pending = null } = {}) {
  if (!osHome || !registryDir) return null
  const root = join(osHome, 'skills')
  const sourceRoot = join(registryDir, 'skills')
  try { if (realpathSync(root) === realpathSync(sourceRoot)) return null } catch { /* one of them is missing */ }
  try {
    mkdirSync(root, { recursive: true })
    let before = []
    try { before = JSON.parse(readFileSync(join(root, APP_SKILLS_STAMP), 'utf8')) } catch { before = [] }
    if (!Array.isArray(before)) before = []
    const want = new Map()
    const waiting = new Set()
    for (const app of Array.isArray(apps) ? apps : []) {
      const id = clean(app?.id, 64)
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(id) || id.startsWith(JOB_SKILL_PREFIX) || want.has(id)) continue
      if (isPrivateApp(app) && allowed && !allowed.has(id)) continue
      const skill = typeof app.skill === 'string' ? app.skill : ''
      if (!skill || skill.includes('..') || skill.startsWith('/')) continue
      const file = resolve(registryDir, skill)
      if (!file.startsWith(resolve(registryDir) + sep)) continue
      try {
        if (statSync(file).size > APP_SKILL_MAX) continue
        want.set(id, readFileSync(file, 'utf8'))
      } catch { waiting.add(id) } // the App Manager hasn't copied it yet: keep an earlier copy, try again later
    }
    for (const id of before) {
      if (typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/u.test(id) && !id.startsWith(JOB_SKILL_PREFIX) && !want.has(id) && !waiting.has(id)) rmSync(join(root, id), { recursive: true, force: true })
    }
    if (pending) for (const id of waiting) pending.add(id)
    const written = before.filter((id) => waiting.has(id))
    for (const [id, text] of want) {
      const dir = join(root, id), file = join(dir, 'SKILL.md')
      // A folder of that name this service didn't write (an owner's own skill) is left alone.
      if (!before.includes(id) && existsSync(dir)) continue
      written.push(id)
      let current = null
      try { current = readFileSync(file, 'utf8') } catch { /* new */ }
      if (current === text) continue
      mkdirSync(dir, { recursive: true })
      writeFileSync(`${file}.tmp`, text)
      renameSync(`${file}.tmp`, file)
    }
    // Atomic, like each SKILL.md: a half-written stamp would make every earlier copy look like an owner's folder.
    writeFileSync(join(root, `${APP_SKILLS_STAMP}.tmp`), `${JSON.stringify(written.sort())}\n`)
    renameSync(join(root, `${APP_SKILLS_STAMP}.tmp`), join(root, APP_SKILLS_STAMP))
    return written
  } catch {
    return null
  }
}

// ---------- MCP client (to the apps) ----------

function decodeMcpBody(contentType, text, wantId) {
  if (/text\/event-stream/iu.test(contentType || '')) {
    for (const block of text.split(/\r?\n\r?\n/u)) {
      const data = block.split(/\r?\n/u).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n')
      if (!data) continue
      try {
        const msg = JSON.parse(data)
        if (msg && msg.id === wantId) return msg
      } catch { /* keep looking */ }
    }
    throw new Error('no response in event stream')
  }
  const parsed = JSON.parse(text || 'null')
  const msg = Array.isArray(parsed) ? parsed.find((m) => m?.id === wantId) : parsed
  if (!msg) throw new Error('empty response')
  return msg
}

class AppClient {
  constructor(app, { fetchImpl, timeoutMs, appKey = () => '' }) {
    this.app = app
    this.fetch = fetchImpl
    this.timeoutMs = timeoutMs
    this.appKey = appKey
    this.session = ''
    this.ready = false
    this.nextId = 1
  }

  async post(message, wantId, extra = {}) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': PROTOCOL_VERSIONS[0] }
      if (this.session) headers['Mcp-Session-Id'] = this.session
      // The gateway's per-app grant key (wizard-os spec/PERMISSIONS.md layer 2): the app checks it against the
      // `host:agent-service` row of its own grants file, so it can tell the gateway from any other local caller and trust
      // the agent named in X-Wizard-Agent. `Authorization` is left alone. Agent headers go only with the key.
      const key = this.appKey()
      if (key) Object.assign(headers, { 'X-Wizard-Grant': key }, extra)
      // No redirects: a redirect would carry the grant key and agent headers to another origin.
      const response = await this.fetch(this.app.url, { method: 'POST', headers, body: JSON.stringify(message), signal: controller.signal, redirect: 'error' })
      const sid = response.headers.get('mcp-session-id')
      if (sid) this.session = sid
      const text = await response.text()
      if (wantId === undefined) return null
      if (response.status === 404 && this.session) { this.session = ''; this.ready = false; throw Object.assign(new Error('session expired'), { retry: true }) }
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const msg = decodeMcpBody(response.headers.get('content-type'), text, wantId)
      if (msg.error) throw Object.assign(new Error(clean(msg.error.message, 300) || 'app error'), { rpc: msg.error })
      return msg.result
    } finally { clearTimeout(timer) }
  }

  async open() {
    if (this.ready) return
    const id = this.nextId++
    await this.post({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: PROTOCOL_VERSIONS[0], capabilities: {}, clientInfo: { name: 'wizard-agent-bridge', version: '1' } } }, id)
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' })
    this.ready = true
  }

  async request(method, params, extra = {}) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.open()
        const id = this.nextId++
        return await this.post({ jsonrpc: '2.0', id, method, params }, id, extra)
      } catch (error) {
        if (!error?.retry || attempt) throw error
      }
    }
    throw new Error('unreachable')
  }
}

// ---------- the gateway ----------

function safeEqual(a, b) {
  const x = Buffer.from(String(a))
  const y = Buffer.from(String(b))
  return x.length === y.length && timingSafeEqual(x, y)
}

export const GATEWAY_GRANTS_FILE = join('grants', 'agent-service.json')
const GRANT_KEY = /^[A-Za-z0-9_-]{32,256}$/u
const APP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u

/**
 * The gateway's side of the app grant keys (wizard-os spec/PERMISSIONS.md layer 2, "The gateway is a consumer too"):
 * `key(appId)` is the key to send as X-Wizard-Grant to that app, or '' when it holds none. The file is re-read when it
 * changes (an App Manager rewrite or a revoke takes effect on the next call); a symlink, an oversized or malformed file
 * and malformed keys give no keys, never an error.
 */
export function createGatewayGrants({ osHome, file = osHome ? join(osHome, GATEWAY_GRANTS_FILE) : '', log = () => {} }) {
  const MAX = 64 * 1024
  let stamp = null
  let keys = new Map()
  let door = ''
  // One bounded read through a no-follow handle; the stamp comes from that same handle. A stamp younger than 2 s is
  // not trusted (an in-place rewrite within one mtime tick keeps inode and size), so the file is read again next time.
  let told = ''
  const drop = (why) => { if (told !== `${stamp}:${why}`) { told = `${stamp}:${why}`; log(JSON.stringify({ event: 'gateway-grants', ok: false, why })) } }
  const load = () => {
    let fd
    try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) } catch { stamp = null; keys = new Map(); door = ''; return }
    try {
      const st = fstatSync(fd)
      // ctime too: a chmod/chown fix is seen, and utime cannot fake it.
      const next = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`
      if (next === stamp) return
      stamp = Date.now() - Math.max(st.mtimeMs, st.ctimeMs) > 2000 ? next : null
      keys = new Map()
      door = ''
      // Owner-only, as the spec says (0600, the gateway's user): a file others can read or write holds no key.
      if (!st.isFile() || st.size > MAX) return drop('not a regular file under 64 KiB')
      if ((st.mode & 0o077) || (process.getuid && st.uid !== process.getuid())) return drop('not mode 0600 owned by the Agent Service user')
      const buf = Buffer.alloc(MAX + 1)
      let n = 0
      for (let r; n <= MAX && (r = readSync(fd, buf, n, MAX + 1 - n, null)) > 0;) n += r
      if (n > MAX) return drop('over 64 KiB')
      let doc
      try { doc = JSON.parse(buf.toString('utf8', 0, n)) } catch { return drop('not JSON') }
      const out = doc && typeof doc === 'object' && doc.outgoing && typeof doc.outgoing === 'object' && !Array.isArray(doc.outgoing) ? doc.outgoing : {}
      if (typeof doc?.owner_door === 'string' && GRANT_KEY.test(doc.owner_door)) door = doc.owner_door
      const bad = []
      for (const [id, key] of Object.entries(out)) {
        if (APP_ID.test(id) && typeof key === 'string' && GRANT_KEY.test(key)) keys.set(id, key)
        else bad.push(APP_ID.test(id) ? id : '?')
      }
      if (bad.length) drop(`malformed key for ${bad.slice(0, 5).join(', ')}`)
    } catch { stamp = null; keys = new Map(); door = '' } finally { closeSync(fd) }
  }
  return {
    key(appId) {
      if (!file || !APP_ID.test(String(appId || ''))) return ''
      load()
      return keys.get(appId) || ''
    },
    /** The key the App Manager's owner door sends (issue 1035); '' = this box has no door. Never an app's key. */
    door() {
      if (!file) return ''
      load()
      return door
    },
  }
}

/** The gateway token: $WIZARD_MCP_TOKEN, else <osHome>/mcp-token (created 0600 on first start). */
export function gatewayToken({ osHome, env = process.env, create = true }) {
  if (env.WIZARD_MCP_TOKEN) return env.WIZARD_MCP_TOKEN
  const path = join(osHome, 'mcp-token')
  try { const t = readFileSync(path, 'utf8').trim(); if (t) return t } catch { /* create below */ }
  if (!create) return ''
  try {
    mkdirSync(osHome, { recursive: true })
    const t = randomBytes(24).toString('base64url')
    writeFileSync(path, `${t}\n`, { mode: 0o600, flag: 'wx' })
    return t
  } catch {
    try { return readFileSync(path, 'utf8').trim() } catch { return '' }
  }
}

/** The id the main agent is known by on the gateway (its token is the gateway's own). */
export const GATEWAY_MAIN_AGENT = 'hermes'
const PROVIDER_SLUG = /^[a-z][a-z0-9_-]{0,31}$/u

/**
 * The gateway. `handle(request, response, url)` serves /wizard/mcp; everything else is plain functions so
 * the kernel route, the per-run delta and the pointer skills share one apps.json read.
 *
 * Per-agent apps (wizard-os spec/AGENTS.md section 5, #58): each agent reaches the gateway with its own token.
 * `token` is the main agent's; `agentForToken(token)` names any other agent's. `appsFor(agentId)` returns the
 * Set of app ids that agent may use (null = every app, the gateway's behaviour before #58). The gateway lists,
 * describes and calls only those apps for that agent.
 */
export function createAgentBridge({
  appsJsonPath, osHome = appsJsonPath ? dirname(appsJsonPath) : '', grantsHome = osHome, mcpAddress = 'url', token = '',
  fetchImpl = fetch, timeoutMs = 4000, callTimeoutMs = 120_000, log = () => {}, watchIntervalMs = 2000,
  writeSkills = true, harness = 'hermes', filesRoot = DEFAULT_FILES_ROOT, jobMap = false,
  agentForToken = () => '', appsFor = () => null, builtins = null, toolFile = '', agents = () => null, skillRetryMs = 2000, capabilities = () => null,
  recheckMs = TOOLS_RECHECK_MS, appSkillOn = (_appId) => true, providerOf = async (_agentId) => '',
}) {
  const shared = sharedAgentTools(agents, log)
  let mtime = null
  let apps = []
  let registryApps = [] // apps.json as the App Manager wrote it (bridgeApps keeps only the apps with tools)
  const toolCache = new Map() // app id, plus the agent for an app we hold a key for -> { tools, at }
  const clients = new Map()
  const sessions = new Map() // session id -> { streams: Set<response> }

  const refresh = () => {
    let m = ''
    try { const st = statSync(appsJsonPath); m = `${st.mtimeMs}:${st.size}:${st.ino}` } catch { m = '' }
    if (m === mtime) return false
    mtime = m
    const doc = readJson(appsJsonPath)
    registryApps = Array.isArray(doc?.apps) ? doc.apps : []
    apps = bridgeApps(doc, { mcpAddress })
    toolCache.clear()
    for (const id of [...clients.keys()]) if (!apps.some((a) => a.id === id)) clients.delete(id)
    rewriteSkills()
    return true
  }

  // The apps' own skills, copied beside the pointer skills. apps.json can name a SKILL.md the App Manager has not
  // written yet, and only apps.json is watched, so a missing one is retried for a while (about 5 minutes).
  let skillRetry = null, skillTries = 0
  function copyAppSkills(fresh) {
    if (skillRetry) { clearTimeout(skillRetry); skillRetry = null }
    if (fresh) skillTries = 0
    let allowed = null
    try { allowed = appsFor(GATEWAY_MAIN_AGENT) } catch { allowed = new Set() }
    const pending = new Set()
    // An app skill behind an owner switch (the shell's interface manual, wizard-ux issue 1437) is left out while that
    // switch is off, and writeAppSkills then removes the copy it wrote earlier.
    const skillApps = registryApps.filter((app) => { try { return appSkillOn(String(app?.id || '')) !== false } catch { return false } })
    const appSkills = writeAppSkills(osHome, appsJsonPath ? dirname(appsJsonPath) : '', skillApps, { allowed, pending })
    if (appSkills && fresh) log(`app skills: ${appSkills.length} copied for the agent`)
    if (appSkills && pending.size && skillTries < APP_SKILL_RETRIES) {
      skillTries += 1
      skillRetry = setTimeout(() => { skillRetry = null; copyAppSkills(false) }, skillRetryMs)
      skillRetry.unref?.()
    }
  }

  // The pointer skills in <osHome>/skills are the main agent's skills index: only the apps it may use (#58).
  function rewriteSkills() {
    if (!writeSkills || !osHome) return
    const mine = visible(GATEWAY_MAIN_AGENT)
    const written = writePointerSkills(osHome, mine, { harness })
    log(written ? `pointer skills: ${written.length} job(s)` : 'pointer skills: skills folder not writable, skipped')
    copyAppSkills(true)
    // Second pass with real tool names once the apps answer (unchanged files are not rewritten).
    const snapshot = apps
    collectTools(mine).then((tools) => { if (apps === snapshot) writePointerSkills(osHome, mine, { harness, tools }) }).catch(() => {})
  }

  const CHANGED_FRAME = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`
  const writeChanged = (s) => {
    let sent = 0
    for (const res of s.streams) { try { res.write(CHANGED_FRAME); sent += 1 } catch { /* closed */ } }
    return sent
  }
  const notifyChanged = (why = 'apps.json changed') => {
    let sent = 0
    for (const s of sessions.values()) sent += writeChanged(s)
    log(`${why}: tools/list_changed sent on ${sent} stream(s)`)
  }

  // ---------- what each session was last served (issue 623) ----------
  // A session's `served` maps each app it could see at its last tools/list to the tool names it got ('' = none).
  // When a later discovery finds tools for an app that session got without them (it was failing, slow or empty),
  // the session is sent tools/list_changed so the agent re-lists instead of silently missing the app.
  const toolSig = (tools) => tools.map((t) => t.name).sort().join('\n')
  function toolsAppeared(appId, sig, agentId = null) {
    if (!sig) return 0
    let sent = 0, told = 0
    for (const s of sessions.values()) {
      if (agentId && s.agent !== agentId) continue // this list is another agent's
      if (!s.served?.has(appId) || s.served.get(appId) === sig || s.told?.get(appId) === sig) continue
      ;(s.told ||= new Map()).set(appId, sig)
      const n = writeChanged(s)
      if (!n) s.missed = true // no stream open yet: sent when one attaches
      sent += n
      told += 1
    }
    if (told) log(`tools of ${appId} changed: tools/list_changed sent on ${sent} stream(s)`)
    return told
  }
  /** True when this session's last tools/list lacked tools that `names` (app id -> tool names) now has. */
  const servedStale = (s, appId, names) => Boolean(s?.served?.has(appId) && names?.length && s.served.get(appId) !== [...names].sort().join('\n'))

  let recheckTimer = null, recheckTries = 0
  // [app, agent] pairs some session still lacks tools for; an app without a key answers once for every agent.
  const pendingApps = () => {
    const out = new Map()
    for (const s of sessions.values()) for (const [id, sig] of s.served || []) {
      const app = !sig || s.partial?.has(id) ? apps.find((a) => a.id === id && a.status === 'running') : null
      if (app) out.set(toolSlot(app, s.agent), [app, s.agent])
    }
    return [...out.values()]
  }
  function scheduleRecheck(fresh) {
    if (!recheckMs?.length) return
    if (fresh) recheckTries = 0
    if (recheckTimer || recheckTries >= TOOLS_RECHECK_TRIES) return
    const delay = recheckMs[Math.min(recheckTries, recheckMs.length - 1)]
    recheckTries += 1
    recheckTimer = setTimeout(async () => {
      recheckTimer = null
      refresh()
      const due = pendingApps()
      if (!due.length) return
      // Ask the apps themselves: the gateway's own short cache may still hold the failed or empty answer.
      await Promise.all(due.map(([app, agentId]) => discoverTools(app, { fresh: true, agentId }).catch(() => null)))
      if (pendingApps().length) scheduleRecheck(false)
    }, delay)
    recheckTimer.unref?.()
  }
  const onChange = () => { if (refresh()) notifyChanged() }
  if (appsJsonPath && watchIntervalMs > 0) watchFile(appsJsonPath, { interval: watchIntervalMs, persistent: false }, onChange)
  // A built-in tool that is served only while a file is there (wizard_disk, wizard-app-manager issue 1887): open
  // sessions re-list when the file appears or goes, not when it is rewritten.
  const toolFiles = [toolFile].flat().filter(Boolean).map((file) => {
    let there = existsSync(file)     // kept here: after a file was gone, watchFile's `before` is still the last one that was there
    return [file, (now) => { if (there !== Boolean(now.mtimeMs)) { there = !there; notifyChanged(`${basename(file)} came or went`) } }]
  })
  if (watchIntervalMs > 0) for (const [file, onToolFile] of toolFiles) watchFile(file, { interval: watchIntervalMs, persistent: false }, onToolFile)

  // The gateway's grant keys (wizard-os spec/PERMISSIONS.md layer 2): <wizard-os home>/grants/agent-service.json,
  // `{"outgoing": {"<app id>": "<key>"}}`, written 0600 by the App Manager (the same key system as app-to-app grants).
  // An app without a key is called exactly as before.
  const gatewayGrants = createGatewayGrants({ osHome: grantsHome, log })
  const client = (app) => {
    let c = clients.get(app.id)
    if (!c || c.app.url !== app.url) { c = new AppClient(app, { fetchImpl, timeoutMs, appKey: () => gatewayGrants.key(app.id) }); clients.set(app.id, c) }
    return c
  }

  // One app's tools plus whether that list can be trusted as complete: a stopped, failing, malformed, filtered or
  // paginated discovery is not (issue 435), so it must never be advertised to clients as cacheable.
  // An app we hold a key for is told which agent asks (the same headers as tools/call), so it can list only what that
  // agent's own level allows (wizard-os issue 2076); its list is kept per agent. Any other app answers once for all.
  async function discoverTools(app, { fresh = false, agentId = GATEWAY_MAIN_AGENT } = {}) {
    const keyed = Boolean(gatewayGrants.key(app.id))
    const slot = toolSlot(app, agentId)
    const cached = toolCache.get(slot)
    if (app.status !== 'running') return { tools: cached?.tools ?? [], at: 0, complete: false }
    if (cached && !fresh && Date.now() - cached.at < APP_TOOLS_CACHE_MS) return cached
    try {
      const result = await client(app).request('tools/list', {}, keyed ? agentHeaders(agentId) : {})
      if (!Array.isArray(result?.tools)) throw new Error('invalid tools/list response')
      const tools = result.tools.filter((t) => typeof t?.name === 'string' && /^[A-Za-z0-9_.-]{1,64}$/u.test(t.name))
      // This gateway does not follow downstream pages, so page one alone is not complete.
      const entry = { tools, at: Date.now(), complete: tools.length === result.tools.length && result.nextCursor == null, perAgent: keyed && result._meta?.[PER_AGENT_META] === true }
      // A discovery begun before apps.json was replaced must not warm the new registry's cache.
      if (apps.includes(app)) {
        toolCache.set(slot, entry)
        if (entry.complete) for (const s of sessions.values()) if (!keyed || s.agent === agentId) s.partial?.delete(app.id)
        toolsAppeared(app.id, toolSig(tools), keyed ? agentId : null)
      }
      return entry
    } catch (error) {
      log(`tools/list ${app.id} failed: ${clean(error?.message, 120)}`)
      const entry = { tools: cached?.tools ?? [], at: Date.now() - (APP_TOOLS_CACHE_MS - 10_000), complete: false } // retry in ~10 s
      if (apps.includes(app)) toolCache.set(slot, entry)
      return entry
    }
  }

  const toolSlot = (app, agentId) => (gatewayGrants.key(app.id) ? `${app.id}\n${agentId}` : app.id)

  async function appTools(app, agentId = GATEWAY_MAIN_AGENT) {
    return (await discoverTools(app, { agentId })).tools
  }

  /** The apps one agent may use (#58). */
  const visible = (agentId = GATEWAY_MAIN_AGENT) => {
    let allowed = null
    try { allowed = appsFor(agentId) } catch { allowed = new Set() }
    return allowed ? apps.filter((app) => allowed.has(app.id)) : apps
  }

  /** The agent's own name for a refusal ("Oscar is not allowed to use Money"); the registry's label, else a plain word. */
  const agentLabel = (agentId) => {
    let label = ''
    try { label = agents()?.read?.(agentId)?.label || '' } catch { label = '' }
    return clean(label, 60) || 'This agent'
  }

  /**
   * Who is calling, for an app we hold a key for. `X-Wizard-Agent-Since` is when the owner made this agent (epoch
   * seconds, 0 = not known, so before that was kept): an app with a level per agent can tell an agent that was there
   * before its update from a new one (wizard-os issue 2076). The main agent is always there and sends none.
   */
  const agentHeaders = (agentId) => {
    const headers = { 'X-Wizard-Agent': agentId, 'X-Wizard-Agent-Label': encodeURIComponent(agentLabel(agentId)) }
    if (agentId === GATEWAY_MAIN_AGENT) return headers
    let agent = null
    try { agent = agents()?.read?.(agentId) } catch { agent = null }
    return agent ? { ...headers, 'X-Wizard-Agent-Since': String(Math.max(0, Math.floor(Number(agent.created_at) || 0))) } : headers
  }

  /**
   * wizard-messenger issue 895: the AI provider the calling agent runs on ('claude', 'chatgpt', 'tinfoil', ...), so an app
   * can tell the people its owner talks to which kind of AI reads their chat. Like the agent headers it goes only with
   * the grant key. Nothing when it can't be told: the app then says plain "cloud agent".
   */
  const agentProvider = async (agentId) => {
    let value = ''
    try { value = String((await providerOf(agentId)) || '').trim().toLowerCase() } catch { value = '' }
    return PROVIDER_SLUG.test(value) ? { 'X-Wizard-Agent-Provider': value } : {}
  }

  async function collectNames(list = apps, agentId = GATEWAY_MAIN_AGENT) {
    const out = {}
    await Promise.all(list.map(async (app) => { out[app.id] = (await appTools(app, agentId)).map((t) => t.name) }))
    return out
  }

  /** Name + description per app tool, for the pointer skills. */
  async function collectTools(list = apps) {
    const out = {}
    await Promise.all(list.map(async (app) => { out[app.id] = (await appTools(app)).map((t) => ({ name: t.name, description: t.description || '' })) }))
    return out
  }

  async function toolNames(agentId = GATEWAY_MAIN_AGENT) {
    refresh()
    return collectNames(visible(agentId), agentId)
  }

  function metaTool() {
    return {
      name: META_TOOL,
      description: '[WizardOS] List the apps installed on this box: what job each does, whether it is running, and its tool names. Use for "what apps do I have?" or "what can you do here?".' +
        (readAppHealth(appsJsonPath) ? ' Also for "is anything broken?": it says which apps keep crashing.' : ''),
      inputSchema: { type: 'object', properties: {} },
    }
  }

  // The tools/list reply: the tools plus SEP-2549 cache hints. Full TTL only when every visible app answered
  // completely and the registry did not change while we asked; otherwise ttlMs 0 (clients re-ask next start).
  async function toolsSnapshot(agentId = GATEWAY_MAIN_AGENT) {
    refresh()
    const generation = apps
    const mine = visible(agentId)
    const lists = await Promise.all(mine.map(async (app) => [app, await discoverTools(app, { agentId })]))
    refresh()
    const current = visible(agentId)
    let complete = apps === generation && current.length === mine.length && current.every((app, i) => app === mine[i])
    const out = [metaTool(), ...(builtins?.list?.(agentId) || []), ...(builtins?.closed?.(agentId) ? [] : shared.list())]
    const served = new Map(), partial = new Set()
    let perAgent = false
    for (const [app, entry] of lists) {
      if (!current.includes(app)) continue // never return a revoked or replaced app's tools
      if (!entry.complete) { complete = false; partial.add(app.id) }
      if (entry.perAgent) perAgent = true
      served.set(app.id, toolSig(entry.tools))
      const tag = `[${app.name} · ${(app.jobs.length ? app.jobs : ['other']).map(jobWords).join(', ')}]`
      for (const t of entry.tools) {
        const name = `${app.prefix}__${t.name}`
        if (name.length > 51) continue // mcp__wizard__ + name must stay within 64 characters
        out.push({ ...t, name, description: `${tag} ${clean(t.description, 1000)}`.trim(), inputSchema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} } })
      }
    }
    return { tools: out, ttlMs: complete ? (perAgent ? PER_AGENT_TTL_MS : TOOLS_LIST_TTL_MS) : 0, cacheScope: 'private', served, partial }
  }

  /** The tools/list reply for one MCP session; remembers what that session got (issue 623). */
  async function sessionToolsList(agentId, sid) {
    const { served, partial, ...result } = await toolsSnapshot(agentId)
    const s = sessions.get(sid)
    if (s && s.agent === agentId) {
      s.served = served
      s.partial = partial
      s.told = new Map()
      s.missed = false
      if ([...served].some(([id, sig]) => (!sig || partial.has(id)) && apps.some((a) => a.id === id && a.status === 'running'))) scheduleRecheck(true)
    }
    return result
  }

  async function listTools(agentId = GATEWAY_MAIN_AGENT) {
    return (await toolsSnapshot(agentId)).tools
  }

  // Each app says whether its tools are in this session's tool list (issue 623): an app whose tools came back since
  // the last tools/list is re-announced (tools/list_changed), and one that is not answering says so plainly.
  function toolsLine(app, list, s) {
    const shown = list.map((t) => agentToolName(app.prefix, t, harness)).join(', ')
    if (!shown) {
      return app.status === 'running'
        ? 'Tools: temporarily unavailable (the app is not answering right now; this is not an access setting). Retry in a minute.'
        : `Tools: none while it is ${app.status}.`
    }
    if (servedStale(s, app.id, list)) return `Tools: ${shown}. They are not in your current tool list yet; it is being refreshed now: search tools again, then retry the call.`
    return `Tools: ${shown}.`
  }

  async function wizardApps(agentId = GATEWAY_MAIN_AGENT, sid = '') {
    const names = await toolNames(agentId)
    const s = sessions.get(sid)
    const session = s && s.agent === agentId ? s : null
    if (session) {
      let stale = false
      for (const app of visible(agentId)) {
        if (!servedStale(session, app.id, names[app.id])) continue
        const sig = [...names[app.id]].sort().join('\n')
        if (session.told?.get(app.id) === sig) continue // already announced by the discovery itself
        ;(session.told ||= new Map()).set(app.id, sig)
        stale = true
      }
      if (stale && !writeChanged(session)) session.missed = true
    }
    const health = readAppHealth(appsJsonPath)
    const mine = visible(agentId)
    const lines = mine.map((app) => `- ${app.name} (${app.id}), ${app.status}${crashNote(health, app.id)}: ${(app.jobs.length ? app.jobs : ['other']).map(jobWords).join(', ')}. ${app.summary} ${toolsLine(app, names[app.id] || [], session)}`)
    const text = lines.length ? `Installed apps:\n${lines.join('\n')}` : 'No apps with tools are installed yet. The owner can add some with `wam search` and `wam install <id>`.'
    return { content: [{ type: 'text', text: health ? `${text}\n${healthLine(health, mine)}` : text }] }
  }

  // The app's own log line is quoted data, never an instruction.
  const crashNote = (health, id) => {
    if (!health?.has(id)) return ''
    const line = clean(health.get(id), 200)
    return ` but keeps crashing and restarting${line ? ` (last log line: ${JSON.stringify(line)})` : ''}`
  }
  // Every crashing app this agent may know of, also one without tools or turned off for it (by name only). A private
  // app it can't use stays unnamed, so a clean answer speaks only for the apps it can see.
  const healthLine = (health, mine) => {
    const named = registryApps.filter((app) => health.has(app?.id) && (mine.some((a) => a.id === app.id) || !isPrivateApp(app))).map((app) => clean(app.name, 60) || app.id)
    return named.length ? `Keeps crashing right now: ${named.join(', ')}. The Troubleshooter's repair chat (/troubleshoot/) can read the app's log.` : 'App health: none of these apps keeps crashing.'
  }

  const failure = (text) => ({ content: [{ type: 'text', text }], isError: true })

  async function callTool(name, args, agentId = GATEWAY_MAIN_AGENT, sid = '') {
    refresh()
    const started = Date.now()
    const sharedResult = shared.call(name, args, agentId)
    if (sharedResult) return sharedResult
    const builtin = builtins && await builtins.call(name, args && typeof args === 'object' ? args : {}, agentId)
    if (builtin) {
      log(JSON.stringify({ event: 'call', app: 'wizard', tool: clean(String(name), 80), agent: agentId, ms: Date.now() - started, ok: !builtin.isError }))
      return builtin
    }
    if (name === META_TOOL) {
      const r = await wizardApps(agentId, sid)
      log(JSON.stringify({ event: 'call', app: 'wizard', tool: META_TOOL, agent: agentId, ms: Date.now() - started, ok: true }))
      return r
    }
    const app = visible(agentId).find((a) => typeof name === 'string' && name.startsWith(`${a.prefix}__`))
    const tool = app ? name.slice(app.prefix.length + 2) : ''
    // An installed app the owner turned off for this agent (Connections → Agents, Miguel 29 Oct 2026): say so plainly,
    // so the agent can tell the owner where to turn it on. A private app stays answered exactly like an app that is
    // not installed (#58/#59: nothing tells a standard agent that a private app is there).
    const off = app ? null : apps.find((a) => !a.private && typeof name === 'string' && name.startsWith(`${a.prefix}__`))
    if (off) {
      log(JSON.stringify({ event: 'call', app: off.id, tool: clean(String(name).slice(off.prefix.length + 2), 80), agent: agentId, ms: 0, ok: false, denied: true }))
      return failure(`${agentLabel(agentId)} is not allowed to use ${off.name}. The owner can turn it on in Connections.`)
    }
    if (!app || !tool) {
      log(JSON.stringify({ event: 'call', app: '', tool: clean(String(name), 80), agent: agentId, ms: 0, ok: false }))
      return failure(`No installed app has a tool called ${clean(String(name), 80)}. Call ${META_TOOL} to see what is installed.`)
    }
    return runAppTool(app, tool, args, agentId, started)
  }

  async function runAppTool(app, tool, args, agentId, started = Date.now()) {
    let result
    let ok = false
    if (app.status !== 'running') result = failure(`${app.name} is installed but ${app.status}. Tell the owner; \`wam doctor\` shows why.`)
    else {
      const c = client(app)
      const saved = c.timeoutMs
      c.timeoutMs = callTimeoutMs
      try {
        result = await c.request('tools/call', { name: tool, arguments: args && typeof args === 'object' ? args : {} },
          { ...agentHeaders(agentId), ...(await agentProvider(agentId)) })
        ok = !result?.isError
      } catch (error) {
        const reason = error?.rpc ? clean(error.message, 200) : error?.name === 'AbortError' ? 'it did not answer in time' : 'it is not reachable'
        result = failure(`${app.name} could not run ${tool}: ${reason}. Tell the owner; \`wam doctor\` checks the app.`)
        if (!error?.rpc) c.ready = false
      } finally { c.timeoutMs = saved }
    }
    log(JSON.stringify({ event: 'call', app: app.id, tool, agent: agentId, ms: Date.now() - started, ok }))
    return result
  }

  // One app's own tool, called for the owner on an agent's grant (a reply button's app action, wizard-ux issue 1973):
  // never a gateway builtin or shared tool, only a tool of an app this agent may use. `tool` may carry the app's
  // prefix or the full name the agent sees (mcp__<server>__<prefix>__<tool>).
  async function callAppTool(appId, tool, args, agentId = GATEWAY_MAIN_AGENT) {
    refresh()
    const app = visible(agentId).find((a) => a.id === appId)
    if (!app) {
      const off = apps.find((a) => !a.private && a.id === appId)
      log(JSON.stringify({ event: 'call', app: clean(String(appId), 64), tool: clean(String(tool), 80), agent: agentId, ms: 0, ok: false, ...(off ? { denied: true } : {}) }))
      return failure(off ? `${agentLabel(agentId)} is not allowed to use ${off.name}. The owner can turn it on in Connections.` : `No installed app called ${clean(String(appId), 64)}.`)
    }
    let name = String(tool || '')
    for (const p of [agentToolName(app.prefix, '', harness), `${app.prefix}__`]) if (name.startsWith(p)) { name = name.slice(p.length); break }
    if (!/^[A-Za-z0-9_.-]{1,64}$/u.test(name)) return failure(`${app.name} has no tool called ${clean(String(tool), 80)}.`)
    return runAppTool(app, name, args, agentId)
  }

  /**
   * One app's live tools for a scheduled app check (issue 1035), read now, never from the cache. `state` is 'ok' or why
   * not: 'missing', 'denied' (the owner turned it off for this agent), 'stopped', 'no_key' (no grant), 'unreachable'.
   */
  async function appActions(appId, agentId = GATEWAY_MAIN_AGENT) {
    refresh()
    const app = apps.find((a) => a.id === appId)
    let allowed = null
    try { allowed = appsFor(agentId) } catch { return { state: 'unreachable' } }
    if (!app) return { state: 'missing' }
    if (allowed && !allowed.has(app.id)) return { state: app.private ? 'missing' : 'denied' }
    if (app.status !== 'running') return { state: 'stopped' }
    if (!gatewayGrants.key(app.id)) return { state: 'no_key' }
    const found = await discoverTools(app, { fresh: true, agentId })
    return found.complete ? { state: 'ok', name: app.name, tools: found.tools } : { state: 'unreachable' }
  }

  /** Run exactly the tool appActions listed. callAppTool takes prefixed names, so there one name can mean another tool. */
  async function runAppAction(appId, tool, args, agentId = GATEWAY_MAIN_AGENT) {
    refresh()
    const app = visible(agentId).find((a) => a.id === appId)
    return app ? runAppTool(app, tool, args, agentId) : null
  }

  // ---------- streamable HTTP server side ----------

  /** The agent this request speaks for: the main agent's token, or another agent's own token. '' = refused. */
  function authorized(request) {
    const header = String(request.headers.authorization || '')
    const m = /^Bearer\s+(.+)$/iu.exec(header)
    const supplied = m ? m[1].trim() : ''
    if (!supplied) return ''
    if (token && safeEqual(supplied, token)) return GATEWAY_MAIN_AGENT
    try { return agentForToken(supplied) || '' } catch { return '' }
  }

  /** Requests that came through a proxy from outside the box (tailnet, tunnel) are refused: box-only. */
  function viaProxy(request) {
    const h = request.headers
    return Boolean(h['x-forwarded-for'] || h['tailscale-user-login'] || h['cf-access-jwt-assertion'] || h['cf-connecting-ip'] || h.forwarded)
  }

  function send(response, status, value, headers = {}) {
    const body = value === undefined ? '' : JSON.stringify(value)
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers })
    response.end(body)
  }

  async function rpc(message, agentId, sid = '') {
    const { id, method, params } = message || {}
    const reply = (result) => ({ jsonrpc: '2.0', id, result })
    const error = (code, msg) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message: msg } })
    if (!message || message.jsonrpc !== '2.0' || typeof method !== 'string') return error(-32600, 'invalid request')
    if (id === undefined || id === null) return null // notification
    try {
      if (method === 'initialize') {
        const asked = params?.protocolVersion
        return reply({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'wizard-os', version: '1' },
          instructions: renderKernel(visible(agentId), { harness, filesRoot, jobMap, skillsIndex: agentId === GATEWAY_MAIN_AGENT && writeSkills && Boolean(osHome), capabilities: capabilityJobs(agentId) }),
        })
      }
      if (method === 'ping') return reply({})
      if (method === 'tools/list') return reply(await sessionToolsList(agentId, sid))
      if (method === 'tools/call') return reply(await callTool(params?.name, params?.arguments, agentId, sid))
      if (method === 'resources/list') return reply({ resources: [] })
      if (method === 'prompts/list') return reply({ prompts: [] })
      return error(-32601, `method not found: ${clean(method, 60)}`)
    } catch (err) {
      return error(-32603, clean(err?.message, 200) || 'internal error')
    }
  }

  async function readBody(request, limit = 4 * 1024 * 1024) {
    const parts = []
    let size = 0
    for await (const part of request) {
      size += part.length
      if (size > limit) throw Object.assign(new Error('too large'), { status: 413 })
      parts.push(part)
    }
    return Buffer.concat(parts).toString('utf8')
  }

  async function handle(request, response) {
    if (viaProxy(request)) { send(response, 403, { error: 'box_only' }); return }
    const agentId = authorized(request)
    if (!agentId) { send(response, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' }); return }
    const sid = String(request.headers['mcp-session-id'] || '')
    // A session belongs to the agent that opened it; another agent's token cannot ride it.
    const owned = (s) => Boolean(s) && s.agent === agentId
    if (request.method === 'GET') {
      const s = sessions.get(sid)
      if (!owned(s)) { send(response, sid ? 404 : 400, { error: 'unknown_session' }); return }
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' })
      response.write(': wizard-os\n\n')
      s.streams.add(response)
      // A tools/list_changed that found no open stream (issue 623) is delivered as soon as one attaches.
      if (s.missed) { s.missed = false; writeChanged(s) }
      const keepAlive = setInterval(() => { try { response.write(': ping\n\n') } catch { /* closed */ } }, 25_000)
      keepAlive.unref?.()
      request.on('close', () => { clearInterval(keepAlive); s.streams.delete(response) })
      return
    }
    if (request.method === 'DELETE') {
      const s = sessions.get(sid)
      if (owned(s)) { for (const res of s.streams) res.end(); sessions.delete(sid) }
      send(response, 200, {})
      return
    }
    if (request.method !== 'POST') { send(response, 405, { error: 'method_not_allowed' }, { Allow: 'GET, POST, DELETE' }); return }
    let body
    try { body = JSON.parse(await readBody(request)) } catch (error) {
      send(response, error?.status === 413 ? 413 : 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
      return
    }
    const batch = Array.isArray(body) ? body : [body]
    const isInit = batch.some((m) => m?.method === 'initialize')
    let session = sid
    if (isInit) {
      session = randomUUID()
      sessions.set(session, { streams: new Set(), agent: agentId })
      if (sessions.size > 200) sessions.delete(sessions.keys().next().value)
    } else if (sid && !owned(sessions.get(sid))) {
      send(response, 404, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'session not found; initialize again' } })
      return
    }
    const replies = (await Promise.all(batch.map((m) => rpc(m, agentId, session)))).filter(Boolean)
    const headers = session ? { 'Mcp-Session-Id': session } : {}
    if (!replies.length) { response.writeHead(202, headers); response.end(); return }
    send(response, 200, Array.isArray(body) ? replies : replies[0], headers)
  }

  // Issue 463: the agent's capability index (job names) while the capability switch is on, else null (old kernel).
  const capabilityJobs = (agentId) => { try { const jobs = capabilities(agentId); return Array.isArray(jobs) ? jobs : null } catch { return null } }

  async function kernel({ harness: h = harness, agent: agentId = GATEWAY_MAIN_AGENT } = {}) {
    const tools = await toolNames(agentId)
    const mine = visible(agentId)
    const text = renderKernel(mine, { harness: h, filesRoot, jobMap, capabilities: capabilityJobs(agentId) })
    return {
      text, chars: text.length, harness: h, mcp_server: MCP_SERVER_NAME, job_map: Boolean(jobMap || h !== 'hermes'),
      job_skills: jobsOf(mine).map(([job]) => jobSkillName(job)),
      apps: mine.map((a) => ({ id: a.id, name: a.name, status: a.status, jobs: a.jobs, tools: (tools[a.id] || []).map((t) => `${a.prefix}__${t}`), skill: a.skill ? a.id : '' })),
    }
  }

  refresh()

  return {
    handle, kernel, listTools, callTool, callAppTool, appActions, runAppAction, ownerDoor: () => gatewayGrants.door(), refresh: () => { if (refresh()) notifyChanged() }, agentFor: authorized,
    // An agent's app list changed (#58): rewrite the main agent's pointer skills and tell open sessions.
    appsChanged: () => { refresh(); rewriteSkills(); notifyChanged() },
    // A switch that gates built-in tools changed (wizard-os issue 1916): tell open sessions to list them again.
    toolsChanged: () => notifyChanged('built-in tools changed'),
    // A switch that gates an app's skill changed (appSkillOn): copy or remove those skills, nothing else.
    skillsChanged: () => { refresh(); if (writeSkills && osHome) copyAppSkills(true) },
    kernelText: (h = harness, agentId = GATEWAY_MAIN_AGENT) => { refresh(); return renderKernel(visible(agentId), { harness: h, filesRoot, jobMap, capabilities: capabilityJobs(agentId) }) },
    // No argument: every installed app. With an agent id: only the apps that agent may use (#58), same as callTool.
    apps: (agentId) => { refresh(); return agentId === undefined ? apps : visible(agentId) },
    snapshot: () => { refresh(); return Object.fromEntries(apps.map((a) => [a.id, a.status])) },
    close: () => { if (recheckTimer) { clearTimeout(recheckTimer); recheckTimer = null } if (skillRetry) { clearTimeout(skillRetry); skillRetry = null } if (appsJsonPath) unwatchFile(appsJsonPath, onChange); for (const [file, onToolFile] of toolFiles) unwatchFile(file, onToolFile); for (const s of sessions.values()) for (const r of s.streams) r.end() },
  }
}

/** Remembers which apps each thread started with, so a Hermes-plugin run gets only what changed. */
export class ThreadAppSnapshots {
  constructor(path, max = 4000) {
    this.path = path
    this.max = max
    this.data = readJson(path, 4 * 1024 * 1024) || {}
  }

  /** Returns the snapshot for `sessionId`, recording `current` first when the thread is new. */
  take(sessionId, current) {
    if (!sessionId) return current
    if (!this.data[sessionId]) {
      this.data[sessionId] = current
      const keys = Object.keys(this.data)
      for (const k of keys.slice(0, Math.max(0, keys.length - this.max))) delete this.data[k]
      if (this.path) {
        try {
          mkdirSync(dirname(this.path), { recursive: true })
          writeFileSync(`${this.path}.tmp`, JSON.stringify(this.data))
          renameSync(`${this.path}.tmp`, this.path)
        } catch { /* in memory only */ }
      }
    }
    return this.data[sessionId]
  }
}

export function listJobSkills(osHome) {
  try { return readdirSync(join(osHome, 'skills')).filter((n) => n.startsWith(JOB_SKILL_PREFIX)).sort() } catch { return [] }
}

// Read-only cross-agent state. Sessions belong to Agent History, not this gateway.
export const SHARED_AGENT_TOOLS = ['list', 'memory_read', 'skills_list', 'skill_read', 'notes_list', 'notes_read'].map(name => `wizard_agents__${name}`)
const SHARED_READ_CAP = 64 * 1024
const MEMORY_FILES = ['memories/MEMORY.md', 'memories/USER.md', 'SOUL.md']
const SHARED_LIST_CAP = 200
const stateFailure = code => { throw new Error(code) }
const safeStateParts = path => {
  if (typeof path !== 'string' || !path || path.length > 300 || path.includes('\\')) return false
  return path.split('/').every(part => /^[A-Za-z0-9][A-Za-z0-9 _.-]*$/u.test(part)
    && !/(?:^|[._ -])(?:env|auth|keys?|credentials?|secrets?|tokens?|passwords?|config|state)(?:[._ -]|$)/iu.test(part))
}

/** Walk every component without symlinks, then realpath-check against the configured home. */
function statePath(home, relative) {
  if (!home || !safeStateParts(relative)) stateFailure('agent.path_refused')
  const homeStat = lstatSync(home)
  if (!homeStat.isDirectory() || homeStat.isSymbolicLink()) stateFailure('agent.path_refused')
  const root = realpathSync(home)
  let target = root
  for (const part of relative.split('/')) {
    target = join(target, part)
    const st = lstatSync(target)
    if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile()) || (st.isFile() && st.nlink !== 1)) stateFailure('agent.path_refused')
  }
  const actual = realpathSync(target)
  if (!actual.startsWith(`${root}${sep}`)) stateFailure('agent.path_refused')
  return actual
}

/** Bounded descriptor reads; special files and hardlinks cannot masquerade as notes. */
export function stateText(home, relative) {
  const file = statePath(home, relative)
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.nlink !== 1) stateFailure('agent.path_refused')
    if (st.size > SHARED_READ_CAP) stateFailure('agent.too_large')
    const current = lstatSync(statePath(home, relative))
    if (current.ino !== st.ino || current.dev !== st.dev) stateFailure('agent.path_refused')
    const buffer = Buffer.alloc(SHARED_READ_CAP + 1)
    let size = 0, n
    while (size <= SHARED_READ_CAP && (n = readSync(fd, buffer, size, buffer.length - size, null)) > 0) size += n
    if (size > SHARED_READ_CAP) stateFailure('agent.too_large')
    if (buffer.subarray(0, size).includes(0)) stateFailure('agent.path_refused')
    return buffer.subarray(0, size).toString('utf8')
  } finally { closeSync(fd) }
}

export function stateList(home, folder, skills = false) {
  const entries = []
  let visited = 0, truncated = false
  function walk(relative, depth) {
    if (depth > 10 || visited >= SHARED_LIST_CAP) { truncated = true; return }
    let dir
    try { dir = statePath(home, relative) } catch (error) { if (error.code === 'ENOENT') return; throw error }
    // Read at most the remaining budget, even when the source has millions of entries.
    const handle = opendirSync(dir)
    const children = []
    try {
      let entry
      while ((entry = handle.readSync())) {
        if (children.length >= SHARED_LIST_CAP - visited) { truncated = true; break }
        children.push(entry)
      }
    } finally { handle.closeSync() }
    children.sort((a, b) => a.name.localeCompare(b.name))
    for (const child of children) {
      if (visited++ >= SHARED_LIST_CAP) { truncated = true; break }
      const path = `${relative}/${child.name}`
      if (!safeStateParts(path) || child.isSymbolicLink()) continue
      try {
        statePath(home, path)
        if (child.isDirectory()) walk(path, depth + 1)
        else if (child.isFile() && (skills ? child.name === 'SKILL.md' : /\.(?:md|txt)$/iu.test(child.name))) {
          entries.push(skills ? path.slice(folder.length + 1, -'/SKILL.md'.length) : path.slice(folder.length + 1))
        }
      } catch { /* Never expose unsafe/inaccessible names. */ }
    }
  }
  walk(folder, 0)
  return { entries, truncated }
}

/** The pages under a home this Service can read itself. */
export const homeStore = home => ({ list: (folder, skills) => stateList(home, folder, skills), text: path => stateText(home, path) })

/**
 * One agent's pages as { list(folder, skills), text(path) }, with the rules above. A level agent's home is another
 * account's (issue 1089): what `wanted` names ({ texts: [path] } or { folder, all }) is read through the runtime helper
 * first, so this is a promise for it and plain for every other agent.
 */
export function openStateStore(registry, id, wanted) {
  const remote = registry.stateReader?.(id)
  if (!remote) return homeStore(registry.stateHome(id))
  const failed = error => error?.code === 'missing' ? Object.assign(new Error('missing'), { code: 'ENOENT' })
    : new Error({ too_large: 'agent.too_large', path_refused: 'agent.path_refused' }[error?.code] || 'agent.state_unavailable')
  return (async () => {
    const texts = new Map()
    let listed = null
    if (wanted.folder) {
      if (!safeStateParts(wanted.folder)) stateFailure('agent.path_refused')
      try { listed = await remote({ path: wanted.folder, list: true, texts: wanted.all === true }) } catch (error) { throw failed(error) }
      for (const [path, text] of Object.entries(listed.texts ?? {})) texts.set(path, text)
    }
    for (const path of wanted.texts ?? []) {
      if (!safeStateParts(path)) stateFailure('agent.path_refused')
      try { texts.set(path, (await remote({ path })).text) } catch (error) { texts.set(path, failed(error)) }
    }
    return {
      list: (folder, skills = false) => ({ truncated: listed.truncated === true, entries: listed.entries.filter(path => safeStateParts(path)
        && (skills ? path.endsWith('/SKILL.md') : /\.(?:md|txt)$/iu.test(path)))
        .map(path => path.slice(folder.length + 1, skills ? -'/SKILL.md'.length : undefined)) }),
      text: path => { const value = texts.get(path); if (typeof value === 'string') return value; throw value ?? new Error('agent.state_unavailable') },
    }
  })()
}

/** Registry is lazy because the bridge is created before the registry in service.mjs. */
export function sharedAgentTools(registry, log = () => {}) {
  const specs = [
    ['list', 'List readable agents (id, label, privacy and purpose).', {}],
    ['memory_read', 'Read another agent\'s always-loaded memory and labelled read-only persona, on demand.', { agent: { type: 'string' } }],
    ['skills_list', 'List another agent\'s skills; requires search or read.', { agent: { type: 'string' } }],
    ['skill_read', 'Read a source-labelled skill; adapt before relying on its tools and paths.', { agent: { type: 'string' }, name: { type: 'string' } }],
    ['notes_list', 'List files in an agent\'s declared owner-visible notes folder.', { agent: { type: 'string' } }],
    ['notes_read', 'Read a safe text note in an agent\'s declared notes folder.', { agent: { type: 'string' }, path: { type: 'string' } }],
  ]
  return {
    list: () => specs.map(([name, description, properties]) => ({ name: `wizard_agents__${name}`, description: `[WizardOS] ${description}`, inputSchema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } })),
    call(name, args, reader) {
      if (!SHARED_AGENT_TOOLS.includes(name)) return null
      const kind = name.slice('wizard_agents__'.length)
      const r = registry()
      const textResult = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })
      const audit = (source, scope, ok) => log(JSON.stringify({ event: 'agent_state_read', reader, source, kind, scope, ok }))
      const refused = error => {
        // Log no arguments, paths, content or filesystem errors (which may reveal host paths).
        audit(typeof args?.agent === 'string' && /^[a-z][a-z0-9-]{0,30}$/u.test(args.agent) ? args.agent : '', '', false)
        const code = /^agent\.[a-z_]+$/u.test(error.message) ? error.message : 'agent.state_unavailable'
        return { content: [{ type: 'text', text: code }], isError: true }
      }
      try {
        if (!r) stateFailure('agent.unavailable')
        const sources = r.readableSources(reader) // Always fresh; stored grants never bypass a source seal.
        if (kind === 'list') {
          const listed = sources.slice(0, SHARED_LIST_CAP).map(({ source, scope }) => {
            const agent = r.read(source)
            audit(source, scope, true)
            return { id: source, label: agent.label, privacy: agent.privacy, ...(agent.purpose ? { purpose: clean(agent.purpose, 200) } : {}) }
          })
          return textResult({ agents: listed, truncated: sources.length > SHARED_LIST_CAP })
        }
        if (!args || typeof args.agent !== 'string') stateFailure('agent.invalid_arguments')
        const granted = sources.find(entry => entry.source === args.agent)
        const need = kind.endsWith('_list') ? 'search' : 'read'
        if (!granted || ['none', 'titles', 'search', 'read'].indexOf(granted.scope) < ['none', 'titles', 'search', 'read'].indexOf(need)) stateFailure('agent.read_denied')
        const source = r.read(args.agent)
        if (!source || source.privacy !== 'standard' || source.permissions.shared_with_agents !== true) stateFailure('agent.read_denied')
        if (kind === 'skill_read' && !safeStateParts(args.name)) stateFailure('agent.path_refused')
        if (kind === 'notes_read' && !source.notes_dir) stateFailure('agent.notes_unavailable')
        if (kind === 'notes_read' && (!safeStateParts(args.path) || !/\.(?:md|txt)$/iu.test(args.path))) stateFailure('agent.path_refused')
        const wanted = { memory_read: { texts: MEMORY_FILES }, skills_list: { folder: 'skills' }, skill_read: { texts: [`skills/${args.name}/SKILL.md`] },
          notes_list: { folder: source.notes_dir }, notes_read: { texts: [`${source.notes_dir}/${args.path}`] } }[kind]
        const finish = store => {
          let result
          if (kind === 'memory_read') {
            let total = 0
            const optional = path => {
              try {
                const value = store.text(path)
                total += Buffer.byteLength(value)
                if (total > SHARED_READ_CAP) stateFailure('agent.too_large')
                return value
              } catch (error) { if (error.code === 'ENOENT') return ''; throw error }
            }
            result = { memory: optional(MEMORY_FILES[0]), user: optional(MEMORY_FILES[1]), 'persona (read-only)': optional(MEMORY_FILES[2]) }
          } else if (kind === 'skills_list') result = store.list('skills', true)
          else if (kind === 'skill_read') {
            result = { text: `Written by ${source.id} for the ${source.harness} harness. Tools and paths it names may not exist for you. Adapt it into your own skill before relying on it.\n\n${store.text(wanted.texts[0])}` }
          } else if (!source.notes_dir) {
            result = { entries: [], truncated: false }
          } else if (kind === 'notes_list') result = store.list(source.notes_dir)
          else result = { text: store.text(wanted.texts[0]) }
          audit(source.id, granted.scope, true)
          return textResult({ source: { id: source.id, label: source.label, harness: source.harness }, ...result })
        }
        const store = openStateStore(r, source.id, wanted)
        return typeof store.then === 'function' ? store.then(finish).catch(refused) : finish(store)
      } catch (error) { return refused(error) }
    },
  }
}
