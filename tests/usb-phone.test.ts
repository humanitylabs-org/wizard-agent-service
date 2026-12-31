// The USB phone for the main agent (wizard-os issue 1916): the real Service, its gateway and the real host helper over its
// socket, with a stand-in adb on PATH. Off by default; the owner's switch in the Look file turns it on and off live.
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createWizardServer } from '../server/service.mjs'
import { usbPhoneTools } from '../server/usb-phone.mjs'

const TOOLS = ['usb_phone_state', 'usb_phone_screen', 'usb_phone_input', 'usb_phone_open', 'usb_phone_job']
const GATEWAY = 'fixture-usb-phone-gateway'
const closers: Array<() => unknown> = []
let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'usb-phone-'))
  for (const name of ['HOME', 'HERMES_HOME', 'WIZARD_OS_HOME', 'files']) mkdirSync(join(root, name))
  for (const name of ['HOME', 'HERMES_HOME', 'WIZARD_OS_HOME']) vi.stubEnv(name, join(root, name))
})
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

async function helper() {
  const bin = join(root, 'bin'); mkdirSync(bin)
  writeFileSync(join(bin, 'adb'), `#!/bin/sh
echo "$@" >> ${root}/adb-calls
[ "$1" = devices ] || cat >> ${root}/adb-calls
[ "$1" = devices ] && printf 'List of devices attached\\nR58 device usb:1-2 model:SM_G981B\\n'
exit 0
`, { mode: 0o755 })
  const sock = join(root, 'rt.sock')
  writeFileSync(join(root, 'token'), 'r'.repeat(32))
  const py = spawn('python3', ['ops/agent-runtime/agent_runtime.py', '--driver', 'compose', '--agents-dir', join(root, 'files'), '--token-file', join(root, 'token'), '--socket', sock],
    { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ADB_SERVER_SOCKET: 'tcp:127.0.0.1:1' } })
  closers.push(() => py.kill('SIGTERM'))
  let err = ''
  py.stderr.on('data', (c) => { err += c })
  await vi.waitFor(() => expect(err).toContain('driver on unix:'), { timeout: 10_000 })
  return `unix:${sock}`
}

it('gives the main agent the phone only while the owner has it on', async () => {
  const appsJsonPath = join(root, 'apps.json'); writeFileSync(appsJsonPath, '{"apps":[]}')
  const lines: string[] = []
  const server: any = createWizardServer({ requireAccess: false, upstreamOrigin: 'http://127.0.0.1:9', appsJsonPath, wizardOsHome: root, pagesRoot: join(root, 'files'), pagesGitDir: join(root, 'pages.git'), pagesWatch: false,
    mcpToken: GATEWAY, bridgeWriteSkills: false, bridgeLog: (line: string) => lines.push(line), followThrough: false,
    requireJoinedDelegationCapability: false, agentRuntimeUrl: await helper(), agentRuntimeToken: 'r'.repeat(32) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  closers.push(() => new Promise((resolve) => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`
  const rpc = async (method: string, params = {}) => (await (await fetch(`${base}/wizard/mcp`, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${GATEWAY}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result
  const listed = async () => (await rpc('tools/list')).tools.map((t: any) => t.name).filter((n: string) => n.startsWith('usb_phone'))
  const call = (name: string, args = {}) => rpc('tools/call', { name, arguments: args })
  let version: string | null = null
  const turn = async (on: boolean) => {
    const saved = await fetch(`${base}/wizard/v1/pages/wizard-look/look.json`, { method: 'PUT', headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ text: JSON.stringify({ version: 1, tweaks: { 'wizard/usb-phone': { on } } }), version }) })
    expect(saved.status).toBe(200)
    version = (await saved.json()).version
  }
  const phoneCalls = () => { try { return readFileSync(join(root, 'adb-calls'), 'utf8') } catch { return '' } }

  expect(await listed()).toEqual([])
  expect((await call('usb_phone_input', { action: 'key', key: 'home' })).isError).toBe(true)
  expect(phoneCalls()).toBe('')

  await turn(true)
  expect(lines.some((line) => line.startsWith('built-in tools changed'))).toBe(true)
  expect(await listed()).toEqual(TOOLS)
  expect(JSON.parse((await call('usb_phone_state')).content[0].text).phones[0]).toMatchObject({ serial: 'R58', state: 'ready', model: 'SM G981B' })
  expect(JSON.parse((await call('usb_phone_input', { action: 'tap', x: 10, y: 20 })).content[0].text)).toEqual({ ok: true })
  expect(phoneCalls()).toContain('-s R58 shell sh\ninput tap 10 20')
  expect((await call('usb_phone_input', { action: 'type', text: 'olá' })).content[0].text).toContain('plain English letters')
  expect((await call('usb_phone_job', { action: 'start', job: 'scan' })).content[0].text).toContain('no job with that name')
  expect((await call('usb_phone_state', { command: 'id' })).isError).toBe(true)

  await turn(false)
  expect(await listed()).toEqual([])
  expect((await call('usb_phone_state')).content[0].text).toContain('The USB phone is off')
}, 30_000)

it('serves no other agent kind, and says plainly when the box cannot reach a phone', async () => {
  const calls: any[] = []
  const failing = (code: string) => ({ usbPhone: async (...a: any[]) => { calls.push(a); throw Object.assign(new Error(code), { code }) } })
  const tools = usbPhoneTools({ on: () => true, runtime: () => failing('phone_unauthorized') as any })
  for (const agent of ['daily', 'host-profile', 'restricted', 'private', '', undefined as any]) {
    expect(tools.list(agent)).toEqual([])
    expect(await tools.call('usb_phone_state', {}, agent)).toBeUndefined()
  }
  expect(calls).toEqual([])
  expect((await tools.call('usb_phone_screen', {}, 'hermes'))?.content[0].text).toContain('tap Allow')
})

// wizard-app-manager issue 1915: an old or missing helper gets the answer that is true for this box.
it.each([
  ['alongside', 'http://127.0.0.1:7795', /alongside mode.*adb devices/u],
  ['alongside', '', /alongside mode.*adb devices/u],
  ['', 'http://127.0.0.1:7795', /installed by hand.*wam agent-runtime/u],
  ['', 'unix:/run/wizard-agent-runtime/runtime.sock', /older than the USB phone tools.*wam agent-runtime/u],
  ['', '', /not connected to a WizardOS helper.*wam agent-runtime/u],
])('without phone support in the helper it says what is true here (mode "%s", helper "%s")', async (launchMode, runtimeUrl, words) => {
  const old = { usbPhone: async () => { throw Object.assign(new Error('not_found'), { code: 'not_found' }) } }
  const tools = usbPhoneTools({ on: () => true, runtime: () => (runtimeUrl ? old : null) as any, runtimeUrl, launchMode })
  const reply = await tools.call('usb_phone_state', {}, 'hermes')
  expect(reply?.isError).toBe(true)
  expect(reply?.content[0].text).toMatch(words)
  expect(reply?.content[0].text).not.toContain('next WizardOS update')
})
