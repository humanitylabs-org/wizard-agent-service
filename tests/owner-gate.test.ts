// Issue 1083: a caller without a key gets nothing but the short public list, on every route the Service has, whatever
// WIZARD_AUTH_MODE, Host or loopback say. Routes are read from the source, so a new one is walked without editing this.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createRefusalLog, publicRoute } from '../server/owner-gate.mjs'
import { createWizardServer, listen } from '../server/service.mjs'

const PROOF = 'owner-proof-fixture-0123456789abcdef0123456789'
const SHELL = 'a'.repeat(64)
const THREAD = 'wizard_1700000000000_aaaaaaaaaaaa'
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']
// The only paths that may answer 2xx (or redirect to the shell) without a key. Adding one is a security decision.
const PUBLIC = new Set(['/', '/wizard', '/wizard/', '/wizard-os-home', '/wizard-ux', '/wizard/health'])
// With the browser boundary on and no owner proof, a sandboxed window reads an own screen's page and scripts: code, never the owner's data.
const OWN_SCREEN = /^\/wizard\/views\//u
const isPublic = (path: string) => PUBLIC.has(path) || (/^\/wizard-(?:os-home|ux)\//u.test(path) && !/^\/wizard-(?:os-home|ux)\/api\//u.test(path))

/** The path patterns in a source file, each from `/^\\/wizard` to the slash that ends it. */
function routePatterns(source: string) {
  const open = '/^\\/wizard', found: string[] = []
  for (let at = source.indexOf(open); at >= 0; at = source.indexOf(open, at + 1)) {
    let end = at + 2, inClass = false
    for (; end < source.length && source[end] !== '\n'; end++) {
      if (source[end] === '\\') end++
      else if (source[end] === '[') inClass = true
      else if (source[end] === ']') inClass = false
      else if (source[end] === '/' && !inClass) break
    }
    found.push(source.slice(at + 2, end))
  }
  return found
}

/** One address a pattern matches, near enough: the first choice of each group, `x1` for each character class. */
function samplePath(pattern: string) {
  let out = '', depth = 0
  const skip: number[] = [] // group depths whose later choices are left out
  for (let at = 0; at < pattern.length; at++) {
    const char = pattern[at], on = !skip.length
    if (char === '\\') { at++; if (on) out += pattern[at] === 'd' ? '1' : pattern[at]; continue }
    if (char === '[') { at = pattern.indexOf(']', at); if (on) out += 'x1'; continue }
    if (char === '{') { at = pattern.indexOf('}', at); continue }
    if (char === '(') { depth++; if (pattern[at + 1] === '?') at += 2; continue }
    if (char === ')') { if (skip.at(-1) === depth) skip.pop(); depth--; continue }
    if (char === '|') { if (on) skip.push(depth); continue }
    if (on && !'?*+$^'.includes(char)) out += char
  }
  return out
}

/** Every address the server code names: quoted paths, and path patterns with a sample value for each variable part. */
function registeredRoutes() {
  const dir = new URL('../server/', import.meta.url).pathname
  const routes = new Set<string>()
  for (const name of readdirSync(dir).filter(file => file.endsWith('.mjs'))) {
    const source = readFileSync(join(dir, name), 'utf8')
    for (const [, path] of source.matchAll(/['"`](\/wizard(?:-os-home|-ux)?(?:\/[A-Za-z0-9._/-]*)?)/gu)) routes.add(path)
    for (const pattern of routePatterns(source)) {
      const sample = samplePath(pattern)
      if (/^\/wizard[A-Za-z0-9._/-]*$/u.test(sample)) routes.add(sample)
    }
  }
  return [...routes]
}

const dirs: string[] = [], servers: any[] = []
afterAll(async () => {
  await Promise.all(servers.map(server => new Promise<void>(done => { server.closeAllConnections?.(); server.close(() => done()) })))
  dirs.forEach(dir => rmSync(dir, { recursive: true, force: true }))
})

let hermes = '', reached = 0
beforeAll(async () => {
  const upstream = createServer((request, response) => {
    if (request.url !== '/health' && request.url !== '/v1/capabilities') reached++
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ status: 'ok', features: {}, data: [{ id: THREAD, title: 'OWNER-CANARY' }], session: { id: THREAD, title: 'OWNER-CANARY' } }))
  })
  servers.push(upstream)
  hermes = `http://127.0.0.1:${(await listen(upstream) as AddressInfo).port}`
})

async function start(extra: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'owner-gate-')); dirs.push(dir)
  const ux = join(dir, 'ux'), dist = join(dir, 'dist')
  for (const path of [ux, dist, join(dir, 'app-tokens'), join(dir, 'files')]) mkdirSync(path)
  for (const path of [ux, dist]) writeFileSync(join(path, 'index.html'), '<html>shell</html>')
  writeFileSync(join(dist, 'private.txt'), 'x')
  writeFileSync(join(dir, 'app-tokens', 'movies'), `movies-${'m'.repeat(40)}\n`)
  writeFileSync(join(dir, 'apps.json'), JSON.stringify({ schema: 1, apps: [{ id: 'movies', name: 'Movies', status: 'running', view: { url: '/movies/' }, mcp: { url: 'http://127.0.0.1:1/mcp' } }] }))
  const server = createWizardServer({
    upstreamOrigin: hermes, hermesKey: 'fixture-key', requireAccess: false, appsJsonPath: join(dir, 'apps.json'), settingsPath: join(dir, 'settings.json'),
    wizardOsHome: dir, bridgeWriteSkills: false, mcpToken: `main-${'t'.repeat(40)}`, followThrough: false, joinedDelegation: 'off', uxDir: ux, distDir: dist, userFilesRoot: join(dir, 'files'),
    threadDispositionStatePath: join(dir, 'dispositions.json'), threadSeenStatePath: join(dir, 'seen.json'), ...extra,
  } as any)
  servers.push(server)
  return (await listen(server) as AddressInfo).port
}

