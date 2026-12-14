// Issue 949 (DECISIONS no. 118): the result reader, alert triage, automatic tags and the typed guess send personal data to
// the fast router (Tinfoil today) only once the owner himself turned their cloud switch on. Off: no request at all.
import { afterEach, describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ALERT_TRIAGE_CLOUD, AUTO_TAGS_CLOUD, CLOUD_SWITCHES, RESULT_READER_CLOUD, TYPED_GUESS_CLOUD, createCloudSwitches, gatedRouter, ownerCloudFlip } from '../server/cloud-switches.mjs'
import { AlertRulesFile, createAlertGate } from '../server/agent-alerts.mjs'
import { createResultReader, readerFacts } from '../server/result-reader.mjs'
import { AgentInboxStore } from '../server/agent-inbox.mjs'
import { createWizardServer } from '../server/service.mjs'

const dirs: string[] = []
const servers: any[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise(r => s.close(r))))
  dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true }))
})
const look = (tweaks: Record<string, unknown>) => JSON.stringify({ version: 1, skin: null, tweaks })
// An attesting client (wizard-os issue 1623): a private agent's tinfoil-proxy sidecar.
const tinfoil = { url: 'http://agent-fixture-tinfoil:3301/v1/chat/completions', model: 'deepseek-v4-1-flash', key: '' }
const counting = () => {
  const calls: any[] = []
  const fetchImpl = async (url: string, init: any) => {
    calls.push({ url, body: JSON.parse(init.body) })
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"urgent": true, "reason": "x", "kind": "result", "ask": "Done"}' } }] }), { status: 200 })
  }
  return { calls, fetchImpl }
}

