// wizard-os issue 1623, end to end over HTTP with the real Tinfoil app discovery (apps.json + the gateway grant file):
// a fast_router set to bare inference.tinfoil.sh is never called; the private router is the Tinfoil app's /api/infer.
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createWizardServer, listen } from '../server/service.mjs'

const servers: Server[] = []
const schedulers: any[] = []
afterEach(async () => {
  for (const s of schedulers.splice(0)) s?.stop?.()
  for (const s of servers.splice(0)) await new Promise((r) => s.close(() => r(undefined)))
})

const OPTIONS = { provider: 'anthropic', model: 'claude-opus-5-5', providers: [{ slug: 'anthropic', name: 'Claude', authenticated: true, models: ['claude-opus-5-5'] }] }
const GRANT = 'tinfoil-grant-' + 'x'.repeat(40)

async function box({ connected = true } = {}) {
  const json = (res: any, v: unknown, s = 200) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v)) }
  const main = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const p = new URL(req.url ?? '/', 'http://x').pathname
      if (p === '/health') return json(res, { status: 'ok' })
      if (p === '/api/model/options') return json(res, OPTIONS)
      if (p === '/api/sessions') return json(res, { data: [] })
      json(res, {}, 404)
    })
  })
  servers.push(main)
  const mainAddress = await listen(main) as import('node:net').AddressInfo
  const seen = { infer: 0, grants: [] as string[], tinfoilHost: 0 }
  // The Tinfoil app: wizard.ai-connection/2 status, and /api/infer for a granted caller (SSE delta/done).
  const app = createServer((req, res) => {
    let b = ''
    req.on('data', (c) => { b += c })
    req.on('end', () => {
      const p = new URL(req.url ?? '/', 'http://x').pathname
      if (p === '/api/connection') {
        return json(res, connected
          ? { contract: 'wizard.ai-connection/2', provider: 'tinfoil', status: 'connected', models: [{ id: 'fast-m', tier: 'fast', abilities: ['text'] }] }
          : { contract: 'wizard.ai-connection/2', provider: 'tinfoil', status: 'signed_out', error: { code: 'signed_out' } })
      }
      if (p === '/api/infer' && req.method === 'POST') {
        seen.infer += 1
        seen.grants.push(String(req.headers['x-wizard-grant'] || ''))
        if (req.headers['x-wizard-grant'] !== GRANT) return json(res, { type: 'error', code: 'provider_error' }, 403)
        const body = JSON.parse(b)
        const said = body.messages.at(-1).content
        const text = JSON.stringify({ route: 'agent', summary: 'x', personal: /Messenger/u.test(said) })
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        return res.end(`event: done\ndata: ${JSON.stringify({ type: 'done', model: body.model, text })}\n\n`)
      }
      json(res, {}, 404)
    })
  })
  servers.push(app)
  const appPort = (await listen(app) as import('node:net').AddressInfo).port
  const dir = mkdtempSync(join(tmpdir(), 'tinfoil-route-http-'))
  mkdirSync(join(dir, 'agents'), { recursive: true })
  mkdirSync(join(dir, 'grants'), { recursive: true })
  writeFileSync(join(dir, 'grants', 'agent-service.json'), JSON.stringify({ outgoing: { 'wizard-tinfoil': GRANT } }))
  chmodSync(join(dir, 'grants', 'agent-service.json'), 0o600)
  writeFileSync(join(dir, 'apps.json'), JSON.stringify({ schema: 1, apps: [
    { id: 'messenger', name: 'Messenger', status: 'running', privacy: 'private', view: { url: '/messenger/' }, mcp: { url: 'http://messenger/mcp' } },
    { id: 'wizard-tinfoil', name: 'Tinfoil', status: 'running', provides: ['ai-connection', 'tinfoil-api-key', 'private-inference'], view: { local: `http://127.0.0.1:${appPort}/` } },
  ] }))
  // Settings name bare Tinfoil: plain HTTPS, no enclave check. It must never be called.
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ fast_router: { account: 'tinfoil', endpoint: 'https://inference.tinfoil.sh/v1/chat/completions', model: 'glm-5-3' } }))
  const fetchImpl = async (url: any, init: any) => {
    if (String(url).includes('tinfoil.sh')) { seen.tinfoilHost += 1; return new Response('{}', { status: 500 }) }
    return fetch(url, init)
  }
  const svc = createWizardServer({
    upstreamOrigin: `http://127.0.0.1:${mainAddress.port}`, hermesKey: 'fixture-key', requireAccess: false, agentBridge: false,
    appsJsonPath: join(dir, 'apps.json'), settingsPath: join(dir, 'settings.json'), wizardOsHome: dir, fetchImpl,
    agentRuntime: { apply: async () => ({ ok: true }), start: async () => ({ ok: true }), stop: async () => ({ ok: true }) },
    schedulerStatePath: join(dir, 'schedules.sqlite'), schedulerIntervalMs: 3_600_000, followThrough: false, agentBasePort: 47991, runQueue: false,
    agentInboxStatePath: join(dir, 'state', 'agent-inbox.json'),
    pagesRoot: join(dir, 'Pages'), pagesGitDir: join(dir, 'pages-history.git'), pagesWatch: false,
  }) as Server & { scheduler?: any }
  servers.push(svc)
  schedulers.push(svc.scheduler)
  const base = `http://127.0.0.1:${(await listen(svc) as import('node:net').AddressInfo).port}`
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: r.status, json: await r.json().catch(() => null) as any }
  }
  expect((await call('POST', '/wizard/v1/private-mode/on', { apps: ['messenger'] })).status).toBe(200)
  const route = async (text: string) => (await call('POST', '/wizard/v1/route', { text, apps: [] })).json
  return { route, seen }
}

describe('fast private model through the Tinfoil app (wizard-os issue 1623)', () => {
  it('bare inference.tinfoil.sh in settings goes to the Tinfoil app\'s /api/infer with the grant, never to Tinfoil directly', async () => {
    const b = await box()
    let r: any = null
    for (let i = 0; i < 30 && !(r?.cmd?.chosen_by === 'private_label'); i++) {
      r = await b.route('What did Sam say in Messenger yesterday')
      if (r?.cmd?.chosen_by !== 'private_label') await new Promise((ok) => setTimeout(ok, 100))
    }
    expect(r.cmd).toMatchObject({ route: 'agent', chosen_by: 'private_label', summary: 'What did Sam say in Messenger yesterday' })
    expect(r.model).toBe('fast-m')
    expect(b.seen.infer).toBeGreaterThan(0)
    expect(new Set(b.seen.grants)).toEqual(new Set([GRANT]))
    expect(b.seen.tinfoilHost).toBe(0)
  })

  it('Tinfoil app not connected: no model at all (fails closed), rules decide, Tinfoil never called directly', async () => {
    const b = await box({ connected: false })
    await new Promise((ok) => setTimeout(ok, 300))
    const r = await b.route('What did Sam say in Messenger yesterday')
    expect(r.cmd.chosen_by).toBe('rules_only')
    expect(b.seen.infer).toBe(0)
    expect(b.seen.tinfoilHost).toBe(0)
  })
})
