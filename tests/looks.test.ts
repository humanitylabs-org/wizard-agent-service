// Looks (humanitylabs-org/wizard-ux#3044): the owner's whole-window Looks in Files Look/looks/<id>/ (server/looks.mjs),
// listed at GET /wizard/v1/looks and served read-only, owner-only, with the Look CSP at /wizard/v1/looks/<id>/<file>.
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWizardServer, listen } from '../server/service.mjs'
import { LOOK_CSP } from '../server/looks.mjs'

const roots: string[] = []
const servers: ReturnType<typeof createServer>[] = []
const tmp = (prefix: string) => { const dir = mkdtempSync(join(tmpdir(), prefix)); roots.push(dir); return dir }
afterAll(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }) })
afterEach(async () => { await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r())))) })

async function box(extra: Record<string, unknown> = {}) {
  const dir = tmp('wizard-looks-'), files = join(dir, 'media')
  mkdirSync(files, { recursive: true })
  const server = createWizardServer({
    requireJoinedDelegationCapability: false, upstreamOrigin: 'http://127.0.0.1:9', hermesKey: 'fixture-key', requireAccess: false, followThrough: false,
    settingsPath: join(dir, 'settings.json'), mediaRoot: files, mediaIndexPath: join(dir, 'state', 'media-files.json'),
    runQueueStatePath: join(dir, 'state', 'queue.sqlite3'), runQueuePollIntervalMs: 0, activeSessionReader: async () => [], dispatchHealthReader: () => true,
    ...extra,
  })
  servers.push(server)
  const address = await listen(server)
  return { base: `http://127.0.0.1:${address.port}`, dir, files }
}
function look(files: string, id: string, manifest: Record<string, unknown> = {}, extra: Record<string, string> = {}) {
  const dir = join(files, 'Look', 'looks', id)
  mkdirSync(join(dir, 'img'), { recursive: true })
  writeFileSync(join(dir, 'look.json'), JSON.stringify({ look: 1, id, name: 'Garden', author: 'Agent', api: 'wizard.look/1', entry: 'index.html', preview: 'preview.png', permissions: ['chats.list'], ...manifest }))
  writeFileSync(join(dir, 'index.html'), '<!doctype html><script src="look-api.js"></script>')
  writeFileSync(join(dir, 'look-api.js'), 'window.x = 1')
  writeFileSync(join(dir, 'img', 'sheep.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
  for (const [k, v] of Object.entries(extra)) writeFileSync(join(dir, k), v)
  return dir
}

describe('Looks routes', () => {
  it('lists valid Look folders with a folder hash that changes with any file; broken folders are left out', async () => {
    const b = await box()
    expect((await (await fetch(`${b.base}/wizard/v1/looks`)).json()).looks).toEqual([])
    const dir = look(b.files, 'garden')
    look(b.files, 'wrong-id', { id: 'other' })
    look(b.files, 'old-api', { api: 'wizard.look/0' })
    look(b.files, 'escape', { entry: '../x.html' })
    const one = await (await fetch(`${b.base}/wizard/v1/looks`)).json()
    expect(one.api).toBe('wizard.look/1')
    expect(one.looks.map((l: { id: string }) => l.id)).toEqual(['garden'])
    expect(one.looks[0]).toMatchObject({ id: 'garden', name: 'Garden', author: 'Agent', entry: 'index.html', permissions: ['chats.list'] })
    expect(one.looks[0].hash).toMatch(/^sha256-[0-9a-f]{64}$/)
    writeFileSync(join(dir, 'look-api.js'), 'window.x = 2')
    const two = await (await fetch(`${b.base}/wizard/v1/looks`)).json()
    expect(two.looks[0].hash).not.toBe(one.looks[0].hash)
    // The agent's guide to this box's Look API sits beside the folders.
    expect(readFileSync(join(b.files, 'Look', 'LOOKS.md'), 'utf8')).toContain('wizard.look/1')
  })

  it('serves a Look file read-only with the Look CSP and its MIME type, and nothing outside the folder', async () => {
    const b = await box()
    look(b.files, 'garden')
    writeFileSync(join(b.files, 'secret.txt'), 'owner data')
    symlinkSync(join(b.files, 'secret.txt'), join(b.files, 'Look', 'looks', 'garden', 'link.txt'))
    // A link to a dot file inside the folder: not in the hash, so never served either.
    writeFileSync(join(b.files, 'Look', 'looks', 'garden', '.payload.js'), 'owner data')
    symlinkSync('.payload.js', join(b.files, 'Look', 'looks', 'garden', 'code.js'))
    const page = await fetch(`${b.base}/wizard/v1/looks/garden/index.html`)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(page.headers.get('content-security-policy')).toBe(LOOK_CSP)
    expect(LOOK_CSP.startsWith("default-src 'self' data: blob:; connect-src 'none'; frame-src 'none'")).toBe(true)
    expect(LOOK_CSP.endsWith('; sandbox allow-scripts')).toBe(true) // opened directly, still an opaque origin
    expect(page.headers.get('x-content-type-options')).toBe('nosniff')
    const svg = await fetch(`${b.base}/wizard/v1/looks/garden/img/sheep.svg`)
    expect(svg.headers.get('content-type')).toBe('image/svg+xml')
    expect((await fetch(`${b.base}/wizard/v1/looks/garden/look-api.js`)).headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    for (const p of ['garden/link.txt', 'garden/code.js', 'garden/..%2F..%2Fsecret.txt', 'garden/%2E%2E/look.json', 'garden/.hidden', 'Garden/index.html', 'garden/nope.html']) {
      const r = await fetch(`${b.base}/wizard/v1/looks/${p}`)
      expect([400, 404]).toContain(r.status)
      expect(await r.text()).not.toContain('owner data')
    }
    // A Look folder that is a link to somewhere else serves nothing, and isn't listed.
    const outside = tmp('wizard-looks-outside-')
    mkdirSync(join(outside, 'etc'), { recursive: true }); writeFileSync(join(outside, 'etc', 'passwd'), 'root:x')
    writeFileSync(join(outside, 'look.json'), JSON.stringify({ look: 1, id: 'evil', api: 'wizard.look/1', entry: 'index.html' }))
    symlinkSync(outside, join(b.files, 'Look', 'looks', 'evil'))
    expect((await fetch(`${b.base}/wizard/v1/looks/evil/etc/passwd`)).status).toBe(404)
    expect((await (await fetch(`${b.base}/wizard/v1/looks`)).json()).looks.map((l: { id: string }) => l.id)).toEqual(['garden'])
    expect((await fetch(`${b.base}/wizard/v1/looks/garden/index.html`, { method: 'PUT', body: 'x' })).status).toBe(405)
    expect((await fetch(`${b.base}/wizard/v1/looks/garden/index.html`, { method: 'DELETE' })).status).toBe(405)
    expect(existsSync(join(b.files, 'Look', 'looks', 'garden', 'index.html'))).toBe(true)
  })

  it('the Look\'s own opaque-origin frame may read its files (fonts and modules ask in CORS mode), never the list', async () => {
    const b = await box()
    look(b.files, 'garden', {}, { 'font.woff2': 'wOF2' })
    const font = await fetch(`${b.base}/wizard/v1/looks/garden/font.woff2`, { headers: { Origin: 'null' } })
    expect(font.status).toBe(200)
    expect(font.headers.get('access-control-allow-origin')).toBe('null')
    expect(font.headers.get('content-type')).toBe('font/woff2')
    expect((await fetch(`${b.base}/wizard/v1/looks`, { headers: { Origin: 'null' } })).status).toBe(403)
    expect((await fetch(`${b.base}/wizard/v1/my-skin`, { headers: { Origin: 'null' } })).status).toBe(403)
  })

  it('a Look/looks folder linked out of the Files root serves and lists nothing', async () => {
    const b = await box()
    const outside = tmp('wizard-looks-elsewhere-')
    look(outside, 'garden')
    mkdirSync(join(b.files, 'Look'), { recursive: true })
    symlinkSync(join(outside, 'Look', 'looks'), join(b.files, 'Look', 'looks'))
    expect((await (await fetch(`${b.base}/wizard/v1/looks`)).json()).looks).toEqual([])
    expect((await fetch(`${b.base}/wizard/v1/looks/garden/index.html`)).status).toBe(404)
  })

  it('is the owner\'s only: refused without access when the box requires it', async () => {
    const b = await box({ requireAccess: true, accessVerifier: async () => false })
    look(b.files, 'garden')
    expect((await fetch(`${b.base}/wizard/v1/looks`)).status).toBe(403)
    expect((await fetch(`${b.base}/wizard/v1/looks/garden/index.html`)).status).toBe(403)
  })

  it('a Files root with no Look folder reads as no Looks and is not touched until the shell asks', async () => {
    const b = await box()
    expect(existsSync(join(b.files, 'Look'))).toBe(false)
    expect((await fetch(`${b.base}/wizard/v1/looks/garden/index.html`)).status).toBe(404)
  })
})
