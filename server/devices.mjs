// Owner phone metadata only. Diagnostics events and accessibility services never enter this store. Since
// wizard-messenger issue 620 it also keeps each phone's latest restart reasons (the report's `hangs` and Android's
// `processExits`) and can't-reach reports: kind, time, length and short code words only (element names, code locations,
// Android's own exit words), never page content. The whole report is kept by phone-reports.mjs.
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const STRINGS = ['manufacturer', 'model', 'appVersion', 'webviewPackage', 'webviewVersion']
const VERSIONS = ['sdk', 'appVersion', 'versionCode', 'webviewPackage', 'webviewVersion']
const MAX_DEVICES = 20
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max
const key = (device) => JSON.stringify(['android', device.manufacturer, device.model])
// A kind is one short code word: the phone's HangLog kinds (wizard-ux android HangLog.KINDS), 'exit' for an Android process
// exit, 'reach' for a can't-reach report. One a newer app adds is kept under its own name (wizard-ux issue 3263).
const KIND = /^[a-z][a-z_-]{0,19}$/
const KEEP_RESTARTS = 8, KEEP_WHY = 8, WHY_MAX = 120
// The phone's own frame charset (HangLog.frame): letters, digits, space and . _ $ < > : ( ) , # -
const word = (value) => typeof value === 'string' ? value.replace(/[^A-Za-z0-9 ._$<>:(),#-]/g, '').trim().slice(0, WHY_MAX) : ''
const words = (list) => (Array.isArray(list) ? list : []).map(word).filter(Boolean).slice(0, KEEP_WHY)
const when = (value) => typeof value === 'string' ? Date.parse(value) : value
function restart(row) {
  if (!row || typeof row !== 'object' || typeof row.kind !== 'string' || !KIND.test(row.kind)) return null
  const at = when(row.at)
  // Within JavaScript's Date range (8.64e15 ms), or toISOString throws and the phone would go unrecorded.
  if (!Number.isSafeInteger(at) || at <= 0 || at > 8.64e15 || !integer(row.ms ?? 0, 0, 86400000)) return null
  const out = { at: new Date(at).toISOString(), kind: row.kind, ms: row.ms ?? 0, why: words(row.why) }
  if (row.kind === 'exit' && typeof row.reason === 'string' && /^[a-z_]{1,40}$/.test(row.reason)) out.reason = row.reason
  return out
}
// What one phone report says about restarts: its saved hangs and rebuilds, and Android's exit records.
function reported(session) {
  const out = []
  for (const h of Array.isArray(session?.hangs) ? session.hangs.slice(0, 10) : []) {
    const r = restart({ at: h?.at, kind: h?.kind, ms: h?.ms, why: h?.frames }); if (r) out.push(r)
  }
  for (const e of Array.isArray(session?.processExits) ? session.processExits.slice(0, 20) : []) {
    const r = restart({ at: e?.timestamp, kind: 'exit', ms: 0, reason: e?.reasonName, why: [e?.description, e?.process].filter(Boolean) }); if (r) out.push(r)
  }
  const reach = session?.reach
  if (reach && typeof reach === 'object') {
    const r = restart({ at: reach.at, kind: 'reach', ms: 0, why: [reach.why, reach.error, `box health ${reach.health}`,
      `network ${reach.network}, vpn ${reach.vpn}`, `restart taps ${reach.restarts}, safe mode ${reach.safe}`] }); if (r) out.push(r)
  }
  return out
}
// Newest first, one entry per kind and time, KEEP_RESTARTS at most.
function merged(prior, fresh) {
  const seen = new Set(), out = []
  for (const r of [...fresh, ...prior].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))) {
    const id = r.kind + ' ' + r.at; if (seen.has(id)) continue
    seen.add(id); out.push(r); if (out.length >= KEEP_RESTARTS) break
  }
  return out
}

function metadata(session) {
  if (!session || typeof session !== 'object' || Array.isArray(session)) return null
  const device = {}
  for (const field of STRINGS) {
    const value = session[field]
    if (typeof value !== 'string' || value.length > 80) return null
    device[field] = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim()
    if (!device[field]) return null
  }
  if (!integer(session.sdk, 1, 100) || !integer(session.versionCode, 1, 2147483647)) return null
  return { ...device, sdk: session.sdk, versionCode: session.versionCode }
}

