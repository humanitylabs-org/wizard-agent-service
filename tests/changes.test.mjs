// Change number long-poll (wizard-ux issue 2332): GET /wizard/v1/changes, server/changes.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CHANGE_PARTS, createChangeFeed, fileSignature, parseChangesQuery, sqliteSignature } from '../server/changes.mjs'
import { createWizardServer, listen } from '../server/service.mjs'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const HEX16 = /^[0-9a-f]{16}$/u

function fakeParts() {
  const state = { sessions: 'a', seen: 'b', calls: 0 }
  return { state, parts: () => { state.calls++; return { sessions: state.sessions, seen: state.seen } } }
}

test('snapshot: every part is present as 16 hex, missing sources hash like "-"', () => {
  const feed = createChangeFeed({ parts: () => ({ sessions: '/home/owner/.hermes/state.db 1700000000000:4096' }) })
  const snap = feed.snapshot()
  assert.match(snap.rev, HEX16)
  assert.deepEqual(Object.keys(snap.parts), CHANGE_PARTS)
  for (const value of Object.values(snap.parts)) assert.match(value, HEX16)
  assert.equal(snap.parts.seen, snap.parts.channels)
  const empty = createChangeFeed({ parts: () => ({ seen: '-|-|-', inbox: '-+-' }) }).snapshot().parts
  assert.equal(empty.seen, snap.parts.seen); assert.equal(empty.inbox, snap.parts.seen)
  assert.notEqual(snap.parts.sessions, snap.parts.seen)
  assert.doesNotMatch(JSON.stringify(snap), /home|owner|state\.db|1700000000000|4096/u)
})

test('answers at once when since differs from the current rev, or wait is 0', async () => {
  const { parts } = fakeParts(), feed = createChangeFeed({ parts, checkMs: 20 })
  const t0 = Date.now()
  const first = await feed.wait('', 10)
  assert.match(first.rev, HEX16)
  assert.deepEqual(await feed.wait('stale', 10), first)
  assert.deepEqual(await feed.wait(first.rev, 0), first)
  assert.ok(Date.now() - t0 < 500)
  assert.equal(feed.ticking(), false)
})

test('holds until a part changes, then answers the new rev', async () => {
  const { state, parts } = fakeParts(), feed = createChangeFeed({ parts, checkMs: 20 })
  const before = feed.snapshot()
  let settled = null
  const waiting = feed.wait(before.rev, 10).then(v => { settled = v; return v })
  await sleep(80)
  assert.equal(settled, null)
  assert.equal(feed.waiting(), 1); assert.equal(feed.ticking(), true)
  state.seen = 'b2'
  const after = await waiting
  assert.notEqual(after.rev, before.rev)
  assert.notEqual(after.parts.seen, before.parts.seen)
  assert.equal(after.parts.sessions, before.parts.sessions)
  assert.equal(feed.waiting(), 0); assert.equal(feed.ticking(), false)
})

test('times out with the same rev when nothing moves', async () => {
  const { parts } = fakeParts(), feed = createChangeFeed({ parts, checkMs: 20 })
  const rev = feed.snapshot().rev, t0 = Date.now()
  const got = await feed.wait(rev, 0.15)
  assert.equal(got.rev, rev)
  assert.ok(Date.now() - t0 >= 140)
  assert.equal(feed.ticking(), false)
})

test('one shared checker for many waiters; abort releases a waiter and the last one stops the timer', async () => {
  const { state, parts } = fakeParts(), feed = createChangeFeed({ parts, checkMs: 30 })
  const rev = feed.snapshot().rev
  const a = new AbortController(), b = new AbortController()
  const wa = feed.wait(rev, 10, a.signal), wb = feed.wait(rev, 10, b.signal)
  assert.equal(feed.waiting(), 2)
  state.calls = 0
  await sleep(100)
  assert.ok(state.calls >= 2 && state.calls <= 4, `one signature read per tick for both waiters, got ${state.calls}`)
  a.abort(); assert.equal((await wa).rev, rev)
  assert.equal(feed.waiting(), 1); assert.equal(feed.ticking(), true)
  b.abort(); await wb
  assert.equal(feed.waiting(), 0); assert.equal(feed.ticking(), false)
  state.calls = 0
  await sleep(100)
  assert.equal(state.calls, 0, 'no work at all when nobody waits')
})

test('no timer when nobody waits; an already aborted signal answers at once', async () => {
  const { parts } = fakeParts(), feed = createChangeFeed({ parts, checkMs: 10 })
  feed.snapshot(); assert.equal(feed.ticking(), false)
  const gone = new AbortController(); gone.abort()
  await feed.wait(feed.snapshot().rev, 10, gone.signal)
  assert.equal(feed.ticking(), false); assert.equal(feed.waiting(), 0)
})

