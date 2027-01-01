// What the box runs, read-only, for every agent (issue 1063): the real Service, its gateway and the real host helper over
// its socket, with a stand-in docker on PATH. Off by default; the owner's switch in the Look file turns it on and off live.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { boxStatusTools } from '../server/box-status.mjs'
import { createWizardServer } from '../server/service.mjs'

const GATEWAY = 'fixture-box-status-gateway'
const closers: Array<() => unknown> = []
let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'box-status-'))
  for (const name of ['HOME', 'HERMES_HOME', 'WIZARD_OS_HOME', 'files', 'bin']) mkdirSync(join(root, name))
  for (const name of ['HOME', 'HERMES_HOME', 'WIZARD_OS_HOME']) vi.stubEnv(name, join(root, name))
})
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

async function helper() {
  const row = { Id: 'c1', Name: '/notes_wizardapps-notes-1', RestartCount: 4, State: { Status: 'running', ExitCode: 0, Health: { Status: 'healthy' } },
    Config: { Image: 'example/notes:1', Env: ['NOTES_PASSWORD=correct-horse'], Labels: { 'com.docker.compose.project': 'notes_wizardapps', 'com.docker.compose.service': 'notes' } } }
  writeFileSync(join(root, 'inspect.json'), JSON.stringify([row]))
  writeFileSync(join(root, 'bin/docker'), `#!/bin/sh
echo "$@" >> ${root}/docker-calls
case "$*" in
  *"label=com.docker.compose.project") echo c1 ;;
  ps*|network*) ;;
  inspect*) cat ${root}/inspect.json ;;
  logs*) echo '2026-12-31T10:00:00.5Z signed in with correct-horse' ;;
  *) exit 9 ;;
esac
`, { mode: 0o755 })
  const os = join(root, 'WIZARD_OS_HOME')
  writeFileSync(join(os, 'apps.json'), JSON.stringify({ apps: [{ id: 'notes', name: 'Notes', version: '2.0.1', status: 'running', urn: 'notes:wizardapps' }] }))
  writeFileSync(join(os, 'release.json'), JSON.stringify({ status: 'pinned', release: '0.1.900' }))
  writeFileSync(join(os, 'install.log'), 'pulling images\nWizardOS is installed.\n')
  const sock = join(root, 'rt.sock')
  writeFileSync(join(root, 'token'), 'r'.repeat(32))
  const py = spawn('python3', ['ops/agent-runtime/agent_runtime.py', '--driver', 'compose', '--agents-dir', join(root, 'files'), '--token-file', join(root, 'token'), '--socket', sock],
    { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, DOCKER_HOST: 'unix:///nowhere', PATH: `${join(root, 'bin')}:${process.env.PATH}` } })
  closers.push(() => py.kill('SIGTERM'))
  let err = ''
  py.stderr.on('data', (c) => { err += c })
  await vi.waitFor(() => expect(err).toContain('driver on unix:'), { timeout: 10_000 })
  rmSync(join(root, 'docker-calls'), { force: true })   // what the helper's own start asked
  return `unix:${sock}`
}

