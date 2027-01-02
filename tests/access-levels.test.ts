// Access levels (issue 1089): the owner picks an AI per level, and the level alone decides what the agent can reach.
// Switch `wizard/access-levels` (Look file) or option accessLevels (env WIZARD_ACCESS_LEVELS), off by default.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createWizardServer, listen } from '../server/service.mjs'
import { createRepairs } from '../server/repairs.mjs'
import { openStateStore } from '../server/agent-bridge.mjs'

const servers: Server[] = []
afterEach(async () => { for (const s of servers.splice(0)) await new Promise((r) => s.close(() => r(undefined))) })

const MAIL = { id: 'wizard-mail', name: 'Mail', status: 'running', view: { url: '/mail/' }, mcp: { url: 'http://mail/mcp' }, agent_binding: true }
const ACCOUNTS = { accounts: true, main: { account: 'wizard-app-access' }, agents: {}, levels: {
  'app-access': { account: 'wizard-app-access' }, 'no-app-access': { account: 'wizard-no-app-access' }, 'machine-access': { account: 'wizard-machine-access' } } }
const PLAIN = { accounts: false, main: { account: null }, agents: {}, levels: {} }
const CLAUDE = 'claude-subscription-directsdk-experimental'

async function json(server: Server) { servers.push(server); return (await listen(server) as import('node:net').AddressInfo).port }
const reply = (answer: (path: string) => unknown) => createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(answer(new URL(req.url ?? '/', 'http://x').pathname))) })

async function box({ on = true, status = PLAIN as any, tinfoil = false, failing = false, retry = 30_000, dir = mkdtempSync(join(tmpdir(), 'levels-')) }: { retry?: number, failing?: boolean, on?: boolean | null, status?: any, tinfoil?: boolean, dir?: string } = {}) {
  const main = { provider: CLAUDE, model: 'claude-opus-5.5' }, calls: [string, unknown][] = [], broken = { on: failing, wait: null as Promise<void> | null }
  const hermes = await json(reply((path) => path === '/api/model/options' ? { ...main, providers: [
    { slug: 'openai-codex', name: 'ChatGPT', authenticated: true, models: ['gpt-6-mini', 'gpt-6-sol'] },
    { slug: CLAUDE, name: 'Claude', authenticated: true, models: ['claude-haiku-5', 'claude-opus-5.5'] },
    { slug: 'openrouter', name: 'OpenRouter', authenticated: false, models: ['x'] },
  ] } : path === '/api/sessions' ? { data: [] } : { status: 'ok' }))
  const proxy = tinfoil ? await json(reply(() => ({ contract: 'wizard.ai-connection/2', provider: 'tinfoil', status: 'connected', error: null, privateModels: ['glm-5-3'], models: [{ id: 'glm-5-3', label: 'GLM', tier: 'standard', abilities: ['text'] }] }))) : 0
  mkdirSync(join(dir, 'agents'), { recursive: true })
  writeFileSync(join(dir, 'apps.json'), JSON.stringify({ schema: 1, apps: [MAIL, ...(tinfoil ? [{ id: 'wizard-tinfoil', name: 'Tinfoil', status: 'running', provides: ['ai-connection', 'tinfoil-api-key', 'private-inference'], view: { local: `http://127.0.0.1:${proxy}/` } }] : [])] }))
  const runtime = {
    apply: async (id: string) => { calls.push(['apply', id]); if (broken.wait) { await broken.wait; return { ok: true } } if (broken.on) throw Object.assign(new Error('x'), { code: 'runtime_failed' }); return { ok: true } }, start: async () => ({ ok: true }), stop: async () => ({ ok: true }),
    repair: async (payload: unknown) => { calls.push(['repair', payload]); return { ok: true, output: 'fine' } },
    access: async (action: string, payload: any) => { calls.push([action, payload]); if (action === 'main-model') Object.assign(main, payload); return action === 'status' ? (typeof status === 'function' ? status() : status) : { ok: true } },
  }
  const svc = createWizardServer({
    upstreamOrigin: `http://127.0.0.1:${hermes}`, hermesKey: 'fixture-key', requireAccess: false, agentBridge: false, runQueue: false, followThrough: false,
    appsJsonPath: join(dir, 'apps.json'), settingsPath: join(dir, 'settings.json'), wizardOsHome: dir, agentRuntime: runtime, agentBasePort: 47890,
    agentGatewayUrl: 'http://gateway/wizard/mcp', pagesRoot: join(dir, 'Pages'), pagesGitDir: join(dir, 'pages.git'), pagesWatch: false, accessLevels: on ?? undefined, accountsRetryMs: retry,
  })
  const base = `http://127.0.0.1:${await json(svc)}`
  await (svc as any).agentHarnessesReady
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: r.status, json: await r.json().catch(() => null) as any }
  }
  const pick = (level: string, ai: string, more = {}) => call('POST', '/wizard/v1/access-levels', { level, ai, ...more })
  const state = async () => Object.fromEntries((await call('GET', '/wizard/v1/access-levels')).json.levels.map((l: any) => [l.level, l])) as any
  const record = (id: string) => JSON.parse(readFileSync(join(dir, 'agents', id, 'agent.json'), 'utf8'))
  const config = (id: string) => readFileSync(join(dir, 'agents', id, 'managed', 'config.yaml'), 'utf8')
  return { dir, call, pick, state, record, config, calls, main, broken }
}