describe('cloud switches', () => {
  it('declare what they send and where, one per background feature', () => {
    expect(Object.keys(CLOUD_SWITCHES).sort()).toEqual([ALERT_TRIAGE_CLOUD, AUTO_TAGS_CLOUD, RESULT_READER_CLOUD, TYPED_GUESS_CLOUD].sort())
    for (const entry of Object.values(CLOUD_SWITCHES)) {
      expect(entry.sends.length).toBeGreaterThan(10)
      expect(entry.to).toMatch(/Tinfoil/u)
    }
  })

  it('count only the owner\'s own flip: on with a flip stamp; a default, adopted state or old id reads as off', () => {
    expect(ownerCloudFlip(look({ [RESULT_READER_CLOUD]: { on: true, at: 12 } }), RESULT_READER_CLOUD)).toEqual({ at: 12 })
    expect(ownerCloudFlip(look({ [RESULT_READER_CLOUD]: { on: true, at: 0 } }), RESULT_READER_CLOUD)).toBeNull()
    expect(ownerCloudFlip(look({ [RESULT_READER_CLOUD]: { on: true } }), RESULT_READER_CLOUD)).toBeNull()
    expect(ownerCloudFlip(look({ [RESULT_READER_CLOUD]: { on: false, at: 12 } }), RESULT_READER_CLOUD)).toBeNull()
    expect(ownerCloudFlip(look({ 'wizard/result-reader': { on: true, at: 12 } }), RESULT_READER_CLOUD)).toBeNull()
    expect(ownerCloudFlip(look({ 'wizard/other': { on: true, at: 12 } }), 'wizard/other')).toBeNull()
    expect(ownerCloudFlip(JSON.stringify({ version: 2, tweaks: { [RESULT_READER_CLOUD]: { on: true, at: 3 } } }), RESULT_READER_CLOUD)).toBeNull()
    expect(ownerCloudFlip('not json', RESULT_READER_CLOUD)).toBeNull()
    expect(ownerCloudFlip(null, RESULT_READER_CLOUD)).toBeNull()
  })

  it('read the Look file at most every ttl; a missing or throwing reader is off; the gated router answers only while on', () => {
    let text: string | null = null, reads = 0, t = 0
    const on = createCloudSwitches({ readLook: () => { reads++; return text }, now: () => t, ttlMs: 1000 })
    expect(on(ALERT_TRIAGE_CLOUD)).toBe(false)
    text = look({ [ALERT_TRIAGE_CLOUD]: { on: true, at: 4 } })
    expect(on(ALERT_TRIAGE_CLOUD)).toBe(false)
    t = 1000
    expect([on(ALERT_TRIAGE_CLOUD), on(RESULT_READER_CLOUD), reads]).toEqual([true, false, 2])
    const router = gatedRouter(on, ALERT_TRIAGE_CLOUD, () => tinfoil)
    expect(router()).toBe(tinfoil)
    expect(gatedRouter(on, RESULT_READER_CLOUD, () => tinfoil)()).toBeNull()
    expect(createCloudSwitches({ readLook: () => { throw new Error('gone') } })(ALERT_TRIAGE_CLOUD)).toBe(false)
  })

  it('alert triage with the switch off: a borderline event waits for the sweep and no request leaves the box', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cloud-switches-')); dirs.push(dir)
    const inbox = new AgentInboxStore(join(dir, 'inbox.json'))
    const { calls, fetchImpl } = counting()
    let flipped = false
    const gate = createAlertGate({ inbox, rules: new AlertRulesFile(''), log: () => undefined, router: () => tinfoil, cloudOn: () => flipped, fetchImpl: fetchImpl as any })
    const mail = (item: string) => ({ type: 'mail', source: { app: 'wizard-mail', item }, sender: 'a@example.test', title: 'Invoice overdue', ask: 'Pay by tomorrow', severity: 'high' })
    const off = await gate.consider(mail('m1'))
    expect([off.decision.rule, off.record.kind, calls.length]).toEqual(['cloud_switch_off', 'fyi', 0])
    // No cloudOn given at all: off too.
    const bare = createAlertGate({ inbox, rules: new AlertRulesFile(''), log: () => undefined, router: () => tinfoil, fetchImpl: fetchImpl as any })
    expect((await bare.consider(mail('m2'))).decision.rule).toBe('cloud_switch_off')
    expect(calls.length).toBe(0)
    flipped = true
    const on = await gate.consider(mail('m3'))
    expect([on.decision.rule, calls.length]).toEqual(['model', 1])
  })

  it('result reader with the switch off: unusable, never reads, nothing sent', async () => {
    const { calls, fetchImpl } = counting()
    let flipped = false
    const reader = createResultReader({ router: gatedRouter(() => flipped, RESULT_READER_CLOUD, () => tinfoil), fetchImpl: fetchImpl as any, log: () => undefined })
    const facts = readerFacts({ run: { status: 'completed', output: 'Your mail from Dr Smith says the appointment moved.' } })
    expect([reader.usable(), reader.read('k1', facts)]).toEqual([null, null])
    expect(calls.length).toBe(0)
    flipped = true
    expect(reader.usable()).toEqual(tinfoil)
    await reader.read('k2', facts)
    expect(calls.length).toBe(1)
  })

  it('through the Service: a Mail-style event reaches the fast router only after the owner flips the switch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cloud-switches-http-')); dirs.push(root)
    const asked: any[] = []
    // The Tinfoil app's box-only /api/infer (wizard-os issue 1623): the only private route the Service builds.
    const fake = createServer((req, res) => { let b = ''; req.on('data', c => { b += c }); req.on('end', () => { asked.push(b); res.setHeader('Content-Type', 'text/event-stream'); const text = '{"urgent": true, "reason": "overdue"}'; res.end(`event: done\ndata: ${JSON.stringify({ type: 'done', text })}\n\n`) }) })
    servers.push(fake)
    await new Promise<void>(r => fake.listen(0, '127.0.0.1', () => r()))
    writeFileSync(join(root, 'settings.json'), JSON.stringify({ schema: 1 }))
    const tinfoilAppRoute = { refresh: async () => {}, current: () => ({ url: `http://127.0.0.1:${(fake.address() as any).port}/api/infer`, model: 'deepseek-v4-1-flash', key: '', account: 'tinfoil', via: 'tinfoil-app', grant: 'fixture-grant' }) }
    mkdirSync(join(root, 'Pages', 'wizard-look'), { recursive: true })
    mkdirSync(join(root, 'state'), { recursive: true })
    const server: any = createWizardServer({ upstreamOrigin: 'http://127.0.0.1:9', hermesKey: 'fixture-key', ownerProof: 'fixture-owner-proof-with-32-characters', requireAccess: false,
      requireJoinedDelegationCapability: false, followThrough: false, settingsPath: join(root, 'settings.json'), pagesRoot: join(root, 'Pages'), mediaIndexPath: join(root, 'state', 'media.json'),
      agentInboxStatePath: join(root, 'inbox.json'), runQueueStatePath: join(root, 'q.sqlite3'), runQueuePollIntervalMs: 0, activeSessionReader: async () => [], dispatchHealthReader: () => true,
      cloudSwitchesTtlMs: 0, tinfoilAppRoute })
    servers.push(server)
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    const origin = `http://127.0.0.1:${server.address().port}`
    let n = 0
    const event = async () => (await fetch(`${origin}/wizard/v1/agent-inbox/events`, { method: 'POST', headers: { 'X-Wizard-Owner-Proof': 'fixture-owner-proof-with-32-characters', 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'mail', source: { app: 'wizard-mail', item: `m${++n}` }, sender: 'billing@acme.test', title: 'Invoice overdue from ACME', ask: 'Your invoice is overdue, pay by tomorrow', severity: 'high' }) })).json()
    const setLook = (at: number) => writeFileSync(join(root, 'Pages', 'wizard-look', 'look.json'), look({ [ALERT_TRIAGE_CLOUD]: { on: true, at } }))
    expect((await event()).decision.rule).toBe('cloud_switch_off')
    setLook(0)
    expect((await event()).decision.rule).toBe('cloud_switch_off')
    expect(asked.length).toBe(0)
    setLook(5)
    expect((await event()).decision.rule).toBe('model')
    expect(asked.length).toBe(1)
  })
})
