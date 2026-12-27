// Scheduled app checks (issue 1035): one read-only action of one installed app, approved by the owner, run on the
// scheduler with no agent turn and no script.
//
// Who may approve: only the App Manager's owner door. On a stock box every local caller counts as the owner
// (principals.mjs BOX_OWNER), so the principal proves nothing here. The App Manager authenticates the owner's own
// device on the host and forwards the request with a key that only it and this Service hold
// (`owner_door` in <WIZARD_OS_HOME>/grants/agent-service.json, 0600, in this Service's own data folder).
//
// What runs: exactly the approved scope, sealed with that key. Before every run the seal, the app's grant, the live
// tool and its read-only mark are checked again; anything that no longer matches stops the check. Only the fields the
// owner picked are kept. docs/app-checks.md.
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { latestInstant, nextInstant, normalizeWhen } from './scheduler.mjs'
import { sameSecret } from './principals.mjs'

export const APP_CHECKS_PATH = '/wizard/v1/app-checks'
export const APP_CHECKS_SWITCH = 'wizard/scheduled-app-checks'
export const DOOR_HEADER = 'x-wizard-owner-door'
export const MAX_CHECKS = 20
const MAX_FIELDS = 5, MAX_PREVIEW = 60, MAX_INPUT_BYTES = 4096, VALUE_MAX = 200, KEEP_RUNS = 50, MAX_TRIES = 4
const APP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u, TOOL = /^[A-Za-z0-9_.-]{1,64}$/u
const ACCOUNT = /^(account|account_id|account_email|account_name|mailbox|mailbox_id|profile|profile_id)$/u
// Inputs that would turn a fixed action into "fetch anything" or "run anything".
const OPEN_INPUT = /(^|_)(url|urls|uri|href|endpoint|webhook|callback|command|cmd|shell|script|sql|code|headers)$/u
const SECRET_FIELD = /(^|_)(secret|password|passwd|passphrase|credentials?|cookies?|authorization|bearer|jwt)(_|$)|(^|_)(access|refresh|api|auth|id|session|bearer|csrf)_?token(_|$)|^token$|(api|private|access|secret|grant|signing|encryption)_?key/u
const snake = value => String(value).replace(/([a-z0-9])([A-Z])/gu, '$1_$2').replace(/[\s-]+/gu, '_').toLowerCase()

const fail = (message, status = 400, code = 'invalid_check') => Object.assign(new Error(message), { status, code })
const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const iso = ms => new Date(ms).toISOString()
const line = (value, max) => String(value ?? '').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, max)

/** JSON with sorted keys: the same approval always seals to the same text. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (plain(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  return JSON.stringify(value ?? null)
}

/** What an approval covers of the tool itself: its inputs and its marks. A new wording is not a new action. */
export const toolDigest = tool => createHash('sha256').update(canonical({ inputSchema: tool.inputSchema ?? {}, annotations: tool.annotations ?? {} })).digest('hex')

const SCOPE = ['id', 'name', 'app', 'tool', 'input', 'fields', 'notify', 'when', 'timezone', 'toolDigest', 'approvedAt']
const seal = (check, key) => createHmac('sha256', key).update(canonical(Object.fromEntries(SCOPE.map(name => [name, check[name]])))).digest('hex')

/** Only what the app itself marks read-only. No mark means no: the box never guesses from a tool's name. */
export const readOnlyTool = tool => tool?.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true

const inputProps = tool => (plain(tool?.inputSchema?.properties) ? tool.inputSchema.properties : {})
const typeOf = schema => (Array.isArray(schema?.type) ? schema.type.find(type => type !== 'null') : schema?.type) || (Array.isArray(schema?.enum) ? 'string' : '')
const SIMPLE = ['string', 'number', 'integer', 'boolean']
const usable = (name, schema) => plain(schema) && SIMPLE.includes(typeOf(schema)) && !OPEN_INPUT.test(snake(name)) && !SECRET_FIELD.test(snake(name))

