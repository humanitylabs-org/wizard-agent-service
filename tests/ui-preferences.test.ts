import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWizardServer, listen } from '../server/service.mjs'
import { DEFAULT_UI_PREFERENCES } from '../server/ui-preferences.mjs'
const servers: any[] = [], dirs: string[] = []
afterEach(async () => { await Promise.all(servers.splice(0).map(s => new Promise<void>(r => s.close(r)))); dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })) })
function home() { const d = mkdtempSync(join(tmpdir(), 'ui-prefs-')); dirs.push(d); return d }
async function start(d: string, auth = false) {
  const s = createWizardServer({ wizardOsHome: d, hermesKey: 'test', agentBridge: false, followThrough: false, requireAccess: auth, ...(auth ? { accessVerifier: async () => null } : {}), runQueueStatePath: join(d, 'q.db'), runQueuePollIntervalMs: 0, channelStore: false })
  servers.push(s); const a: any = await listen(s); return `http://127.0.0.1:${a.port}/wizard/v1/ui-preferences`
}
const put = (u: string, value: any, headers = {}) => fetch(u, { method: 'PUT', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(value) })
describe('box-wide UI preferences HTTP contract', () => {
  it('shares phone after-action choice across devices and restart without changing other fields', async () => {
    const d = home(), u = await start(d)
    expect((await (await fetch(u)).json()).chatAfterAction).toBe('stay')
    expect((await put(u, { compact: true, chatAfterAction: 'list' })).status).toBe(200)
    const secondDevice = await start(d)
    expect((await (await fetch(secondDevice)).json()).chatAfterAction).toBe('list')
    for (const chatAfterAction of [null, true, 1, 'back', [], {}]) expect((await put(u, { chatAfterAction, compact: false })).status).toBe(400)
    expect((await (await fetch(u)).json()).compact).toBe(true)
    expect((await put(secondDevice, { chatAfterAction: 'stay' })).status).toBe(200)
    expect((await (await fetch(u)).json()).chatAfterAction).toBe('stay')
  })
  it('defaults, merges only specified keys, persists across restart and leaves settings untouched', async () => {
    const d = home(), original = '{"owner":{"name":"Fixture"},"future":true}\n'; writeFileSync(join(d, 'settings.json'), original)
    const u = await start(d); expect(await (await fetch(u)).json()).toEqual(DEFAULT_UI_PREFERENCES)
    expect((await put(u, { archiveAfterDays: 0, compact: true })).status).toBe(200)
    expect((await put(u, { readyOrder: 'oldest' })).status).toBe(200)
    const u2 = await start(d)
    expect(await (await fetch(u2)).json()).toEqual({ archiveAfterDays: 0, compact: true, chatAfterAction: 'stay', chatLayout: 'day', readyOrder: 'oldest', subjectOrder: [], pinnedChats: [], unpinnedChats: [], spaces: [], savedWizards: [], forgottenWizards: [], wizardReach: {} })
    expect(readFileSync(join(d, 'settings.json'), 'utf8')).toBe(original)
    expect((await fetch(u2)).headers.get('cache-control')).toBe('no-store')
  })
  it('accepts the reopening reply-summary payload and preserves stored choices across restart', async () => {
    const d = home(), file = join(d, 'ui-preferences.json')
    const stored = { compact: true, readyOrder: 'subject', pinnedChats: ['wizard_existing'],
      launcher: { recents: ['calendar'] }, migrations: { 'existing.seed': '2026-11-01T00:00:00Z' }, futureShellKey: { keep: true } }
    writeFileSync(file, JSON.stringify(stored) + '\n')
    const settings = '{"futureSetting":true}\n'; writeFileSync(join(d, 'settings.json'), settings)
    const u = await start(d)
    // skin-host's api.replies.use() reads GET, then emits this when the view reopens
    // and the box has no replySummary yet. Do not add a default that overwrites its cache.
    expect(await (await fetch(u)).json()).not.toHaveProperty('replySummary')
    const replySummary = { on: true, start: 'expanded', length: 'paragraph' }
    expect((await put(u, { replySummary })).status).toBe(200)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ ...stored, replySummary })
    expect((await (await fetch(await start(d))).json()).replySummary).toEqual(replySummary)
    expect((await put(u, { readyOrder: 'oldest' })).status).toBe(200)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ ...stored, readyOrder: 'oldest', replySummary })
    expect(readFileSync(join(d, 'settings.json'), 'utf8')).toBe(settings)
    for (const on of [false, true]) for (const start of ['collapsed', 'expanded']) for (const length of ['line', 'sentences', 'paragraph']) {
      const next = { on, start, length }
      expect((await put(u, { replySummary: next })).status).toBe(200)
      expect((await (await fetch(u)).json()).replySummary).toEqual(next)
    }
    expect((await put(u, { replySummary: { on: false } })).status).toBe(200)
    expect((await (await fetch(u)).json()).replySummary).toEqual({ on: false })
  })
  it('rejects malformed reply-summary fields atomically, without relaxing unknown-key validation', async () => {
    const d = home(), file = join(d, 'ui-preferences.json'), u = await start(d)
    expect((await put(u, { replySummary: { on: true, start: 'collapsed', length: 'sentences' }, compact: true })).status).toBe(200)
    const before = readFileSync(file, 'utf8')
    for (const replySummary of [null, [], true, {}, { on: 1 }, { on: 'true' }, { on: false, start: 'bad' },
      { on: true, length: 'bad' }, { on: true, start: null }, { on: true, length: 140 },
      { on: true, extra: true }, JSON.parse('{"on":true,"__proto__":{}}')]) {
      expect((await put(u, { replySummary, compact: false })).status).toBe(400)
      expect(readFileSync(file, 'utf8')).toBe(before)
    }
    expect((await put(u, { replySummary: { on: true }, unknown: true })).status).toBe(400)
    expect(readFileSync(file, 'utf8')).toBe(before)
  })
  it('validates strictly and never mutates on invalid payload', async () => {
    const u = await start(home())
    for (const value of [null, [], { extra: true }, { compact: 1 }, { archiveAfterDays: -1 }, { archiveAfterDays: '7' }, { readyOrder: 'bad' }, { chatLayout: 'bad' }, { chatLayout: true }, { subjectOrder: [1] }, { subjectOrder: ['a', 'a'] }, { pinnedChats: ['a', 'a'] }, { pinnedChats: ['<x>'] }, { pinnedChats: 'wizard_a' }, JSON.parse('{"__proto__":{}}')]) expect((await put(u, value)).status).toBe(400)
    expect(await (await fetch(u)).json()).toEqual(DEFAULT_UI_PREFERENCES)
    for (const readyOrder of ['newest', 'oldest', 'priority', 'subject']) expect((await put(u, { readyOrder })).status).toBe(200)
    for (const chatLayout of ['status', 'day']) expect((await put(u, { chatLayout })).status).toBe(200)
    expect((await put(u, { chatLayout: 'status' })).status).toBe(200)
    expect((await (await fetch(u)).json()).chatLayout).toBe('status')
    // Pinned chats are box-wide: one device pins, every device reads the same ordered list.
    expect((await put(u, { pinnedChats: ['wizard_1', 'wizardop_2'] })).status).toBe(200)
    expect((await (await fetch(u)).json()).pinnedChats).toEqual(['wizard_1', 'wizardop_2'])
  })
  it('validates owner-created spaces, persists membership and preserves other fields', async () => {
    const u = await start(home())
    const space = { id: 'launch', name: 'WizardOS launch', threads: ['wizard_1', 'wizardop_2'], createdAt: '2026-10-24T12:00:00.000Z' }
    expect((await put(u, { spaces: [space], compact: true })).status).toBe(200)
    expect((await (await fetch(u)).json()).spaces).toEqual([space])
    const invalid = [null, {}, 'x', Array(51).fill(space), [space, space],
      ...[{ id: 'Bad ID' }, { id: 'a'.repeat(49) }, { name: '' }, { name: ' ' }, { name: 'x'.repeat(61) }, { name: 'bad\nname' },
        { threads: ['a', 'a'] }, { threads: ['<x>'] }, { threads: Array.from({length:501}, (_,i)=>'id'+i) },
        { createdAt: 'yesterday' }, { createdAt: '2026-10-24' }, { createdAt: '2026-02-31T00:00:00Z' }, { createdAt: '2026-10-24T25:00:00Z' }, { extra: true }, { id: undefined }].map(p => [{ ...space, ...p }])]
    for (const spaces of invalid) expect((await put(u, { spaces })).status).toBe(400)
    expect((await (await fetch(u)).json()).spaces).toEqual([space])
    // Accepted maximum shape exceeds the former 32 KB file/body ceiling; it must survive a GET.
    // Distinct thread IDs per Space: a chat is in one Space at a time (full writes keep only one copy).
    const large = Array.from({length:50}, (_,i) => ({...space, id:'space-'+i, threads:Array.from({length:500},(_,j)=>'w'+String(i).padStart(2,'0')+'_'+String(j).padStart(176,'x'))}))
    expect((await put(u, { spaces: large })).status).toBe(200)
    expect((await (await fetch(u)).json()).spaces).toEqual(large)
    expect((await put(u, { spaces: [] })).status).toBe(200)
    expect((await (await fetch(u)).json()).compact).toBe(true)
  })
  it('requires owner access, JSON and same-site writes, rejects unsupported methods', async () => {
    const u = await start(home(), true); expect((await fetch(u)).status).toBe(403); expect((await put(u, { compact: true })).status).toBe(403)
    const open = await start(home()); expect((await put(open, {}, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await fetch(open, { method: 'PUT', body: '{}' })).status).toBe(415)
    expect((await fetch(open, { method: 'DELETE' })).status).toBe(405)
    expect((await fetch(open, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{' })).status).toBe(400)
  })
  it('issue 488: owner settings refuse anonymous callers, sibling pages and foreign Origins on every method', async () => {
    const proof = 'ui-prefs-owner-proof-0123456789abcdef0123456789', owner = { 'x-wizard-owner-proof': proof }
    const d = home(), file = join(d, 'ui-preferences.json')
    const s = createWizardServer({ wizardOsHome: d, hermesKey: 'test', agentBridge: false, followThrough: false, requireAccess: false, ownerProof: proof, runQueueStatePath: join(d, 'q.db'), runQueuePollIntervalMs: 0, channelStore: true })
    servers.push(s); const a: any = await listen(s), base = `http://127.0.0.1:${a.port}`, u = `${base}/wizard/v1/ui-preferences`
    const body = (method: string, value: any, headers = {}) => fetch(u, { method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(value) })
    // Anonymous and a wrong proof: nothing read, nothing written.
    for (const h of [{}, { 'x-wizard-owner-proof': 'wrong-proof-0123456789abcdef0123456789' }]) {
      expect((await fetch(u, { headers: h })).status).toBe(403)
      expect((await body('PUT', { compact: true }, h)).status).toBe(403)
      expect((await body('PATCH', { ops: [{ op: 'add', key: 'pinnedChats', item: 'wizard_x' }] }, h)).status).toBe(403)
      expect((await fetch(`${base}/wizard/v1/channels`, { headers: h })).status).toBe(403)
    }
    expect(existsSync(file)).toBe(false)
    // The owner, but from another site, a sibling app (same-site) or a foreign Origin: refused for reads too.
    for (const h of [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { origin: 'http://127.0.0.1:1' }, { origin: 'null' }]) {
      expect((await fetch(u, { headers: { ...owner, ...h } })).status).toBe(403)
      expect((await body('PUT', { compact: true }, { ...owner, ...h })).status).toBe(403)
      expect((await fetch(`${base}/wizard/v1/channels`, { headers: { ...owner, ...h } })).status).toBe(403)
    }
    expect(existsSync(file)).toBe(false)
    // Writes still need JSON.
    expect((await fetch(u, { method: 'PUT', headers: owner, body: '{}' })).status).toBe(415)
    // The shell's own reads and writes (same origin, own Origin, or a server caller with no browser headers) work.
    expect((await body('PUT', { compact: true }, { ...owner, 'sec-fetch-site': 'same-origin', origin: base })).status).toBe(200)
    expect((await body('PATCH', { ops: [{ op: 'add', key: 'pinnedChats', item: 'wizard_a' }] }, { ...owner, 'sec-fetch-site': 'same-origin', origin: base })).status).toBe(200)
    const read = await fetch(u, { headers: { ...owner, 'sec-fetch-site': 'same-origin' } }); expect(read.status).toBe(200)
    expect(await read.json()).toMatchObject({ compact: true, pinnedChats: ['wizard_a'] })
    expect((await fetch(u, { headers: owner })).status).toBe(200)
    expect((await fetch(`${base}/wizard/v1/channels`, { headers: { ...owner, 'sec-fetch-site': 'same-origin' } })).status).toBe(200)
  })
  it('reads leniently: an unknown stored key is dropped, valid keys kept, defaults filled', async () => {
    const d = home(), file = join(d, 'ui-preferences.json'), stored = '{"compact":true,"futureShellKey":{"x":1}}\n'
    writeFileSync(file, stored); const u = await start(d)
    const r = await fetch(u); expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ ...DEFAULT_UI_PREFERENCES, compact: true })
    expect(readFileSync(file, 'utf8')).toBe(stored)
    // A write from this (older) version keeps the newer key on disk for a later roll-forward.
    expect((await put(u, { readyOrder: 'priority' })).status).toBe(200)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ compact: true, futureShellKey: { x: 1 }, readyOrder: 'priority' })
    expect(await (await fetch(u)).json()).toEqual({ ...DEFAULT_UI_PREFERENCES, compact: true, readyOrder: 'priority' })
  })
  it('reads leniently: an invalid stored value defaults only that key', async () => {
    const d = home(); writeFileSync(join(d, 'ui-preferences.json'), JSON.stringify({ archiveAfterDays: 9999, compact: true, readyOrder: 'chaos', subjectOrder: ['a', 'b'] }))
    const u = await start(d); const r = await fetch(u); expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ archiveAfterDays: 7, compact: true, chatAfterAction: 'stay', chatLayout: 'day', readyOrder: 'newest', subjectOrder: ['a', 'b'], pinnedChats: [], unpinnedChats: [], spaces: [], savedWizards: [], forgottenWizards: [], wizardReach: {} })
    expect((await put(u, { archiveAfterDays: 9999 })).status).toBe(400)
  })
  it('unparseable stored state serves defaults without overwriting it until the next valid PUT', async () => {
    const d = home(), file = join(d, 'ui-preferences.json'); writeFileSync(file, '{broken'); const u = await start(d)
    const r = await fetch(u); expect(r.status).toBe(200); expect(await r.json()).toEqual(DEFAULT_UI_PREFERENCES)
    expect(readFileSync(file, 'utf8')).toBe('{broken')
    expect((await put(u, { extra: true })).status).toBe(400); expect(readFileSync(file, 'utf8')).toBe('{broken')
    expect((await put(u, { compact: true })).status).toBe(200)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ compact: true })
    for (const bad of ['[1,2]', 'null', '"x"']) { writeFileSync(file, bad); const g = await fetch(u); expect(g.status).toBe(200); expect(await g.json()).toEqual(DEFAULT_UI_PREFERENCES) }
  })
  it('concurrent partial writes preserve all unrelated preferences', async () => {
    const u = await start(home()); await Promise.all([put(u, { compact: true }), put(u, { readyOrder: 'subject' }), put(u, { archiveAfterDays: 14 })])
    expect(await (await fetch(u)).json()).toEqual({ compact: true, chatAfterAction: 'stay', chatLayout: 'day', readyOrder: 'subject', archiveAfterDays: 14, subjectOrder: [], pinnedChats: [], unpinnedChats: [], spaces: [], savedWizards: [], forgottenWizards: [], wizardReach: {} })
  })
})