it('reads the box through the gateway only while the owner has it on', async () => {
  const appsJsonPath = join(root, 'apps.json'); writeFileSync(appsJsonPath, '{"apps":[]}')
  const server: any = createWizardServer({ requireAccess: false, upstreamOrigin: 'http://127.0.0.1:9', appsJsonPath, wizardOsHome: root, pagesRoot: join(root, 'files'), pagesGitDir: join(root, 'pages.git'), pagesWatch: false,
    mcpToken: GATEWAY, bridgeWriteSkills: false, bridgeLog: () => undefined, followThrough: false,
    requireJoinedDelegationCapability: false, agentRuntimeUrl: await helper(), agentRuntimeToken: 'r'.repeat(32) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  closers.push(() => new Promise((resolve) => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`
  const rpc = async (method: string, params = {}) => (await (await fetch(`${base}/wizard/mcp`, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${GATEWAY}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result
  const listed = async () => (await rpc('tools/list')).tools.map((t: any) => t.name).filter((n: string) => n.startsWith('box_'))
  const call = (name: string, args = {}) => rpc('tools/call', { name, arguments: args })
  const read = async (name: string, args = {}) => JSON.parse((await call(name, args)).content[0].text)
  let version: string | null = null
  const turn = async (on: boolean) => {
    const saved = await fetch(`${base}/wizard/v1/pages/wizard-look/look.json`, { method: 'PUT', headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ text: JSON.stringify({ version: 1, tweaks: { 'wizard/box-status': { on } } }), version }) })
    version = (await saved.json()).version
  }

  expect(await listed()).toEqual([])
  expect((await call('box_apps')).isError).toBe(true)
  expect(existsSync(join(root, 'docker-calls'))).toBe(false)

  await turn(true)
  expect(await listed()).toEqual(['box_status', 'box_apps', 'box_logs'])
  const status = await read('box_status')
  expect(status.wizardos).toMatchObject({ installed: '0.1.900', channel: 'latest' })
  expect(status.box.uptime_seconds).toBeGreaterThan(0)
  expect((await read('box_apps')).apps).toMatchObject([{ id: 'notes', version: '2.0.1', health: 'healthy', restart_count: 4 }])
  expect((await read('box_logs')).logs).toEqual(['wizardos-update', 'hermes-restart', 'app-manager', 'notes'])
  expect((await read('box_logs', { log: 'notes', lines: 5 })).lines).toEqual(['2026-12-31T10:00:00Z signed in with [redacted]'])
  expect((await read('box_logs', { log: 'wizardos-update', lines: 1 })).lines).toEqual(['WizardOS is installed.'])
  for (const args of [{ log: '../api-token' }, { log: 'notes', lines: 9999 }, { log: 'notes', command: 'id' }, { log: '$(id)' }]) expect((await call('box_logs', args)).isError).toBe(true)
  expect(new Set(readFileSync(join(root, 'docker-calls'), 'utf8').trim().split('\n').map((line) => line.split(' ')[0]))).toEqual(new Set(['ps', 'inspect', 'logs']))

  await turn(false)
  expect(await listed()).toEqual([])
  expect((await call('box_status')).content[0].text).toContain('Box status is off')
}, 30_000)

it('shows an agent only what it may use, and says plainly what is wrong', async () => {
  const names = (result: any, key: string) => JSON.parse(result.content[0].text)[key]
  const who = { agent: false, grantable: true, provides: [] }
  const apps = [{ id: 'notes', who }, { id: 'mail', who }, { id: 'vault', who: { ...who, privacy: 'private' } }, { id: 'mizel', who: { ...who, provides: ['meeting-transcripts'] } },
    { id: 'agent-daily', who: { ...who, agent: true } }, { id: 'agent-other', who: { ...who, agent: true } }]
  const logs = [{ name: 'wizardos-update', kind: 'update' }, { name: 'app-manager', kind: 'core' }, { name: 'notes', kind: 'app', who }, { name: 'mail', kind: 'app', who },
    { name: 'relay', kind: 'app', who: { ...who, grantable: false } }, { name: 'vault', kind: 'app', who: { ...who, privacy: 'private', grantable: false } }]
  const box = async (action: string, args: any) => (action === 'apps' ? { apps } : args.log ? { log: args.log, lines: [], left_out: 3, not_read: ['db'] } : { logs })
  const tools = (over = {}) => boxStatusTools({ on: () => true, runtime: () => ({ box }) as any, allowed: () => new Set(['notes']), ...over })
  const seen = async (agent: string, over = {}) => names(await tools(over).call('box_apps', {}, agent), 'apps').map((a: any) => a.id)
  expect(await seen('daily')).toEqual(['notes', 'mail', 'agent-daily'])
  expect(await seen('daily', { isPrivate: () => true })).toEqual(['notes', 'agent-daily'])
  expect(await seen('hermes', { allowed: () => null })).toEqual(['notes', 'mail', 'vault', 'mizel', 'agent-daily', 'agent-other'])
  expect(names(await tools().call('box_logs', {}, 'daily'), 'logs')).toEqual(['wizardos-update', 'notes'])
  expect(names(await tools().call('box_logs', {}, 'hermes'), 'logs')).toEqual(['wizardos-update', 'app-manager', 'notes', 'relay'])
  expect((await tools().call('box_logs', { log: 'mail' }, 'daily'))?.content[0].text).toContain('You can read: wizardos-update, notes.')
  expect(names(await tools().call('box_logs', { log: 'notes' }, 'daily'), 'older_lines_left_out')).toBe(3)
  expect(names(await tools().call('box_logs', { log: 'notes' }, 'daily'), 'containers_not_read')).toEqual(['db'])

  const failing = (code: string) => ({ box: async () => { throw Object.assign(new Error(code), { code }) } }) as any
  for (const [runtime, words] of [[null, 'wam agent-runtime'], [failing('not_found'), 'wam agent-runtime'], [failing('docker_unavailable'), 'Docker on this box'], [failing('box_failed'), 'could not be read']] as const) {
    const reply = await tools({ runtime: () => runtime }).call('box_apps', {}, 'daily')
    expect(reply?.isError).toBe(true); expect(reply?.content[0].text).toContain(words)
  }
  expect(await tools().call('wizard_disk', {}, 'daily')).toBeUndefined()
})