export function createDevices({ statePath = '', now = Date.now } = {}) {
  const devices = new Map()
  const written = new Map()
  let dirty = false
  const list = () => [...devices.values()].sort((a, b) => Date.parse(b.last_seen) - Date.parse(a.last_seen))
    .map(device => device.restarts ? { ...device, restarts: device.restarts.map(r => ({ ...r, why: [...r.why] })) } : { ...device })
  const cap = () => {
    while (devices.size > MAX_DEVICES) {
      const oldest = key(list().at(-1))
      devices.delete(oldest)
      written.delete(oldest)
    }
  }
  try {
    if (statePath && statSync(statePath).size <= 524288) {
      const stored = JSON.parse(readFileSync(statePath, 'utf8'))
      for (const row of Array.isArray(stored.devices) ? stored.devices.slice(0, MAX_DEVICES) : []) {
        const device = metadata(row)
        if (!device || typeof row.first_seen !== 'string' || typeof row.last_seen !== 'string'
          || !Number.isFinite(Date.parse(row.first_seen)) || !Number.isFinite(Date.parse(row.last_seen))
          || Date.parse(row.first_seen) > Date.parse(row.last_seen) || !integer(row.report_count, 1, Number.MAX_SAFE_INTEGER)) continue
        const value = { ...device, first_seen: new Date(row.first_seen).toISOString(), last_seen: new Date(row.last_seen).toISOString(), report_count: row.report_count }
        const restarts = merged([], (Array.isArray(row.restarts) ? row.restarts : []).map(restart).filter(Boolean))
        if (restarts.length) value.restarts = restarts
        devices.set(key(device), value)
        written.set(key(device), Date.parse(value.last_seen))
      }
    }
  } catch { /* missing/corrupt metadata is disposable; never prevent service startup */ }

  function flush() {
    if (!statePath || !dirty) return
    const temp = `${statePath}.${process.pid}.tmp`
    try {
      mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 })
      writeFileSync(temp, JSON.stringify({ devices: list() }) + '\n', { mode: 0o600 })
      renameSync(temp, statePath)
      dirty = false
      for (const id of devices.keys()) written.set(id, now())
    } finally { rmSync(temp, { force: true }) }
  }

  return {
    list,
    flush,
    record(session) {
      const device = metadata(session)
      if (!device) return false
      const id = key(device)
      const prior = devices.get(id)
      const time = now()
      const at = new Date(time).toISOString()
      const restarts = merged(prior?.restarts || [], reported(session))
      const news = JSON.stringify(restarts) !== JSON.stringify(prior?.restarts || [])
      devices.set(id, { ...device, first_seen: prior?.first_seen ?? at, last_seen: at, report_count: Math.min(Number.MAX_SAFE_INTEGER, (prior?.report_count ?? 0) + 1), ...(restarts.length ? { restarts } : {}) })
      cap()
      dirty = true
      // A new restart reason is written at once: the phone may restart again before the next report.
      if (!prior || news || VERSIONS.some(field => prior[field] !== device[field]) || time - (written.get(id) ?? 0) >= 60000) flush()
      return true
    },
  }
}

// How a restart reason reads in the tool's answer (HangLog.KINDS, plus an Android process exit).
const RESTART_WORDS = { main: 'app froze (UI thread)', webview: 'page stopped answering', touch: 'page ignored taps', renderer: 'page process gone, page rebuilt',
  silent: 'page ran no script after a tap, page rebuilt', exit: 'app process ended',
  load: 'page never loaded', reach: 'phone could not reach the Wizard' }
const TOOL = {
  name: 'wizard_devices',
  description: "[WizardOS] The owner's phones running the WizardOS app: model, Android, app version, WebView version, when each last checked in, and its latest restarts and freezes with their reasons. Check this first when the owner reports a phone or app problem (a crash, a restart, a freeze) or asks what version they have; never ask them.",
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
}
const ago = (at, now) => {
  const minutes = Math.max(0, Math.floor((now - Date.parse(at)) / 60000))
  if (!minutes) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  if (minutes < 1440) return `${Math.floor(minutes / 60)} hr ago`
  return `${Math.floor(minutes / 1440)} days ago`
}
export function devicesTool({ devices, now = Date.now }) {
  return {
    list: () => [TOOL],
    call(name, args = {}) {
      if (name !== TOOL.name) return undefined
      if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) return { isError: true, content: [{ type: 'text', text: 'wizard_devices takes no arguments.' }] }
      const text = devices.list().map(d => `- ${d.manufacturer} ${d.model} (Android SDK ${d.sdk}): WizardOS ${d.appVersion} (code ${d.versionCode}), WebView ${d.webviewPackage} ${d.webviewVersion}, last seen ${ago(d.last_seen, now())}`
        + (d.restarts || []).slice(0, 5).map(r => `\n  - ${Object.hasOwn(RESTART_WORDS, r.kind) ? RESTART_WORDS[r.kind] : `reported "${r.kind}"`} ${ago(r.at, now())} (${r.at})${r.ms ? `, ${r.ms} ms` : ''}${r.reason ? `, ${r.reason}` : ''}${r.why.length ? `: ${r.why.slice(0, 5).join('; ')}` : ''}`).join('')).join('\n')
        || 'No phones have checked in yet. The WizardOS phone app reports itself while it is open.'
      return { content: [{ type: 'text', text }] }
    },
  }
}