const patch = (u: string, ops: any, headers = {}) => fetch(u, { method: 'PATCH', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ ops }) })
describe('item operations on shared lists (PATCH)', () => {
  const space = (id: string, threads: string[] = []) => ({ id, name: 'Space ' + id, threads, createdAt: '2026-10-28T08:00:00.000Z' })
  it('two devices editing the same list at the same moment both keep their change', async () => {
    const u = await start(home())
    expect((await put(u, { spaces: [space('work', ['wizard_1'])], pinnedChats: ['wizard_1'], subjectOrder: ['Home', 'Work'] })).status).toBe(200)
    // Each device only knows its own item; neither sends a whole list, so neither can erase the other.
    const r = await Promise.all([
      patch(u, [{ op: 'add', key: 'spaces/work/threads', item: 'wizard_desk' }, { op: 'add', key: 'pinnedChats', item: 'wizard_desk' }]),
      patch(u, [{ op: 'add', key: 'spaces/work/threads', item: 'wizard_phone' }, { op: 'remove', key: 'pinnedChats', item: 'wizard_1' }, { op: 'add', key: 'spaces', item: space('home') }]),
      patch(u, [{ op: 'front', key: 'subjectOrder', items: ['Work', 'Ideas'] }]),
    ])
    expect(r.map(x => x.status)).toEqual([200, 200, 200])
    const got = await (await fetch(u)).json()
    expect(got.spaces.map((s: any) => [s.id, s.threads])).toEqual([['work', ['wizard_1', 'wizard_desk', 'wizard_phone']], ['home', []]])
    expect(got.pinnedChats).toEqual(['wizard_desk'])
    expect(got.subjectOrder).toEqual(['Work', 'Ideas', 'Home'])
    expect(await (await patch(u, [{ op: 'add', key: 'pinnedChats', item: 'wizard_x' }])).json()).toMatchObject({ pinnedChats: ['wizard_desk', 'wizard_x'], compact: false })
  })
  it('operations are idempotent and a gone Space is a no-op, not an error', async () => {
    const u = await start(home())
    const ops = [{ op: 'add', key: 'spaces', item: space('a', ['wizard_1']) }, { op: 'add', key: 'spaces/a/threads', item: 'wizard_2' }, { op: 'set', key: 'spaces/a/name', item: 'Renamed' }]
    const once = await (await patch(u, ops)).json(), twice = await (await patch(u, ops)).json()
    expect(twice).toEqual(once); expect(once.spaces).toEqual([{ ...space('a', ['wizard_1', 'wizard_2']), name: 'Renamed' }])
    expect((await patch(u, [{ op: 'remove', key: 'spaces', item: 'a' }, { op: 'add', key: 'spaces/a/threads', item: 'wizard_3' }])).status).toBe(200)
    expect((await (await fetch(u)).json()).spaces).toEqual([])
  })
  it('rejects malformed operations and results that break a list limit without writing anything', async () => {
    const d = home(), u = await start(d)
    expect((await put(u, { subjectOrder: ['A'], pinnedChats: Array.from({ length: 300 }, (_, i) => 'wizard_' + i) })).status).toBe(200)
    const before = readFileSync(join(d, 'ui-preferences.json'), 'utf8')
    for (const ops of [undefined, [], {}, [null], [{ op: 'add', key: 'compact', item: true }], [{ op: 'add', key: 'pinnedChats', item: 1 }], [{ op: 'add', key: 'pinnedChats', item: '<x>' }],
      [{ op: 'add', key: 'pinnedChats', item: 'wizard_new' }], [{ op: 'front', key: 'pinnedChats', items: ['a'] }], [{ op: 'add', key: 'spaces', item: { id: 'Bad ID' } }],
      [{ op: 'set', key: 'spaces/a/name', item: '' }], [{ op: 'add', key: 'spaces/a/threads', item: 'x', extra: 1 }], [{ op: 'move', key: 'subjectOrder', item: 'A' }],
      [{ op: 'remove', key: 'pinnedChats', item: '<invalid>' }], [{ op: 'remove', key: 'subjectOrder', item: 'bad\nsubject' }], [{ op: 'front', key: 'subjectOrder', items: ['x'.repeat(121)] }],
      [{ op: 'remove', key: 'spaces', item: 'Bad ID' }], [{ op: 'remove', key: 'spaces/a/threads', item: '<x>' }], Array(101).fill({ op: 'remove', key: 'pinnedChats', item: 'x' })])
      expect((await fetch(u, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ops }) })).status).toBe(400)
    expect((await fetch(u, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ops: [], compact: true }) })).status).toBe(400)
    expect(readFileSync(join(d, 'ui-preferences.json'), 'utf8')).toBe(before)
  })
  it('keeps PUT working for older shells, and PATCH needs the same access, JSON and same-site write as PUT', async () => {
    const u = await start(home(), true); expect((await patch(u, [{ op: 'add', key: 'pinnedChats', item: 'wizard_1' }])).status).toBe(403)
    const open = await start(home())
    expect((await patch(open, [{ op: 'add', key: 'pinnedChats', item: 'wizard_1' }], { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await fetch(open, { method: 'PATCH', body: '{"ops":[]}' })).status).toBe(415)
    const allowed = await fetch(open, { method: 'DELETE' }); expect(allowed.status).toBe(405); expect(allowed.headers.get('allow')).toBe('GET, PUT, PATCH')
    expect((await put(open, { pinnedChats: ['wizard_old_shell'] })).status).toBe(200)
    expect((await (await patch(open, [{ op: 'add', key: 'pinnedChats', item: 'wizard_new_shell' }])).json()).pinnedChats).toEqual(['wizard_old_shell', 'wizard_new_shell'])
  })
  it('keeps stored keys this version does not know', async () => {
    const d = home(), file = join(d, 'ui-preferences.json'); writeFileSync(file, JSON.stringify({ future: { x: 1 }, compact: true }))
    const u = await start(d); expect((await patch(u, [{ op: 'add', key: 'pinnedChats', item: 'wizard_1' }])).status).toBe(200)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ future: { x: 1 }, compact: true, pinnedChats: ['wizard_1'] })
  })
})

