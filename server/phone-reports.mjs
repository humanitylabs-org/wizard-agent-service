// The box keeps the phone app's diagnostics reports itself (wizard-ux issue 3263). They used to go only to a separate
// receiver (WIZARD_DIAGNOSTICS_ORIGIN), whose fixed field list refused a whole report for one field a newer app added;
// a box without that receiver answered 404. A report is now never refused for something new in it: numbers and yes/no
// values are kept, text is kept only in the fields below and only in their short code form, and whatever is left out is
// named in the record (`dropped`) and the log. wizard-ux scroll_diagnostics.py keeps the same rule for its own shell.
import { randomBytes } from 'node:crypto'
import { mkdir, open, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

const KEEP = 50, MAX_DEPTH = 8, MAX_NOTES = 40
// A short code with no spaces; short words as the phone writes them (stack lines, model names); a rectangle.
const CODE = /^[A-Za-z0-9._:$#<>()/+-]{0,120}$/, WORDS = /^[A-Za-z0-9 ._$<>:(),#-]{0,200}$/
const RECT = /^(?:|null|Rect\(-?\d+, -?\d+ - -?\d+, -?\d+\))$/
const TEXT = {}
for (const name of ['id', 'appVersion', 'oneui', 'webviewPackage', 'webviewVersion', 'accessibilityServices', 'kind', 'reasonName',
  'method', 'callers', 'window', 'decision', 'deviceNet', 'direction', 'action', 'source', 'toolType', 'code', 'mode', 'phase', 'db',
  'scroller', 'floaters', 'el', 'pos', 'z', 'pe', 'up']) TEXT[name] = CODE
for (const name of ['manufacturer', 'model', 'thread', 'frames', 'error', 'why', 'reason', 'result', 'proxy']) TEXT[name] = WORDS
for (const name of ['granted', 'ours']) TEXT[name] = RECT
// Android's own exit record, in the system's words.
for (const name of ['process', 'description']) TEXT[name] = /^[^\p{Cc}]{0,200}$/u
const KEY = /^[A-Za-z][A-Za-z0-9_.]{0,79}$/

const LEFT_OUT = Symbol('left out')
function clean(value, name, path, depth, note) {
  if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return value
  if (typeof value === 'string' && Object.hasOwn(TEXT, name) && TEXT[name].test(value) && !value.includes('://')) return value
  if (value && typeof value === 'object' && depth < MAX_DEPTH) {
    if (Array.isArray(value)) return value.map(item => clean(item, name, path, depth + 1, note)).filter(item => item !== LEFT_OUT)
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      const at = path ? `${path}.${KEY.test(key) ? key : '?'}` : key
      if (!KEY.test(key)) { note(at); continue }
      const kept = clean(item, key, at, depth + 1, note)
      if (kept !== LEFT_OUT) out[key] = kept
    }
    return out
  }
  note(path)
  return LEFT_OUT
}

/** The report as the box keeps it, or null when it isn't a phone report at all. */
export function cleanReport(payload) {
  const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  if (!isObject(payload) || payload.schema !== 1 || !isObject(payload.session) || !Array.isArray(payload.events)) return null
  const dropped = new Set()
  const note = path => { if (dropped.size < MAX_NOTES) dropped.add(path) }
  const report = { schema: 1 }
  for (const part of ['session', 'events']) report[part] = clean(payload[part], part, part, 0, note)
  if (Object.keys(payload).some(key => !['schema', 'session', 'events'].includes(key))) note('?')
  if (dropped.size) report.dropped = [...dropped]
  return report
}

export function createPhoneReports({ dir = '', now = Date.now, log = line => console.warn(line) } = {}) {
  return {
    /** Keeps one report; answers what the phone gets. 201 is the only answer after which the phone stops re-sending. */
    async store(body) {
      if (!dir) return { status: 404, body: { error: 'not_found' } }
      let payload
      try { payload = JSON.parse(body.toString('utf8')) } catch { /* not JSON: refused below */ }
      const report = cleanReport(payload)
      if (!report) { log(`[phone-reports] refused a ${body.length}-byte body: not a phone report`); return { status: 400, body: { error: 'schema' } } }
      const name = `${String(now()).padStart(13, '0')}-${randomBytes(4).toString('hex')}.json`
      const temp = join(dir, `${name}.tmp`)
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        const file = await open(temp, 'wx', 0o600)
        try { await file.writeFile(JSON.stringify(report) + '\n'); await file.sync() } finally { await file.close() }
        await rename(temp, join(dir, name))
        const saved = (await readdir(dir)).filter(entry => entry.endsWith('.json')).sort()
        for (const old of saved.slice(0, -KEEP)) await rm(join(dir, old), { force: true })
      } catch (error) {
        await rm(temp, { force: true }).catch(() => {})
        log(`[phone-reports] not saved: ${error?.code || 'error'}`)
        return { status: 503, body: { error: 'not_saved' } }
      }
      if (report.dropped) log(`[phone-reports] ${name} kept without: ${report.dropped.join(', ')}`)
      return { status: 201, body: { ok: true, record: name } }
    },
  }
}
