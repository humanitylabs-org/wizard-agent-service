// Issue 1083 (docs/app-threads.md): Movies, Wisdom and the Recorder start chats with their own app token and reach only
// what they started: never the owner's list, another thread, another app's run, a private agent or anything else.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appThreadApps, appThreadRoute } from '../server/app-threads.mjs'
import { createWizardServer, listen } from '../server/service.mjs'

const PROOF = 'owner-proof-fixture-0123456789abcdef0123456789'
const SHELL = 'b'.repeat(64)
const OWNERS = 'wizard_1700000000000_aaaaaaaaaaaa'
const MINE = 'wizard_1700000000001_bbbbbbbbbbbb'
const token = (app: string) => `${app}-${'k'.repeat(40)}`
const dirs: string[] = [], servers: any[] = []
const sessions = new Map<string, any>()
let hermes = '', runs: any[] = [], createStatus = 0

beforeEach(async () => {
  sessions.clear(); sessions.set(OWNERS, { id: OWNERS, title: 'OWNER-CANARY' }); runs = []; createStatus = 0
  const upstream = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk
    const body = raw ? JSON.parse(raw) : {}, path = new URL(request.url ?? '/', 'http://x').pathname
    const json = (status: number, value: unknown) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(value)) }
    const id = path.match(/^\/api\/sessions\/([^/]+)/)?.[1] ?? ''
    if (path === '/health') return json(200, { status: 'ok' })
    if (path === '/v1/capabilities') return json(200, { features: {} })
    if (path === '/api/sessions' && request.method === 'POST') {
      if (createStatus) return json(createStatus, { error: 'refused' })
      if (sessions.has(body.id)) return json(409, { error: 'exists' })
      sessions.set(body.id, body); return json(201, { session: body })
    }
    if (path === '/api/sessions') return json(200, { data: [...sessions.values()] })
    if (id && !sessions.has(id)) return json(404, { error: 'not found' })
    if (id && path.endsWith('/messages')) return json(200, { data: [{ id: 1, role: 'assistant', content: `text of ${id}` }] })
    if (id) { if (request.method === 'PATCH') Object.assign(sessions.get(id), body); return json(200, { session: sessions.get(id) }) }
    if (path === '/v1/runs') { runs.push({ ...body, key: request.headers['idempotency-key'] }); return json(202, { run_id: `run_${runs.length}`, status: 'started' }) }
    if (path.startsWith('/v1/runs/')) return json(200, { run_id: path.split('/')[3], status: 'completed', output: 'done' })
    json(404, { error: 'not found' })
  })
  servers.push(upstream)
  hermes = `http://127.0.0.1:${(await listen(upstream) as AddressInfo).port}`
})
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(done => { server.closeAllConnections?.(); server.close(() => done()) })))
  dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }))
})

