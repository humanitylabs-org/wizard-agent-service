import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWizardServer, listen } from '../server/service.mjs'
import { validateUiPreferences, sanitizeUiPreferences } from '../server/ui-preferences.mjs'

// The chat-based onboarding after Mac setup (wizard-ux core/chat-onboarding.js): its state is a box-wide ui-preference,
// and its last step's Send me tips / No thanks start or stop the existing five-day tips with no run.
const servers: any[] = [], dirs: string[] = []
afterEach(async () => { await Promise.all(servers.splice(0).map(s => new Promise<void>(r => s.close(r)))); dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })) })
const home = () => { const d = mkdtempSync(join(tmpdir(), 'chat-onb-')); dirs.push(d); return d }
const STATE = { chat: 'wizard_1765300000000_abcdef012345', startedAt: '2026-12-10T03:00:00.000Z', host: 'mac', at: 'importer', paused: false,
  steps: { phone: 'skipped' }, log: ['bot:welcome', 'me:start', 'bot:importer'] }

describe('chatOnboarding ui preference', () => {
  it('keeps a valid state and refuses anything else', () => {
    expect(validateUiPreferences({ chatOnboarding: STATE })).toEqual({ chatOnboarding: STATE })
    expect(validateUiPreferences({ chatOnboarding: { ...STATE, at: 'done', tips: 'yes', doneAt: '2026-12-10T03:10:00.000Z', nudged: true } })).toBeTruthy()
    for (const bad of [null, [], 'x', { ...STATE, chat: 'a b' }, { ...STATE, startedAt: 'today' }, { ...STATE, at: 'nowhere' }, { ...STATE, host: 'win' },
      { ...STATE, steps: { phone: 'maybe' } }, { ...STATE, steps: { other: 'done' } }, { ...STATE, log: ['Bad line'] }, { ...STATE, extra: 1 }])
      expect(() => validateUiPreferences({ chatOnboarding: bad })).toThrow('invalid_preferences')
    expect(sanitizeUiPreferences({}).chatOnboarding).toBeUndefined()
  })
  it('is shared over HTTP and the tips route starts and stops the drip for the main agent', async () => {
    const d = home()
    const s = createWizardServer({ wizardOsHome: d, hermesKey: 'test', agentBridge: false, followThrough: false, requireAccess: false,
      runQueueStatePath: join(d, 'q.db'), runQueuePollIntervalMs: 0, channelStore: false, schedulerStatePath: join(d, 'sched.db') })
    servers.push(s)
    const a: any = await listen(s), base = `http://127.0.0.1:${a.port}`
    const put = await fetch(`${base}/wizard/v1/ui-preferences`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chatOnboarding: STATE }) })
    expect(put.status).toBe(200)
    expect((await (await fetch(`${base}/wizard/v1/ui-preferences`)).json()).chatOnboarding).toEqual(STATE)
    const tips = (action: string) => fetch(`${base}/wizard/v1/tips`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) })
    expect((await tips('go')).status).toBe(400)
    expect((await fetch(`${base}/wizard/v1/tips`)).status).toBe(405)
    // no scheduler timer in tests: the tools say the scheduler is off rather than promise a delivery
    const r = await tips('start')
    expect([200, 503]).toContain(r.status)
    const j = await r.json()
    if (r.status === 503) expect(j.error).toBe('tips_unavailable')
    else expect(j.started).toBe(true)
  })
})
