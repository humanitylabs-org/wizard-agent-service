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
  it('accepts host mac and linux (wizard-setup writes mac, the Linux start writes linux) and refuses others', () => {
    for (const host of ['mac', 'linux']) expect(validateUiPreferences({ chatOnboarding: { ...STATE, host } })).toEqual({ chatOnboarding: { ...STATE, host } })
    for (const host of ['', 'Mac', 'windows', 1, null]) expect(() => validateUiPreferences({ chatOnboarding: { ...STATE, host } })).toThrow('invalid_preferences')
  })
  it("keeps wizard-setup's exact first write (seconds-only startedAt, empty log) over HTTP, so setup never falls back to a first run", async () => {
    // wizard-setup server.py start_chat_onboarding: PUT with Host + Origin = the public UX origin, time.strftime('%Y-%m-%dT%H:%M:%SZ').
    const d = home()
    const s = createWizardServer({ wizardOsHome: d, hermesKey: 'test', agentBridge: false, followThrough: false, requireAccess: false,
      runQueueStatePath: join(d, 'q.db'), runQueuePollIntervalMs: 0, channelStore: false })
    servers.push(s)
    const a: any = await listen(s), base = `http://127.0.0.1:${a.port}`
    for (const host of ['mac', 'linux']) {
      const write = { chat: `wizard_${Date.now()}_0123456789ab`, startedAt: '2026-12-11T01:02:03Z', host, at: 'welcome', log: [] }
      const r = await fetch(`${base}/wizard/v1/ui-preferences`, { method: 'PUT', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ chatOnboarding: write }) })
      expect(r.status).toBe(200)
      // setup counts it kept only when the answer echoes the same chat
      expect((await r.json()).chatOnboarding).toEqual(write)
    }
  })
  it('two devices writing at once never lose a finished step (done beats skipped, lines are the union)', async () => {
    const d = home()
    const s = createWizardServer({ wizardOsHome: d, hermesKey: 'test', agentBridge: false, followThrough: false, requireAccess: false,
      runQueueStatePath: join(d, 'q.db'), runQueuePollIntervalMs: 0 })
    servers.push(s)
    const a: any = await listen(s), base = `http://127.0.0.1:${a.port}`
    const put = (v: any) => fetch(`${base}/wizard/v1/ui-preferences`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chatOnboarding: v }) })
    const t = (ms: number) => ms.toString(36)
    const base0 = { chat: STATE.chat, startedAt: STATE.startedAt, host: 'mac', at: 'phone', paused: true, steps: { importer: 'skipped' }, log: [`bot:welcome:${t(1e12)}`, `bot:phone:${t(1e12 + 1)}`] }
    expect((await put(base0)).status).toBe(200)
    // device A: the phone paired, on to Messages
    const deviceA = { ...base0, paused: false, at: 'messenger', steps: { importer: 'skipped', phone: 'done' }, log: [...base0.log, `bot:phone-ok:${t(1e12 + 5)}`] }
    // device B, from the same read: "finish setup" resumes at the phone step (its whole state has no phone outcome)
    const deviceB = { ...base0, paused: false, at: 'phone', steps: { importer: 'done' }, log: [...base0.log, `me:phone.typed:${t(1e12 + 6)}`] }
    expect((await put(deviceA)).status).toBe(200)
    const merged = (await (await put(deviceB)).json()).chatOnboarding
    expect(merged.steps).toEqual({ importer: 'done', phone: 'done' })
    expect(merged.at).toBe('messenger')
    expect(merged.log).toEqual([...base0.log, `bot:phone-ok:${t(1e12 + 5)}`, `me:phone.typed:${t(1e12 + 6)}`])
    // a different chat (a new setup) replaces it whole
    const other = { chat: 'wizard_1765400000001_bbbbbbbbbbbb', startedAt: '2026-12-11T01:02:03Z', host: 'linux', at: 'welcome', log: [] }
    expect((await (await put(other)).json()).chatOnboarding).toEqual(other)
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

