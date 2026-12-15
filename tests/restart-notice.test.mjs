// Restart notice (humanitylabs-org/wizard-os#1650): a restarter says what is about to restart, why and for how long;
// /wizard/health carries it and the change long-poll's `restart` part moves, so an open app hears it in seconds.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRestartNotice } from '../server/restart-notice.mjs'
import { createWizardServer, listen } from '../server/service.mjs'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const json = { 'Content-Type': 'application/json' }

async function startService(extra = {}) {
  const d = mkdtempSync(join(tmpdir(), 'restart-notice-'))
  const s = createWizardServer({ wizardOsHome: d, hermesKey: 'test', agentBridge: false, followThrough: false, requireAccess: false, runQueueStatePath: join(d, 'q.db'), runQueuePollIntervalMs: 0, changesCheckMs: 50, ...extra })
  const a = await listen(s)
  return { d, base: `http://127.0.0.1:${a.port}`, close: async () => { s.closeAllConnections?.(); await new Promise(r => s.close(r)); rmSync(d, { recursive: true, force: true }) } }
}

test('notice: defaults, validation and its own lapse', () => {
  let t = 1_800_000_000_000
  const n = createRestartNotice({ now: () => t, log: () => {} })
  assert.deepEqual(n.status(), { notice: null })
  assert.equal(n.signature(), '')
  const set = n.set({ what: 'system', reason: '  System   update ', expect_s: 120 }).notice
  assert.equal(set.what, 'system'); assert.equal(set.reason, 'System update'); assert.equal(set.expect_s, 120)
  assert.equal(set.at, new Date(t).toISOString())
  assert.match(n.signature(), /^notice\|system\|/u)
  assert.equal(n.set({}).notice.expect_s, 120, 'no expect_s: about two minutes')
  for (const bad of [{ what: 'kernel' }, { reason: '<b>x</b>' }, { reason: 'x'.repeat(81) }, { reason: 7 }, { expect_s: 0 }, { expect_s: 99999 }, { expect_s: 'soon' }]) {
    assert.throws(() => n.set(bad), e => e.status === 400, JSON.stringify(bad))
  }
  // Kept at least 10 minutes, three times the expected time, at most 30 minutes; then it lapses by itself.
  n.set({ what: 'hermes', expect_s: 60 })
  t += 9 * 60_000; assert.ok(n.current())
  t += 2 * 60_000; assert.equal(n.current(), null)
  n.set({ what: 'wizardos', expect_s: 3600 })
  t += 31 * 60_000; assert.equal(n.current(), null)
  n.set({ what: 'app' }); assert.deepEqual(n.clear(), { notice: null }); assert.equal(n.current(), null)
})

test('HTTP: a posted notice is on /wizard/health and moves the restart part at once; DELETE ends it', async () => {
  // The change feed's own tick is a minute here: only the notice's poke can answer the waiting app in time.
  const svc = await startService({ changesCheckMs: 60_000 })
  try {
    const health0 = await (await fetch(`${svc.base}/wizard/health`)).json()
    assert.equal(health0.restart_notice, undefined, 'no notice: health is as before')
    const first = await (await fetch(`${svc.base}/wizard/v1/changes`)).json()
    const held = fetch(`${svc.base}/wizard/v1/changes?since=${first.rev}&wait=20`).then(r => r.json())
    await sleep(150)
    const t0 = Date.now()
    const post = await fetch(`${svc.base}/wizard/v1/restart-notice`, { method: 'POST', headers: json, body: JSON.stringify({ what: 'system', reason: 'System update', expect_s: 120 }) })
    assert.equal(post.status, 200, await post.clone().text())
    const next = await held
    assert.ok(Date.now() - t0 < 1000, `an open app hears it at once (${Date.now() - t0} ms), before a reboot can take the service`)
    assert.notEqual(next.parts.restart, first.parts.restart)
    assert.equal(next.parts.sessions, first.parts.sessions)
    const health = await (await fetch(`${svc.base}/wizard/health`)).json()
    assert.equal(health.restart_notice.what, 'system')
    assert.equal(health.restart_notice.reason, 'System update')
    assert.equal(health.restart_notice.expect_s, 120)
    assert.deepEqual((await (await fetch(`${svc.base}/wizard/v1/restart-notice`)).json()).notice.reason, 'System update')
    const gone = fetch(`${svc.base}/wizard/v1/changes?since=${next.rev}&wait=20`).then(r => r.json())
    await sleep(150)
    assert.equal((await fetch(`${svc.base}/wizard/v1/restart-notice`, { method: 'DELETE' })).status, 200)
    assert.equal((await gone).parts.restart, first.parts.restart, 'no notice hashes like before it')
    assert.equal((await (await fetch(`${svc.base}/wizard/health`)).json()).restart_notice, undefined)
  } finally { await svc.close() }
})

