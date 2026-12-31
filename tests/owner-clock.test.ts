// The owner's one time zone (wizard-os issue 1948): what follows it moves with it, what is pinned elsewhere stays.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ownerZoneTool, zoneBefore, zoneName } from '../server/owner-clock.mjs'
import { Scheduler } from '../server/scheduler.mjs'
import { createWizardServer } from '../server/service.mjs'
import { SystemJobs } from '../server/system-jobs.mjs'

const BKK = 'Asia/Bangkok', NYC = 'America/New_York'
let root: string, zone: string, clock: number
const closers: Array<() => unknown> = []
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'owner-clock-')); zone = BKK; clock = Date.parse('2026-12-31T05:00:00Z') })
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); rmSync(root, { recursive: true, force: true }) })

const scheduler = () => {
  const s: any = new Scheduler({ statePath: join(root, 'schedules.sqlite3'), deliver: async () => ({ run_id: 'r' }), now: () => clock, timezone: (() => zone) as any })
  closers.push(() => s.close())
  return s
}
const job = (more = {}) => ({ name: 'Morning Report', when: { cron: '0 6 * * *' }, prompt: 'Make the report', ...more })
const next = (s: any, id: string) => new Date(s.get(id).nextAt).toISOString()

it('a daily job that follows the owner keeps 06:00 in his new zone; one with a zone of its own stays', async () => {
  const s = scheduler()
  const follows = s.create(job()), pinned = s.create(job({ timezone: NYC })), other = s.create(job({ timezone: BKK }))
  await s.tick()
  expect(next(s, follows.id)).toBe('2026-12-31T23:00:00.000Z')
  zone = NYC
  await s.tick()
  expect([s.get(follows.id).timezone, next(s, follows.id)]).toEqual([NYC, '2026-12-31T11:00:00.000Z'])
  expect(s.get(other.id).timezone).toBe(BKK)
  zone = BKK
  await s.tick()
  expect(s.get(follows.id).timezone).toBe(BKK)
  expect(s.get(pinned.id).timezone).toBe(NYC)
  expect(s.update(other.id, { timezone: 'owner' }).followsOwner).toBe(true)
  expect(s.update(follows.id, { timezone: BKK }).followsOwner).toBe(false)
})

it('a job saved before the rule follows when it was in the old zone, also when the zone changed while Wizard was off', async () => {
  const s = scheduler()
  const old = s.create(job()), elsewhere = s.create(job({ timezone: 'Europe/London' }))
  for (const { followsOwner: _, ...row } of [s.get(old.id), s.get(elsewhere.id)]) s.save(row)
  s.followOwnerZone()
  zone = NYC
  const later = scheduler()
  expect(later.followOwnerZone().map((j: any) => j.id)).toEqual([old.id])
  expect(later.get(elsewhere.id).timezone).toBe('Europe/London')
})

it('the App Manager took over a zone before this Service first ran: jobs of the earlier zone still move', () => {
  const settingsPath = join(root, 'settings.json')
  const by = (owner_clock: any) => { writeFileSync(settingsPath, JSON.stringify({ owner_clock })); return zoneBefore(settingsPath) }
  expect([by({ source: 'calendar', before: 'Asia/Tokyo' }), by({ source: 'device', before: '' }), by({ source: 'owner' })]).toEqual(['Asia/Tokyo', BKK, ''])
  const s = scheduler()
  const { followsOwner: _, ...old } = s.create(job())
  s.save(old)
  zone = NYC
  s.zoneBefore = () => BKK
  s.zoneKnown = () => false
  expect(s.followOwnerZone()).toEqual([])               // unreadable settings move nothing
  s.zoneKnown = () => true
  expect(s.followOwnerZone().map((j: any) => j.timezone)).toEqual([NYC])
})

it('a slot that is already due runs under its own time, then the job moves; a one-off keeps its instant', async () => {
  const s = scheduler()
  const due = s.create(job()), once = s.create(job({ when: { once: '2027-01-02T01:30:00Z' } }))
  s.followOwnerZone()
  clock = Date.parse('2026-12-31T23:00:05Z'); zone = NYC
  expect(s.followOwnerZone().map((j: any) => j.id)).toEqual([once.id])
  zone = BKK                                          // back again before the due job moved: nothing is left behind
  expect(s.followOwnerZone().map((j: any) => j.id)).toEqual([once.id])
  zone = NYC
  await s.tick()
  expect(s.latestOccurrence(due.id).scheduledFor).toBe('2026-12-31T23:00:00.000Z')
  await s.tick()
  expect([s.get(due.id).timezone, next(s, due.id)]).toEqual([NYC, '2027-01-01T11:00:00.000Z'])
  expect(next(s, once.id)).toBe('2027-01-02T01:30:00.000Z')
})

