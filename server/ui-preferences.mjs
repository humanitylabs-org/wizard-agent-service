// Box-wide shell preferences, separate from operator-owned settings.json.
// The calendar date must exist: Date.parse would quietly turn 2026-02-31 into 3 March.
const realDate = v => { const [y, m, d] = v.slice(0, 10).split('-').map(Number), t = new Date(Date.UTC(y, m - 1, d));
  return Number.isFinite(Date.parse(v)) && t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d && +v.slice(11, 13) < 24 && +v.slice(14, 16) < 60 && +v.slice(17, 19) < 60 }
import { existsSync, readFileSync, mkdirSync, writeFileSync, renameSync, unlinkSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
export const DEFAULT_UI_PREFERENCES = Object.freeze({ archiveAfterDays: 7, compact: false, chatAfterAction: 'stay', chatLayout: 'day', readyOrder: 'newest', subjectOrder: [], pinnedChats: [], unpinnedChats: [], spaces: [], savedWizards: [], forgottenWizards: [], wizardReach: {} })
// 50 spaces × 500 thread ids (up to 180 chars), plus existing preferences.
export const UI_PREFERENCES_MAX_BYTES = 5 * 1024 * 1024
const THREAD_ID = /^[A-Za-z0-9._:-]{1,180}$/
const SPACE_ID = /^[a-z0-9-]{1,48}$/
const validSpace = s => !!s && typeof s === 'object' && !Array.isArray(s)
  && Object.keys(s).every(k => ['id', 'name', 'threads', 'createdAt', 'agent'].includes(k)) && ['id', 'name', 'threads', 'createdAt'].every(k => Object.hasOwn(s, k))
  && (!Object.hasOwn(s, 'agent') || (typeof s.agent === 'string' && /^[a-z0-9][a-z0-9-]{0,47}(?![\s\S])/u.test(s.agent)))
  && typeof s.id === 'string' && SPACE_ID.test(s.id)
  && typeof s.name === 'string' && s.name.trim().length > 0 && s.name.length <= 60 && !/[\u0000-\u001f\u007f]/u.test(s.name)
  && Array.isArray(s.threads) && s.threads.length <= 500 && s.threads.every(id => typeof id === 'string' && THREAD_ID.test(id)) && new Set(s.threads).size === s.threads.length
  && typeof s.createdAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(s.createdAt) && realDate(s.createdAt)
const APP_ID = /^[a-z0-9][a-z0-9-]{0,63}(?![\s\S])/u
const MARKER = /^[a-z0-9][a-z0-9._-]{0,79}(?![\s\S])/u
const text = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]/u.test(v)
const ids = v => Array.isArray(v) && v.length <= 100 && v.every(id => typeof id === 'string' && APP_ID.test(id)) && new Set(v).size === v.length
const iso = v => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z(?![\s\S])/u.test(v) && realDate(v)
const nativeLink = a => isPlainObject(a) && Object.keys(a).every(k => ['id', 'name', 'icon', 'colors', 'href', 'phoneOnly', 'desc'].includes(k))
  && typeof a.id === 'string' && APP_ID.test(a.id) && text(a.name, 80) && text(a.icon, 160) && text(a.href, 2048)
  && /^(?:https?:\/\/[^\s]+|tel:[+0-9*#;,]*|sms:[+0-9;,]*|intent:(?:\/\/)?#Intent;[^\s]*;end)$/.test(a.href)
  && (!Object.hasOwn(a, 'desc') || text(a.desc, 240))
  && (!Object.hasOwn(a, 'phoneOnly') || typeof a.phoneOnly === 'boolean')
  && (!Object.hasOwn(a, 'colors') || (Array.isArray(a.colors) && a.colors.length >= 1 && a.colors.length <= 2 && a.colors.every(c => /^#[0-9a-f]{3}(?:[0-9a-f]{3})?(?![\s\S])/iu.test(c))))
// The owner's other Wizards for the shell's switcher (wizard-ux issue 1237), kept on the box so every device
// signed into it shows the same list. Name and address only: an entry never confers access to that Wizard.
const WIZARD_ID = /^[A-Za-z0-9._:-]{1,120}(?![\s\S])/u
const wizardAddress = v => {
  if (typeof v !== 'string' || v.length > 2048 || /[\s\u0000-\u001f\u007f]/u.test(v)) return ''
  try { const u = new URL(v); return ['http:', 'https:'].includes(u.protocol) && u.hostname && !u.username && !u.password && u.href === v ? u.origin : '' } catch { return '' }
}
const validSavedWizard = w => isPlainObject(w) && Object.keys(w).length === 3 && ['id', 'name', 'url'].every(k => Object.hasOwn(w, k))
  && typeof w.id === 'string' && WIZARD_ID.test(w.id) && text(w.name, 120) && !!wizardAddress(w.url)
const validSavedWizards = v => Array.isArray(v) && v.length <= 100 && v.every(validSavedWizard)
  && new Set(v.map(w => w.id)).size === v.length && new Set(v.map(w => wizardAddress(w.url))).size === v.length
// Wizards the owner removed (wizard-ux issue 3118), by origin: every device leaves them out of its switcher, whatever
// remembered them (this list, the box's managed entries, a device's own list, the Android app's), and the Android app
// forgets them too. One op from the owner's agent removes a Wizard from all of his devices; adding it again clears it.
const FORGOTTEN_MAX = 200
const forgottenOrigin = v => typeof v === 'string' && wizardAddress(v + '/') === v
const validForgottenWizards = v => Array.isArray(v) && v.length <= FORGOTTEN_MAX && v.every(forgottenOrigin) && new Set(v).size === v.length
// Whether each of the owner's other Wizards answered when a device last checked it (wizard-ux issue 3118): the Android
// app checks them (a browser page can't), and every device's switcher reads the result, so the desktop also folds a
// dead Wizard under "Not reachable". Per origin: ok / fail = when it last answered / failed, down = the first failure
// since it last answered (ms since 1970). At most 200 origins; the oldest goes.
const REACH_MAX = 200
const stampMs = v => Number.isSafeInteger(v) && v > 0
const validReachEntry = v => isPlainObject(v) && Object.keys(v).length > 0 && Object.entries(v).every(([k, t]) => ['ok', 'fail', 'down'].includes(k) && stampMs(t))
const validWizardReach = v => isPlainObject(v) && Object.keys(v).length <= REACH_MAX && Object.entries(v).every(([k, e]) => forgottenOrigin(k) && validReachEntry(e))
const reachLatest = e => Math.max(e.ok || 0, e.fail || 0)
// Results merge in any order: ok and fail keep the newest of each, down is the earliest failure known after the last
// answer (none once it answered after every failure).
export function mergeReach(cur, { ok, at }) {
  const e = { ...cur }
  if (ok) e.ok = Math.max(cur.ok || 0, at); else e.fail = Math.max(cur.fail || 0, at)
  const last = e.ok || 0, after = [cur.down, ok ? 0 : at, e.fail].filter(t => t > last)
  if (after.length) e.down = Math.min(...after); else delete e.down
  return e
}
const launcherValidators = {
  nativeLinks: v => Array.isArray(v) && v.length <= 50 && v.every(nativeLink) && new Set(v.map(a => a.id)).size === v.length,
  recents: ids, desktopQuick: ids, autoOpen: ids, hostedThreadApps: ids,
  displayNames: v => isPlainObject(v) && Object.keys(v).length <= 100 && Object.entries(v).every(([k, name]) => APP_ID.test(k) && text(name, 80)),
}
const validLauncher = v => isPlainObject(v) && Object.entries(v).every(([k, value]) => Object.hasOwn(launcherValidators, k) && launcherValidators[k](value))
const validMigrations = v => isPlainObject(v) && Object.keys(v).length <= 100 && Object.entries(v).every(([k, value]) => MARKER.test(k) && iso(value))
const validators = {
  launcher: validLauncher,
  migrations: validMigrations,
  spaces: v => Array.isArray(v) && v.length <= 50 && v.every(validSpace) && new Set(v.map(s => s.id)).size === v.length,
  archiveAfterDays: v => Number.isInteger(v) && [0, 1, 3, 7, 14, 30].includes(v),
  compact: v => typeof v === 'boolean',
  // Phone navigation after sending, archiving, snoozing and marking unread.
  chatAfterAction: v => v === 'stay' || v === 'list',
  // Chats list layout: 'day' (Ready, Yesterday, Past week) or 'status' (Working, Ready, Archive).
  chatLayout: v => v === 'day' || v === 'status',
  workingOrder: v => ['alphabetical', 'newest', 'oldest'].includes(v),
  // The phone bar's pinned slot (wizard-ux#1929, switch wizard/phone-sections): an installed app id, '' = Messenger.
  // No default: a box that never stored one leaves each phone's own copy alone.
  phoneSlot: v => typeof v === 'string' && /^[A-Za-z0-9._-]{0,80}$/.test(v),
  // The phone Apps panel (wizard-ux issue 1955, switch wizard/apps-panel): the owner's Favorites in order, and the apps
  // taken off Recent (back on it when opened again). App ids; no default, so a box that never stored one leaves each
  // device's own copy alone.
  appFavorites: v => appIdList(v),
  appRecentHidden: v => appIdList(v),
  readyOrder: v => ['newest', 'oldest', 'priority', 'subject'].includes(v),
  subjectOrder: v => Array.isArray(v) && v.length <= 60 && v.every(s => typeof s === 'string' && s.length <= 120 && !/[\u0000-\u001f\u007f]/u.test(s)) && new Set(v).size === v.length,
  // Short answer first (the shell's reply-summary view): on while a device wears it, how long replies start, and the
  // status ask's length (line 80, sentences 140, paragraph 300; thread-status.mjs askMaxFor). The shell reads the saved
  // choice before enabling its short-answer view on reopen.
  replySummary: v => isPlainObject(v) && Object.keys(v).every(k => ['on', 'start', 'length'].includes(k)) && typeof v.on === 'boolean'
    && (!Object.hasOwn(v, 'start') || ['collapsed', 'expanded'].includes(v.start)) && (!Object.hasOwn(v, 'length') || ['line', 'sentences', 'paragraph'].includes(v.length)),
  // Reply shortcuts under the text selection menu (wizard-ux issue 2186, switch wizard/reply-shortcuts): the owner's own
  // chips, in order, the same on every device. No default here: a box that never stored one leaves the shell's defaults.
  replyShortcuts: v => validChips(v),
  // The installed app the selection menu's Save sends the exact words to (wizard-ux issue 2186); '' = none chosen.
  saveTo: v => typeof v === 'string' && /^(?:[a-z0-9][a-z0-9._-]{0,63})?$/u.test(v), // app-bindings APP_ID_RE's grammar
  // The chat-based onboarding after Mac setup (wizard-ux chat-onboarding.js): which chat it lives in, the step it waits
  // on, each step's outcome and the scripted lines already shown, so every device and a reload see the same place.
  // Written by wizard-setup when it opens the "Meet <name>" chat; a box that never had it never sees the flow.
  chatOnboarding: v => validChatOnboarding(v),
  // Pinned Chats threads, in pin order, shared by every device of the owner.
  savedWizards: validSavedWizards,
  forgottenWizards: validForgottenWizards,
  wizardReach: validWizardReach,
  pinnedChats: v => Array.isArray(v) && v.length <= 300 && v.every(s => typeof s === 'string' && /^[A-Za-z0-9._:-]{1,180}$/.test(s)) && new Set(v).size === v.length,
  // The owner's Unpin of a chat the shell pins by itself (said urgent, critical, #priority, today's Daily; wizard-ux issue
  // 2326): the same on every device. A new urgent message in that chat takes it off again (service.mjs sentTagsApply).
  unpinnedChats: v => Array.isArray(v) && v.length <= 300 && v.every(s => typeof s === 'string' && /^[A-Za-z0-9._:-]{1,180}$/.test(s)) && new Set(v).size === v.length,
}
const isPlainObject = v => !!v && typeof v === 'object' && !Array.isArray(v)
const ONBOARDING_STEPS = ['welcome', 'importer', 'phone', 'messenger', 'feedback', 'finish', 'done']
// The steps with an outcome (done/skipped). feedback: the dropped fourth step (wizard-ux#2920, gone in wizard-ux PR 3030), kept so a
// box that showed it still validates.
const ONBOARDING_STEP_IDS = ['importer', 'phone', 'messenger', 'feedback']
const ONBOARDING_LINE = /^[a-z0-9][a-z0-9:._-]{0,47}(?![\s\S])/u
function validChatOnboarding(v) {
  if (!isPlainObject(v) || Object.keys(v).some(k => !['chat', 'startedAt', 'host', 'at', 'paused', 'steps', 'log', 'tips', 'nudgeAt', 'nudged', 'doneAt'].includes(k))) return false
  if (typeof v.chat !== 'string' || !THREAD_ID.test(v.chat) || !iso(v.startedAt)) return false
  if (Object.hasOwn(v, 'at') && !ONBOARDING_STEPS.includes(v.at)) return false
  if (Object.hasOwn(v, 'paused') && typeof v.paused !== 'boolean') return false
  if (Object.hasOwn(v, 'nudged') && typeof v.nudged !== 'boolean') return false
  if (Object.hasOwn(v, 'tips') && !['yes', 'no'].includes(v.tips)) return false
  if (Object.hasOwn(v, 'host') && !['mac', 'linux'].includes(v.host)) return false
  for (const k of ['nudgeAt', 'doneAt']) if (Object.hasOwn(v, k) && !iso(v[k])) return false
  if (Object.hasOwn(v, 'steps') && !(isPlainObject(v.steps) && Object.entries(v.steps).every(([k, s]) => ONBOARDING_STEP_IDS.includes(k) && ['done', 'skipped'].includes(s)))) return false
  if (Object.hasOwn(v, 'log') && !(Array.isArray(v.log) && v.log.length <= 80 && v.log.every(x => typeof x === 'string' && ONBOARDING_LINE.test(x)))) return false
  return true
}
// One reply shortcut: {id, label, text}. The label is the chip's words, the text the line it adds under the quote.
const CHIP_ID = /^[a-z0-9][a-z0-9-]{0,39}(?![\s\S])/u
const chipWords = v => isPlainObject(v) && Object.keys(v).length === 2 && text(v.label, 24) && text(v.text, 500)
const validChip = c => isPlainObject(c) && Object.keys(c).length === 3 && typeof c.id === 'string' && CHIP_ID.test(c.id) && chipWords({ label: c.label, text: c.text })
function validChips(v) { return Array.isArray(v) && v.length <= 30 && v.every(validChip) && new Set(v.map(c => c.id)).size === v.length }
const PANEL_ID = v => typeof v === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(v)
function appIdList(v) { return Array.isArray(v) && v.length <= 100 && v.every(PANEL_ID) && new Set(v).size === v.length }

// Strict: PUT bodies only. Unknown keys or invalid values are a 400.
export function validateUiPreferences(value) {
  if (!isPlainObject(value) || Object.keys(value).some(k => !Object.hasOwn(validators, k) || !validators[k](value[k]))) throw Object.assign(new Error('invalid_preferences'), { status: 400 })
  return value
}

// Lenient: the stored file may have been written by a newer or older service or shell.
// Keep each known key whose value is valid here and default everything else, per key.
export function sanitizeUiPreferences(stored) {
  const out = { ...DEFAULT_UI_PREFERENCES, subjectOrder: [], pinnedChats: [], unpinnedChats: [], spaces: [], savedWizards: [], forgottenWizards: [], wizardReach: {} }
  if (!isPlainObject(stored)) return out
  for (const key of Object.keys(validators)) if (Object.hasOwn(stored, key) && validators[key](stored[key])) out[key] = stored[key]
  return out
}

// Raw stored object, or null when absent, oversized, unreadable, unparseable or not an object.
function readStored(path) {
  try {
    if (!existsSync(path) || statSync(path).size > UI_PREFERENCES_MAX_BYTES) return null
    const value = JSON.parse(readFileSync(path, 'utf8'))
    return isPlainObject(value) ? value : null
  } catch { return null }
}

// Reads never fail on stored content. An unusable file yields defaults and stays untouched
// on disk until the next valid PUT replaces it.
export function readUiPreferences(path) {
  return sanitizeUiPreferences(readStored(path))
}

// Synchronous read/merge/atomic rename prevents concurrent partial updates from losing other fields.
// Stored keys this version does not understand are carried forward, so a rollback does not erase
// what a newer service wrote. Responses only ever contain the sanitized known keys.
export function updateUiPreferences(path, patch) {
  validateUiPreferences(patch)
  const stored = readStored(path) || {}
  // Full writes (an older shell's PUT snapshot) are held to the one-Space rule too.
  if (Object.hasOwn(patch, 'spaces')) patch = { ...patch, spaces: oneSpaceEach(patch.spaces, sanitizeUiPreferences(stored).spaces) }
  if (Object.hasOwn(patch, 'chatOnboarding')) patch = { ...patch, chatOnboarding: mergeChatOnboarding(sanitizeUiPreferences(stored).chatOnboarding, patch.chatOnboarding) }
  return writePreferences(path, stored, { ...stored, ...patch }, patch)
}

// Two devices acting at once on the chat onboarding (wizard-ux chat-onboarding.js) each write the whole state they
// read a moment ago. Inside this same synchronous read/merge/rename, a write for the same chat never drops what the
// box already holds: a step outcome only moves forward (done beats skipped), shown lines are the union in time order,
// nudged/doneAt stay once set, and a writer that still waits on a step another device finished keeps the stored step.
const LINE_TIME = l => { const m = /:([a-z0-9]+)$/u.exec(l); return m ? parseInt(m[1], 36) : 0 }
export function mergeChatOnboarding(stored, next) {
  if (!isPlainObject(stored) || !isPlainObject(next) || stored.chat !== next.chat) return next
  const out = { ...next }
  const steps = { ...(stored.steps || {}) }
  for (const [k, s] of Object.entries(next.steps || {})) if (steps[k] !== 'done') steps[k] = s
  const lines = [...new Set([...(stored.log || []), ...(next.log || [])])]
  out.log = lines.map((l, i) => [l, i]).sort((a, b) => LINE_TIME(a[0]) - LINE_TIME(b[0]) || a[1] - b[1]).map(([l]) => l).slice(-80)
  // A tap on a skipped step's checklist row (wizard-ux issue 2973) takes it again: a `me:<step>.goto` line in this write,
  // newer than the step's last explicit skip, reopens it (never a done step).
  const lastAt = (log, start) => Math.max(0, ...(log || []).filter(l => l.startsWith(start)).map(LINE_TIME))
  for (const k of ONBOARDING_STEP_IDS) {
    if (steps[k] === 'skipped' && !next.steps?.[k] && lastAt(next.log, `me:${k}.goto:`) > lastAt(out.log, `me:${k}.skip`)) delete steps[k]
  }
  if (Object.keys(steps).length) out.steps = steps
  if (stored.nudged === true) out.nudged = true
  if (stored.doneAt && !out.doneAt) out.doneAt = stored.doneAt
  if (ONBOARDING_STEP_IDS.includes(out.at) && steps[out.at] && ONBOARDING_STEP_IDS.includes(stored.at) && !steps[stored.at]) out.at = stored.at
  return out
}

// Item operations on shared lists. PUT replaces a whole list, so a device that had not pulled yet erased
// another device's (or an agent's) change; an operation names only the item it changes and is applied to
// the stored list inside the same synchronous read/merge/atomic rename as PUT. Every operation is idempotent.
//   {op:'add'|'remove', key:'pinnedChats'|'unpinnedChats'|'subjectOrder', item:<string>}  add appends when absent
//   {op:'front', key:'subjectOrder', items:[...]}  these first in this order, every other stored one after
//   {op:'add', key:'spaces', item:{id,name,threads,createdAt,agent?}}  no-op when that id exists
//   {op:'remove', key:'spaces', item:<space id>}
//   {op:'add'|'remove', key:'spaces/<id>/threads', item:<thread id>}  no-op when the Space is gone
// A thread belongs to at most one Space of its agent (James, 29 Oct 2026: "A message should only be in one space").
// Adding it to a Space (or creating a Space with it) moves it there: the same write drops it from that agent's
// other Spaces, so no device, agent tool or old client can leave it in two.
//   {op:'set', key:'spaces/<id>/name', item:<name>}
//   {op:'add', key:'savedWizards', item:{id,name,url}}  no-op when that id or that address's origin is already saved
//   {op:'remove', key:'savedWizards', item:<id>}
//   {op:'set', key:'savedWizards/<id>/name', item:<name>}  no-op when the entry is gone
//   {op:'add', key:'forgottenWizards', item:'https://host[:port]'}  an origin; also drops savedWizards at that origin.
//     The oldest entry goes when the list holds 200 (wizard-ux issue 3118).
//   {op:'remove', key:'forgottenWizards', item:<origin>}  the Wizard was added again
//   {op:'set', key:'wizardReach', item:{origin, ok:<bool>, at:<ms>}}  one check's result; results merge in any order
//   {op:'add'|'remove', key:'appFavorites'|'appRecentHidden', item:<app id>}  the phone Apps panel (wizard-ux issue 2047).
//     add appends when absent; on a full list (100) Favorites stay as they are and Recent removals drop their oldest.
//   {op:'move', key:'appFavorites', item:<app id>, items:[<app id>…], after?:[<app id>…]}  item goes right before the
//     first of items still listed (the apps that followed it on that device), else right after the first of after
//     still listed (those before it, nearest first), else last; no-op when item is not listed (removed elsewhere).
//     Both neighbours make a resent batch land it in the same place.
//   Reply shortcuts (wizard-ux issue 2186). The shell's defaults are not stored until the owner first edits the list, so
//   every edit starts with a seed: {op:'seed', key:'replyShortcuts', items:[chip…]} fills an absent list and is a no-op
//   once one is stored (another device's edits are never replaced). Then:
//   {op:'add', key:'replyShortcuts', item:{id,label,text}}  appends; no-op when that id exists or the list holds 30
//   {op:'remove', key:'replyShortcuts', item:<id>}
//   {op:'set', key:'replyShortcuts/<id>', item:{label,text}}  no-op when the chip is gone
//   {op:'move', key:'replyShortcuts', item:<id>, items:[<id>…], after?:[<id>…]}  as appFavorites' move
//   {op:'reset', key:'replyShortcuts', items:[chip…]}  the owner's Reset to defaults: the whole list, on purpose
const WIZARD_KEY = /^savedWizards\/([A-Za-z0-9._:-]{1,120})\/name$/
const CHIP_KEY = /^replyShortcuts\/([a-z0-9][a-z0-9-]{0,39})$/
const opField = key => SPACE_KEY.test(key) ? 'spaces' : WIZARD_KEY.test(key) ? 'savedWizards' : CHIP_KEY.test(key) ? 'replyShortcuts' : key
const SPACE_KEY = /^spaces\/([a-z0-9-]{1,48})\/(threads|name)$/
// Operands are checked even when they change nothing (removing an absent item), so malformed ops are always a 400.
const SUBJECT = v => typeof v === 'string' && v.length <= 120 && !/[\u0000-\u001f\u007f]/u.test(v)
const listItem = { pinnedChats: v => typeof v === 'string' && THREAD_ID.test(v), unpinnedChats: v => typeof v === 'string' && THREAD_ID.test(v), subjectOrder: SUBJECT }
const badOps = () => { throw Object.assign(new Error('invalid_preferences'), { status: 400 }) }
const ownerOf = s => s.agent || 'hermes'
// The one-Space rule, shared by every writer: `target` keeps (or gains) these threads, the agent's other Spaces lose them.
export function fileInOneSpace(spaces, target, threads) {
  const agent = ownerOf(target), moving = new Set(threads)
  return spaces.map(s => s.id === target.id ? { ...s, threads: [...new Set([...s.threads, ...threads])] }
    : ownerOf(s) === agent && s.threads.some(t => moving.has(t)) ? { ...s, threads: s.threads.filter(t => !moving.has(t)) } : s)
}
// Full snapshots may carry unresolved legacy duplicates. Preserve those memberships (including
// explicit removals), rather than choosing a keeper by array order. One newly joined Space is an
// old add-only client's move; several new targets are ambiguous and reject the whole write.
export function oneSpaceEach(spaces, before = []) {
  const memberships = list => {
    const groups = new Map()
    for (const s of list) for (const t of s.threads) {
      const key = `${ownerOf(s)}\n${t}`
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push({ space: s, thread: t })
    }
    return groups
  }
  const had = memberships(before), moves = []
  for (const [key, group] of memberships(spaces)) {
    if (group.length < 2) continue
    const old = new Set((had.get(key) || []).map(m => m.space.id))
    const fresh = group.filter(m => !old.has(m.space.id))
    if (fresh.length > 1) badOps()
    if (fresh.length === 1) moves.push(fresh[0])
  }
  return moves.reduce((next, { space, thread }) => fileInOneSpace(next, space, [thread]), spaces)
}
export function applyUiPreferenceOps(prefs, ops) {
  if (!Array.isArray(ops) || !ops.length || ops.length > 100) badOps()
  const next = { ...prefs }
  for (const o of ops) {
    if (!isPlainObject(o) || Object.keys(o).some(k => !['op', 'key', 'item', 'items', 'after'].includes(k)) || typeof o.key !== 'string') badOps()
    if (Object.hasOwn(o, 'after') && o.op !== 'move') badOps()
    const { op, key, item } = o
    const sub = SPACE_KEY.exec(key)
    if (key === 'pinnedChats' || key === 'unpinnedChats' || key === 'subjectOrder') {
      const list = next[key].slice(), str = listItem[key](item)
      if (op === 'front' && key === 'subjectOrder' && Array.isArray(o.items) && o.items.length <= 60 && o.items.every(SUBJECT)) {
        const first = [...new Set(o.items)]
        next[key] = first.concat(list.filter(s => !first.includes(s))).slice(0, 60)
      } else if ((op === 'add' || op === 'remove') && str) next[key] = op === 'add' ? (list.includes(item) ? list : list.concat(item)) : list.filter(s => s !== item)
      else badOps()
      // A full Unpin list drops its oldest entry: an old chat's Unpin matters least.
      if (key === 'unpinnedChats' && next[key].length > 300) next[key] = next[key].slice(-300)
    } else if (key === 'appFavorites' || key === 'appRecentHidden') {
      const list = Array.isArray(next[key]) ? next[key] : [], id = PANEL_ID(item)
      if ((op === 'add' || op === 'remove') && id && !Object.hasOwn(o, 'items')) {
        next[key] = op === 'remove' ? list.filter(x => x !== item) : list.includes(item) ? list
          : list.length < 100 ? list.concat(item) : key === 'appRecentHidden' ? list.slice(1).concat(item) : list
      } else if (op === 'move' && key === 'appFavorites' && id && [o.items, o.after ?? []].every(l => Array.isArray(l) && l.length <= 100 && l.every(PANEL_ID))) {
        if (list.includes(item)) {
          const rest = list.filter(x => x !== item), f = o.items.find(x => rest.includes(x)), p = (o.after ?? []).find(x => rest.includes(x))
          const at = f ? rest.indexOf(f) : p ? rest.indexOf(p) + 1 : rest.length
          next[key] = [...rest.slice(0, at), item, ...rest.slice(at)]
        }
      } else badOps()
    } else if (key === 'replyShortcuts') {
      const had = Array.isArray(next.replyShortcuts), list = had ? next.replyShortcuts : [], ids = l => Array.isArray(l) && l.length <= 30 && l.every(x => typeof x === 'string' && CHIP_ID.test(x))
      if ((op === 'seed' || op === 'reset') && validChips(o.items) && !Object.hasOwn(o, 'item')) { if (op === 'reset' || !had) next.replyShortcuts = o.items.map(c => ({ id: c.id, label: c.label, text: c.text })) }
      else if (op === 'add' && validChip(item) && !Object.hasOwn(o, 'items')) next.replyShortcuts = list.some(c => c.id === item.id) || list.length >= 30 ? list : list.concat({ id: item.id, label: item.label, text: item.text })
      else if (op === 'remove' && typeof item === 'string' && CHIP_ID.test(item) && !Object.hasOwn(o, 'items')) next.replyShortcuts = list.filter(c => c.id !== item)
      else if (op === 'move' && typeof item === 'string' && CHIP_ID.test(item) && ids(o.items) && ids(o.after ?? [])) {
        const at0 = list.findIndex(c => c.id === item)
        if (at0 < 0) next.replyShortcuts = list
        else {
          const moving = list[at0], rest = list.filter(c => c.id !== item), idx = id => rest.findIndex(c => c.id === id)
          const f = o.items.find(x => idx(x) >= 0), p = (o.after ?? []).find(x => idx(x) >= 0)
          const at = f ? idx(f) : p ? idx(p) + 1 : rest.length
          next.replyShortcuts = [...rest.slice(0, at), moving, ...rest.slice(at)]
        }
      } else badOps()
    } else if (CHIP_KEY.test(key)) {
      if (op !== 'set' || !chipWords(item)) badOps()
      const id = CHIP_KEY.exec(key)[1]
      next.replyShortcuts = (Array.isArray(next.replyShortcuts) ? next.replyShortcuts : []).map(c => c.id === id ? { id, label: item.label, text: item.text } : c)
    } else if (key === 'spaces') {
      if (op === 'add' && validSpace(item)) { if (!next.spaces.some(s => s.id === item.id)) next.spaces = fileInOneSpace(next.spaces.concat(item), item, item.threads) }
      else if (op === 'remove' && typeof item === 'string' && SPACE_ID.test(item)) next.spaces = next.spaces.filter(s => s.id !== item)
      else badOps()
    } else if (key === 'savedWizards') {
      if (op === 'add' && validSavedWizard(item)) {
        const origin = wizardAddress(item.url)
        if (!next.savedWizards.some(w => w.id === item.id || wizardAddress(w.url) === origin)) next.savedWizards = next.savedWizards.concat({ id: item.id, name: item.name.trim(), url: item.url })
      } else if (op === 'remove' && typeof item === 'string' && WIZARD_ID.test(item)) next.savedWizards = next.savedWizards.filter(w => w.id !== item)
      else badOps()
    } else if (key === 'forgottenWizards') {
      if (!(op === 'add' || op === 'remove') || !forgottenOrigin(item) || Object.hasOwn(o, 'items')) badOps()
      const list = Array.isArray(next.forgottenWizards) ? next.forgottenWizards.filter(x => x !== item) : []
      next.forgottenWizards = op === 'add' ? list.concat(item).slice(-FORGOTTEN_MAX) : list
      if (op === 'add') next.savedWizards = next.savedWizards.filter(w => wizardAddress(w.url) !== item)
    } else if (key === 'wizardReach') {
      if (op !== 'set' || Object.hasOwn(o, 'items') || !isPlainObject(item) || Object.keys(item).length !== 3 || !forgottenOrigin(item.origin)
        || typeof item.ok !== 'boolean' || !stampMs(item.at) || item.at > Date.now() + 60_000) badOps()
      const all = isPlainObject(next.wizardReach) ? { ...next.wizardReach } : {}
      all[item.origin] = mergeReach(all[item.origin] || {}, item)
      next.wizardReach = Object.fromEntries(Object.entries(all).sort((a, b) => reachLatest(b[1]) - reachLatest(a[1])).slice(0, REACH_MAX))
    } else if (WIZARD_KEY.test(key)) {
      if (op !== 'set' || !text(item, 120)) badOps()
      const id = WIZARD_KEY.exec(key)[1]
      next.savedWizards = next.savedWizards.map(w => w.id === id ? { ...w, name: item.trim() } : w)
    } else if (sub) {
      const [, id, field] = sub
      // Checked here too: a Space deleted meanwhile makes the operation a no-op, never a way past validation.
      if (field === 'threads' ? !((op === 'add' || op === 'remove') && typeof item === 'string' && THREAD_ID.test(item)) : !(op === 'set' && text(item, 60))) badOps()
      const target = next.spaces.find(s => s.id === id)
      if (!target) continue
      next.spaces = field === 'threads' && op === 'add' ? fileInOneSpace(next.spaces, target, [item])
        : next.spaces.map(s => s.id !== id ? s : field === 'name' ? { ...s, name: item } : { ...s, threads: s.threads.filter(t => t !== item) })
    } else badOps()
  }
  return next
}

// PATCH {ops:[…]}: no await between read, apply and atomic rename, so it shares PUT's critical section.
// Only the keys the operations touch are written; the result is validated exactly like a PUT of them.
export function patchUiPreferences(path, body) {
  if (!isPlainObject(body) || Object.keys(body).some(k => k !== 'ops')) badOps()
  const stored = readStored(path) || {}
  const current = sanitizeUiPreferences(stored), next = applyUiPreferenceOps(current, body.ops)
  // Forgetting a Wizard also drops its savedWizards entry (wizard-ux issue 3118), so both lists are written.
  const keys = new Set(body.ops.map(o => opField(o.key))); if (keys.has('forgottenWizards')) keys.add('savedWizards')
  const patch = Object.fromEntries([...keys].map(k => [k, next[k]]))
  validateUiPreferences(patch)
  return writePreferences(path, stored, { ...stored, ...patch }, patch)
}

// No await between read/check/write: shares PUT's process-local synchronous critical section.
// A marker and every missing launcher key are committed by the very same atomic rename.
export function seedUiPreferences(path, body) {
  if (!isPlainObject(body) || Object.keys(body).some(k => !['marker', 'launcher'].includes(k))
    || typeof body.marker !== 'string' || !MARKER.test(body.marker) || !validLauncher(body.launcher))
    throw Object.assign(new Error('invalid_preferences'), { status: 400 })
  const stored = readStored(path)
  // Never turn a corrupt owner's file into migration defaults.
  if (!stored && existsSync(path)) throw new Error('preferences_unavailable')
  const raw = stored || {}
  if (isPlainObject(raw.migrations) && Object.hasOwn(raw.migrations, body.marker))
    return { seeded: false, preferences: sanitizeUiPreferences(raw) }
  if ((Object.hasOwn(raw, 'launcher') && !validLauncher(raw.launcher))
    || (Object.hasOwn(raw, 'migrations') && !validMigrations(raw.migrations))) throw new Error('preferences_unavailable')
  const next = { ...raw, launcher: { ...body.launcher, ...raw.launcher },
    migrations: { ...raw.migrations, [body.marker]: new Date().toISOString() } }
  validateUiPreferences({ launcher: next.launcher, migrations: next.migrations })
  return { seeded: true, preferences: writePreferences(path, raw, next) }
}

function writePreferences(path, stored, next, patch = null) {
  let text = JSON.stringify(next) + '\n'
  if (patch && Buffer.byteLength(text) > UI_PREFERENCES_MAX_BYTES) { next = { ...sanitizeUiPreferences(stored), ...patch }; text = JSON.stringify(next) + '\n' }
  if (Buffer.byteLength(text) > UI_PREFERENCES_MAX_BYTES) throw Object.assign(new Error('invalid_preferences'), { status: 400 })
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: 'wx' })
    renameSync(temp, path)
  } finally { if (existsSync(temp)) unlinkSync(temp) }
  return sanitizeUiPreferences(next)
}