describe('access levels (issue 1089)', () => {
  it('switch off: one answer, no write, nothing new in the agent options', async () => {
    const b = await box({ on: null })
    expect((await b.call('GET', '/wizard/v1/access-levels')).json).toEqual({ schema: 'wizard.access-levels/1', on: false })
    expect((await b.pick('no-app-access', 'claude')).json).toMatchObject({ error: 'access_levels_off' })
    expect((await b.call('GET', '/wizard/v1/agents')).json.agents.map((a: any) => a.id)).toEqual(['hermes'])
    expect((await b.call('GET', '/wizard/v1/agent-options')).json.providers.map((p: any) => p.id)).toEqual(['tinfoil', 'openai-codex'])
    expect((await b.call('POST', '/wizard/v1/agents', { label: 'Extra', model: { provider: 'openai-codex', model: 'gpt-6-sol' } })).status).toBe(201)
    expect(b.record('extra')).not.toHaveProperty('access')
    expect(b.record('extra').runtime).not.toHaveProperty('isolation')
  })

  it('names the AI in use, what the others would start with, and only what is connected', async () => {
    const b = await box()
    const s = await b.state()
    expect(s['app-access']).toMatchObject({ agent: 'hermes', ai: { id: 'claude', name: 'Claude', private: false }, model: 'claude-opus-5.5', kept_by: 'shared' })
    expect(s['app-access'].choices.map((c: any) => c.id)).toEqual(['chatgpt', 'claude'])
    expect(s['no-app-access']).toMatchObject({ agent: null, ai: null, starts_with: { id: 'claude' }, kept_by: 'container' })
    expect((await b.pick('no-app-access', 'tinfoil')).json).toMatchObject({ error: 'ai_not_connected' })
    expect((await (await box({ tinfoil: true })).state())['machine-access'].choices).toContainEqual({ id: 'tinfoil', name: 'Tinfoil', private: true })
  })

  it('the assistant changes AI through Hermes itself; its apps stay', async () => {
    const b = await box()
    const apps = (await b.call('GET', '/wizard/v1/apps/wizard-mail/agents')).json
    expect((await b.pick('app-access', 'chatgpt')).status).toBe(200)
    expect(b.calls).toContainEqual(['main-model', { provider: 'openai-codex', model: 'gpt-6-sol' }])   // not the mini
    expect((await b.state())['app-access'].ai.id).toBe('chatgpt')
    expect((await b.call('GET', '/wizard/v1/apps/wizard-mail/agents')).json).toEqual(apps)
  })

  it('an endpoint the owner typed into Hermes is never written over', async () => {
    const b = await box()
    b.main.provider = 'custom'
    expect((await b.pick('app-access', 'chatgpt')).json).toMatchObject({ error: 'ai_set_in_hermes' })
    expect(b.calls.some(([name]) => name === 'main-model')).toBe(false)
  })

  for (const level of ['no-app-access', 'machine-access']) it(`${level}: a new AI changes the model and nothing else`, async () => {
    const b = await box({ tinfoil: true })
    expect((await b.pick(level, 'claude')).status).toBe(200)
    const before = b.record(level), config = b.config(level)
    expect(before).toMatchObject({ access: level, privacy: 'standard', model: { provider: 'anthropic', model: 'claude-opus-5-5' }, runtime: { isolation: 'level' },
      permissions: { files: 'own', wizard_apps: [], agent_apps: [], other_agents: 'none' } })
    for (const ai of ['chatgpt', 'tinfoil', 'claude']) {
      expect((await b.pick(level, ai)).status).toBe(200)
      const { model: _, ...kept } = before, { model, ...now } = b.record(level)
      expect(now).toEqual(kept)
      expect({ chatgpt: 'openai-codex', tinfoil: 'tinfoil', claude: 'anthropic' }[ai]).toBe(model.provider)
    }
    expect(b.config(level)).toBe(config)
    expect((await b.call('GET', '/wizard/v1/agents')).json.agents.filter((a: any) => a.access === level)).toHaveLength(1)
    expect(config.includes('wizard:')).toBe(level === 'machine-access')   // the gateway, for the repairs alone
  })

  it('an AI whose start failed is tried again by the same tap, and by the next start of the Service', async () => {
    const b = await box(), applies = () => b.calls.filter(([name]) => name === 'apply').length
    const settled = () => new Promise((r) => setTimeout(r, 100))   // `starting` also covers a grace after the start itself
    await b.pick('no-app-access', 'claude')
    await expect.poll(applies).toBe(1)
    await settled()
    await b.pick('no-app-access', 'claude')
    expect(applies()).toBe(1)   // it runs on it already
    b.broken.on = true
    await b.pick('no-app-access', 'chatgpt')
    await expect.poll(applies).toBe(2)
    await settled()
    await b.pick('no-app-access', 'chatgpt')
    await expect.poll(applies).toBe(3)
    await settled()
    await new Promise((r) => servers.pop()!.close(() => r(undefined)))
    const again = await box({ dir: b.dir })
    await expect.poll(() => again.calls.filter(([name]) => name === 'apply')).toEqual([['apply', 'no-app-access']])
    await again.pick('no-app-access', 'chatgpt')
    expect(again.calls.filter(([name]) => name === 'apply')).toHaveLength(1)
  })

  it('a new AI on an agent made long ago is starting, not failed; one that fell over is started again by the same tap', async () => {
    const b = await box(), applies = () => b.calls.filter(([name]) => name === 'apply').length
    const service = join(b.dir, 'agents', 'no-app-access', 'service-state.json')
    const longAgo = async () => { writeFileSync(service, JSON.stringify({ ...JSON.parse(readFileSync(service, 'utf8')), started_at: Date.now() - 3_600_000 })); await new Promise((r) => setTimeout(r, 3100)) }   // past the 3 s status cache
    await b.pick('no-app-access', 'claude')
    await expect.poll(() => existsSync(join(b.dir, 'agents', 'no-app-access', '.harness-apply-pending'))).toBe(false)
    await longAgo()
    expect((await b.state())['no-app-access'].status).toBe('error')   // nothing answers on its address here
    await b.pick('no-app-access', 'chatgpt')
    await expect.poll(applies).toBe(2)
    await new Promise((r) => setTimeout(r, 100))
    expect((await b.state())['no-app-access'].status).toBe('starting')
    await b.pick('no-app-access', 'chatgpt')
    expect(applies()).toBe(2)   // on its way: no second start
    await longAgo()
    await b.pick('no-app-access', 'chatgpt')
    await expect.poll(applies).toBe(3)
  }, 20_000)

  it('a first start or a move that failed is tried again by itself', async () => {
    const b = await box({ retry: 20 }), applies = () => b.calls.filter(([name]) => name === 'apply').length
    b.broken.on = true
    await b.pick('no-app-access', 'claude')
    await expect.poll(applies).toBeGreaterThan(2)
    b.broken.on = false
    const pending = (dir: string, id: string) => existsSync(join(dir, 'agents', id, '.harness-apply-pending'))
    await expect.poll(() => pending(b.dir, 'no-app-access')).toBe(false)

    const before = await box({ on: null })
    await before.call('POST', '/wizard/v1/agents', { label: 'Old', model: { provider: 'openai-codex', model: 'gpt-6-sol' } })
    await new Promise((r) => servers.pop()!.close(() => r(undefined)))
    const moved = await box({ dir: before.dir, status: ACCOUNTS, retry: 20, failing: true })
    expect([moved.record('old').access, pending(moved.dir, 'old')]).toEqual(['app-access', true])
    moved.broken.on = false
    await expect.poll(() => pending(moved.dir, 'old')).toBe(false)
  })

  it('two quick picks: the first start that works does not hide that the second failed', async () => {
    const b = await box()
    await b.pick('no-app-access', 'claude')
    await expect.poll(() => existsSync(join(b.dir, 'agents', 'no-app-access', '.harness-apply-pending'))).toBe(false)
    let first: () => void = () => {}
    b.broken.wait = new Promise<void>((r) => { first = r })
    await b.pick('no-app-access', 'chatgpt')
    await expect.poll(() => b.calls.filter(([name]) => name === 'apply').length).toBe(2)
    b.broken.wait = null; b.broken.on = true
    await b.pick('no-app-access', 'claude')
    first()
    await new Promise((r) => setTimeout(r, 100))
    expect(existsSync(join(b.dir, 'agents', 'no-app-access', '.harness-apply-pending'))).toBe(true)
  })

  it('a helper from before the levels is not asked to make one', async () => {
    const b = await box({ status: () => { throw Object.assign(new Error('x'), { code: 'not_found' }) } })
    expect((await b.state())['no-app-access']).toMatchObject({ unavailable: 'runtime_unavailable' })
    expect(await b.pick('no-app-access', 'claude')).toMatchObject({ status: 503, json: { error: 'runtime_unavailable' } })
    expect(existsSync(join(b.dir, 'agents', 'no-app-access'))).toBe(false)
  })

  it('no way around a level without apps', async () => {
    const b = await box()
    await b.pick('no-app-access', 'claude')
    const closed = { status: 409, json: { error: 'access_level_closed' } }
    const agent = '/wizard/v1/agents/no-app-access'
    expect(await b.call('PATCH', agent, { permissions: { wizard_apps: ['wizard-mail'] } })).toMatchObject(closed)
    expect(await b.call('PATCH', agent, { permissions: { other_agents: 'read' } })).toMatchObject(closed)
    expect(await b.call('PATCH', agent, { permissions: { files: 'shared-read' } })).toMatchObject(closed)
    expect((await b.call('PATCH', agent, { access: 'app-access' })).json).toMatchObject({ error: 'access_fixed' })
    expect(await b.call('PUT', '/wizard/v1/apps/wizard-mail/agents', { agents: ['hermes', 'no-app-access'] })).toMatchObject(closed)
    expect(await b.call('PUT', '/wizard/v1/apps/wizard-mail/binding', { agent: 'no-app-access' })).toMatchObject(closed)
    expect(await b.call('POST', '/wizard/v1/agent-grants', { reader: 'no-app-access', source: 'hermes' })).toMatchObject(closed)
    expect((await b.call('POST', '/wizard/v1/agents', { label: 'X', access: 'machine-access', model: { provider: 'anthropic', model: 'claude-opus-5-5' } })).json).toMatchObject({ error: 'access_fixed' })
    expect((await b.call('GET', '/wizard/v1/apps/wizard-mail/agents')).json.agents.map((a: any) => a.id)).toEqual(['hermes'])
  })

  it('a sealed private agent is no level and still refuses Claude and ChatGPT', async () => {
    const b = await box({ tinfoil: true })
    expect((await b.call('POST', '/wizard/v1/agents', { label: 'Sealed', permissions: { preset: 'private' }, model: { provider: 'tinfoil', model: 'glm-5-3' } })).status).toBe(201)
    for (const provider of ['anthropic', 'openai-codex']) expect((await b.call('PATCH', '/wizard/v1/agents/sealed', { model: { provider, model: provider === 'anthropic' ? 'claude-opus-5-5' : 'gpt-6-sol' } })).status).toBe(409)
    writeFileSync(join(b.dir, 'settings.json'), JSON.stringify({ agents: { default_agent_id: 'sealed' } }))
    const s = (await b.call('GET', '/wizard/v1/access-levels')).json
    expect(s.levels[0].agent).toBe('hermes')
    expect(s.private_agents).toEqual([{ id: 'sealed', label: 'Sealed' }])
  })

  it('a box with separate accounts: every extra agent gets a level, also one made before, and only a real account is named', async () => {
    const before = await box({ on: null })
    await before.call('POST', '/wizard/v1/agents', { label: 'Old', model: { provider: 'openai-codex', model: 'gpt-6-sol' } })
    await new Promise((r) => servers.pop()!.close(() => r(undefined)))
    const b = await box({ dir: before.dir, status: ACCOUNTS })
    expect(b.record('old')).toMatchObject({ access: 'app-access', runtime: { isolation: 'level' } })
    expect(b.calls).toContainEqual(['apply', 'old'])
    await b.call('POST', '/wizard/v1/agents', { label: 'Fresh', model: { provider: 'openai-codex', model: 'gpt-6-sol' } })
    expect(b.record('fresh')).toMatchObject({ access: 'app-access', runtime: { isolation: 'level' } })
    expect((await b.state())['no-app-access'].kept_by).toBe('account')
    await b.pick('no-app-access', 'claude')
    expect((await b.state())['no-app-access'].kept_by).toBe('container')   // the helper has not seen it run as the account
    expect((await b.state())['app-access'].kept_by).toBe('account')
  })

  it('a helper that does not answer yet is asked again, and agents made meanwhile then move', async () => {
    let up = false
    const b = await box({ status: () => { if (!up) throw Object.assign(new Error('x'), { code: 'runtime_unreachable' }); return ACCOUNTS }, retry: 20 })
    expect((await b.call('POST', '/wizard/v1/agents', { label: 'Early', model: { provider: 'openai-codex', model: 'gpt-6-sol' } })).status).toBe(201)
    expect(b.record('early')).not.toHaveProperty('access')
    up = true
    await expect.poll(() => b.record('early').access).toBe('app-access')
    await expect.poll(() => b.calls.filter(([name]) => name === 'apply').length).toBeGreaterThan(1)
  })

  it("only the owner's own page", async () => {
    const b = await box()
    expect((await b.call('GET', '/wizard/v1/access-levels', undefined, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await b.call('POST', '/wizard/v1/access-levels', { level: 'no-app-access', ai: 'claude' }, { Origin: 'http://evil.example' })).status).toBe(403)
    expect(existsSync(join(b.dir, 'agents', 'no-app-access'))).toBe(false)
  })
})

describe('repairs (issue 1089)', () => {
  it("the card's route is the owner's own page, answers one repair once, and is closed while the switch is off", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'repair-route-')), id = `repair_${'a1'.repeat(12)}`, path = `/wizard/v1/repairs/${id}`
    writeFileSync(join(dir, 'repairs.json'), JSON.stringify({ schema: 1, repairs: [{ id, agent: 'machine-access', command: 'restart', app: 'wizard-mail', status: 'waiting', at: Date.now() }] }))
    const off = await box({ dir, on: null })
    expect((await off.call('GET', path)).status).toBe(404)
    const b = await box({ dir })
    expect(await b.call('GET', path)).toMatchObject({ status: 200, json: { id, command: 'restart', app: 'wizard-mail', status: 'waiting' } })
    for (const headers of [{ 'sec-fetch-site': 'cross-site' }, { Origin: 'http://evil.example' }]) expect((await b.call('POST', path, { approve: true }, headers)).status).toBe(403)
    expect((await b.call('POST', path, { approve: 'yes' })).status).toBe(400)
    expect((await b.call('GET', '/wizard/v1/repairs/nope')).status).toBe(404)
    expect((await b.call('DELETE', path)).status).toBe(405)
    expect(b.calls.filter(([name]) => name === 'repair')).toEqual([])
    expect((await b.call('POST', path, { approve: true })).json).toMatchObject({ status: 'running' })
    expect((await b.call('POST', path, { approve: true })).status).toBe(409)
    await expect.poll(async () => (await b.call('GET', path)).json.status).toBe('done')
    expect(b.calls.filter(([name]) => name === 'repair')).toEqual([['repair', { command: 'restart', app: 'wizard-mail' }]])
  })

  const make = (more = {}) => {
    const ran: unknown[] = []
    const repairs = createRepairs({ on: () => true, mayUse: (id: string) => id === 'machine-access', run: async (r: unknown) => { ran.push(r); return { ok: true, output: 'fine' } }, ...more })
    const ask = async (args: unknown, agent = 'machine-access') => (await repairs.call('wizard_repair', args as any, agent))!
    return { ran, repairs, ask }
  }
  const idOf = (r: any) => /repair_[a-f0-9]{24}/u.exec(r.content[0].text)![0]

  it('looks at once; changes wait for the owner and run once', async () => {
    const { ran, repairs, ask } = make()
    expect((await ask({ command: 'doctor' })).content[0].text).toBe('fine')
    const id = idOf(await ask({ command: 'restart', app: 'wizard-mail' }))
    expect(ran).toEqual([{ command: 'doctor' }])
    expect(repairs.view(id)).toMatchObject({ status: 'waiting', app: 'wizard-mail' })
    expect(repairs.answer(id, true).status).toBe('running')
    expect(() => repairs.answer(id, true)).toThrow('already_answered')
    await new Promise((r) => setTimeout(r, 5))
    expect(ran).toEqual([{ command: 'doctor' }, { command: 'restart', app: 'wizard-mail' }])
    expect(JSON.parse((await ask({ request: id })).content[0].text)).toMatchObject({ status: 'done', output: 'fine' })
  })

  it('a no, an hour, another agent, or anything off the list runs nothing', async () => {
    let now = 1
    const { ran, repairs, ask } = make({ now: () => now })
    const no = idOf(await ask({ command: 'stop', app: 'wizard-mail' })), late = idOf(await ask({ command: 'start-all' }))
    expect(repairs.answer(no, false).status).toBe('declined')
    now += 61 * 60_000
    expect(() => repairs.answer(late, true)).toThrow('already_answered')
    expect(repairs.view(late).status).toBe('expired')
    for (const args of [{ command: 'install', app: 'x' }, { command: 'restart' }, { command: 'restart', app: '../x' }, { command: 'doctor', app: 'x' }, { command: 'start-all', force: true }]) expect((await ask(args)).isError).toBe(true)
    expect((await ask({ command: 'doctor' }, 'hermes')).isError).toBe(true)
    expect(ran).toEqual([])
  })

  it('a repair cut off by a restart is not called done', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'repairs-')), 'repairs.json')
    const first = make({ path, run: () => new Promise(() => {}) })
    const id = idOf(await first.ask({ command: 'start-all' }))
    first.repairs.answer(id, true)
    expect(make({ path }).repairs.view(id)).toMatchObject({ status: 'failed' })
  })
})

