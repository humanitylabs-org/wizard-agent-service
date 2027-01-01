// Credential requests as a card in chat (secret-drop issue 3): the real Service and its gateway with a stand-in Secret Drop.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fakeSecretDrop, hpkeOpen, keyPair } from '../qa/agent-parity/fake-secret-drop.mjs'
import { hpkeSeal } from '../server/hpke-seal.mjs'
import { createSecretRequests } from '../server/secret-requests.mjs'
import { createWizardServer } from '../server/service.mjs'

const GATEWAY = 'fixture-secret-requests-gateway', SUITE = 'HPKE-base/DHKEM-X25519-HKDF-SHA256/HKDF-SHA256/AES-256-GCM'
const closers: (() => unknown)[] = []
let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'secret-requests-'))
  for (const name of ['HOME', 'HERMES_HOME', 'WIZARD_OS_HOME', 'pages']) mkdirSync(join(root, name))
  for (const name of ['HOME', 'HERMES_HOME', 'WIZARD_OS_HOME']) vi.stubEnv(name, join(root, name))
})
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  vi.unstubAllEnvs(); vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})
const drop = async (more = {}) => { const made = await fakeSecretDrop(more); closers.push(made.close); return made }
const sealValue = (agent: any, info: string, value: string) => {
  const blob = hpkeSeal(agent.publicRaw, info, value)
  return { version: 1, suite: SUITE, enc: blob.subarray(0, 32).toString('base64url'), ct: blob.subarray(32).toString('base64url') }
}
const said = (result: any) => JSON.parse(result.content[0].text)
const sealedIn = (made: any) => / --sealed=(\S+)/.exec(made.accept_command)![1]

it('seals what the agent\'s client opens (RFC 9180; the fixed block was sealed by Python `cryptography`)', () => {
  const agent = keyPair(Buffer.from(Array.from({ length: 32 }, (_, i) => i)) as any)
  const block = ['zruEXEVUtNfuVdQ6YJkT', 'pK3z7NAekXcHEMxBG_m5', '53P6jt_IrZoCu_7DlPRN', '32RhmxSLmvrm9LcT1ee5', 'iI6_cZI'].join('')
  expect(hpkeOpen(agent, 'wizard-secret-drop/v1|x|DUMMY_API_KEY', block)).toBe('dummy-from-python')
  expect(hpkeOpen(agent, 'a', hpkeSeal(agent.publicRaw, 'a', 'x'.repeat(5000)).toString('base64url'))).toBe('x'.repeat(5000))
  expect(() => hpkeOpen(agent, 'b', hpkeSeal(agent.publicRaw, 'a', 'x').toString('base64url'))).toThrow()
})

