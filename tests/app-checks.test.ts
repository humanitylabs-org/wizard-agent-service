// Scheduled app checks (issue 1035): the owner approves one read-only app action through the App Manager's door, the
// Service runs it on the scheduler with the app grant it already has. Real HTTP both ways: the Service, a fake money
// app and a fake notifications app; all data is made up.
import { afterEach, describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { actionOf, answerOf, fieldsOf, normalizeInput, pick } from '../server/app-checks.mjs'
import { createWizardServer, listen } from '../server/service.mjs'

const DOOR = 'd'.repeat(64), MONEY_KEY = 'a'.repeat(64), NOTE_KEY = 'b'.repeat(64)
const balanceTool = () => ({ name: 'balance', description: 'One account\'s balance', annotations: { readOnlyHint: true } as any,
  inputSchema: { type: 'object', properties: { account: { type: 'string', enum: ['demo-1', 'demo-2'] }, days: { type: 'integer' } } } as any })
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()!() })

async function mcpApp(tools: any[], answer: (name: string, args: any) => any) {
  const calls: any[] = []
  const server = createServer(async (request, response) => {
    let text = ''
    for await (const part of request) text += part
    const message = JSON.parse(text || '{}')
    response.setHeader('content-type', 'application/json')
    if (message.id === undefined) { response.writeHead(202); response.end(); return }
    let result: any = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'x', version: '1' } }
    if (message.method === 'tools/list') result = { tools }
    if (message.method === 'tools/call') { calls.push({ ...message.params, grant: request.headers['x-wizard-grant'], agent: request.headers['x-wizard-agent'] }); result = await answer(message.params.name, message.params.arguments) }
    response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  cleanups.push(() => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()) }))
  return { calls, url: `http://127.0.0.1:${(server.address() as any).port}/mcp` }
}