describe("a level agent's pages come through the runtime helper (issue 1089)", () => {
  const pages: Record<string, string> = { 'wiki/a.md': 'one', 'wiki/api-keys.md': 'never', 'wiki/deep/b.md': 'two', 'skills/x/SKILL.md': 'skill' }
  const asked: any[] = []
  const registry = { stateHome: () => { throw new Error('not read here') }, stateReader: () => async (payload: any) => {
    asked.push(payload)
    if (payload.list) return { entries: Object.keys(pages).filter((p) => p.startsWith(`${payload.path}/`)), truncated: false, texts: payload.texts ? pages : {} }
    if (!(payload.path in pages)) throw Object.assign(new Error('missing'), { code: payload.path.includes('big') ? 'too_large' : 'missing' })
    return { text: pages[payload.path] }
  } }

  it('lists and reads with the same names, rules and errors as a home it can open', async () => {
    const notes = await openStateStore(registry, 'x', { folder: 'wiki', all: true })
    expect(notes.list('wiki')).toEqual({ entries: ['a.md', 'deep/b.md'], truncated: false })
    expect(notes.text('wiki/deep/b.md')).toBe('two')
    expect((await openStateStore(registry, 'x', { folder: 'skills' })).list('skills', true).entries).toEqual(['x'])
    const store = await openStateStore(registry, 'x', { texts: ['wiki/none.md', 'wiki/big.md'] })
    expect(() => store.text('wiki/none.md')).toThrow(expect.objectContaining({ code: 'ENOENT' }))
    expect(() => store.text('wiki/big.md')).toThrow('agent.too_large')
    asked.length = 0
    await expect(openStateStore(registry, 'x', { texts: ['../state.db'] })).rejects.toThrow('agent.path_refused')
    expect(asked).toEqual([])
  })
})