it('host system jobs follow too; a running one moves on the next look', () => {
  const apply = vi.fn()
  const jobs: any = new SystemJobs({ statePath: join(root, 'jobs.sqlite'), timers: { apply } as any, now: () => clock, ownerZone: () => zone })
  closers.push(() => jobs.close())
  const input = { name: 'Report', command: ['/bin/true'], cwd: '/tmp', when: { cron: '0 6 * * *' } }
  const [a, b, utc] = [{ timezone: 'owner' }, { timezone: 'owner' }, {}].map(more => jobs.create({ ...input, ...more }))
  for (const { id } of [a, b, utc]) jobs.edit(id, { enabled: true })
  jobs.followOwnerZone()
  zone = NYC
  jobs.active.set(b.id, { task: Promise.resolve(), abort: new AbortController() })
  jobs.followOwnerZone()
  expect([a, b, utc].map(({ id }) => jobs.get(id).timezone)).toEqual([NYC, BKK, 'UTC'])
  jobs.active.clear()
  jobs.followOwnerZone()
  expect(jobs.list().find((j: any) => j.id === b.id)).toMatchObject({ timezone: NYC, enabled: true, nextRun: '2026-12-31T11:00:00.000Z' })
  expect(apply).toHaveBeenLastCalledWith(expect.objectContaining({ id: b.id, timezone: NYC }))
})

it('the tool reads the zone for every agent and changes it only for the owner\'s own agent', () => {
  const settingsPath = join(root, 'settings.json')
  writeFileSync(settingsPath, JSON.stringify({ schema: 1, clock: { timezone: BKK, day_starts_at: '05:00' }, kept: 1 }))
  const read = () => JSON.parse(readFileSync(settingsPath, 'utf8'))
  const tool = ownerZoneTool({ settingsPath, zone: () => read().clock.timezone, mayChange: id => id === 'hermes', now: () => Date.parse('2026-12-31T23:01:00Z') })
  const call = (args: any, agent = 'hermes') => tool.call('wizard_time_zone', args, agent) as any
  expect(JSON.parse(call({}, 'other').content[0].text)).toEqual({ time_zone: BKK, date: '2027-01-01', time: '06:01', weekday: 'Friday', chosen: true })
  expect(call({ time_zone: NYC }, 'other').isError).toBe(true)
  expect(call({ time_zone: 'Miami' }).isError).toBe(true)
  expect(read().clock.timezone).toBe(BKK)
  expect(JSON.parse(call({ time_zone: 'america/new_york' }).content[0].text)).toMatchObject({ time_zone: NYC, date: '2026-12-31', time: '18:01' })
  expect(read()).toEqual({ schema: 1, clock: { timezone: NYC, day_starts_at: '05:00' }, kept: 1, owner_clock: { source: 'owner' } })
  expect(['UTC', 'New York', '+07:00', '', null].map(zoneName)).toEqual(['UTC', '', '', '', ''])
})

