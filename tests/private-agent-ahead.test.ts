// Issue 809: private agent ahead, on for everyone (switch `wizard/private-agent-ahead` removed). Tinfoil's Connect
// (the private first hand-off) answers once the private agent is written, while its runtime build runs behind it;
// the state names the build; the runtime helper fetches the images ahead, before any private agent exists.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createWizardServer, listen } from '../server/service.mjs'

const servers: Server[] = []
afterEach(async () => { for (const s of servers.splice(0)) await new Promise((r) => s.close(() => r(undefined))) })

const TOKEN = 'p'.repeat(40) // the box's loopback credential in this fake box
const TINFOIL = { provider: 'tinfoil', model: 'kimi-k3', models: ['kimi-k3'] }
const APPS = [{ id: 'messenger', name: 'Messenger', status: 'running', view: { url: '/messenger/' }, mcp: { url: 'http://messenger/mcp' }, agent_binding: true }]

function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b })
  return { promise, resolve, reject }
}
const until = async (check: () => Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms
  while (Date.now() < end) { if (await check()) return true; await new Promise((r) => setTimeout(r, 20)) }
  return false
}

async function box({ reuse = '', prepare = true, privateFirst = true, retryMs = 600_000 } = {}) {
  const main = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname
    res.writeHead(['/health', '/api/model/options', '/api/sessions'].includes(path) ? 200 : 404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(path === '/api/model/options' ? { provider: '', model: '', providers: [] } : path === '/api/sessions' ? { data: [] } : { status: 'ok' }))
  })
  servers.push(main)
  const mainAddress = await listen(main) as import('node:net').AddressInfo
  const dir = reuse || mkdtempSync(join(tmpdir(), 'private-ahead-'))
  mkdirSync(join(dir, 'agents'), { recursive: true })
  writeFileSync(join(dir, 'apps.json'), JSON.stringify({ schema: 1, apps: APPS }))
  const calls: string[] = []
  const builds: ReturnType<typeof deferred<{ ok: boolean }>>[] = []
  const runtime: any = {
    apply: async (id: string) => { calls.push(`apply:${id}`); const d = deferred<{ ok: boolean }>(); builds.push(d); return d.promise },
    start: async () => ({ ok: true }), stop: async () => ({ ok: true }),
  }
  if (prepare) runtime.prepare = async (payload: any) => { calls.push(`prepare:${payload?.provider}`); return { ok: true, images: ['hermes', 'proxy'] } }
  const svc = createWizardServer({
    upstreamOrigin: `http://127.0.0.1:${mainAddress.port}`, hermesKey: 'fixture-key', requireAccess: false, agentBridge: false,
    appsJsonPath: join(dir, 'apps.json'), settingsPath: join(dir, 'settings.json'), wizardOsHome: dir, heavyToken: TOKEN,
    agentRuntime: runtime, followThrough: false, agentBasePort: 48890, runQueue: false,
    pagesRoot: join(dir, 'Pages'), pagesGitDir: join(dir, 'pages-history.git'), pagesWatch: false, privateFirstTtlMs: 0,
    privateFirst, privateFirstRetryMs: retryMs,
  })
  servers.push(svc)
  const address = await listen(svc) as import('node:net').AddressInfo
  const base = `http://127.0.0.1:${address.port}`
  const state = async () => (await (await fetch(`${base}/wizard/v1/private-first`)).json()) as any
  const handOff = async () => {
    const r = await fetch(`${base}/wizard/internal/private-first/private-agent`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(TINFOIL) })
    return { status: r.status, json: await r.json() as any }
  }
  const record = () => JSON.parse(readFileSync(join(dir, 'agents', '.private-first.json'), 'utf8'))
  const stop = async (id: string) => (await fetch(`${base}/wizard/v1/agents/${id}/stop`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status
  return { dir, calls, builds, state, handOff, record, stop, close: () => new Promise((r) => svc.close(() => r(undefined))) }
}

describe('private agent ahead (issue 809, on for everyone)', () => {
  it('Tinfoil Connect is answered before the build ends, and the state follows the build to ready', async () => {
    const b = await box()
    const started = Date.now()
    const r = await b.handOff()
    expect(Date.now() - started).toBeLessThan(5000)
    expect(r).toMatchObject({ status: 200, json: { ok: true, agent: 'private', created: true, building: true } })
    expect(b.builds).toHaveLength(1) // the apply is running, not finished
    expect(await b.state()).toMatchObject({ private_agent: 'private', private_agent_ready: false, standard_on: false })
    expect((await b.state()).private_agent_error).toBeUndefined()
    b.builds[0].resolve({ ok: true })
    expect(await until(async () => (await b.state()).private_agent_ready === true)).toBe(true)
    expect(b.record().builds.private.state).toBe('ready')
    // Every later hand-off: same agent, no second build.
    expect((await b.handOff()).json).toMatchObject({ ok: true, agent: 'private', created: false })
    expect(b.calls.filter((c) => c.startsWith('apply'))).toEqual(['apply:private'])
  })

  it('a failed build is named, so the Welcome stops waiting', async () => {
    const b = await box()
    await b.handOff()
    b.builds[0].reject(Object.assign(new Error('install_missing'), { code: 'install_missing' }))
    expect(await until(async () => (await b.state()).private_agent_error === 'install_missing')).toBe(true)
    expect(await b.state()).toMatchObject({ private_agent: 'private', private_agent_ready: false })
  })

  it('the runtime fetches the images once, before any private agent exists', async () => {
    const b = await box()
    await b.state(); await b.state()
    expect(await until(async () => b.calls.includes('prepare:tinfoil'))).toBe(true)
    expect(b.calls.filter((c) => c.startsWith('prepare'))).toEqual(['prepare:tinfoil'])
    expect(b.calls[0]).toBe('prepare:tinfoil')
  })

  it('private first off: no images are fetched', async () => {
    const b = await box({ privateFirst: false })
    expect((await b.state()).on).toBe(false)
    await new Promise((r) => setTimeout(r, 100))
    expect(b.calls).toEqual([])
  })

  it('an older runtime helper without prepare changes nothing', async () => {
    const b = await box({ prepare: false })
    await b.state()
    const r = await b.handOff()
    expect(r.json).toMatchObject({ ok: true, agent: 'private', building: true })
  })

  it('a Service restart mid-build applies the agent again', async () => {
    const first = await box()
    expect((await first.handOff()).json).toMatchObject({ ok: true, building: true })
    await first.close()
    const b = await box({ reuse: first.dir })
    expect(await b.state()).toMatchObject({ private_agent: 'private', private_agent_ready: false })
    expect(await until(async () => b.calls.includes('apply:private'))).toBe(true)
    b.builds[0].resolve({ ok: true })
    expect(await until(async () => (await b.state()).private_agent_ready === true)).toBe(true)
  })

  // Issue 979: one failed build (the runtime could not read the Tinfoil key yet) left the private agent unbuilt for
  // good, and every chat waited on 'Waiting for Wizard'. A failed build is now applied again by itself.
  it('a failed build is applied again by itself, and the private agent comes up', async () => {
    const b = await box({ retryMs: 60 })
    await b.handOff()
    b.builds[0].resolve({ ok: false, error: 'provider_not_configured' } as any)
    expect(await until(async () => b.calls.filter((c) => c === 'apply:private').length === 2)).toBe(true)
    expect(await b.state()).toMatchObject({ private_agent: 'private', private_agent_ready: false })
    expect((await b.state()).private_agent_error).toBeUndefined()
    b.builds[1].resolve({ ok: true })
    expect(await until(async () => (await b.state()).private_agent_ready === true)).toBe(true)
    await new Promise((r) => setTimeout(r, 200))
    expect(b.calls.filter((c) => c === 'apply:private')).toHaveLength(2)
  })

  it('each failed retry waits longer, and the failure stays named between tries', async () => {
    const b = await box({ retryMs: 80 })
    await b.handOff()
    b.builds[0].reject(new Error('install_missing'))
    expect(await until(async () => b.builds.length === 2)).toBe(true)
    b.builds[1].resolve({ ok: false } as any)
    expect(await until(async () => (await b.state()).private_agent_error === 'runtime_failed')).toBe(true)
    expect(b.record().builds.private.tries).toBe(2)
    const failedAt = Date.now()
    expect(await until(async () => b.builds.length === 3)).toBe(true)
    expect(Date.now() - failedAt).toBeGreaterThanOrEqual(100) // 2 x 80 ms after the second failure
  })

  it('Tinfoil connected again after a failed build applies it again at once', async () => {
    const b = await box()
    await b.handOff()
    b.builds[0].reject(Object.assign(new Error('provider_not_configured'), { code: 'provider_not_configured' }))
    expect(await until(async () => (await b.state()).private_agent_error === 'provider_not_configured')).toBe(true)
    expect((await b.handOff()).json).toMatchObject({ ok: true, agent: 'private', created: false, building: true })
    expect(b.calls.filter((c) => c === 'apply:private')).toHaveLength(2)
    // While it runs, another hand-off starts no second apply.
    expect((await b.handOff()).json).toMatchObject({ ok: true, agent: 'private', created: false })
    expect(b.calls.filter((c) => c === 'apply:private')).toHaveLength(2)
    b.builds[1].resolve({ ok: true })
    expect(await until(async () => (await b.state()).private_agent_ready === true)).toBe(true)
  })

  it('a Service restart after a failed build retries it without waiting for a state read', async () => {
    const first = await box()
    await first.handOff()
    first.builds[0].resolve({ ok: false, error: 'provider_not_configured' } as any)
    expect(await until(async () => first.record().builds.private.state === 'failed')).toBe(true)
    await first.close()
    const record = first.record(); record.builds.private.retry_at = Date.now() - 1000
    writeFileSync(join(first.dir, 'agents', '.private-first.json'), JSON.stringify(record))
    const b = await box({ reuse: first.dir, retryMs: 60 })
    expect(await until(async () => b.calls.includes('apply:private'))).toBe(true)
    b.builds[0].resolve({ ok: true })
    expect(await until(async () => (await b.state()).private_agent_ready === true)).toBe(true)
  })

  it('an agent the owner stopped after a failed build is not started again by a retry', async () => {
    const b = await box({ retryMs: 150 })
    await b.handOff()
    b.builds[0].resolve({ ok: false } as any)
    expect(await until(async () => (await b.state()).private_agent_error === 'runtime_failed')).toBe(true)
    expect([200, 202]).toContain(await b.stop('private'))
    await new Promise((r) => setTimeout(r, 500))
    expect(b.calls.filter((c) => c === 'apply:private')).toHaveLength(1)
    expect((await b.handOff()).json).toMatchObject({ ok: true, agent: 'private', created: false })
    expect((await b.handOff()).json.building).toBeUndefined()
  })

  it('a closed Service retries nothing', async () => {
    const b = await box({ retryMs: 150 })
    await b.handOff()
    b.builds[0].resolve({ ok: false } as any)
    expect(await until(async () => b.record().builds.private.state === 'failed')).toBe(true)
    await b.close()
    await new Promise((r) => setTimeout(r, 500))
    expect(b.calls.filter((c) => c === 'apply:private')).toHaveLength(1)
  })
})