const ask = (port: number, method: string, path: string, headers: Record<string, string> = {}) => new Promise<{ status: number, text: string }>((resolve, reject) => {
  const request = httpRequest({ host: '127.0.0.1', port, method, path, headers: { ...(['POST', 'PUT', 'PATCH'].includes(method) ? { 'Content-Type': 'application/json' } : {}), ...headers } }, response => {
    let text = ''
    response.on('data', chunk => { text += chunk }); response.on('end', () => resolve({ status: response.statusCode ?? 0, text }))
  })
  request.on('error', reject); request.end(['POST', 'PUT', 'PATCH'].includes(method) ? '{}' : undefined)
})

describe('no key, no answer', () => {
  const routes = registeredRoutes()

  it('reads the real routes from the source', () => {
    expect(routes.length).toBeGreaterThan(120)
    for (const path of ['/wizard/files', '/wizard/v1/user-files', '/wizard/v1/settings', '/wizard/v1/apps', '/wizard/v1/bootstrap', '/wizard/ai-usage', '/wizard/hermes', '/wizard/v1/agent-inbox', '/wizard/mcp']) expect(routes).toContain(path)
  })

  for (const [name, options, refusal, open] of [
    ['sign-in mode none with an owner proof (an alongside box)', { ownerProof: PROOF }, 401, null],
    ['an owner proof and the browser boundary', { ownerProof: PROOF, browserBoundary: { enabled: true, token: SHELL } }, 401, null],
    ['the browser boundary on (a standard box)', { browserBoundary: { enabled: true, token: SHELL } }, 401, OWN_SCREEN],
    ['an outer sign-in that did not pass', { requireAccess: true, accessVerifier: async () => false }, 403, null],
  ] as const) it(`walks every route: ${name}`, async () => {
    const port = await start(options)
    const before = reached, wrong: string[] = []
    const paths = [...routes, `/wizard/hermes/api/sessions`, `/wizard/hermes/api/sessions/${THREAD}/messages`, '/wizard/hermes/v1/runs', '/wizard/private.txt', '/wizard/a-route-nobody-wrote']
    for (const path of paths) for (const method of METHODS) {
      const { status, text } = await ask(port, method, path)
      if (text.includes('OWNER-CANARY')) wrong.push(`${method} ${path} leaked`)
      if (['GET', 'HEAD'].includes(method) && (isPublic(path) || open?.test(path))) continue
      if (status !== (path === '/wizard/mcp' ? 401 : refusal)) wrong.push(`${method} ${path} ${status}`)
    }
    expect(wrong).toEqual([])
    expect(reached).toBe(before)
  }, 60_000)

  it('no header a local program can write opens it, and the owner still gets in', async () => {
    const port = await start({ ownerProof: PROOF })
    for (const headers of [{ Host: 'localhost' }, { Host: 'wizard-agent-service:8787' }, { 'X-Forwarded-For': '127.0.0.1' }, { 'Tailscale-User-Login': 'owner@example.com' },
      { Authorization: 'Bearer fixture-key' }, { 'X-Wizard-Internal-Token': 'x'.repeat(64) }, { 'X-Wizard-Owner-Proof': 'wrong'.repeat(8) }, { Authorization: `Bearer movies-${'m'.repeat(40)}` }] as Record<string, string>[]) {
      expect([JSON.stringify(headers), (await ask(port, 'GET', '/wizard/v1/settings', headers)).status]).toEqual([JSON.stringify(headers), 401])
    }
    for (const path of ['/wizard/hermes/api/sessions', '/wizard/v1/settings', '/wizard/v1/apps', '/wizard/v1/bootstrap', '/wizard/v1/user-files', '/wizard/ai-usage']) {
      expect([path, (await ask(port, 'GET', path, { 'X-Wizard-Owner-Proof': PROOF })).status]).toEqual([path, 200])
    }
  })

  it('health and the shell files stay public, for reading only', async () => {
    const port = await start({ ownerProof: PROOF })
    expect((await ask(port, 'GET', '/wizard/health')).status).toBe(200)
    expect((await ask(port, 'GET', '/wizard-os-home/index.html')).text).toContain('shell')
    expect(publicRoute('POST', '/wizard/health')).toBe(false)
    expect(publicRoute('GET', '/wizard/health/')).toBe(false)
    expect(publicRoute('POST', '/wizard-os-home/', { staticFile: true })).toBe(false)
  })
})

it('the log names the program and route once an hour, never a thread id', () => {
  const lines: string[] = []; let at = 0
  const note = createRefusalLog({ log: (line: string) => lines.push(line), now: () => at })
  const request = { method: 'GET', headers: { 'user-agent': 'Python-urllib/3.12\n' } } as any
  note(request, `/wizard/hermes/api/sessions/${THREAD}`); note(request, '/wizard/hermes/api/sessions/other')
  expect(lines).toEqual(['[auth] refused a caller without a key: GET /wizard/hermes/api (Python-urllib/3.12)'])
  at = 3_600_000; note(request, '/wizard/hermes/api/sessions')
  expect(lines).toHaveLength(2)
})