async function start(extra: Record<string, unknown> = { ownerProof: PROOF }) {
  const dir = mkdtempSync(join(tmpdir(), 'app-threads-')); dirs.push(dir)
  mkdirSync(join(dir, 'app-tokens'))
  const apps = ['movies', 'wisdom', 'messenger']
  for (const app of apps) writeFileSync(join(dir, 'app-tokens', app), `${token(app)}\n`)
  writeFileSync(join(dir, 'apps.json'), JSON.stringify({ schema: 1, apps: apps.map(id => ({ id, name: id, status: 'running', view: { url: `/${id}/` }, mcp: { url: 'http://127.0.0.1:1/mcp' } })) }))
  const server = createWizardServer({
    upstreamOrigin: hermes, hermesKey: 'fixture-key', requireAccess: false, appsJsonPath: join(dir, 'apps.json'), settingsPath: join(dir, 'settings.json'), wizardOsHome: dir,
    bridgeWriteSkills: false, followThrough: false, joinedDelegation: 'off', threadDispositionStatePath: join(dir, 'dispositions.json'), threadSeenStatePath: join(dir, 'seen.json'), ...extra,
  } as any)
  servers.push(server)
  const origin = `http://127.0.0.1:${(await listen(server) as AddressInfo).port}`
  return async (app: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(origin + path, { method, headers: { ...(app ? { Authorization: `Bearer ${token(app)}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined })
    return { status: response.status, body: await response.json() as any }
  }
}

describe('an app and the chats it started', () => {
  for (const [box, options] of [
    ['owner proof', { ownerProof: PROOF }],
    ['browser boundary', { browserBoundary: { enabled: true, token: SHELL } }],
    ['neither', {}],
  ] as const) it(`starts, follows, reads and renames its own chat, and nothing else (${box})`, async () => {
    const call = await start(options)
    expect((await call('movies', 'POST', '/wizard/hermes/api/sessions', { id: MINE, source: 'wizard-mobile', hidden: true })).status).toBe(201)
    expect(sessions.get(MINE)).not.toHaveProperty('hidden') // only the listed fields go through
    const run = await call('movies', 'POST', '/wizard/hermes/v1/runs', { session_id: MINE, input: 'Add Heat' }, { 'Idempotency-Key': 'wizard-wake-x' })
    expect(run.status).toBe(202)
    expect(runs[0]).toMatchObject({ session_id: MINE, input: 'Add Heat' })
    expect(runs[0].key ?? '').not.toContain('wizard-wake-')
    expect(await call('movies', 'GET', `/wizard/hermes/v1/runs/${run.body.run_id}`)).toMatchObject({ status: 200, body: { status: 'completed' } })
    expect((await call('movies', 'GET', `/wizard/hermes/api/sessions/${MINE}/messages?limit=200&offset=0&order=latest`)).body.data[0].content).toBe(`text of ${MINE}`)
    expect((await call('movies', 'PATCH', `/wizard/hermes/api/sessions/${MINE}`, { title: 'Heat' })).status).toBe(200)
    expect(sessions.get(MINE).title).toBe('Heat')
    expect((await call('movies', 'GET', '/wizard/v1/agents')).body).toEqual({ agents: [{ id: 'hermes', label: expect.any(String), privacy: 'standard', status: expect.any(String) }] })

    const refused = async (app: string, method: string, path: string, body?: unknown) => {
      const answer = await call(app, method, path, body)
      expect(JSON.stringify(answer.body)).not.toMatch(/OWNER-CANARY|text of/u)
      return `${answer.status} ${answer.body.error}`
    }
    expect(await refused('movies', 'GET', `/wizard/hermes/api/sessions/${OWNERS}`)).toBe('403 not_this_apps_thread')
    expect(await refused('movies', 'GET', `/wizard/hermes/api/sessions/${OWNERS}/messages`)).toBe('403 not_this_apps_thread')
    expect(await refused('movies', 'PATCH', `/wizard/hermes/api/sessions/${OWNERS}`, { title: 'x' })).toBe('403 not_this_apps_thread')
    expect(await refused('movies', 'POST', '/wizard/hermes/v1/runs', { session_id: OWNERS, input: 'x' })).toBe('403 not_this_apps_thread')
    expect(await refused('movies', 'POST', '/wizard/hermes/api/sessions', { id: OWNERS })).toBe('409 thread_exists')
    expect(await refused('movies', 'GET', `/wizard/hermes/api/sessions/${OWNERS}`)).toBe('403 not_this_apps_thread') // the try above claimed nothing
    expect(await refused('wisdom', 'GET', `/wizard/hermes/api/sessions/${MINE}`)).toBe('403 not_this_apps_thread')
    expect(await refused('wisdom', 'GET', `/wizard/hermes/v1/runs/${run.body.run_id}`)).toBe('403 not_this_apps_run')
    expect(await refused('messenger', 'POST', '/wizard/hermes/api/sessions', { id: 'wizard_1700000000002_cccccccccccc' })).toBe('403 app_not_allowed')
    expect(await refused('movies', 'POST', '/wizard/hermes/api/sessions?agent=private', { id: 'wizard_1700000000002_cccccccccccc' })).toBe('403 agent_not_granted')
    expect(await refused('movies', 'POST', '/wizard/hermes/api/sessions', { id: 'my-own-id' })).toBe('400 invalid_thread_id')
    expect(await refused('movies', 'POST', '/wizard/hermes/v1/runs', { session_id: MINE, input: [{ type: 'text', text: 'x' }] })).toBe('400 text_required')
  })

  it('opens no other owner route and keeps the delivery door per app', async () => {
    const call = await start()
    for (const path of ['/wizard/hermes/api/sessions', '/wizard/v1/settings', '/wizard/files', '/wizard/v1/user-files', '/wizard/v1/agents/hermes']) expect([path, (await call('movies', 'GET', path)).status]).toEqual([path, 401])
    expect((await call('movies', 'DELETE', `/wizard/hermes/api/sessions/${MINE}`)).status).toBe(401)
    expect((await call('movies', 'POST', '/wizard/v1/apps/wisdom/deliveries', { delivery_key: 'k', title: 't', body: 'b' })).body.error).toBe('app_token_required')
    expect((await call('', 'POST', '/wizard/v1/apps/wisdom/deliveries', { delivery_key: 'k', title: 't', body: 'b' })).status).toBe(401)
  })

  it('a create the agent refused can be tried again', async () => {
    const call = await start()
    createStatus = 400
    expect((await call('movies', 'POST', '/wizard/hermes/api/sessions', { id: MINE })).status).toBe(400)
    expect((await call('movies', 'GET', `/wizard/hermes/api/sessions/${MINE}`)).status).toBe(403)
    createStatus = 0
    expect((await call('movies', 'POST', '/wizard/hermes/api/sessions', { id: MINE })).status).toBe(201)
  })

  it('a box adds its own apps, and only these addresses are app routes', () => {
    expect(appThreadApps('reading-list, ../x').has('reading-list')).toBe(true)
    expect(appThreadApps('reading-list, ../x').has('../x')).toBe(false)
    expect(appThreadRoute('GET', '/wizard/hermes/api/sessions')).toBe(null)
    expect(appThreadRoute('POST', '/wizard/hermes/v1/runs/wizardq_1/stop')).toBe(null)
    expect(appThreadRoute('POST', '/wizard/operator/v1/runs')).toBe(null)
  })
})
