import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { archivePatch, archiveSource, createArchiveLog } from '../server/archive-log.mjs'
import { createWizardServer, listen } from '../server/service.mjs'

// Issue 764: who archived a chat. Every archive change through the sessions PATCH is logged with its source and kept
// in archive-log.jsonl beside the thread state, so it survives a restart.
let root: string
const servers: any[] = []
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'wizard-archive-log-')) })
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve) })
  rmSync(root, { recursive: true, force: true })
})

describe('archive log', () => {
  it('cleans the source and takes it off the body Hermes gets', () => {
    expect(archiveSource('Owner-Tap')).toBe('owner-tap')
    expect(archiveSource('watch:preserve')).toBe('watch:preserve')
    for (const bad of ['', ' ', 'a b', '<script>', 'x'.repeat(65), 42, null]) expect(archiveSource(bad)).toBe('unknown')
    expect(archivePatch({ archived: true, source: 'swipe' })).toEqual({ archived: true, source: 'swipe', body: { archived: true }, stripped: true })
    expect(archivePatch({ archived: false }, { 'x-wizard-archive-source': 'row' })).toMatchObject({ archived: false, source: 'row', stripped: false })
    expect(archivePatch({ archived: true })).toMatchObject({ source: 'unknown' })
    expect(archivePatch({ title: 'Plan', source: 'owner-tap' })).toMatchObject({ archived: undefined, body: { title: 'Plan' }, stripped: true })
    expect(archivePatch({ title: 'Plan' })).toBeNull()
  })

  it('prints one line per change and keeps a rotating file', () => {
    const lines: string[] = []
    const path = join(root, 'state', 'archive-log.jsonl')
    const log = createArchiveLog({ path, log: line => lines.push(line), maxBytes: 400, now: () => Date.UTC(2026, 10, 30, 9, 1, 53) })
    log.record({ session: 'wizard_a', archived: true, source: 'owner-key', by: 'owner' })
    log.record({ session: 'wizard_b', archived: false, source: 'run-return', by: 'service', agent: 'philosopher' })
    expect(lines).toEqual(['[threads] archived wizard_a source=owner-key by=owner', '[threads] unarchived wizard_b source=run-return by=service agent=philosopher'])
    expect(createArchiveLog({ path }).read('wizard_a')).toEqual([{ at: '2026-11-30T09:01:53.000Z', session: 'wizard_a', archived: true, source: 'owner-key', by: 'owner' }])
    for (let n = 0; n < 10; n++) log.record({ session: `wizard_${n}`, archived: true, source: 'catch-up' })
    expect(readFileSync(path, 'utf8').length).toBeLessThan(600)
    expect(readFileSync(`${path}.1`, 'utf8').length).toBeGreaterThan(0)
    expect(createArchiveLog({ path }).read().at(-1)).toMatchObject({ session: 'wizard_9', source: 'catch-up' })
    expect(log.record({ session: '', archived: true })).toBeNull()
  })

  it('logs and keeps every archive PATCH through the main proxy, without sending source to Hermes', async () => {
    const sessions = new Map<string, any>([['wizard_t764', { id: 'wizard_t764', title: 'Catch-up 30 Nov', archived: false }]])
    const patches: any[] = []
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer)
      const send = (status: number, value: any) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
      const path = new URL(req.url!, 'http://x').pathname
      const id = decodeURIComponent(path.split('/')[3] ?? '')
      if (req.method === 'PATCH' && path.startsWith('/api/sessions/')) {
        const body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); patches.push(body)
        // Stock Hermes: unknown session fields are refused (api_server.py _handle_patch_session).
        const unknown = Object.keys(body).filter(k => !['title', 'end_reason', 'pinned', 'archived', 'hidden', 'unread'].includes(k))
        if (unknown.length) { send(400, { error: { code: 'unsupported_session_field' } }); return }
        if (!sessions.has(id)) { send(404, {}); return }
        Object.assign(sessions.get(id), body); send(200, { session: sessions.get(id) }); return
      }
      if (path.startsWith('/api/sessions/') && sessions.has(id)) { send(200, { session: sessions.get(id) }); return }
      if (path === '/api/sessions') { send(200, { data: [...sessions.values()] }); return }
      if (path === '/v1/capabilities') { send(200, {}); return }
      send(404, {})
    })
    servers.push(upstream)
    const up = await listen(upstream)
    const lines: string[] = []
    const path = join(root, 'archive-log.jsonl')
    const start = async () => {
      const server: any = createWizardServer({ upstreamOrigin: `http://127.0.0.1:${up.port}`, hermesKey: 'fixture-key', ownerProof: 'fixture-owner-proof-with-32-characters',
        requireAccess: false, followThrough: false, archiveLog: createArchiveLog({ path, log: line => lines.push(line) }) })
      servers.push(server)
      return `http://127.0.0.1:${(await listen(server)).port}`
    }
    const origin = await start()
    const headers = { 'X-Wizard-Owner-Proof': 'fixture-owner-proof-with-32-characters', 'Content-Type': 'application/json' }
    const patch = (body: any, extra = {}) => fetch(`${origin}/wizard/hermes/api/sessions/wizard_t764`, { method: 'PATCH', headers: { ...headers, ...extra }, body: JSON.stringify(body) })
    expect((await patch({ archived: true, source: 'owner-key' })).status).toBe(200)
    expect(sessions.get('wizard_t764').archived).toBe(true)
    expect((await patch({ archived: false }, { 'X-Wizard-Archive-Source': 'row' })).status).toBe(200)
    expect((await patch({ archived: true })).status).toBe(200)
    expect((await patch({ title: 'Renamed', source: 'owner-tap' })).status).toBe(200)
    expect(patches.every(body => !('source' in body))).toBe(true)
    expect(lines).toEqual([
      '[threads] archived wizard_t764 source=owner-key by=owner',
      '[threads] unarchived wizard_t764 source=row by=owner',
      '[threads] archived wizard_t764 source=unknown by=owner',
    ])
    // The record outlives the Service (a recreated container starts a fresh process on the same state folder).
    await new Promise(resolve => { const s = servers.pop(); s.closeAllConnections?.(); s.close(resolve) })
    const again = await start()
    expect(createArchiveLog({ path }).read('wizard_t764').map((row: any) => [row.archived, row.source, row.by])).toEqual([
      [true, 'owner-key', 'owner'], [false, 'row', 'owner'], [true, 'unknown', 'owner'],
    ])
    // A refused change is not logged.
    sessions.delete('wizard_t764')
    expect((await fetch(`${again}/wizard/hermes/api/sessions/wizard_t764`, { method: 'PATCH', headers, body: JSON.stringify({ archived: true, source: 'swipe' }) })).status).not.toBe(200)
    expect(lines).toHaveLength(3)
  })
})