describe('chat onboarding run note', () => {
  it('tells a run in the onboarding chat where setup stands, only there and only while unfinished', async () => {
    const { chatOnboardingNote } = await import('../server/chat-onboarding-note.mjs')
    const st = { ...STATE, log: ['bot:welcome:a', 'me:welcome.start:b', 'bot:importer:b', 'me:importer.later:c', 'bot:later-importer:c', 'bot:phone:c'], at: 'phone', steps: {} }
    const note = chatOnboardingNote(st, STATE.chat)
    expect(note).toMatch(/^Onboarding: this chat is the owner's setup chat/)
    expect(note).toContain('1. Importer (bring chats from ChatGPT/Claude): left for later')
    expect(note).toContain('2. Phone (put the Wizard on your phone with the companion app): current')
    expect(note).toContain('"Continue setup"')
    expect(chatOnboardingNote({ ...st, paused: true }, STATE.chat)).toContain('Setup is paused')
    expect(chatOnboardingNote(st, 'wizard_other')).toBe('')
    expect(chatOnboardingNote({ ...st, at: 'done' }, STATE.chat)).toBe('')
    expect(chatOnboardingNote(undefined, STATE.chat)).toBe('')
    expect(note).not.toContain('Feedback')
  })
  it('names the Feedback step (wizard-ux#2920) once the flow has shown it', async () => {
    const { chatOnboardingNote } = await import('../server/chat-onboarding-note.mjs')
    const st = { ...STATE, log: ['bot:welcome:a', 'me:welcome.start:b', 'bot:importer:b', 'bot:phone:c', 'bot:messenger:d', 'me:messenger.next:e', 'bot:feedback:e'], at: 'feedback', steps: { messenger: 'done' } }
    const note = chatOnboardingNote(st, STATE.chat)
    expect(note).toContain('Setup is on step 4.')
    expect(note).toContain('4. Feedback (tell the team what is broken or what you want): current')
    expect(chatOnboardingNote({ ...st, at: 'finish', steps: { feedback: 'done' } }, STATE.chat)).toContain('4. Feedback (tell the team what is broken or what you want): done')
  })
})

describe('chat onboarding Feedback step (wizard-ux#2920)', () => {
  it('accepts at feedback and a feedback outcome, still refuses unknown steps', () => {
    const st = { ...STATE, at: 'feedback', steps: { importer: 'done', feedback: 'done' }, log: ['bot:feedback:a', 'me:feedback.next:b'] }
    expect(validateUiPreferences({ chatOnboarding: st })).toEqual({ chatOnboarding: st })
    expect(validateUiPreferences({ chatOnboarding: { ...STATE, steps: { feedback: 'skipped' } } })).toBeTruthy()
    expect(() => validateUiPreferences({ chatOnboarding: { ...STATE, steps: { feedback: 'maybe' } } })).toThrow('invalid_preferences')
    expect(() => validateUiPreferences({ chatOnboarding: { ...STATE, at: 'feedbackx' } })).toThrow('invalid_preferences')
  })
  it('merges two devices: a device still waiting on Feedback that the other finished keeps the stored step', async () => {
    const { mergeChatOnboarding } = await import('../server/ui-preferences.mjs')
    const stored = { ...STATE, at: 'finish', steps: { feedback: 'done' }, log: ['bot:feedback:a', 'bot:finish:c'] }
    const stale = { ...STATE, at: 'feedback', steps: {}, log: ['bot:feedback:a'] }
    const out = mergeChatOnboarding(stored, stale)
    expect(out.steps.feedback).toBe('done')
    const back = mergeChatOnboarding({ ...STATE, at: 'feedback', steps: {}, log: [] }, { ...STATE, at: 'feedback', steps: { feedback: 'done' }, log: [] })
    expect(back.steps.feedback).toBe('done')
    const moved = mergeChatOnboarding({ ...STATE, at: 'messenger', steps: {}, log: [] }, { ...STATE, at: 'feedback', steps: { feedback: 'done' }, log: [] })
    expect(moved.at).toBe('messenger')
  })
  it('a tap on a skipped step\'s checklist row (wizard-ux#2973) reopens it; a stale write never does', async () => {
    const { mergeChatOnboarding } = await import('../server/ui-preferences.mjs')
    const t = (ms: number) => ms.toString(36)
    const stored = { ...STATE, at: 'phone', steps: { importer: 'skipped' }, log: [`bot:importer:${t(1e12)}`, `me:importer.skip:${t(1e12 + 1)}`, `bot:phone:${t(1e12 + 1)}`] }
    const goto = { ...stored, at: 'importer', steps: {}, log: [...stored.log, `me:importer.goto:${t(1e12 + 5)}`, `bot:importer:${t(1e12 + 5)}`] }
    const out = mergeChatOnboarding(stored, goto)
    expect(out.steps || {}).toEqual({})
    expect(out.at).toBe('importer')
    expect(out.log.slice(-2)).toEqual([`me:importer.goto:${t(1e12 + 5)}`, `bot:importer:${t(1e12 + 5)}`])
    // a device that never saw the skip (no goto line) keeps it skipped, and stays on the step the box holds
    const stale = { ...stored, at: 'importer', steps: {}, log: [`bot:importer:${t(1e12)}`] }
    expect(mergeChatOnboarding(stored, stale).steps).toEqual({ importer: 'skipped' })
    expect(mergeChatOnboarding(stored, stale).at).toBe('phone')
    // a skip after the goto wins again; a done step is never reopened
    const reskip = { ...goto, at: 'phone', steps: { importer: 'skipped' }, log: [...goto.log, `me:importer.skip:${t(1e12 + 9)}`] }
    expect(mergeChatOnboarding(goto, reskip).steps).toEqual({ importer: 'skipped' })
    expect(mergeChatOnboarding({ ...stored, steps: { importer: 'done' } }, goto).steps).toEqual({ importer: 'done' })
  })
})
