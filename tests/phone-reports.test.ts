import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createDevices, devicesTool } from '../server/devices.mjs'
import { createPhoneReports } from '../server/phone-reports.mjs'

let root: string, lines: string[]
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'phone-reports-')); lines = [] })
afterEach(() => rmSync(root, { recursive: true, force: true }))

const at = Date.parse('2026-12-25T18:00:00Z')
const phone = { id: 'b8a0c2de-0000-4000-8000-000000000000', manufacturer: 'samsung', model: 'SM-S938B', sdk: 37, appVersion: '0.10.143', versionCode: 207, oneui: '90000',
  webviewPackage: 'com.google.android.webview', webviewVersion: '146.0.7700.1', accessibilityServices: ['com.x8bit.bitwarden/com.x8bit.bitwarden.Accessibility'], batteryExempt: true }
const event = (method: string, data: any = {}, extra = {}) => ({ seq: 1, uptimeMs: 42, thread: 'main', method, data, ...extra })
const send = async (session: any = {}, events: any[] = [], dir = root) => {
  const reports = createPhoneReports({ dir, log: line => lines.push(line) })
  const result = await reports.store(Buffer.from(JSON.stringify({ schema: 1, session: { ...phone, ...session }, events })))
  return { ...result, saved: result.status === 201 ? JSON.parse(readFileSync(join(dir, result.body.record!), 'utf8')) : null }
}

// What the shipped app (0.10.143) sends: HangLog.KINDS, ReachReport.build and MainActivity's events.
const kinds = ['main', 'webview', 'touch', 'renderer', 'silent', 'load']
const reach = { at, why: 'NOT_ANSWERING', error: 'net::ERR_CONNECTION_TIMED_OUT', health: 502, network: true, vpn: true, restarts: 1, safe: true }
const events = [event('arm', { reason: 'window-focus-lost' }), event('Activity.onResume', { window: 'main' }),
  event('Activity.onWindowFocusChanged', { hasFocus: true, window: 'app-session:wizard-messenger' }, { callers: ['android.view.ViewRootImpl.performTraversals'] }),
  event('Reach.noPaint', { window: 'main', health: 200, hung: false, failed: true, answered: false, marks: 1, recoveries: 0, decision: 'RELOAD', deviceNet: 'online' }),
  event('Reach.quiet-retry', { window: 'main', try: 1, after: 900, error: 'net::ERR_NETWORK_CHANGED' }),
  event('Reach.fresh', { window: 'main', why: 'box answers' }), event('Reach.restart', { window: 'main', safe: true, taps: 2 })]

it('keeps every hang kind, can\'t-reach reason and event the current app sends, whole', async () => {
  const hangs = kinds.map((kind, n) => ({ at: at + n, kind, ms: 4200, frames: ['main window', '- waiting to lock <0x0a1b> (a ai.wizards.os.Store) held by thread 27'] }))
  const processExits = [{ timestamp: at, pid: 4242, process: 'ai.wizards.os', reason: 6, reasonName: 'anr', status: 0, importance: 100, pssKb: 1, rssKb: 2,
    description: 'user request after error: Input dispatching timed out (server is not responding. Waited 5000ms)', frames: ['android.os.MessageQueue.nativePollOnce(Native Method)'] }]
  const r = await send({ hangs, processExits, reach }, events)
  expect(r.status).toBe(201)
  expect(r.saved).toEqual({ schema: 1, session: { ...phone, hangs, processExits, reach }, events })
  for (const why of ['NO_NETWORK', 'TAILSCALE_OFF', 'CONNECTING']) expect((await send({ reach: { ...reach, why, error: '' } })).saved.session.reach.why).toBe(why)
  expect(lines).toEqual([])
})

it('keeps a kind, number or window from a newer app, and names in the record and the log what it leaves out', async () => {
  const r = await send({ hangs: [{ at, kind: 'gpu-lost', ms: 1, frames: ['', 'app window', 'https://box.example/chat?q=secret'] }], lastMessage: 'SECRET words' },
    [event('Glass.tap', { window: 'panel', depth: 3, label: 'SECRET words', 'bad key': 1 }), event('Activity.onPause', { window: 'https://box.example/SECRET' })])
  expect(r.status).toBe(201)
  expect(r.saved.session.hangs).toEqual([{ at, kind: 'gpu-lost', ms: 1, frames: ['', 'app window'] }])
  expect(r.saved.events.map((e: any) => e.data)).toEqual([{ window: 'panel', depth: 3 }, {}])
  expect(r.saved.dropped).toEqual(['session.hangs.frames', 'session.lastMessage', 'events.data.label', 'events.data.?', 'events.data.window'])
  expect(JSON.stringify(r.saved) + lines.join()).not.toMatch(/SECRET|https:/)
  expect(lines).toEqual([expect.stringContaining('kept without: session.hangs.frames, session.lastMessage')])
})

it('is private and keeps the newest 50', async () => {
  const names: string[] = []
  let clock = at
  const reports = createPhoneReports({ dir: join(root, 'phone-reports'), now: () => clock++ })
  for (let n = 0; n < 53; n++) names.push((await reports.store(Buffer.from(JSON.stringify({ schema: 1, session: phone, events: [] })))).body.record!)
  expect(readdirSync(join(root, 'phone-reports')).sort()).toEqual(names.slice(3))
  expect(statSync(join(root, 'phone-reports')).mode & 0o777).toBe(0o700)
  expect(statSync(join(root, 'phone-reports', names[52])).mode & 0o777).toBe(0o600)
})

it('wizard_devices names a page that never loaded, a can\'t-reach report and a kind it does not know yet', () => {
  const devices = createDevices({ now: () => at + 120000 })
  devices.record({ ...phone, reach, hangs: [{ at: at - 1000, kind: 'load', ms: 9000, frames: ['app window'] }, { at: at - 2000, kind: 'gpu-lost', ms: 0, frames: [] }] })
  const text = devicesTool({ devices, now: () => at + 120000 }).call('wizard_devices')!.content[0].text
  expect(text).toContain('phone could not reach the Wizard 2 min ago (2026-12-25T18:00:00.000Z): NOT_ANSWERING; net::ERR_CONNECTION_TIMED_OUT; box health 502; network true, vpn true; restart taps 1, safe mode true')
  expect(text).toContain('page never loaded 2 min ago')
  expect(text).toContain('reported "gpu-lost"')
})
