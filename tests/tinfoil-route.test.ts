// wizard-os issue 1623: the fast private model reaches Tinfoil only through the Tinfoil app's attested /api/infer.
import { describe, expect, it } from 'vitest'
import { createTinfoilAppRoute, inferAnswer, inferBody, routerFetch, tinfoilCall } from '../server/tinfoil-route.mjs'
import { decideWithModel, defaultRules, normalizeEvent } from '../server/agent-alerts.mjs'

const sse = (events: any[]) => events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('')
const appRoute = { url: 'http://127.0.0.1:18804/api/infer', model: 'fast-m', key: '', account: 'tinfoil', via: 'tinfoil-app', grant: 'grant-key' }

describe('tinfoil route', () => {
  it('names every Tinfoil call: a tinfoil.sh host, the Tinfoil account, a loopback tinfoil-proxy port', () => {
    expect(tinfoilCall({ url: 'https://inference.tinfoil.sh/v1/chat/completions' })).toBe(true)
    expect(tinfoilCall({ url: 'http://127.0.0.1:3301/v1/chat/completions' })).toBe(true)
    expect(tinfoilCall({ url: 'http://localhost:9000/v1', account: 'Tinfoil' })).toBe(true)
    expect(tinfoilCall({ url: 'https://inference.tinfoil.sh.evil.example/v1' })).toBe(false)
    expect(tinfoilCall({ url: 'http://127.0.0.1:8080/v1/chat/completions' })).toBe(false)
    expect(tinfoilCall({ url: 'https://api.openai.example/v1' })).toBe(false)
    expect(tinfoilCall(null)).toBe(false)
  })

  it('turns one chat request into the app\'s /api/infer body without dropping anything', () => {
    expect(inferBody({ max_tokens: 120, temperature: 0, messages: [{ role: 'system', content: 'rules' }, { role: 'user', content: 'facts' }] }, 'fast-m'))
      .toEqual({ model: 'fast-m', system: 'rules', messages: [{ role: 'user', content: 'facts' }], max_tokens: 120 })
    // A long instruction rides as user turns instead of being cut; tokens stay within the app's cap.
    const long: any = inferBody({ max_tokens: 5000, messages: [{ role: 'system', content: 'r'.repeat(9000) }, { role: 'user', content: 'u' }] }, 'fast-m')
    expect(long.system).toBeUndefined()
    expect(long.messages.map((m: any) => m.content.length)).toEqual([8000, 1000, 1])
    expect(long.max_tokens).toBe(1024)
    expect(inferBody({ messages: [] }, 'm')).toBeNull()
    expect(inferBody({ messages: [{ role: 'user', content: 'x'.repeat(8000 * 17) }] }, 'm')).toBeNull()
  })

  it('reads the done text, and fails on an error event or no done', () => {
    expect(inferAnswer(sse([{ type: 'delta', text: 'a' }, { type: 'done', model: 'fast-m', text: 'ab' }]))).toEqual({ text: 'ab', model: 'fast-m' })
    expect(inferAnswer(sse([{ type: 'delta', text: 'a' }, { type: 'done', model: 'fast-m' }]))).toEqual({ text: 'a', model: 'fast-m' })
    expect(inferAnswer(sse([{ type: 'error', code: 'signed_out' }]))).toBeNull()
    expect(inferAnswer(sse([{ type: 'delta', text: 'a' }]))).toBeNull()
  })

  it('a configured router keeps its own fetch; the app route posts /api/infer with the grant and answers chat-completions JSON', async () => {
    const plain = async () => new Response('{}')
    expect(routerFetch({ url: 'http://agent-x-tinfoil:3301/v1' }, plain as any)).toBe(plain)
    const calls: any[] = []
    const fetchImpl = async (url: string, init: any) => {
      calls.push({ url, init })
      return new Response(sse([{ type: 'done', model: 'fast-m', text: '{"urgent": true, "reason": "Synthetic"}' }]), { headers: { 'Content-Type': 'text/event-stream' } })
    }
    const event = normalizeEvent({ app: 'mail', type: 'mail', item: 'm1', title: 'Synthetic invoice', ask: 'Pay today' })
    const out = await decideWithModel(event, defaultRules(), { router: appRoute, fetchImpl: fetchImpl as any } as any)
    expect(out).toEqual({ urgent: true, reason: 'Synthetic' })
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(appRoute.url)
    expect(calls[0].init.headers['X-Wizard-Grant']).toBe('grant-key')
    expect(calls[0].init.headers.Authorization).toBeUndefined()
    const sent = JSON.parse(calls[0].init.body)
    expect(sent.model).toBe('fast-m')
    expect(Object.keys(sent).sort()).toEqual(['max_tokens', 'messages', 'model', 'system'])
    // A refusal from the app (not connected, enclave check failed) is a failure, never a fallback.
    const refused = async () => new Response('{"type":"error","code":"signed_out"}', { status: 401 })
    await expect(decideWithModel(event, defaultRules(), { router: appRoute, fetchImpl: refused as any } as any)).rejects.toThrow('model 401')
  })

  it('finds the connected Tinfoil app\'s fast model and needs the gateway grant for it', async () => {
    const dir = (await import('node:fs')).mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(), 'tinfoil-route-'))
    const apps = (await import('node:path')).join(dir, 'apps.json')
    ;(await import('node:fs')).writeFileSync(apps, JSON.stringify({ apps: [{ id: 'wizard-tinfoil', name: 'Tinfoil', status: 'running', provides: ['ai-connection', 'tinfoil-api-key', 'private-inference'],
      view: { local: 'http://127.0.0.1:18804/' } }] }))
    const connection = { contract: 'wizard.ai-connection/2', provider: 'tinfoil', status: 'connected', models: [{ id: 'fast-m', tier: 'fast', abilities: ['text'] }] }
    const fetchImpl = async () => new Response(JSON.stringify(connection), { headers: { 'Content-Type': 'application/json' } })
    const withGrant = createTinfoilAppRoute({ appsJsonPath: apps, grant: () => 'grant-key', fetchImpl: fetchImpl as any } as any)
    expect(withGrant.current()).toBeNull()
    await withGrant.refresh()
    const route = withGrant.current()
    expect(route?.via).toBe('tinfoil-app')
    expect(route?.model).toBe('fast-m')
    expect(route?.grant).toBe('grant-key')
    expect(String(route?.url)).toMatch(/\/api\/infer$/u)
    const noGrant = createTinfoilAppRoute({ appsJsonPath: apps, grant: () => '', fetchImpl: fetchImpl as any } as any)
    await noGrant.refresh()
    expect(noGrant.current()).toBeNull()
  })
})