async function box({ on = true }: { on?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'app-checks-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const os = join(dir, 'os')
  mkdirSync(join(os, 'grants'), { recursive: true })
  const state: any = { balance: 120.5, tools: [balanceTool(), { name: 'pay', description: 'Send money', inputSchema: { type: 'object', properties: {} } }], hold: null, noteHold: null }
  const money = await mcpApp(state.tools, async () => {
    if (state.hold) await state.hold
    return { content: [{ type: 'text', text: JSON.stringify({ balance: { amount: state.balance, currency: 'EUR' }, access_token: 'never-shown', transactions: [{ who: 'A' }, { who: 'B' }] }) }] }
  })
  const notes = await mcpApp([{ name: 'notify', inputSchema: { type: 'object' } }], async () => { if (state.noteHold) await state.noteHold; return { content: [{ type: 'text', text: 'ok' }] } })
  const grants = (outgoing: any = { money: MONEY_KEY, notifications: NOTE_KEY }, extra: any = { owner_door: DOOR }) => writeFileSync(join(os, 'grants', 'agent-service.json'), JSON.stringify({ outgoing, ...extra }), { mode: 0o600 })
  grants()
  const appsJson = join(dir, 'apps.json')
  writeFileSync(appsJson, JSON.stringify({ schema: 1, slots: { notifications: { default: 'notifications' } }, apps: [
    { id: 'money', name: 'Money', status: 'running', provides: [], mcp: { url: money.url } },
    { id: 'notifications', name: 'Notifications', status: 'running', provides: ['notifications'], mcp: { url: notes.url } }] }))
  let now = Date.parse('2026-12-27T08:00:30Z')
  const start = async () => {
    const server: any = createWizardServer({ distDir: dir, hermesKey: 'k', upstreamOrigin: 'http://127.0.0.1:9', requireAccess: false, appsJsonPath: appsJson, wizardOsHome: os,
      schedulerStatePath: join(dir, 'schedules.sqlite3'), schedulerNow: () => now, schedulerTimezone: 'UTC', appChecks: on ? true : undefined, bridgeWriteSkills: false,
      bridgeLog: () => {}, runQueueStatePath: join(dir, 'queue.sqlite3') } as any)
    const origin = await listen(server, 0)
    let closed = false
    const close = async () => { if (closed) return; closed = true; await new Promise<void>(done => { server.closeAllConnections?.(); server.close(() => done()) }) }
    cleanups.push(close)
    const base = typeof origin === 'string' ? origin : `http://127.0.0.1:${(server.address() as any).port}`
    const door = async (body: any, headers: any = { 'x-wizard-owner-door': DOOR }) => {
      const response = await fetch(`${base}/wizard/v1/app-checks`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
      return { status: response.status, body: await response.json() as any }
    }
    return { server, base, door, close, checks: server.scheduler?.appChecks }
  }
  return { dir, state, money, notes, grants, start, advance: (ms: number) => { now += ms }, db: () => new DatabaseSync(join(dir, 'schedules.sqlite3')), appsJson }
}
const approval = (more: any = {}) => ({ op: 'approve', check: { name: 'Balance', app: 'money', tool: 'balance', input: { account: 'demo-1' }, when: { cron: '0 9 * * *' }, timezone: 'UTC',
  fields: [{ path: ['balance', 'amount'], label: 'Balance' }], ...more } })
const HOUR = 3600_000

describe('what may be a check', () => {
  it('takes only actions the app marks read-only, without open inputs', () => {
    expect(actionOf(balanceTool())).toMatchObject({ tool: 'balance', inputs: [{ name: 'account', required: true, account: true, choices: ['demo-1', 'demo-2'] }, { name: 'days', required: false }] })
    expect(actionOf({ name: 'pay', inputSchema: {} })).toBeNull()
    expect(actionOf({ name: 'x', annotations: { readOnlyHint: true, destructiveHint: true } })).toBeNull()
    for (const name of ['url', 'targetUrl', 'command', 'webhook']) {
      expect(actionOf({ name: 'fetch', annotations: { readOnlyHint: true }, inputSchema: { properties: { [name]: { type: 'string' } }, required: [name] } })).toBeNull()
    }
  })
  it('keeps inputs to the schema, needs the account and refuses addresses', () => {
    const tool = { ...balanceTool(), inputSchema: { type: 'object', properties: { account: { type: 'string' }, days: { type: 'integer' } } } }
    expect(normalizeInput(tool, { account: 'demo-1', days: 3 })).toEqual({ account: 'demo-1', days: 3 })
    for (const bad of [{}, { account: 'demo-1', other: 1 }, { account: 'demo-1', days: 1.5 }, { account: 'https://example.test/x' }, { account: '//example.test' }, { account: { a: 1 } }]) expect(() => normalizeInput(tool, bad)).toThrow()
  })
  it('offers plain fields and never one that looks like a credential', () => {
    const answer = answerOf({ content: [{ type: 'text', text: JSON.stringify({ total: 3, apiKey: 'x', auth: { access_token: 'y' }, tokens_used: 7, rows: [{ who: 'A' }] }) }] })
    expect(fieldsOf(answer).map((field: any) => field.path.join('.'))).toEqual(['total', 'tokens_used', 'rows.length', 'rows.0.who'])
    expect(pick(answer, ['rows', 'length'])).toBe(1)
    expect(pick(answer, ['rows', '5', 'who'])).toBeUndefined()
    expect(pick(answer, ['constructor', 'name'])).toBeUndefined()
  })
})

describe('on a box', () => {
  it('runs an approved check on schedule and keeps and sends only the picked field', async () => {
    const b = await box(), s = await b.start()
    const actions = (await s.door({ op: 'actions' })).body
    expect(actions.apps).toHaveLength(1)
    expect(actions.apps[0].actions.map((action: any) => action.tool)).toEqual(['balance'])
    const preview = (await s.door({ op: 'preview', check: { app: 'money', tool: 'balance', input: { account: 'demo-1' } } })).body
    expect(preview.fields.map((field: any) => field.path.join('.'))).toEqual(['balance.amount', 'balance.currency', 'transactions.length', 'transactions.0.who', 'transactions.1.who'])
    const made = await s.door(approval())
    expect(made.status).toBe(200)
    expect(made.body.nextRun).toBe('2026-12-27T09:00:00.000Z')
    b.money.calls.length = 0
    await s.checks.tick(); expect(b.money.calls).toHaveLength(0)
    b.advance(HOUR); await s.checks.tick()
    expect(b.money.calls).toEqual([{ name: 'balance', arguments: { account: 'demo-1' }, grant: MONEY_KEY, agent: 'hermes' }])
    expect(b.notes.calls.map(call => call.arguments)).toEqual([{ title: 'Balance', message: 'Balance: 120.5' }])
    const list = (await s.door({ op: 'list' })).body
    expect(list.checks[0]).toMatchObject({ enabled: true, lastRun: { outcome: 'notified', result: [{ label: 'Balance', value: 120.5 }] } })
    expect(JSON.stringify(list)).not.toMatch(/never-shown|aaaaaaaa|dddddddd|seal/u)
    const db = b.db(); expect(JSON.stringify(db.prepare('SELECT * FROM app_check_runs').all())).not.toContain('never-shown'); db.close()
    // It is no ordinary schedule: nothing an agent or script can list, edit or run there.
    expect(await (await fetch(`${s.base}/wizard/v1/schedules`)).json()).toEqual({ schedules: [] })
    expect((await fetch(`${s.base}/wizard/v1/schedules/${made.body.id}/run`, { method: 'POST' })).status).toBe(404)
  })

  it('a sibling script can\'t approve, run, read or preview, whatever it says it is', async () => {
    const b = await box(), s = await b.start()
    const id = (await s.door(approval())).body.id
    b.money.calls.length = 0
    const mcp = String(s.server.gatewayToken ?? 'x')
    for (const headers of [{}, { 'x-wizard-owner-door': '' }, { 'x-wizard-owner-door': 'e'.repeat(64) }, { 'x-wizard-owner-door': MONEY_KEY }, { authorization: `Bearer ${mcp}` }, { 'tailscale-user-login': 'owner@example.test', 'x-wizard-agent': 'hermes' },
      { 'x-wizard-owner-door': DOOR, origin: 'http://127.0.0.1' }]) {
      for (const body of [{ op: 'list' }, { op: 'run', id }, { op: 'remove', id }, approval({ input: { account: 'demo-2' } }), { op: 'preview', check: approval().check }]) {
        const answer = await s.door(body, headers)
        expect(answer.status).toBe(403)
        expect(answer.body).toEqual({ error: 'owner_door_required' })
      }
    }
    expect(b.money.calls).toHaveLength(0)
    expect((await s.door({ op: 'list' })).body.checks).toHaveLength(1)
  })

  it('a changed input stops the check, and it needs the owner again', async () => {
    const b = await box(), s = await b.start()
    const id = (await s.door(approval())).body.id
    const db = b.db(), row: any = db.prepare('SELECT data FROM app_checks').get(), data = JSON.parse(row.data)
    db.prepare('UPDATE app_checks SET data=? WHERE id=?').run(JSON.stringify({ ...data, input: { account: 'demo-2' } }), id); db.close()
    b.money.calls.length = 0
    b.advance(HOUR); await s.checks.tick()
    expect(b.money.calls).toHaveLength(0)
    expect((await s.door({ op: 'list' })).body.checks[0]).toMatchObject({ enabled: false, stopped: expect.stringContaining('no longer matches'), lastRun: { outcome: 'failed' } })
    expect((await s.door({ op: 'resume', id })).status).toBe(409)
    expect((await s.door({ op: 'run', id })).status).toBe(409)
    expect((await s.door(approval({ id }))).body).toMatchObject({ id, enabled: true, stopped: null })
  })

  it('an action the app changed, or no longer marks read-only, stops the check', async () => {
    const b = await box(), s = await b.start()
    await s.door(approval())
    b.money.calls.length = 0
    b.state.tools[0].annotations = {}
    b.advance(HOUR); await s.checks.tick()
    expect(b.money.calls).toHaveLength(0)
    expect((await s.door({ op: 'list' })).body.checks[0].stopped).toContain('changed this action')
    expect((await s.door(approval())).body.error).toBe('not_read_only')
  })

  it('a revoked app access fails closed and does not come back by itself', async () => {
    const b = await box(), s = await b.start()
    const id = (await s.door(approval())).body.id
    const patch = (apps: string[]) => fetch(`${s.base}/wizard/v1/agents/hermes`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ permissions: { wizard_apps: [], agent_apps: apps } }) })
    b.money.calls.length = 0
    const off = await patch(['notifications'])
    expect((await off.json()).agent.permissions).toMatchObject({ agent_apps: ['notifications'] })
    b.advance(HOUR); await s.checks.tick()
    expect(b.money.calls).toHaveLength(0)
    await patch(['notifications', 'money'])
    b.advance(24 * HOUR); await s.checks.tick()
    expect(b.money.calls).toHaveLength(0)
    expect((await s.door({ op: 'list' })).body.checks[0]).toMatchObject({ id, enabled: false, stopped: expect.stringContaining('may no longer use') })
  })

  it('without the app\'s grant key nothing is called; without the door key nothing runs or answers', async () => {
    const b = await box(), s = await b.start()
    await s.door(approval())
    b.money.calls.length = 0
    b.grants({ notifications: NOTE_KEY })
    b.advance(HOUR); await s.checks.tick()
    expect(b.money.calls).toHaveLength(0)
    expect((await s.door({ op: 'list' })).body.checks[0].lastRun).toMatchObject({ outcome: 'failed', error: 'Wizard has no connection to this app' })
    b.grants(undefined, {})
    expect((await s.door({ op: 'list' })).status).toBe(403)
    b.advance(24 * HOUR); await s.checks.tick()
    expect(b.money.calls).toHaveLength(0)
  })

  it('a restart repeats no result: the same time runs once, and a send it interrupted is not sent again', async () => {
    const b = await box(); let s = await b.start()
    await s.door(approval())
    b.advance(HOUR); await s.checks.tick()
    expect(b.notes.calls).toHaveLength(1)
    await s.close(); s = await b.start()
    await s.checks.tick(); await s.checks.tick()
    expect(b.notes.calls).toHaveLength(1)
    // Killed while the app was answering: read again, sent once. Killed while sending: kept, never sent twice.
    await s.close()
    const db = b.db(), row: any = db.prepare('SELECT * FROM app_check_runs').get()
    const open = db.prepare('INSERT INTO app_check_runs(key, check_id, instant, seal, state, result) VALUES (?, ?, ?, ?, ?, ?)')
    open.run('killed-calling', row.check_id, row.instant + 1, row.seal, 'calling', null)
    open.run('killed-sending', row.check_id, row.instant + 2, row.seal, 'sending', row.result)
    db.close()
    s = await b.start(); await s.checks.tick()
    expect(b.notes.calls).toHaveLength(2)
    expect((await s.door({ op: 'list' })).body.checks[0].lastRun).toMatchObject({ outcome: 'interrupted', result: [{ value: 120.5 }] })
  })

  it('missed times become one run, and "only when it changes" stays quiet', async () => {
    const b = await box(), s = await b.start()
    await s.door(approval({ notify: 'changed' }))
    b.money.calls.length = 0
    b.advance(5 * 24 * HOUR); await s.checks.tick()
    expect(b.money.calls).toHaveLength(1)
    b.advance(24 * HOUR); await s.checks.tick()
    expect(b.notes.calls).toHaveLength(1)
    b.state.balance = 90
    b.advance(24 * HOUR); await s.checks.tick()
    expect(b.notes.calls.map(call => call.arguments.message)).toEqual(['Balance: 120.5', 'Balance: 90'])
  })

  it('removed or paused while the app answers: nothing is kept or sent', async () => {
    const b = await box(), s = await b.start()
    const id = (await s.door(approval())).body.id
    let release = () => {}
    b.state.hold = new Promise<void>(done => { release = done })
    b.advance(HOUR); const pass = s.checks.tick()
    await new Promise(done => setTimeout(done, 60))
    await s.door({ op: 'pause', id }); release(); await pass
    expect(b.notes.calls).toHaveLength(0)
    expect((await s.door({ op: 'list' })).body.checks[0]).toMatchObject({ enabled: false, lastRun: null })
  })

  it('a check paused while another one is being read is never called', async () => {
    const b = await box(), s = await b.start()
    await s.door(approval({ name: 'First' }))
    const second = (await s.door(approval({ name: 'Second', when: { cron: '1 9 * * *' } }))).body.id
    let release = () => {}
    b.state.hold = new Promise<void>(done => { release = done })
    b.money.calls.length = 0
    b.advance(2 * HOUR); const pass = s.checks.tick()
    await new Promise(done => setTimeout(done, 60))
    await s.door({ op: 'pause', id: second }); release(); await pass
    expect(b.money.calls).toHaveLength(1)
    expect(b.notes.calls.map(call => call.arguments.title)).toEqual(['First'])
  })

  it('runs the very tool it checked, also when its name looks like the app\'s prefix plus another tool', async () => {
    const b = await box(), s = await b.start()
    b.state.tools[0].name = 'money__pay'
    const made = await s.door(approval({ tool: 'money__pay' }))
    expect(made.status).toBe(200)
    await s.door({ op: 'preview', check: approval({ tool: 'money__pay' }).check })
    b.advance(HOUR); await s.checks.tick()
    expect(b.money.calls.map(call => call.name)).toEqual(['money__pay', 'money__pay'])
  })

  it('with the switch off the route is not there and nothing runs', async () => {
    const b = await box({ on: false }), s = await b.start()
    expect((await s.door({ op: 'list' })).status).toBe(404)
    s.checks.on = () => true
    await s.checks.approve(approval().check)
    s.checks.on = () => false
    b.money.calls.length = 0
    b.advance(HOUR); await s.checks.tick()
    expect(b.money.calls).toHaveLength(0)
  })
})
