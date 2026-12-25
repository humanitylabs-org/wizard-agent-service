import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createDevices, devicesTool } from '../server/devices.mjs'

const session = { manufacturer: 'Google', model: 'Pixel 10 Pro XL', sdk: 37, appVersion: '0.10.18', versionCode: 82, webviewPackage: 'app.vanadium.webview', webviewVersion: '156.0.8078.47.0' }
let root: string
let clock: number
let path: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'devices-')); path = join(root, 'devices.json'); clock = Date.parse('2026-10-29T01:00:00Z') })
afterEach(() => rmSync(root, { recursive: true, force: true }))
const registry = () => createDevices({ statePath: path, now: () => clock })

it('allowlists metadata, strips controls, preserves first seen/count and reloads atomically', () => {
  const d = registry()
  expect(d.record({ ...session, model: 'Pixel\n10', events: ['secret'], accessibilityServices: ['secret'], id: 'secret' })).toBe(true)
  const expected = { ...session, model: 'Pixel10', first_seen: new Date(clock).toISOString(), last_seen: new Date(clock).toISOString(), report_count: 1 }
  expect(d.list()).toEqual([expected])
  expect(registry().list()).toEqual([expected])
  clock += 60000
  d.record({ ...session, model: 'Pixel10' })
  expect(d.list()[0]).toMatchObject({ first_seen: expected.first_seen, last_seen: new Date(clock).toISOString(), report_count: 2 })
  expect(readFileSync(path, 'utf8')).not.toContain('secret')
  const snapshot = d.list(); snapshot[0].model = 'mutated'
  expect(d.list()[0].model).toBe('Pixel10')
})

it('rejects garbage without creating entries', () => {
  const d = registry()
  const invalid = [null, [], {}, 'bad', { ...session, sdk: '37' }, { ...session, sdk: 0 }, { ...session, sdk: 101 }, { ...session, sdk: 37.5 }, { ...session, versionCode: 0 }, { ...session, versionCode: 2147483648 }]
  for (const field of ['manufacturer', 'model', 'appVersion', 'webviewPackage', 'webviewVersion']) {
    for (const value of [null, 5, {}, '', '\n\u0000', 'x'.repeat(81)]) invalid.push({ ...session, [field]: value } as any)
  }
  for (const value of invalid) expect(d.record(value)).toBe(false)
  expect(d.list()).toEqual([])
  expect(d.record({ ...session, model: 'x'.repeat(80), sdk: 100, versionCode: 2147483647 })).toBe(true)
})

it('caps at 20 devices, evicting oldest last seen, keyed by manufacturer and model', () => {
  const d = registry()
  for (let n = 0; n < 20; n++) { d.record({ ...session, model: `Phone ${n}` }); clock += 1000 }
  d.record({ ...session, model: 'Phone 0', id: 'different-session' }); clock += 1000
  d.record({ ...session, model: 'Phone 20' }); clock += 1000
  expect(d.list()).toHaveLength(20)
  expect(d.list().map(x => x.model)).not.toContain('Phone 1')
  expect(d.list()[0].model).toBe('Phone 20')
  expect(d.list().find(x => x.model === 'Phone 0').report_count).toBe(2)
  d.record({ ...session, manufacturer: 'Other', model: 'Phone 20' })
  expect(d.list().filter(x => x.model === 'Phone 20')).toHaveLength(2)
  expect(registry().list()).toHaveLength(20)
})

it('throttles writes for a minute unless any version changes, flushing final metadata on close', () => {
  const d = registry(); d.record(session)
  const first = readFileSync(path, 'utf8')
  clock += 59999; d.record(session)
  expect(d.list()[0].report_count).toBe(2)
  expect(readFileSync(path, 'utf8')).toBe(first)
  clock++; d.record(session)
  expect(registry().list()[0].report_count).toBe(3)
  for (const change of [{ sdk: 38 }, { appVersion: '0.10.19' }, { versionCode: 83 }, { webviewPackage: 'other.webview' }, { webviewVersion: '157' }]) {
    clock++; d.record({ ...d.list()[0], ...change })
    expect(registry().list()[0]).toMatchObject(change)
  }
  clock++; d.record(d.list()[0]); d.flush()
  expect(registry().list()).toEqual(d.list())
})

it('tolerates corrupt files and sanitizes loaded metadata instead of replaying arbitrary keys', () => {
  writeFileSync(path, 'bad json'); expect(registry().list()).toEqual([])
  const row = { ...session, first_seen: new Date(clock).toISOString(), last_seen: new Date(clock).toISOString(), report_count: 10, events: ['secret'] }
  writeFileSync(path, JSON.stringify({ devices: [row, { ...row, model: 'Invalid', report_count: -1 }] }))
  expect(registry().list()).toEqual([expect.not.objectContaining({ events: expect.anything() })])
  const d = registry(); clock += 60000; d.record(session)
  expect(readFileSync(path, 'utf8')).not.toContain('secret')
})