// wizard-ux issue 1237: the owner's other Wizards live on the box, so every device signed into it shows the same switcher.
describe('saved Wizards (box-wide switcher list)', () => {
  const w = (id: string, url: string, name = 'Wizard ' + id) => ({ id, name, url })
  it('a Wizard added on one device is read by another, rename and forget act on the box entry, restart keeps it', async () => {
    const d = home(), desktop = await start(d), phone = await start(d)
    expect((await (await fetch(phone)).json()).savedWizards).toEqual([])
    expect((await patch(desktop, [{ op: 'add', key: 'savedWizards', item: w('remote-1', 'https://archimedes.example.ts.net/', 'Archimedes') }])).status).toBe(200)
    expect((await (await fetch(phone)).json()).savedWizards).toEqual([w('remote-1', 'https://archimedes.example.ts.net/', 'Archimedes')])
    // Same id or same origin again is a no-op (two devices uploading the same local entry once each).
    await patch(phone, [{ op: 'add', key: 'savedWizards', item: w('remote-1', 'https://other.example/') }, { op: 'add', key: 'savedWizards', item: w('from-x', 'https://archimedes.example.ts.net/wizard-os-home/') }])
    expect((await (await fetch(desktop)).json()).savedWizards).toHaveLength(1)
    expect((await patch(phone, [{ op: 'set', key: 'savedWizards/remote-1/name', item: '  Archie ' }])).status).toBe(200)
    expect((await (await fetch(await start(d))).json()).savedWizards).toEqual([w('remote-1', 'https://archimedes.example.ts.net/', 'Archie')])
    expect((await patch(desktop, [{ op: 'remove', key: 'savedWizards', item: 'remote-1' }, { op: 'set', key: 'savedWizards/remote-1/name', item: 'Gone' }])).status).toBe(200)
    expect((await (await fetch(phone)).json()).savedWizards).toEqual([])
  })
  it('rejects malformed entries, credentials in addresses and a list over 100 without writing anything', async () => {
    const d = home(), u = await start(d)
    expect((await put(u, { savedWizards: Array.from({ length: 100 }, (_, i) => w('r' + i, `https://w${i}.example/`)) })).status).toBe(200)
    const before = readFileSync(join(d, 'ui-preferences.json'), 'utf8')
    for (const ops of [[{ op: 'add', key: 'savedWizards', item: w('r100', 'https://w100.example/') }], [{ op: 'add', key: 'savedWizards', item: w('x', 'ftp://w.example/') }],
      [{ op: 'add', key: 'savedWizards', item: w('x', 'https://me:pw@w.example/') }], [{ op: 'add', key: 'savedWizards', item: w('x', 'https://w.example') }],
      [{ op: 'add', key: 'savedWizards', item: { ...w('x', 'https://w.example/'), token: 't' } }], [{ op: 'add', key: 'savedWizards', item: w('bad id', 'https://w.example/') }],
      [{ op: 'add', key: 'savedWizards', item: w('x', 'https://w.example/', '') }], [{ op: 'remove', key: 'savedWizards', item: 'bad id' }],
      [{ op: 'set', key: 'savedWizards/r1/name', item: 'a\nb' }], [{ op: 'add', key: 'savedWizards/r1/name', item: 'x' }]])
      expect((await patch(u, ops)).status).toBe(400)
    for (const savedWizards of [[w('a', 'https://a.example/'), w('a', 'https://b.example/')], [w('a', 'https://a.example/'), w('b', 'https://a.example/x')], {}, [null]])
      expect((await put(u, { savedWizards })).status).toBe(400)
    expect(readFileSync(join(d, 'ui-preferences.json'), 'utf8')).toBe(before)
  })
  // wizard-ux issue 3118: the owner's agent removes a dead Wizard from every device with one op.
  it('forgetting a Wizard is one op on the box: it drops the saved entry, every device reads it, adding again clears it', async () => {
    const d = home(), agent = await start(d), phone = await start(d)
    await patch(agent, [{ op: 'add', key: 'savedWizards', item: w('from-forum', 'https://forum.example.ts.net/', 'forum') }, { op: 'add', key: 'savedWizards', item: w('keep', 'https://keep.example/') }])
    expect((await patch(agent, [{ op: 'add', key: 'forgottenWizards', item: 'https://forum.example.ts.net' }, { op: 'add', key: 'forgottenWizards', item: 'http://old.example:8443' }])).status).toBe(200)
    const seen = await (await fetch(phone)).json()
    expect(seen.forgottenWizards).toEqual(['https://forum.example.ts.net', 'http://old.example:8443'])
    expect(seen.savedWizards).toEqual([w('keep', 'https://keep.example/')])
    // Forgetting twice keeps one entry; removing it (the Wizard was added again) clears it; restart keeps the list.
    await patch(phone, [{ op: 'add', key: 'forgottenWizards', item: 'http://old.example:8443' }, { op: 'remove', key: 'forgottenWizards', item: 'https://forum.example.ts.net' }])
    expect((await (await fetch(await start(d))).json()).forgottenWizards).toEqual(['http://old.example:8443'])
    for (const item of ['https://forum.example/', 'https://forum.example/x', 'ftp://forum.example', 'https://me:pw@forum.example', 'forum', 42])
      expect((await patch(agent, [{ op: 'add', key: 'forgottenWizards', item }])).status).toBe(400)
    expect((await patch(agent, [{ op: 'set', key: 'forgottenWizards', item: 'https://a.example' }])).status).toBe(400)
    // At most 200: the oldest goes.
    for (let i = 0; i < 4; i++) await patch(agent, Array.from({ length: 60 }, (_, j) => ({ op: 'add', key: 'forgottenWizards', item: `https://w${i * 60 + j}.example` })))
    const many = (await (await fetch(phone)).json()).forgottenWizards
    expect(many).toHaveLength(200); expect(many.at(-1)).toBe('https://w239.example'); expect(many[0]).toBe('https://w40.example')
    expect((await put(agent, { forgottenWizards: ['https://a.example', 'https://a.example'] })).status).toBe(400)
  })
  // wizard-ux issue 3118: the phone app's checks reach every device, so the desktop folds a dead Wizard too.
  it('one check per op lands in wizardReach; results merge in any order; bad ones are 400', async () => {
    const d = home(), phone = await start(d), desktop = await start(d), o = 'https://forum.example.ts.net', t = Date.now() - 60_000
    expect((await (await fetch(desktop)).json()).wizardReach).toEqual({})
    await patch(phone, [{ op: 'set', key: 'wizardReach', item: { origin: o, ok: false, at: t } }, { op: 'set', key: 'wizardReach', item: { origin: o, ok: false, at: t + 1000 } }])
    expect((await (await fetch(desktop)).json()).wizardReach).toEqual({ [o]: { fail: t + 1000, down: t } })
    await patch(phone, [{ op: 'set', key: 'wizardReach', item: { origin: o, ok: true, at: t + 2000 } }, { op: 'set', key: 'wizardReach', item: { origin: o, ok: true, at: t + 1500 } }])
    expect((await (await fetch(await start(d))).json()).wizardReach).toEqual({ [o]: { fail: t + 1000, ok: t + 2000 } })
    // A late failure from before the last answer leaves it answered (no down); a newer one marks when it went down.
    await patch(phone, [{ op: 'set', key: 'wizardReach', item: { origin: o, ok: false, at: t + 1500 } }])
    expect((await (await fetch(desktop)).json()).wizardReach).toEqual({ [o]: { fail: t + 1500, ok: t + 2000 } })
    await patch(phone, [{ op: 'set', key: 'wizardReach', item: { origin: o, ok: false, at: t + 4000 } }, { op: 'set', key: 'wizardReach', item: { origin: o, ok: false, at: t + 3000 } }])
    expect((await (await fetch(desktop)).json()).wizardReach).toEqual({ [o]: { fail: t + 4000, ok: t + 2000, down: t + 3000 } })
    for (const item of [{ origin: o, ok: true }, { origin: o + '/', ok: true, at: t }, { origin: o, ok: 'yes', at: t }, { origin: o, ok: true, at: Date.now() + 3_600_000 }, { origin: o, ok: true, at: t, extra: 1 }])
      expect((await patch(phone, [{ op: 'set', key: 'wizardReach', item }])).status).toBe(400)
    expect((await put(phone, { wizardReach: { 'https://a.example/': { ok: 1 } } })).status).toBe(400)
  })
})

