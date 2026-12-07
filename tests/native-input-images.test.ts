import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWizardServer, listen } from '../server/service.mjs'

// Issue 869: Hermes 0.23 stores an owner's attached picture under <home>/cache/documents/native-inputs/<sha256>/ and
// names it in the user message. History showed "[file: api_<hash>.png unavailable]" under the owner's picture.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const other = Buffer.concat([png, Buffer.from([0])])
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const root = mkdtempSync(join(tmpdir(), 'wizard-native-inputs-'))
const home = join(root, 'home')
const nativeInputs = join(home, 'cache', 'documents', 'native-inputs')
const place = (bytes: Buffer) => {
  const dir = join(nativeInputs, sha(bytes))
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `api_${sha(bytes).slice(0, 32)}.png`)
  writeFileSync(path, bytes)
  return path
}
const carded = place(png)
const uncarded = place(other)
const gone = join(nativeInputs, 'f'.repeat(64), 'api_gone.png')
const card = `[WIZARD_FILES_V1]\n${JSON.stringify([{ id: 'wf_869', filename: 'Screenshot.png', mime: 'image/png', bytes: png.length, sha256: sha(png) }])}\n[/WIZARD_FILES_V1]`
let upstream: ReturnType<typeof createServer>
let wizard: ReturnType<typeof createWizardServer>
let base = ''

beforeAll(async () => {
  mkdirSync(join(home, 'cache', 'images'), { recursive: true })
  upstream = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ data: [
      { id: 'carded', role: 'user', content: `what is on this image\n\n${card}\n\n[Image attached at: ${carded}]\n[screenshot]`, timestamp: 1 },
      { id: 'uncarded', role: 'user', content: `and this one?\n\n[Image attached at: ${uncarded}]\n[screenshot]`, timestamp: 2 },
      { id: 'gone', role: 'user', content: `the gone one\n\n[Image attached at: ${gone}]\n[screenshot]`, timestamp: 3 },
      { id: 'agent', role: 'assistant', content: `Here it is\n\nMEDIA:${uncarded}`, timestamp: 4 },
    ] }))
  })
  const upstreamAddress = await listen(upstream)
  wizard = createWizardServer({
    requireJoinedDelegationCapability: false,
    upstreamOrigin: `http://127.0.0.1:${upstreamAddress.port}`,
    hermesKey: 'fixture',
    requireAccess: false,
    agentArtifactDir: join(root, 'artifacts'),
    agentArtifactRoots: [join(home, 'cache', 'images')],
  })
  base = `http://127.0.0.1:${(await listen(wizard)).port}`
})

afterAll(async () => {
  await Promise.all([upstream, wizard].filter(Boolean).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
  rmSync(root, { recursive: true, force: true })
})

const history = async () => {
  const payload = await (await fetch(`${base}/wizard/hermes/api/sessions/s869/messages?view=wizard`)).json() as { data: Array<{ id: string; content: string }> }
  return (id: string) => payload.data.find((message) => message.id === id)?.content ?? ''
}
const pictures = (content: string) => [...content.matchAll(/<helm_attachments>([\s\S]*?)<\/helm_attachments>/g)].flatMap(match => JSON.parse(match[1]).items)

describe('owner pictures kept by Hermes in native-inputs (issue 869)', () => {
  it('shows a carded picture once, with no unavailable line', async () => {
    const content = (await history())('carded')
    expect(content).toContain('what is on this image')
    expect(content.match(/\[WIZARD_FILE_CHIPS_V1\]/g)).toHaveLength(1)
    expect(pictures(content)).toHaveLength(0)
    expect(content).not.toContain('unavailable')
    expect(content).not.toContain('[screenshot]')
    expect(content).not.toContain(home)
  })

  it('shows the picture when the message has no Files card', async () => {
    const content = (await history())('uncarded')
    expect(content).toContain('and this one?')
    expect(pictures(content)).toEqual([expect.objectContaining({ kind: 'image', mime: 'image/png', sha256: sha(other) })])
    expect(content).not.toContain('unavailable')
    expect(content).not.toContain('[screenshot]')
    expect(content).not.toContain(home)
  })

  it('drops an owner picture that cannot be read instead of calling it unavailable', async () => {
    expect((await history())('gone')).toBe('the gone one')
  })

  it('keeps an agent MEDIA line into native-inputs untrusted', async () => {
    const content = (await history())('agent')
    expect(pictures(content)).toHaveLength(0)
    expect(content).toContain(`[file: api_${sha(other).slice(0, 32)}.png unavailable]`)
    expect(content).not.toContain(home)
  })
})