/** One tool as the owner's form needs it, or null when it can't be a fixed read-only check. */
export function actionOf(tool) {
  if (!readOnlyTool(tool) || !TOOL.test(tool.name)) return null
  const props = inputProps(tool), required = Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : []
  if (required.some(name => !usable(name, props[name]))) return null
  return { tool: tool.name, title: line(tool.title || tool.annotations?.title || tool.name.replace(/[_.-]+/gu, ' '), 80), description: line(tool.description, 240),
    inputs: Object.entries(props).filter(([name, schema]) => usable(name, schema)).slice(0, 20).map(([name, schema]) => ({ name, type: typeOf(schema),
      label: line(schema.title || name.replace(/[_-]+/gu, ' '), 60), description: line(schema.description, 160),
      // An account is always named: a check must not follow the app's default to another account.
      required: required.includes(name) || ACCOUNT.test(snake(name)), account: ACCOUNT.test(snake(name)),
      ...(Array.isArray(schema.enum) ? { choices: schema.enum.filter(value => SIMPLE.includes(typeof value)).slice(0, 50) } : {}) })) }
}

/** The owner's inputs against the tool's own schema: known names, plain values, nothing that points elsewhere. */
export function normalizeInput(tool, input = {}) {
  const action = actionOf(tool)
  if (!action) throw fail('This app action is not marked read-only', 409, 'not_read_only')
  if (!plain(input) || JSON.stringify(input).length > MAX_INPUT_BYTES) throw fail('invalid inputs')
  const out = {}
  for (const name of Object.keys(input).sort()) {
    const spec = action.inputs.find(item => item.name === name), value = input[name]
    if (!spec) throw fail(`${line(name, 40)} can't be used in a check`)
    if (value === '' || value === null || value === undefined) continue
    const right = spec.type === 'integer' ? Number.isSafeInteger(value) : spec.type === 'number' ? typeof value === 'number' && Number.isFinite(value) : typeof value === spec.type
    if (!right || (spec.choices && !spec.choices.includes(value))) throw fail(`${spec.label} is not valid`)
    if (typeof value === 'string' && /^\s*(?:[a-z][a-z0-9+.-]*:)?\/\//iu.test(value)) throw fail(`${spec.label} can't be an address`)
    out[name] = value
  }
  const missing = action.inputs.find(item => item.required && !Object.hasOwn(out, item.name))
  if (missing) throw fail(missing.account ? `Choose the account (${missing.label})` : `${missing.label} is needed`)
  return out
}

/** The app's answer as data. Plain text becomes one field. */
export function answerOf(result) {
  if (!result || result.isError) return null
  if (plain(result.structuredContent)) return result.structuredContent
  const text = (Array.isArray(result.content) ? result.content : []).filter(item => item?.type === 'text').map(item => item.text).join('\n')
  if (!text.trim() || text.length > 1024 * 1024) return null
  try { const value = JSON.parse(text); return plain(value) ? value : { result: value } } catch { return { text } }
}

const allowedPath = path => Array.isArray(path) && path.length > 0 && path.length <= 8
  && path.every(part => typeof part === 'string' && part.length > 0 && part.length <= 80 && !SECRET_FIELD.test(snake(part)))
const scalar = value => (typeof value === 'string' ? line(value, VALUE_MAX) : typeof value === 'number' || typeof value === 'boolean' ? value : undefined)

/** One picked field. A list answers `length`. undefined = the answer no longer has it. */
export function pick(answer, path) {
  let value = answer
  for (const part of path) {
    if (Array.isArray(value)) value = part === 'length' ? value.length : /^\d{1,4}$/u.test(part) ? value[Number(part)] : undefined
    else value = plain(value) && Object.hasOwn(value, part) ? value[part] : undefined
  }
  return scalar(value)
}

const upper = text => text.charAt(0).toUpperCase() + text.slice(1)
const labelOf = path => upper(line(path.map(part => (part === 'length' ? 'count' : /^\d+$/u.test(part) ? `#${Number(part) + 1}` : part.replace(/[_-]+/gu, ' '))).join(' · '), 80))

/** The fields the owner can tick, from one real answer. Secret-looking names are never offered. */
export function fieldsOf(answer) {
  const out = []
  const walk = (value, path) => {
    if (out.length >= MAX_PREVIEW || path.length > 8 || (path.length && !allowedPath(path))) return
    if (Array.isArray(value)) { walk(value.length, [...path, 'length']); value.slice(0, 3).forEach((item, i) => walk(item, [...path, String(i)])); return }
    if (plain(value)) { for (const key of Object.keys(value)) walk(value[key], [...path, key]); return }
    const shown = scalar(value)
    if (shown !== undefined) out.push({ path, label: labelOf(path), value: shown })
  }
  walk(answer, [])
  return out
}

function normalizeFields(fields) {
  if (!Array.isArray(fields) || !fields.length || fields.length > MAX_FIELDS) throw fail(`Pick 1 to ${MAX_FIELDS} things to report`)
  return fields.map(field => {
    if (!allowedPath(field?.path)) throw fail('That field can\'t be reported')
    return { path: [...field.path], label: line(field.label, 80) || labelOf(field.path) }
  })
}

/** Reasons that need the owner again. Everything else is tried again at the next time. */
const STOPPED = {
  changed: 'Stopped: this check no longer matches what you approved',
  denied: 'Stopped: your agent may no longer use this app',
  action_changed: 'Stopped: the app changed this action since you approved it',
}
const RETRY = { stopped: 'The app is not running', missing: 'The app is not installed', no_key: 'Wizard has no connection to this app', unreachable: 'The app did not answer', refused: 'The app could not run this check', no_answer: 'The app gave no answer to report', field_gone: 'The app no longer reports what you picked' }
const TRY_AGAIN = new Set(['stopped', 'unreachable', 'refused'])

export class AppChecks {
  /**
   * options: { scheduler (its database, clock and timing), bridge, notifier, on() the owner's switch, doorKey(),
   *            agent the agent whose app grants are used, log(line) }
   */
  constructor({ scheduler, bridge, notifier = null, on, doorKey, agent, log = () => {} }) {
    Object.assign(this, { scheduler, bridge, notifier, on, doorKey, agent, log, db: scheduler.db, inflight: null, again: false, recovered: false })
    this.db.exec(`CREATE TABLE IF NOT EXISTS app_checks (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_check_runs (key TEXT PRIMARY KEY, check_id TEXT NOT NULL, instant INTEGER NOT NULL, seal TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, outcome TEXT, error TEXT, result TEXT, finished_at TEXT);
      CREATE INDEX IF NOT EXISTS app_check_latest ON app_check_runs(check_id, instant DESC);
      CREATE INDEX IF NOT EXISTS app_check_open ON app_check_runs(state) WHERE state <> 'done';`)
  }
  now() { return this.scheduler.now() }
  list() { return this.db.prepare('SELECT data FROM app_checks ORDER BY id').all().map(row => JSON.parse(row.data)) }
  get(id) {
    const row = typeof id === 'string' ? this.db.prepare('SELECT data FROM app_checks WHERE id=?').get(id) : null
    if (!row) throw fail('check not found', 404, 'not_found')
    return JSON.parse(row.data)
  }
  save(check) { this.db.prepare('INSERT OR REPLACE INTO app_checks VALUES (?, ?)').run(check.id, JSON.stringify(check)); return check }
  sealed(check) { const key = this.doorKey(); return Boolean(key) && sameSecret(check.seal, seal(check, key)) }
  view(check) {
    const row = this.db.prepare('SELECT * FROM app_check_runs WHERE check_id=? ORDER BY instant DESC LIMIT 1').get(check.id)
    const { id, name, app, appName, tool, title, input, fields, notify, when, timezone, enabled, stopped, approvedAt } = check
    return { id, name, app, appName, tool, title, input, fields, notify, when, timezone, enabled, stopped: stopped || null, approvedAt,
      nextRun: enabled && check.nextAt !== null ? iso(check.nextAt) : null,
      lastRun: row ? { scheduledFor: iso(row.instant), finishedAt: row.finished_at, outcome: row.outcome || 'running', error: row.error || null, result: row.result ? JSON.parse(row.result) : null } : null }
  }

  // ---------- the owner's side (only through the door) ----------

  async liveTool(app, tool) {
    if (!APP_ID.test(String(app || '')) || !TOOL.test(String(tool || ''))) throw fail('Choose an app and an action')
    const found = await this.bridge.appActions(app, this.agent)
    if (found.state !== 'ok') throw fail(found.state === 'denied' ? 'Your agent may not use this app. Turn it on in Connections first' : RETRY[found.state], 409, found.state)
    const live = found.tools.find(item => item.name === tool)
    if (!live) throw fail('The app has no such action', 409, 'action_gone')
    return { live, name: found.name }
  }
  async actions() {
    const apps = await Promise.all(this.bridge.apps(this.agent).map(async app => {
      const found = await this.bridge.appActions(app.id, this.agent)
      const actions = found.state === 'ok' ? found.tools.map(actionOf).filter(Boolean) : []
      return actions.length ? { id: app.id, name: app.name, actions } : null
    }))
    return { apps: apps.filter(Boolean) }
  }
  async preview(body) {
    const { live } = await this.liveTool(body.app, body.tool)
    const answer = await this.ask({ app: body.app, tool: body.tool, input: normalizeInput(live, body.input) })
    if (answer.error) throw fail(RETRY[answer.error], 409, answer.error)
    return { fields: fieldsOf(answer.value) }
  }
  async approve(body) {
    const { live, name: appName } = await this.liveTool(body.app, body.tool)
    const now = this.now(), prior = body.id === undefined ? null : this.get(body.id)
    if (!prior && this.list().length >= MAX_CHECKS) throw fail(`At most ${MAX_CHECKS} app checks`, 409, 'too_many')
    const name = line(body.name, 80)
    if (!name) throw fail('Add a name')
    if (!['always', 'changed'].includes(body.notify ?? 'always')) throw fail('invalid notify')
    const timezone = body.timezone || this.scheduler.ownerTimezone()
    try { new Intl.DateTimeFormat('en', { timeZone: timezone }).format() } catch { throw fail('invalid timezone') }
    const when = normalizeWhen(body.when, timezone, now)
    if (when.every && when.every < 5) throw fail('Check every 5 minutes or slower')
    if (when.once && Date.parse(when.once) <= now) throw fail('Choose a time in the future')
    const check = { id: prior?.id ?? randomUUID(), name, app: body.app, appName, tool: body.tool, title: actionOf(live)?.title ?? body.tool, input: normalizeInput(live, body.input),
      fields: normalizeFields(body.fields), notify: body.notify ?? 'always', when, timezone, toolDigest: toolDigest(live), approvedAt: iso(now), enabled: true, stopped: null, anchor: now }
    check.nextAt = when.once ? Date.parse(when.once) : nextInstant(check, now)
    check.seal = seal(check, this.doorKey())
    this.scheduler.transaction(() => {
      // Occurrences of the earlier approval never run (or finish) under the new one.
      this.dropOpen(check.id)
      this.save(check)
    })
    this.log(JSON.stringify({ event: 'app-check-approved', id: check.id, app: check.app, tool: check.tool }))
    return this.view(check)
  }
  dropOpen(id) { this.db.prepare("DELETE FROM app_check_runs WHERE check_id=? AND state IN ('pending', 'calling')").run(id) }
  setEnabled(id, enabled) {
    const check = this.get(id)
    if (enabled && check.stopped) throw fail('Approve this check again first', 409, 'approval_needed')
    if (enabled && check.when.once && Date.parse(check.when.once) <= this.now()) throw fail('Its time has passed', 409, 'past')
    this.scheduler.transaction(() => {
      if (!enabled) this.dropOpen(id)
      this.save({ ...check, enabled, nextAt: check.when.once ? Date.parse(check.when.once) : nextInstant(check, this.now()) })
    })
    return this.view(this.get(id))
  }
  remove(id) {
    this.get(id)
    this.scheduler.transaction(() => {
      this.db.prepare('DELETE FROM app_checks WHERE id=?').run(id)
      this.db.prepare('DELETE FROM app_check_runs WHERE check_id=?').run(id)
    })
    return { deleted: true }
  }
  runNow(id) {
    const check = this.get(id)
    if (check.stopped) throw fail('Approve this check again first', 409, 'approval_needed')
    // A run already waiting is the one this request gets.
    if (!this.db.prepare("SELECT 1 FROM app_check_runs WHERE check_id=? AND state<>'done' LIMIT 1").get(id)) this.reserve(check, this.now())
    void this.tick(false)
    return this.view(check)
  }
  async handle(body) {
    if (!plain(body)) throw fail('invalid request')
    switch (body.op) {
      case 'list': return { checks: this.list().map(check => this.view(check)), notifications: this.canNotify() }
      case 'actions': return this.actions()
      case 'preview': return this.preview(plain(body.check) ? body.check : {})
      case 'approve': return this.approve(plain(body.check) ? body.check : {})
      case 'pause': return this.setEnabled(body.id, false)
      case 'resume': return this.setEnabled(body.id, true)
      case 'run': return this.runNow(body.id)
      case 'remove': return this.remove(body.id)
      default: throw fail('unknown op')
    }
  }

  // ---------- running ----------

  canNotify() { try { return Boolean(this.notifier?.available(this.agent)) } catch { return false } }
  reserve(check, instant) {
    this.db.prepare('INSERT OR IGNORE INTO app_check_runs(key, check_id, instant, seal) VALUES (?, ?, ?, ?)').run(`app-check:${check.id}:${iso(instant)}`, check.id, instant, check.seal)
  }
  async ask({ app, tool, input }) {
    const result = await this.bridge.runAppAction(app, tool, input, this.agent)
    if (!result || result.isError) return { error: 'refused' }
    const value = answerOf(result)
    return value ? { value } : { error: 'no_answer' }
  }
  /** Never throws. One pass at a time; a request during a pass gets one more pass. */
  tick(schedule = true) {
    if (this.scheduler.stopped) return this.inflight ?? Promise.resolve()
    this.again = true
    this.due ||= schedule
    this.inflight ??= (async () => {
      while (this.again && !this.scheduler.stopped) {
        const due = this.due
        this.again = false; this.due = false
        try { await this.work(due) } catch { console.error('[app-checks] pass failed') }
      }
    })().finally(() => { this.inflight = null })
    return this.inflight
  }
  async work(schedule) {
    if (!this.recovered) {
      // Left open by a restart. A read is safe to repeat; a notification is not, so one that may have left stays sent.
      this.db.prepare("UPDATE app_check_runs SET state='pending' WHERE state='calling'").run()
      this.db.prepare("UPDATE app_check_runs SET state='done', outcome='interrupted', error='Wizard restarted while sending this, so it was not sent again', finished_at=? WHERE state='sending'").run(iso(this.now()))
      this.recovered = true
    }
    const on = this.on()
    if (schedule) this.scheduler.transaction(() => {
      const now = this.now()
      for (const check of this.list()) {
        if (!check.enabled || check.nextAt === null || check.nextAt > now) continue
        const open = this.db.prepare("SELECT 1 FROM app_check_runs WHERE check_id=? AND state<>'done' LIMIT 1").get(check.id)
        // Missed times collapse into the latest one. With the switch off nothing is kept for later.
        if (on && !open) this.reserve(check, latestInstant(check, now))
        this.save({ ...check, nextAt: nextInstant(check, now), ...(check.when.once ? { enabled: false } : {}) })
      }
    })
    if (!on) return
    for (const row of this.db.prepare("SELECT * FROM app_check_runs WHERE state='pending' ORDER BY instant").all()) {
      if (this.scheduler.stopped) return
      await this.run(row)
    }
  }
  finish(row, outcome, { error = null, result = null } = {}) {
    this.db.prepare("UPDATE app_check_runs SET state='done', outcome=?, error=?, result=coalesce(?, result), finished_at=? WHERE key=?").run(outcome, error, result && JSON.stringify(result), iso(this.now()), row.key)
    this.db.prepare('DELETE FROM app_check_runs WHERE check_id=? AND key NOT IN (SELECT key FROM app_check_runs WHERE check_id=? ORDER BY instant DESC LIMIT ?)').run(row.check_id, row.check_id, KEEP_RUNS)
    this.log(JSON.stringify({ event: 'app-check-run', id: row.check_id, outcome }))
  }
  /** What this check may read right now, or why not. Read again for every run. */
  async allowed(check, row) {
    if (!this.doorKey()) return { error: 'no_key' }
    if (row.seal !== check.seal || !this.sealed(check)) return { error: 'changed' }
    const found = await this.bridge.appActions(check.app, this.agent)
    if (found.state !== 'ok') return { error: found.state }
    const live = found.tools.find(item => item.name === check.tool)
    if (!live || !readOnlyTool(live) || toolDigest(live) !== check.toolDigest) return { error: 'action_changed' }
    return {}
  }
  async run(row) {
    let check
    try { check = this.get(row.check_id) } catch { this.db.prepare('DELETE FROM app_check_runs WHERE key=?').run(row.key); return }
    if (check.stopped) return this.finish(row, 'failed', { error: check.stopped })
    // Paused, removed, approved again or switched off (dropOpen) at any await below: no call, nothing kept or sent.
    if (!this.db.prepare("UPDATE app_check_runs SET state='calling', attempts=attempts+1 WHERE key=? AND state='pending'").run(row.key).changes) return
    const wanted = () => {
      if (!this.on()) this.dropOpen(check.id)
      return Boolean(this.db.prepare("SELECT 1 FROM app_check_runs WHERE key=? AND state='calling'").get(row.key))
    }
    let answer = await this.allowed(check, row)
    if (!wanted()) return
    if (!answer.error) answer = await this.ask(check)
    if (!wanted()) return
    let result = null
    if (!answer.error) {
      result = check.fields.map(field => ({ label: field.label, value: pick(answer.value, field.path) }))
      if (result.some(item => item.value === undefined)) answer = { error: 'field_gone' }
    }
    if (answer.error) return this.failed(row, check, answer.error)
    const before = this.db.prepare("SELECT result FROM app_check_runs WHERE check_id=? AND state='done' AND result IS NOT NULL ORDER BY instant DESC LIMIT 1").get(check.id)
    if (check.notify === 'changed' && before?.result === JSON.stringify(result)) return this.finish(row, 'unchanged', { result })
    if (!this.canNotify()) return this.finish(row, 'kept', { result })
    // From here a restart never sends again: the row says so before the notification leaves.
    this.db.prepare("UPDATE app_check_runs SET state='sending', result=? WHERE key=?").run(JSON.stringify(result), row.key)
    const sent = await this.send(check, result.map(item => `${item.label}: ${item.value}`).join('\n'))
    this.finish(row, sent ? 'notified' : 'kept', sent ? {} : { error: 'The notification could not be sent' })
  }
  async failed(row, check, reason) {
    if (STOPPED[reason]) {
      this.scheduler.transaction(() => { this.save({ ...this.get(check.id), enabled: false, stopped: STOPPED[reason] }); this.finish(row, 'failed', { error: STOPPED[reason] }) })
      await this.send(check, `${STOPPED[reason]}. Open Settings › Schedules to approve it again.`)
      return
    }
    // The app may still be starting (a box restart): a few more ticks before this time counts as failed.
    if (TRY_AGAIN.has(reason) && row.attempts + 1 < MAX_TRIES) { this.db.prepare("UPDATE app_check_runs SET state='pending' WHERE key=?").run(row.key); return }
    const last = this.db.prepare("SELECT outcome FROM app_check_runs WHERE check_id=? AND state='done' ORDER BY instant DESC LIMIT 1").get(check.id)
    this.finish(row, 'failed', { error: RETRY[reason] })
    // Told once, not at every time while the app stays away.
    if (last?.outcome !== 'failed') await this.send(check, `${RETRY[reason]}. Wizard tries again at the next time.`)
  }
  async send(check, message) {
    if (!this.canNotify()) return false
    try { await this.notifier.send({ title: check.name, message, agent: this.agent }); return true } catch { return false }
  }
}

/** The door: a machine request from the App Manager with the shared key. A browser or another caller never has it. */
export function throughOwnerDoor(request, key) {
  if (['origin', 'sec-fetch-site', 'sec-fetch-dest'].some(name => request.headers?.[name] !== undefined)) return false
  return Boolean(key) && sameSecret(request.headers?.[DOOR_HEADER], key)
}