test('HTTP: only the owner on this origin may post a notice', async () => {
  const svc = await startService()
  try {
    const url = `${svc.base}/wizard/v1/restart-notice`
    assert.equal((await fetch(url, { method: 'POST', body: '{"what":"system"}' })).status, 415, 'POST must be JSON')
    assert.equal((await fetch(url, { method: 'POST', headers: { ...json, 'Sec-Fetch-Site': 'same-site' }, body: '{}' })).status, 403, 'another app page on the box')
    assert.equal((await fetch(url, { method: 'POST', headers: { ...json, Origin: 'http://elsewhere.example' }, body: '{}' })).status, 403)
    assert.equal((await fetch(url, { method: 'POST', headers: json, body: '[1]' })).status, 400)
    assert.equal((await fetch(url, { method: 'POST', headers: json, body: '{"what":"kernel"}' })).status, 400)
    assert.equal((await fetch(url, { method: 'PUT', headers: json, body: '{}' })).status, 405)
    assert.equal((await (await fetch(`${svc.base}/wizard/health`)).json()).restart_notice, undefined, 'nothing refused was kept')
  } finally { await svc.close() }
  const locked = await startService({ requireAccess: true, accessVerifier: async () => null })
  try {
    assert.equal((await fetch(`${locked.base}/wizard/v1/restart-notice`, { method: 'POST', headers: json, body: '{}' })).status, 403)
  } finally { await locked.close() }
})

test('index.mjs: a stopped service says so first and keeps answering a few seconds, unless a restarter already did', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'restart-notice-index-'))
  const probe = createServer()
  await new Promise(done => probe.listen(0, '127.0.0.1', done))
  const port = probe.address().port
  await new Promise(done => probe.close(done))
  const child = spawn(process.execPath, [resolve('server/index.mjs')], {
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, CI: '1',
      WIZARD_HERMES_API_KEY: 'fixture-only-not-a-secret', WIZARD_HOST: '127.0.0.1', WIZARD_PORT: String(port),
      HERMES_ORIGIN: 'http://127.0.0.1:9', WIZARD_HELM_ORIGIN: 'http://127.0.0.1:9',
      WIZARD_STT_ORIGIN: 'http://127.0.0.1:9', WIZARD_INBOX_ORIGIN: 'http://127.0.0.1:9',
      WIZARD_FOLLOW_THROUGH: 'off', WIZARD_AGENT_BRIDGE: 'off', WIZARD_UX_API_COMPAT: '1',
      WIZARD_ACCESS_TEAM_DOMAIN: 'fixture.cloudflareaccess.com', WIZARD_ACCESS_AUDIENCE: 'fixture-audience',
      WIZARD_RESTART_NOTICE_GRACE_MS: '1500' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', b => { output += b }); child.stderr.on('data', b => { output += b })
  const exited = new Promise(done => child.once('exit', code => done(code)))
  try {
    for (let i = 0; i < 100 && !output.includes('Wizard listening') && child.exitCode === null; i++) await sleep(50)
    assert.match(output, /Wizard listening/u)
    const base = `http://127.0.0.1:${port}`
    assert.equal((await (await fetch(`${base}/wizard/health`)).json()).restart_notice, undefined)
    const t0 = Date.now()
    child.kill('SIGTERM')
    await sleep(200)
    const health = await (await fetch(`${base}/wizard/health`)).json()
    assert.equal(health.restart_notice?.what, 'agent-service', 'still answering, with its own notice')
    assert.equal(health.restart_notice.expect_s, 60)
    assert.equal(await exited, 0)
    const took = Date.now() - t0
    assert.ok(took >= 1300 && took < 5000, `stopped after the grace (${took} ms)`)
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
    rmSync(dir, { recursive: true, force: true })
  }
})