test('query: wait is clamped to 0..30, since is at most 64 chars, bad numbers are refused', () => {
  const q = s => parseChangesQuery(new URLSearchParams(s))
  assert.deepEqual(q(''), { since: '', wait: 0 })
  assert.deepEqual(q('since=abc&wait=12'), { since: 'abc', wait: 12 })
  assert.equal(q('wait=999').wait, 30)
  assert.equal(q('wait=-4').wait, 0)
  assert.equal(q('wait=abc'), null)
  assert.equal(q('wait=Infinity'), null)
  assert.equal(q(`since=${'x'.repeat(65)}`), null)
  assert.equal(q(`since=${'x'.repeat(64)}`).since.length, 64)
})

test('file signatures: stat only, "-" for missing, SQLite adds its -wal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'changes-sig-'))
  try {
    const db = join(dir, 'x.db')
    assert.equal(fileSignature(''), '-'); assert.equal(fileSignature(db), '-'); assert.equal(sqliteSignature(''), '-')
    writeFileSync(db, 'abc')
    const plain = sqliteSignature(db)
    assert.match(plain, /^\d+(\.\d+)?:3\+-$/u)
    writeFileSync(`${db}-wal`, 'w')
    assert.notEqual(sqliteSignature(db), plain)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

async function startService(extra = {}) {
  const d = mkdtempSync(join(tmpdir(), 'changes-http-'))
  const s = createWizardServer({ wizardOsHome: d, hermesKey: 'test', agentBridge: false, followThrough: false, requireAccess: false, runQueueStatePath: join(d, 'q.db'), runQueuePollIntervalMs: 0, changesCheckMs: 50, ...extra })
  const a = await listen(s)
  return { d, base: `http://127.0.0.1:${a.port}`, close: async () => { s.closeAllConnections?.(); await new Promise(r => s.close(r)); rmSync(d, { recursive: true, force: true }) } }
}

test('HTTP: GET answers the change number with no-store; other methods 405; bad query 400', async () => {
  const svc = await startService()
  try {
    const r = await fetch(`${svc.base}/wizard/v1/changes`)
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('cache-control'), 'no-store')
    const j = await r.json()
    assert.match(j.rev, HEX16)
    assert.deepEqual(Object.keys(j.parts), CHANGE_PARTS)
    assert.doesNotMatch(JSON.stringify(j), new RegExp(svc.d.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') + '|json|sqlite|\\.db', 'u'))
    const post = await fetch(`${svc.base}/wizard/v1/changes`, { method: 'POST' })
    assert.equal(post.status, 405); assert.equal(post.headers.get('allow'), 'GET')
    assert.equal((await fetch(`${svc.base}/wizard/v1/changes?wait=soon`)).status, 400)
    assert.deepEqual(await (await fetch(`${svc.base}/wizard/v1/changes?wait=nope`)).json(), { error: 'invalid_query' })
  } finally { await svc.close() }
})

test('HTTP: a held request answers when the owner changes a preference file, and times out unchanged', async () => {
  const svc = await startService()
  try {
    const first = await (await fetch(`${svc.base}/wizard/v1/changes`)).json()
    const t0 = Date.now(), same = await (await fetch(`${svc.base}/wizard/v1/changes?since=${first.rev}&wait=0.3`)).json()
    assert.equal(same.rev, first.rev); assert.ok(Date.now() - t0 >= 250)
    const held = fetch(`${svc.base}/wizard/v1/changes?since=${first.rev}&wait=20`).then(r => r.json())
    await sleep(150)
    writeFileSync(join(svc.d, 'ui-preferences.json'), '{"schema":1}')
    const next = await held
    assert.notEqual(next.rev, first.rev)
    assert.notEqual(next.parts.preferences, first.parts.preferences)
    assert.equal(next.parts.sessions, first.parts.sessions)
    assert.ok(Date.now() - t0 < 5000)
  } finally { await svc.close() }
})

test('HTTP: a caller without verified access is refused like workspaces', async () => {
  const svc = await startService({ requireAccess: true, accessVerifier: async () => null })
  try {
    const r = await fetch(`${svc.base}/wizard/v1/changes`)
    assert.equal(r.status, 403)
  } finally { await svc.close() }
})

test('HTTP: a graceful restart hold moves the restart part, so the shell reads health only then', async () => {
  const svc = await startService({ gracefulRestart: true })
  try {
    const first = await (await fetch(`${svc.base}/wizard/v1/changes`)).json()
    const held = fetch(`${svc.base}/wizard/v1/changes?since=${first.rev}&wait=20`).then(r => r.json())
    await sleep(150)
    const hold = await fetch(`${svc.base}/wizard/v1/restart`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'update' }) })
    assert.equal(hold.status, 200, await hold.clone().text())
    const next = await held
    assert.notEqual(next.parts.restart, first.parts.restart)
    assert.equal(next.parts.sessions, first.parts.sessions)
    const gone = fetch(`${svc.base}/wizard/v1/changes?since=${next.rev}&wait=20`).then(r => r.json())
    await sleep(150)
    assert.equal((await fetch(`${svc.base}/wizard/v1/restart`, { method: 'DELETE' })).status, 200)
    assert.equal((await gone).parts.restart, first.parts.restart, 'no hold hashes like before it')
  } finally { await svc.close() }
})