it('the real service: a zone saved in settings is the owner\'s word, and an agent hears only of its own schedules', async () => {
  vi.stubEnv('HERMES_HOME', root); vi.stubEnv('WIZARD_OS_HOME', root)
  const settingsPath = join(root, 'settings.json'), appsJsonPath = join(root, 'apps.json')
  writeFileSync(settingsPath, JSON.stringify({ schema: 1, clock: { timezone: BKK }, owner_clock: { source: 'device', before: '' } }))
  writeFileSync(appsJsonPath, JSON.stringify({ schema: 1, apps: [] }))
  const server: any = createWizardServer({ requireAccess: false, upstreamOrigin: 'http://127.0.0.1:9', settingsPath, appsJsonPath, mcpToken: 'fixture-owner-clock', bridgeWriteSkills: false,
    schedulerStatePath: join(root, 'schedules.sqlite3') } as any)
  closers.push(() => vi.unstubAllEnvs(), () => new Promise(r => { server.closeAllConnections(); server.close(r) }))
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const post = async (path: string, body: any, method = 'POST', headers = {}) => (await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Origin: base, ...headers }, body: JSON.stringify(body) })).json() as any
  await post('/wizard/v1/schedules', job())
  await post('/wizard/v1/schedules', job({ name: 'Synthetic private plan', agent: 'helper' }))
  const tool = async (time_zone: string) => JSON.parse((await post('/wizard/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wizard_time_zone', arguments: { time_zone } } }, 'POST',
    { Authorization: 'Bearer fixture-owner-clock', Accept: 'application/json, text/event-stream' })).result.content[0].text)
  expect((await tool(BKK)).moved_schedules).toEqual([])
  expect((await tool(NYC)).moved_schedules.map((j: any) => j.name)).toEqual(['Morning Report'])
  const { schedules } = await (await fetch(`${base}/wizard/v1/schedules`)).json() as any
  expect(schedules.map((j: any) => j.timezone)).toEqual([NYC, NYC])
  writeFileSync(settingsPath, JSON.stringify({ schema: 1, clock: { timezone: NYC }, owner_clock: { source: 'device', before: '' } }))
  await post('/wizard/v1/settings', { agent: { name: 'Synthetic' } }, 'PUT')
  expect(JSON.parse(readFileSync(settingsPath, 'utf8')).owner_clock.source).toBe('device')
  await post('/wizard/v1/settings', { clock: { timezone: BKK } }, 'PUT')
  expect(JSON.parse(readFileSync(settingsPath, 'utf8')).owner_clock).toEqual({ source: 'owner' })
})

it('Calendar saves the zone with its own app token, and nobody else does (wizard-calendar issue 139)', async () => {
  vi.stubEnv('HERMES_HOME', root); vi.stubEnv('WIZARD_OS_HOME', root)
  const settingsPath = join(root, 'settings.json'), appsJsonPath = join(root, 'apps.json')
  writeFileSync(settingsPath, JSON.stringify({ schema: 1, clock: { timezone: BKK }, kept: 1 }))
  writeFileSync(appsJsonPath, JSON.stringify({ schema: 1, apps: [] }))
  mkdirSync(join(root, 'app-tokens'))
  const calendar = 'c'.repeat(43), mail = 'm'.repeat(43)
  writeFileSync(join(root, 'app-tokens', 'wizard-calendar'), `${calendar}\n`)
  writeFileSync(join(root, 'app-tokens', 'wizard-mail'), `${mail}\n`)
  const server: any = createWizardServer({ requireAccess: false, upstreamOrigin: 'http://127.0.0.1:9', settingsPath, appsJsonPath, bridgeWriteSkills: false,
    browserBoundary: { enabled: true, token: 'a'.repeat(64) }, schedulerStatePath: join(root, 'schedules.sqlite3') } as any)
  closers.push(() => vi.unstubAllEnvs(), () => new Promise(r => { server.closeAllConnections(); server.close(r) }))
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const put = async (body: any, token = calendar, headers = {}, method = 'PUT') => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/wizard/v1/owner-clock`, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers }, ...(method !== 'GET' && { body: JSON.stringify(body) }) })
    return [r.status, await r.json()]
  }
  const saved = () => JSON.parse(readFileSync(settingsPath, 'utf8'))
  expect((await put({ time_zone: NYC }, ''))[0]).toBe(401)
  expect((await put({ time_zone: NYC }, mail))[0]).toBe(403)
  expect((await put({ time_zone: NYC }, calendar, { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' }))[0]).toBe(403)
  expect((await put({}, calendar, {}, 'GET'))[0]).toBe(405)
  expect(await put({ time_zone: 'Miami' })).toEqual([400, { error: 'invalid_time_zone' }])
  expect(await put([])).toEqual([400, { error: 'invalid_request' }])
  for (const agent of ['helper', '', null]) expect(await put({ time_zone: NYC, agent })).toEqual([403, { error: 'agent_not_allowed' }])
  expect(saved().clock.timezone).toBe(BKK)
  expect(await put({ time_zone: NYC })).toEqual([200, { time_zone: NYC }])
  expect(saved()).toMatchObject({ kept: 1, clock: { timezone: NYC }, owner_clock: { source: 'owner' } })
  expect(await put({ time_zone: BKK, agent: 'hermes' })).toEqual([200, { time_zone: BKK }])
})