it('takes a request from the gateway to the owner\'s card and back, only while the switch is on', async () => {
  const relay = await drop(), agent = keyPair(), appsJsonPath = join(root, 'apps.json')
  writeFileSync(appsJsonPath, JSON.stringify({ apps: [relay.app] }))
  const printed = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  const server: any = createWizardServer({ requireAccess: false, upstreamOrigin: 'http://127.0.0.1:9', appsJsonPath, wizardOsHome: root, pagesRoot: join(root, 'pages'), pagesGitDir: join(root, 'pages.git'), pagesWatch: false,
    mcpToken: GATEWAY, bridgeWriteSkills: false, followThrough: false, requireJoinedDelegationCapability: false })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  closers.push(() => new Promise((resolve) => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`, json = { 'content-type': 'application/json' }
  const rpc = async (method: string, params = {}) => (await (await fetch(`${base}/wizard/mcp`, { method: 'POST', headers: { ...json, authorization: ['Bearer', GATEWAY].join(' ') }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result
  const listed = async () => (await rpc('tools/list')).tools.some((t: any) => t.name === 'wizard_secret_request')
  const ask = (args = {}) => rpc('tools/call', { name: 'wizard_secret_request', arguments: { key: 'DUMMY_API_KEY', label: 'Dummy key', public_key: agent.publicRaw.toString('base64url'), ...args } })
  const card = (id: string, init = {}) => fetch(`${base}/wizard/v1/secret-requests/${id}`, init)
  const post = (id: string, body: unknown, headers = {}) => card(id, { method: 'POST', headers: { ...json, origin: base, ...headers }, body: JSON.stringify(body) })
  let version: string | null = null
  const turn = async (on: boolean) => {
    const saved = await fetch(`${base}/wizard/v1/pages/wizard-look/look.json`, { method: 'PUT', headers: { ...json, origin: base }, body: JSON.stringify({ text: JSON.stringify({ version: 1, tweaks: { 'wizard/chat-secret-requests': { on } } }), version }) })
    version = (await saved.json()).version
  }

  expect(await listed()).toBe(false)
  expect((await ask()).isError).toBe(true)
  expect(relay.requests.size).toBe(0)

  await turn(true)
  expect(await listed()).toBe(true)
  const result = await ask(), made = said(result)
  expect(made.reply_line).toBe(`[WIZARD_ACTION_V1]{"app":"secret-drop","id":"${made.request_id}"}[/WIZARD_ACTION_V1]`)
  for (const secret of relay.secrets) expect(result.content[0].text).not.toContain(secret)
  expect(hpkeOpen(agent, `wizard-secret-drop/v1/pickup|${made.request_id}`, sealedIn(made))).toBe(relay.secrets[1])
  expect(made.accept_command).toContain(`--relay ${relay.origin} --relay http://secret-drop:8792 `)
  expect((await ask({ requester: 'WizardOS' })).isError).toBe(true) // the name is never the agent's to choose

  const shown = await (await card(made.request_id)).json()
  expect(shown).toMatchObject({ key: 'DUMMY_API_KEY', label: 'Dummy key', status: 'pending', requester: relay.requests.get(made.request_id).requester })
  for (const secret of relay.secrets) expect(JSON.stringify(shown)).not.toContain(secret)
  expect((await card('0'.repeat(64))).status).toBe(404)
  const file = join(root, 'secret-requests.json')
  expect(statSync(file).mode & 0o077).toBe(0)

  const sealed = sealValue(agent, shown.info, 'dummy-value-123')
  expect((await post(made.request_id, { value: 'dummy-value-123' })).status).toBe(400)
  expect((await post(made.request_id, sealed, { origin: 'https://evil.test' })).status).toBe(403)
  expect(relay.requests.get(made.request_id).status).toBe('pending')
  const sent = await post(made.request_id, sealed)
  expect([sent.status, (await sent.json()).status]).toEqual([200, 'submitted'])
  const got = relay.requests.get(made.request_id).envelope
  expect(hpkeOpen(agent, shown.info, Buffer.concat([Buffer.from(got.enc, 'base64url'), Buffer.from(got.ct, 'base64url')]).toString('base64url'))).toBe('dummy-value-123')
  const again = await post(made.request_id, sealed)
  expect([again.status, (await again.json()).error]).toEqual([409, 'submitted'])
  expect(readFileSync(file, 'utf8')).not.toContain(relay.secrets[0])
  expect(printed.mock.calls.flat().join('')).not.toMatch(new RegExp([...relay.secrets, 'dummy-value', made.request_id].join('|')))

  await turn(false)
  expect(await listed()).toBe(false)
  expect((await card(made.request_id)).status).toBe(404)
}, 30_000)

it('offers the tool only with Secret Drop running and allowed, under the agent\'s own name', async () => {
  const relay = await drop(), key = keyPair().publicRaw.toString('base64url'), args = { key: 'DUMMY_TOKEN', label: 'Dummy', public_key: key }
  let apps: any[] = [relay.app]
  const made = createSecretRequests({ on: () => true, apps: () => apps, allowed: (id: string) => (id === 'main' ? null : new Set(id === 'scout' ? ['secret-drop'] : [])) as any, labelOf: (id: string) => (id === 'scout' ? 'Scout\u202e  One' : '') })
  const call = async (agent: string, more = {}) => (await made.call('wizard_secret_request', { ...args, ...more }, agent)) as any
  expect(['main', 'scout', 'other'].map((id) => made.list(id).length)).toEqual([1, 1, 0])
  expect((await call('other')).isError).toBe(true)
  expect(relay.requests.size).toBe(0)
  const { request_id: id } = said(await call('scout', { ttl_minutes: 5 }))
  expect((await made.view(id)).requester).toBe('Scout One')
  expect((await call('scout', { key: 'DUMMY_NAME' })).content[0].text).toContain('must end in')
  for (const more of [{ key: 'dummy' }, { public_key: 'x' }, { label: 7 }, { ttl_minutes: 'x' }, { url: 'x' }]) expect((await call('scout', more)).content[0].text).toContain('do not fit')
  expect(await made.call('something_else', {}, 'scout')).toBeUndefined()
  apps = [{ ...relay.app, status: 'stopped' }]
  expect(made.list('main')).toEqual([])
  expect((await call('main')).content[0].text).toContain('not running')
  const locked = await drop({ token: 'x'.repeat(32) }); apps = [locked.app]
  expect((await call('main')).content[0].text).toContain('agent token')
})

it('a lost answer is not called unsent: it looks, and says so only when it can\'t tell', async () => {
  const relay = await drop(), agent = keyPair(); let lose = 0
  const made = createSecretRequests({ on: () => true, apps: () => [relay.app], allowed: () => null as any, labelOf: () => 'Scout',
    fetchImpl: (async (url: string, init: any) => { const answer = await fetch(url, init); if (lose && (url.endsWith('/submit') || lose > 1)) throw new DOMException('slow', 'TimeoutError'); return answer }) as any })
  const ask = async () => said(await made.call('wizard_secret_request', { key: 'DUMMY_TOKEN', label: 'Dummy', public_key: agent.publicRaw.toString('base64url') }, 'main')).request_id
  const first = await ask(); const info = (await made.view(first)).info
  lose = 1; expect((await made.submit(first, sealValue(agent, info, 'dummy'))).status).toBe('submitted')
  lose = 0; const second = await ask(); lose = 2
  await expect(made.submit(second, sealValue(agent, info, 'dummy'))).rejects.toMatchObject({ status: 504, code: 'no_answer' })
  lose = 0; expect(relay.requests.get(second).status).toBe('submitted')
})

it('a slow older answer never takes a finished request back', async () => {
  const relay = await drop(), agent = keyPair(), waiting: ((status: string) => void)[] = []
  let clock = Date.now(), held = false
  const made = createSecretRequests({ on: () => true, apps: () => [relay.app], allowed: () => null as any, labelOf: () => 'Scout', now: () => clock,
    fetchImpl: ((url: string, init: any) => (held ? new Promise((done) => waiting.push((status) => done(Response.json({ status })))) : fetch(url, init))) as any })
  const { request_id: id } = said(await made.call('wizard_secret_request', { key: 'DUMMY_TOKEN', label: 'Dummy', public_key: agent.publicRaw.toString('base64url') }, 'main'))
  held = true
  const older = made.view(id); clock += 4000
  const newer = made.view(id)
  waiting[1]('picked_up'); expect((await newer).status).toBe('picked_up')
  waiting[0]('submitted'); expect((await older).status).toBe('picked_up')
  clock += 4000; expect((await made.view(id)).status).toBe('picked_up'); expect(waiting).toHaveLength(2)
})

it('says expired, replaced and collected, and keeps no private part after the end', async () => {
  const relay = await drop(), agent = keyPair(), path = join(root, 'store', 'secret-requests.json')
  let clock = Date.now()
  const open = () => createSecretRequests({ on: () => true, apps: () => [relay.app], allowed: () => null as any, labelOf: () => 'Scout', path, now: () => clock })
  let made = open()
  const ask = async (key: string) => said(await made.call('wizard_secret_request', { key, label: 'Dummy', public_key: agent.publicRaw.toString('base64url') }, 'main')).request_id
  const later = (ms: number) => { clock += ms }
  const first = await ask('DUMMY_API_KEY'), second = await ask('DUMMY_API_KEY'), third = await ask('DUMMY_TOKEN')
  expect((await made.view(first)).status).toBe('superseded')
  made = open() // the Service restarts
  const info = (await made.view(second)).info
  expect((await made.submit(second, sealValue(agent, info, 'dummy'))).status).toBe('submitted')
  later(5000); relay.requests.get(second).status = 'picked_up'
  const collected = await made.view(second)
  expect(collected.status).toBe('picked_up'); expect(collected.submitted_at).toBeGreaterThan(0); expect(collected.public_key).toBeUndefined()
  await relay.close(); closers.length = 0
  later(5000); expect((await made.view(third)).status).toBe('pending')
  await expect(made.submit(third, sealValue(agent, 'x', 'dummy'))).rejects.toMatchObject({ status: 503 })
  later(121 * 60_000); expect((await made.view(third)).status).toBe('expired') // the clock counts while the app is away
  await expect(made.submit(third, sealValue(agent, 'x', 'dummy'))).rejects.toMatchObject({ status: 409, code: 'expired' })
  const kept = readFileSync(path, 'utf8')
  for (const secret of relay.secrets) expect(kept).not.toContain(secret)
  expect(existsSync(`${path}.next`)).toBe(false)
})
