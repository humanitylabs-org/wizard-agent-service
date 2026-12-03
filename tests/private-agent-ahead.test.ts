// Issue 809: private agent ahead (switch `wizard/private-agent-ahead`, option privateAgentAhead, env
// WIZARD_PRIVATE_AGENT_AHEAD, off by default). Tinfoil's Connect (the private first hand-off) answers once the
// private agent is written, while its runtime build runs behind it; the state names the build; the runtime helper
// fetches the images ahead, before any private agent exists.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createWizardServer, listen } from '../server/service.mjs'
import { PRIVATE_AGENT_AHEAD_SWITCH } from '../server/private-first.mjs'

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

async function box({ ahead = true as boolean | null, look = false, reuse = '', prepare = true, privateFirst = true } = {}) {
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
  if (look) {
    mkdirSync(join(dir, 'Pages', 'wizard-look'), { recursive: true })
    writeFileSync(join(dir, 'Pages', 'wizard-look', 'look.json'), JSON.stringify({ version: 1, skin: null, tweaks: { [PRIVATE_AGENT_AHEAD_SWITCH]: { on: true, at: 1 } } }))
  }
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
    privateFirst, ...(ahead === null ? {} : { privateAgentAhead: ahead }),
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
  return { dir, calls, builds, state, handOff, record, close: () => new Promise((r) => svc.close(() => r(undefined))) }
}

describe('private agent ahead (issue 809)', () => {
  it('on: Tinfoil Connect is answered before the build ends, and the state follows the build to ready', async () => {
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

  it('on: a failed build is named, so the Welcome stops waiting', async () => {
    const b = await box()
    await b.handOff()
    b.builds[0].reject(Object.assign(new Error('install_missing'), { code: 'install_missing' }))
    expect(await until(async () => (await b.state()).private_agent_error === 'install_missing')).toBe(true)
    expect(await b.state()).toMatchObject({ private_agent: 'private', private_agent_ready: false })
  })

  it('on: the runtime fetches the images once, before any private agent exists', async () => {
    const b = await box()
    await b.state(); await b.state()
    expect(await until(async () => b.calls.includes('prepare:tinfoil'))).toBe(true)
    expect(b.calls.filter((c) => c.startsWith('prepare'))).toEqual(['prepare:tinfoil'])
    expect(b.calls[0]).toBe('prepare:tinfoil')
  })

  it('on, but private first off: no images are fetched', async () => {
    const b = await box({ privateFirst: false })
    expect((await b.state()).on).toBe(false)
    await new Promise((r) => setTimeout(r, 100))
    expect(b.calls).toEqual([])
  })

  it('on: an older runtime helper without prepare changes nothing', async () => {
    const b = await box({ prepare: false })
    await b.state()
    const r = await b.handOff()
    expect(r.json).toMatchObject({ ok: true, agent: 'private', building: true })
  })

  it('the Look file switch turns it on; a Service restart mid-build applies the agent again', async () => {
    const first = await box({ ahead: null, look: true })
    expect((await first.handOff()).json).toMatchObject({ ok: true, building: true })
    await first.close()
    const b = await box({ ahead: null, look: true, reuse: first.dir })
    expect(await b.state()).toMatchObject({ private_agent: 'private', private_agent_ready: false })
    expect(await until(async () => b.calls.includes('apply:private'))).toBe(true)
    b.builds[0].resolve({ ok: true })
    expect(await until(async () => (await b.state()).private_agent_ready === true)).toBe(true)
  })

  it('off: the hand-off waits for the build as before, and the state has no build fields or prepare', async () => {
    for (const ahead of [null, false]) {
      const b = await box({ ahead })
      await b.state()
      let answered = false
      const pending = b.handOff().then((r) => { answered = true; return r })
      expect(await until(async () => b.builds.length === 1)).toBe(true)
      await new Promise((r) => setTimeout(r, 100))
      expect(answered).toBe(false)
      b.builds[0].resolve({ ok: true })
      expect((await pending).json).toEqual({ ok: true, agent: 'private', created: true })
      const s = await b.state()
      expect('private_agent_ready' in s).toBe(false)
      expect(b.calls).toEqual(['apply:private'])
      expect(b.record().builds).toBeUndefined()
    }
  })
})
