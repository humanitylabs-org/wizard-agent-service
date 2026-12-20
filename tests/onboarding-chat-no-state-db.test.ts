import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWizardServer, listen } from '../server/service.mjs'

// wizard-ux#3165: on a box without Hermes' state.db (the Mac guest, Runtipi boxes: WIZARD_HERMES_STATE_PATH=""), the
// onboarding's "Meet" chat that Mac setup makes has no Hermes message, so Hermes' own listing leaves it out. The Service
// reads it by id and keeps it in Chats, so the shell can pin it in Inbox on every device, while it is unarchived.
const servers: Server[] = [], dirs: string[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(undefined)))))
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }))
})
const MEET = 'wizard_1797734997943_aaaa3165bbbb'
const now = Date.now() / 1000

async function boxWith(meet: Record<string, unknown> | null, others = true) {
  const home = mkdtempSync(join(tmpdir(), 'onb-nostate-')); dirs.push(home)
  const reads: string[] = []
  const hermes = createServer((request, response) => {
    const path = String(request.url).split('?')[0]
    response.setHeader('Content-Type', 'application/json')
    if (path === `/api/sessions/${MEET}`) {
      reads.push(path)
      if (!meet) { response.writeHead(404); return response.end('{"error":"not found"}') }
      return response.end(JSON.stringify({ object: 'hermes.session', session: meet }))
    }
    if (path.startsWith('/api/sessions/') && path.endsWith('/messages')) return response.end(JSON.stringify({ object: 'list', data: [] }))
    // Hermes' listing: only chats that hold a message (the Meet chat is not one of them)
    if (path === '/api/sessions') return response.end(JSON.stringify({ object: 'list', data: others ? [{ id: 'wizard_1797734000000_cccccccccccc', source: 'api_server', title: 'Dinner', message_count: 2, started_at: now - 600, last_active: now - 600 }] : [], has_more: false }))
    if (path === '/v1/capabilities') return response.end('{"features":{"run_instructions":true}}')
    response.end('{}')
  })
  servers.push(hermes)
  await new Promise<void>((r) => hermes.listen(0, '127.0.0.1', () => r()))
  const origin = `http://127.0.0.1:${(hermes.address() as import('node:net').AddressInfo).port}`
  const wizard = createWizardServer({
    hermesKey: 'fixture-key', requireAccess: false, upstreamOrigin: origin, canonicalSessionListing: true, wizardOsHome: home,
    joinedDelegation: 'off', agentBridge: false, followThrough: false, runQueueStatePath: join(home, 'q.db'), runQueuePollIntervalMs: 0,
    hermesStatePath: '', helmDbPath: '', channelStore: false,
  })
  servers.push(wizard as unknown as Server)
  await listen(wizard, '127.0.0.1', 0)
  const base = `http://127.0.0.1:${((wizard as unknown as Server).address() as import('node:net').AddressInfo).port}`
  const onboarding = (state: Record<string, unknown>) => fetch(`${base}/wizard/v1/ui-preferences`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chatOnboarding: state }) })
  // the plain listing, and the windowed ones the shell's Chats reads (web/live.js: view=list, archive-50, slim)
  const LISTS = ['', '?view=list&window=archive-50&overrides=%7B%7D&limit=100&offset=0&include_children=false',
    '?view=list&window=archive-50&fields=slim&limit=500&offset=0&include_children=false&overrides=%7B%7D']
  const each = async () => Promise.all(LISTS.map(async (q) => {
    const body: any = await (await fetch(`${base}/wizard/hermes/api/sessions${q}`)).json()
    if (!q) last = body.data || body.sessions || []
    return (body.data || body.sessions || []).map((s: any) => s.id) as string[]
  }))
  let last: any[] = []
  const rows = () => last
  const ids = async () => {
    const lists = await each()
    for (const list of lists.slice(1)) expect(list.includes(MEET)).toBe(lists[0].includes(MEET))
    return lists[0]
  }
  return { onboarding, ids, rows, reads }
}
const meetRow = (extra: Record<string, unknown> = {}) => ({ id: MEET, source: 'api_server', title: 'Meet Wizard', message_count: 0, started_at: now - 60, ended_at: null, ...extra })
const setupWrite = { chat: MEET, startedAt: '2026-12-20T02:49:58Z', host: 'mac', at: 'welcome', log: [] }

describe('the onboarding chat without state.db (wizard-ux#3165)', () => {
  it('lists the Meet chat Mac setup made, before it holds any message, also once setup is done', async () => {
    const box = await boxWith(meetRow())
    expect(await box.ids()).not.toContain(MEET)   // no onboarding on this box: nothing read, nothing added
    expect(box.reads).toEqual([])
    expect((await box.onboarding(setupWrite)).status).toBe(200)
    const listed = await box.ids()
    expect(listed).toContain(MEET)
    expect(listed).toContain('wizard_1797734000000_cccccccccccc')
    // later steps and the end of setup keep it listed like any other chat
    expect((await box.onboarding({ ...setupWrite, at: 'done', tips: 'no', doneAt: '2026-12-20T03:00:00Z', log: ['bot:welcome:a', 'me:welcome.start:b', 'bot:finish:c', 'me:finish.notips:d'] })).status).toBe(200)
    expect(await box.ids()).toContain(MEET)
  }, 20_000)

  it('lists it on a new install where it is the only chat (Hermes lists none)', async () => {
    const box = await boxWith(meetRow(), false)
    expect(await box.ids()).toEqual([])
    expect((await box.onboarding(setupWrite)).status).toBe(200)
    expect(await box.ids()).toEqual([MEET])
  }, 20_000)

  it('lists an archived Meet chat as archived (Chats › Archive), like any chat', async () => {
    const box = await boxWith(meetRow({ archived: true }))
    expect((await box.onboarding(setupWrite)).status).toBe(200)
    expect(await box.ids()).toContain(MEET)
    expect(box.rows().find((s: any) => s.id === MEET)?.archived).toBe(true)
  }, 20_000)

  it('leaves a hidden Meet chat out, and one Hermes no longer has', async () => {
    for (const row of [meetRow({ hidden: 1 }), null]) {
      const box = await boxWith(row)
      expect((await box.onboarding(setupWrite)).status).toBe(200)
      expect(await box.ids()).not.toContain(MEET)
    }
  }, 20_000)
})