// wizard-ux issue 2047: the phone Apps panel edits Favorites and its Recent removals one item at a time, so a phone that
// had not pulled (or edited at the same moment) never erases another phone's edit.
describe('phone Apps panel lists (appFavorites, appRecentHidden) by item operation', () => {
  it('two phones star different apps and take different apps off Recent; the box keeps every edit', async () => {
    const d = home(), a = await start(d), b = await start(d)
    expect((await patch(a, [{ op: 'add', key: 'appFavorites', item: 'notes' }])).status).toBe(200)
    expect((await patch(b, [{ op: 'add', key: 'appFavorites', item: 'music' }, { op: 'add', key: 'appFavorites', item: 'notes' }])).status).toBe(200)
    await patch(a, [{ op: 'add', key: 'appRecentHidden', item: 'wizard-music' }])
    await patch(b, [{ op: 'add', key: 'appRecentHidden', item: 'agent.claude' }])
    const got = await (await fetch(await start(d))).json()
    expect(got.appFavorites).toEqual(['notes', 'music'])
    expect(got.appRecentHidden).toEqual(['wizard-music', 'agent.claude'])
    expect((await (await patch(a, [{ op: 'remove', key: 'appRecentHidden', item: 'wizard-music' }, { op: 'remove', key: 'appFavorites', item: 'gone' }])).json()).appRecentHidden).toEqual(['agent.claude'])
  })
  it('move puts an app before the first of the apps that followed it that is still listed; a removed app stays removed', async () => {
    const d = home(), u = await start(d)
    expect((await put(u, { appFavorites: ['calendar', 'music', 'notes'] })).status).toBe(200)
    await patch(u, [{ op: 'remove', key: 'appFavorites', item: 'calendar' }]) // another phone
    expect((await (await patch(u, [{ op: 'move', key: 'appFavorites', item: 'notes', items: ['calendar', 'music'] }])).json()).appFavorites).toEqual(['notes', 'music'])
    expect((await (await patch(u, [{ op: 'move', key: 'appFavorites', item: 'notes', items: [] }])).json()).appFavorites).toEqual(['music', 'notes'])
    expect((await (await patch(u, [{ op: 'move', key: 'appFavorites', item: 'calendar', items: ['music'] }])).json()).appFavorites).toEqual(['music', 'notes'])
    // A batch resent after a lost answer (move to the end, then add) lands the same way twice.
    const batch = [{ op: 'move', key: 'appFavorites', item: 'music', items: [], after: ['notes'] }, { op: 'add', key: 'appFavorites', item: 'maps' }]
    expect((await (await patch(u, batch)).json()).appFavorites).toEqual(['notes', 'music', 'maps'])
    expect((await (await patch(u, batch)).json()).appFavorites).toEqual(['notes', 'music', 'maps'])
  })
  it('full lists: Favorites stay as they are, Recent removals drop their oldest; malformed operations write nothing', async () => {
    const d = home(), u = await start(d), ids = Array.from({ length: 100 }, (_, i) => 'app' + i)
    expect((await put(u, { appFavorites: ids, appRecentHidden: ids })).status).toBe(200)
    const j = await (await patch(u, [{ op: 'add', key: 'appFavorites', item: 'new' }, { op: 'add', key: 'appRecentHidden', item: 'new' }])).json()
    expect(j.appFavorites).toEqual(ids); expect(j.appRecentHidden).toEqual([...ids.slice(1), 'new'])
    const before = readFileSync(join(d, 'ui-preferences.json'), 'utf8')
    for (const ops of [[{ op: 'add', key: 'appFavorites', item: 'agent:claude' }], [{ op: 'add', key: 'appFavorites', item: 1 }], [{ op: 'move', key: 'appRecentHidden', item: 'app1', items: [] }],
      [{ op: 'move', key: 'appFavorites', item: 'app1' }], [{ op: 'move', key: 'appFavorites', item: 'app1', items: ['bad id'] }], [{ op: 'front', key: 'appFavorites', items: ['app1'] }],
      [{ op: 'add', key: 'appFavorites', item: 'app1', items: [] }], [{ op: 'remove', key: 'appRecentHidden', item: '' }],
      [{ op: 'move', key: 'appFavorites', item: 'app1', items: [], after: ['a:b'] }], [{ op: 'add', key: 'appFavorites', item: 'app1', after: [] }], [{ op: 'add', key: 'pinnedChats', item: 'wizard_1', after: [] }]])
      expect((await patch(u, ops)).status).toBe(400)
    expect(readFileSync(join(d, 'ui-preferences.json'), 'utf8')).toBe(before)
  })
})