it('exposes the same no-argument builtin to every agent and formats relative last seen', () => {
  const d = registry(); const tool = devicesTool({ devices: d, now: () => clock })
  expect(tool.call('unrelated')).toBeUndefined()
  expect(tool.call('wizard_devices').content[0].text).toBe('No phones have checked in yet. The WizardOS phone app reports itself while it is open.')
  for (const agent of ['hermes', 'host-profile', 'container', 'restricted']) expect(tool.list(agent).map(x => x.name)).toEqual(['wizard_devices'])
  expect(tool.call('wizard_devices', { session_id: 'nope' }).isError).toBe(true)
  d.record(session); clock += 180000
  expect(tool.call('wizard_devices').content[0].text).toBe('- Google Pixel 10 Pro XL (Android SDK 37): WizardOS 0.10.18 (code 82), WebView app.vanadium.webview 156.0.8078.47.0, last seen 3 min ago')
})

// Wizard-messenger issue 620: a phone restart (the page rebuilt, the page ignoring taps, the app process ending) reaches
// the box with its reason, kept with the phone, whatever the diagnostics receiver does.
it('keeps the latest restart reasons from phone reports, words only, newest first, across reloads', () => {
  const d = registry()
  const hangs = [
    { at: Date.parse('2026-12-04T05:06:24Z'), kind: 'touch', ms: 3317, frames: ['ignored taps reported, page not rebuilt', 'main window', 'missed tap at div.dv-scrim', 'Plain words\u0000 <script>'] },
    { at: Date.parse('2026-12-04T05:05:02Z'), kind: 'renderer', ms: 0, frames: ['renderer ended by Android', 'priority waived'] },
    { at: Date.parse('2026-12-04T05:04:00Z'), kind: 'Not a kind!', ms: 1, frames: [] },
    { at: 9000000000000000, kind: 'touch', ms: 1, frames: [] }, // past the Date range: dropped, the phone still recorded
  ]
  const processExits = [{ timestamp: Date.parse('2026-12-04T05:00:00Z'), pid: 4242, process: 'ai.wizards.os', reason: 3, reasonName: 'low_memory', description: 'lmk', importance: 125, pssKb: 1 }]
  d.record({ ...session, hangs, processExits, events: ['secret'] })
  const [phone] = d.list()
  expect(phone.restarts.map((r: any) => [r.kind, r.at])).toEqual([['touch', '2026-12-04T05:06:24.000Z'], ['renderer', '2026-12-04T05:05:02.000Z'], ['exit', '2026-12-04T05:00:00.000Z']])
  expect(phone.restarts[0]).toEqual({ at: '2026-12-04T05:06:24.000Z', kind: 'touch', ms: 3317, why: ['ignored taps reported, page not rebuilt', 'main window', 'missed tap at div.dv-scrim', 'Plain words <script>'] })
  expect(phone.restarts[2]).toMatchObject({ kind: 'exit', reason: 'low_memory', why: ['lmk', 'ai.wizards.os'] })
  // The same report again adds nothing; a newer one goes on top; at most 8 are kept.
  d.record({ ...session, hangs, processExits })
  expect(d.list()[0].restarts).toHaveLength(3)
  for (let n = 1; n <= 8; n++) d.record({ ...session, hangs: [{ at: Date.parse('2026-12-04T06:00:00Z') + n * 1000, kind: 'silent', ms: 12000, frames: ['main window'] }] })
  const kept = d.list()[0].restarts
  expect(kept).toHaveLength(8)
  expect(kept[0]).toMatchObject({ kind: 'silent', at: '2026-12-04T06:00:08.000Z' })
  // Written at once (a phone may restart again before the next report), and read back after a box restart.
  expect(registry().list()[0].restarts).toEqual(kept)
  expect(readFileSync(path, 'utf8')).not.toContain('secret')
  // A report without any keeps them; stored garbage is dropped on load.
  d.record(session); expect(d.list()[0].restarts).toEqual(kept)
  const stored = JSON.parse(readFileSync(path, 'utf8'))
  stored.devices[0].restarts.push({ at: 'never', kind: 'touch', ms: 1, why: [] }, { at: '2026-12-04T07:00:00Z', kind: '<evil>', ms: 1, why: [] })
  writeFileSync(path, JSON.stringify(stored))
  expect(registry().list()[0].restarts).toEqual(kept)
})

it('wizard_devices tells an agent the latest restarts and why', () => {
  const d = registry()
  d.record({ ...session, hangs: [{ at: clock - 120000, kind: 'touch', ms: 3317, frames: ['ignored taps reported, page not rebuilt', 'app window', 'missed tap at div.dv-scrim'] }],
    processExits: [{ timestamp: clock - 60000, reasonName: 'crash', description: 'java.lang.IllegalStateException' }] })
  const text = devicesTool({ devices: d, now: () => clock }).call('wizard_devices', {}).content[0].text
  expect(text).toContain('Google Pixel 10 Pro XL')
  expect(text).toContain('  - app process ended 1 min ago (2026-10-29T00:59:00.000Z), crash: java.lang.IllegalStateException')
  expect(text).toContain('  - page ignored taps 2 min ago (2026-10-29T00:58:00.000Z), 3317 ms: ignored taps reported, page not rebuilt; app window; missed tap at div.dv-scrim')
})
