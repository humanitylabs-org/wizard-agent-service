// AI Look up endpoint (issue 885): the owner's own connection apps answer it directly at their `POST /api/infer`,
// primary subscription first, the next connected subscription when one fails. Contract validation, stream shape, bad
// input, model identity, privacy refusals, plain error reasons, no persistence.
// Synthetic text only; the "Claude" and "ChatGPT" apps are local fakes that speak wizard.ai-connection/2 + /api/infer SSE.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { Readable } from 'node:stream'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createWizardServer, listen } from '../server/service.mjs'
import { createLookup, parseLookup, completion, passageOf } from '../server/lookup.mjs'
import { SYSTEM_RESEARCH } from '../server/lookup-research.mjs'
import { SYSTEM_OWN_CONTEXT } from '../server/lookup-own-context.mjs'
import { fastModelRoutes, connectionProviderOf } from '../server/ai-usage.mjs'
import { transientSocketError } from '../server/transient-socket.mjs'

const ANSWER = 'The Timaeus is a late dialogue in which Plato describes a divine craftsman shaping the cosmos from pre-existing chaos.'
const MODELS = {
  claude: [{ id: 'claude-sonnet-5', label: 'Sonnet', tier: 'standard', abilities: ['text'] }, { id: 'claude-haiku-4-5', label: 'Haiku', tier: 'fast', abilities: ['text', 'streaming'] }],
  chatgpt: [{ id: 'gpt-5.4-mini', label: 'GPT mini', tier: 'fast', abilities: ['text', 'streaming'] }],
  tinfoil: [{ id: 'kimi-k3', label: 'kimi-k3', tier: 'standard', abilities: ['text', 'streaming'] }, { id: 'deepseek-v4-1-flash', label: 'deepseek-v4-1-flash', tier: 'fast', abilities: ['text', 'streaming'] }],
}
const NAMES = { claude: 'Claude', chatgpt: 'ChatGPT', tinfoil: 'Tinfoil' }

const sse = (res, events) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
  res.end()
}
const good = (model) => (_call, res) => sse(res, [{ type: 'delta', text: 'The Timaeus is a late dialogue ' },
  { type: 'delta', text: 'in which Plato describes a divine craftsman shaping the cosmos from pre-existing chaos.' }, { type: 'done', model, usage: { output_tokens: 30 } }])

/** A fake connection app: /api/connection reports `state`, /api/infer runs `infer(call, res)`. */
function fakeApp(provider, infer, state = {}, { connectionDelayMs = 0 } = {}) {
  const calls = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (b) => { raw += b })
    req.on('end', async () => {
      const call = { path: req.url, method: req.method, headers: req.headers, body: raw ? JSON.parse(raw) : null }
      calls.push(call)
      if (req.url === '/api/connection') {
        // A cold connection read: the real apps make live upstream calls before they answer (issue 987).
        if (connectionDelayMs) await new Promise((r) => setTimeout(r, connectionDelayMs))
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ contract: 'wizard.ai-connection/2', provider, status: 'connected', models: MODELS[provider], ...state }))
        return
      }
      if (req.url === '/api/infer') { await infer(call, res); return }
      res.writeHead(404); res.end()
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, calls, provider, url: `http://127.0.0.1:${server.address().port}` })))
}
const inferCalls = (app) => app.calls.filter((c) => c.path === '/api/infer')

async function boot(apps, { primary = '', options = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'lookup-state-'))
  const appsDir = mkdtempSync(join(tmpdir(), 'lookup-apps-'))
  const appsJsonPath = join(appsDir, 'apps.json')
  writeFileSync(appsJsonPath, JSON.stringify({ schema: 1, apps: apps.map((app) => ({ id: `wizard-${app.provider}`, name: NAMES[app.provider], status: 'running',
    provides: app.provider === 'tinfoil' ? ['ai-connection', 'tinfoil-api-key', 'private-inference'] : ['ai-connection', `${app.provider}-subscription`], view: { local: `${app.url}/` } })) }))
  const server = createWizardServer({ requireAccess: false, agentBridge: false, followThrough: false, appsJsonPath,
    lookupRoutes: () => fastModelRoutes(appsJsonPath, { primary }), lookupLimits: { perRouteMs: 1500 }, ...options })
  const address = await listen(server)
  const close = async () => {
    await new Promise((r) => server.close(r))
    for (const app of apps) await new Promise((r) => app.server.close(r))
    rmSync(home, { recursive: true, force: true }); rmSync(appsDir, { recursive: true, force: true })
  }
  return { port: address.port, close, home, appsJsonPath }
}
function post(port, body, { headers = {}, raw = false, path = '/wizard/v1/lookup/stream' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      const chunks = []; const times = []
      res.on('data', (b) => { chunks.push(b.toString()); times.push(Date.now()) })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: chunks.join(''), chunks, times }))
    })
    req.on('error', reject); req.end(raw ? body : JSON.stringify(body))
  })
}
const lines = (text) => text.split('\n').filter(Boolean).map((l) => JSON.parse(l))
const ok = { text: "Plato's Timaeus", before: 'The demiurge in ', after: ' is a craftsman god.', frame: 'Philosopher', agent: 'main' }

test('the connected subscription\'s fast model answers: deltas then one validated done with that model', async () => {
  const claude = await fakeApp('claude', good('claude-haiku-4-5'))
  const t = await boot([claude])
  try {
    const r = await post(t.port, ok)
    assert.equal(r.status, 200)
    assert.match(r.headers['content-type'], /application\/x-ndjson/)
    assert.equal(r.headers['cache-control'], 'no-store')
    const events = lines(r.text)
    assert.deepEqual(events.map((e) => e.type), ['delta', 'delta', 'done'])
    assert.equal(events.at(-1).model, 'claude-haiku-4-5')
    assert.equal(events.at(-1).provider, 'claude')
    assert.equal(events.at(-1).text, ANSWER)
    // The app got the stateless infer contract: its fast-tier model, the fixed prompt, one explicit passage, nothing else.
    const [call] = inferCalls(claude)
    assert.deepEqual(Object.keys(call.body).sort(), ['max_tokens', 'messages', 'model', 'system'])
    assert.equal(call.body.model, 'claude-haiku-4-5')
    assert.equal(call.body.system, SYSTEM_RESEARCH)
    assert.equal(call.body.messages.length, 1)
    assert.equal(call.body.messages[0].role, 'user')
    assert.ok(call.body.messages[0].content.includes("The demiurge in Plato's Timaeus is a craftsman god."))
    // Box-only: no browser identity or forwarding headers reach the connection app.
    assert.ok(!call.headers.origin && !call.headers.cookie && !call.headers['x-forwarded-for'])
  } finally { await t.close() }
})

test('deltas are forwarded as they arrive, not buffered until the end', async () => {
  const claude = await fakeApp('claude', async (_c, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(`event: delta\ndata: ${JSON.stringify({ type: 'delta', text: 'The Timaeus is a late dialogue ' })}\n\n`)
    await new Promise((r) => setTimeout(r, 400))
    res.write(`event: delta\ndata: ${JSON.stringify({ type: 'delta', text: 'in which Plato describes a divine craftsman shaping the cosmos from pre-existing chaos.' })}\n\n`)
    res.end(`event: done\ndata: ${JSON.stringify({ type: 'done', model: 'claude-haiku-4-5' })}\n\n`)
  })
  const t = await boot([claude])
  try {
    const r = await post(t.port, ok)
    assert.ok(r.times.length >= 2 && r.times.at(-1) - r.times[0] >= 300, 'first delta arrived well before done')
    assert.equal(lines(r.text).at(-1).text, ANSWER)
  } finally { await t.close() }
})

test('the primary subscription goes first; when it fails the next connected one answers (no generic unavailable)', async () => {
  for (const failure of [
    (_c, res) => { res.writeHead(409, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ type: 'error', code: 'signed_out', message: 'x' })) },
    (_c, res) => sse(res, [{ type: 'error', code: 'limit', message: 'x' }]),
    (_c, res) => sse(res, [{ type: 'delta', text: 'Half an ans' }, { type: 'error', code: 'provider_error' }]), // breaks part-way
    (_c, res) => sse(res, [{ type: 'done', model: 'claude-sonnet-5', text: ANSWER }]), // wrong model, nothing shown
    (_c, res) => sse(res, [{ type: 'delta', text: "**Plato's Timaeus**" }, { type: 'done', model: 'claude-haiku-4-5' }]), // only the selected words
    async (_c, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); await new Promise((r) => setTimeout(r, 2500)); res.end() }, // timeout
  ]) {
    const claude = await fakeApp('claude', failure)
    const chatgpt = await fakeApp('chatgpt', good('gpt-5.4-mini'))
    const t = await boot([claude, chatgpt], { primary: 'anthropic' })
    try {
      const r = await post(t.port, ok)
      assert.equal(r.status, 200)
      const events = lines(r.text)
      assert.equal(inferCalls(claude).length, 1, 'primary (Claude) asked first')
      assert.equal(inferCalls(chatgpt).length, 1, 'then ChatGPT')
      assert.equal(events.at(-1).type, 'done')
      assert.equal(events.at(-1).model, 'gpt-5.4-mini')
      assert.equal(events.at(-1).provider, 'chatgpt')
      if (events.some((e) => e.type === 'delta' && e.text === 'Half an ans')) {
        assert.ok(events.findIndex((e) => e.type === 'reset') > events.findIndex((e) => e.text === 'Half an ans'), 'partial text is reset')
      }
    } finally { await t.close() }
  }
})

test('primary order: ChatGPT primary is asked before Claude; a Tinfoil primary never falls back to a cloud model', async () => {
  const claude = await fakeApp('claude', good('claude-haiku-4-5'))
  const chatgpt = await fakeApp('chatgpt', good('gpt-5.4-mini'))
  const t = await boot([claude, chatgpt], { primary: 'openai-codex' })
  try {
    const events = lines((await post(t.port, ok)).text)
    assert.equal(events.at(-1).provider, 'chatgpt')
    assert.equal(inferCalls(claude).length, 0)
    for (const primary of ['custom:wizard-tinfoil', 'local']) {
      const routes = await fastModelRoutes(t.appsJsonPath, { primary })
      assert.deepEqual(routes.routes, [], primary)
      assert.equal(routes.privatePrimary, true, primary)
    }
  } finally { await t.close() }
  assert.equal(connectionProviderOf('anthropic'), 'claude')
  assert.equal(connectionProviderOf('openai-codex'), 'chatgpt')
  assert.equal(connectionProviderOf('custom:wizard-tinfoil'), 'tinfoil')
  assert.equal(connectionProviderOf('claude-subscription-directsdk-experimental'), 'claude')
})

test('a Tinfoil primary answers with Tinfoil\'s fast private model; when it fails, nothing goes to a cloud model', async () => {
  const claude = await fakeApp('claude', good('claude-haiku-4-5'))
  const chatgpt = await fakeApp('chatgpt', good('gpt-5.4-mini'))
  let tinfoilWorks = true
  const GRANT = 'k'.repeat(64)
  // Like the Tinfoil app: /api/infer answers only the gateway's grant key for this app.
  const tinfoil = await fakeApp('tinfoil', (call, res) => call.headers['x-wizard-grant'] !== GRANT
    ? (res.writeHead(403, { 'Content-Type': 'application/json' }), res.end('{"type":"error","code":"provider_error"}'))
    : tinfoilWorks ? good('deepseek-v4-1-flash')(call, res)
      : (res.writeHead(401, { 'Content-Type': 'application/json' }), res.end('{"type":"error","code":"signed_out","message":"secret upstream detail"}')))
  // The real route reader: a Hermes whose main agent runs on Tinfoil, and the gateway's grant key file beside apps.json.
  const hermes = http.createServer((_q, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"provider":"custom:wizard-tinfoil","providers":[]}') })
  await new Promise((r) => hermes.listen(0, '127.0.0.1', r))
  const t = await boot([claude, chatgpt, tinfoil], { options: { lookupRoutes: undefined, upstreamOrigin: `http://127.0.0.1:${hermes.address().port}`, hermesKey: 'fixture-key-not-a-secret' } })
  mkdirSync(join(dirname(t.appsJsonPath), 'grants'), { recursive: true })
  writeFileSync(join(dirname(t.appsJsonPath), 'grants', 'agent-service.json'), JSON.stringify({ outgoing: { 'wizard-tinfoil': GRANT, 'wizard-claude': 'c'.repeat(64) } }), { mode: 0o600 })
  try {
    const events = lines((await post(t.port, ok)).text)
    assert.deepEqual([events.at(-1).type, events.at(-1).provider, events.at(-1).model], ['done', 'tinfoil', 'deepseek-v4-1-flash'])
    const [call] = inferCalls(tinfoil)
    assert.equal(call.body.model, 'deepseek-v4-1-flash')
    assert.equal(call.body.messages.length, 1)
    assert.equal(call.headers['x-wizard-grant'], GRANT)
    tinfoilWorks = false
    const r = await post(t.port, ok)
    assert.equal(r.status, 503)
    const body = JSON.parse(r.text)
    assert.equal(body.error, 'lookup_provider_failed')
    assert.match(body.detail, /private subscription: Tinfoil is signed out\. Nothing was sent to a cloud model/)
    assert.ok(!r.text.includes('secret upstream detail'))
    assert.equal(inferCalls(claude).length + inferCalls(chatgpt).length, 0)
  } finally { await t.close(); await new Promise((r) => hermes.close(r)) }
  // A cloud primary never sends a grant key to Claude or ChatGPT (their /api/infer take only the Connection Router's).
  const c2 = await fakeApp('claude', good('claude-haiku-4-5'))
  const h2 = http.createServer((_q, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"provider":"anthropic","providers":[]}') })
  await new Promise((r) => h2.listen(0, '127.0.0.1', r))
  const u = await boot([c2], { options: { lookupRoutes: undefined, upstreamOrigin: `http://127.0.0.1:${h2.address().port}`, hermesKey: 'fixture-key-not-a-secret' } })
  mkdirSync(join(dirname(u.appsJsonPath), 'grants'), { recursive: true })
  writeFileSync(join(dirname(u.appsJsonPath), 'grants', 'agent-service.json'), JSON.stringify({ outgoing: { 'wizard-claude': 'c'.repeat(64) } }), { mode: 0o600 })
  try {
    assert.equal(lines((await post(u.port, ok)).text).at(-1).provider, 'claude')
    assert.equal(inferCalls(c2)[0].headers['x-wizard-grant'], undefined)
  } finally { await u.close(); await new Promise((r) => h2.close(r)) }
  // A Tinfoil app too old to answer one-off calls (contract /1): the plain private reason, no cloud call.
  const cloud = await fakeApp('claude', good('claude-haiku-4-5'))
  const old = await fakeApp('tinfoil', good('deepseek-v4-1-flash'), { contract: 'wizard.ai-connection/1' })
  const o = await boot([cloud, old], { primary: 'custom:wizard-tinfoil' })
  try {
    const r = await post(o.port, ok)
    assert.equal(r.status, 503)
    const body = JSON.parse(r.text)
    assert.equal(body.error, 'lookup_private_primary')
    assert.match(body.detail, /Tinfoil cannot answer one-off questions yet\. Nothing was sent to a cloud model/)
    assert.equal(inferCalls(cloud).length + inferCalls(old).length, 0)
  } finally { await o.close() }
})

test('Retry re-reads the routes: a subscription signed in after a failure answers the next request', async () => {
  const claude = await fakeApp('claude', good('claude-haiku-4-5'), { status: 'not_connected', error: { code: 'signed_out' } })
  const healthy = await fakeApp('claude', good('claude-haiku-4-5'))
  const t = await boot([claude])
  try {
    const first = await post(t.port, ok)
    assert.equal(first.status, 503)
    const body = JSON.parse(first.text)
    assert.equal(body.error, 'lookup_no_provider')
    assert.match(body.detail, /Claude is signed out/)
    assert.doesNotMatch(body.detail, /AI explanation unavailable/)
    assert.equal(inferCalls(claude).length, 0)
    // The owner signs in again: the Claude app now reports connected.
    const registry = JSON.parse(readFileSync(t.appsJsonPath, 'utf8'))
    registry.apps[0].view.local = `${healthy.url}/`
    writeFileSync(t.appsJsonPath, JSON.stringify(registry))
    const again = await post(t.port, ok)
    assert.equal(again.status, 200)
    assert.equal(lines(again.text).at(-1).model, 'claude-haiku-4-5')
  } finally { await t.close(); await new Promise((r) => healthy.server.close(r)) }
})

test('no usable route: plain reasons that differ from bad input and private refusals, never a secret', async () => {
  // No connection app at all.
  const none = await boot([])
  try {
    const r = await post(none.port, ok)
    assert.equal(r.status, 503)
    const body = JSON.parse(r.text)
    assert.equal(body.error, 'lookup_no_provider')
    assert.match(body.detail, /needs a connected Claude, ChatGPT or Tinfoil subscription/)
  } finally { await none.close() }
  // Every connected route fails.
  const claude = await fakeApp('claude', (_c, res) => { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end('{"type":"error","code":"unreachable","message":"secret upstream detail"}') })
  const chatgpt = await fakeApp('chatgpt', (_c, res) => sse(res, [{ type: 'error', code: 'expired', message: 'secret upstream detail' }]))
  const t = await boot([claude, chatgpt])
  try {
    const r = await post(t.port, ok)
    assert.equal(r.status, 503)
    const body = JSON.parse(r.text)
    assert.equal(body.error, 'lookup_provider_failed')
    assert.match(body.detail, /ChatGPT's sign-in has expired/)
    assert.match(body.detail, /Claude did not answer/)
    assert.ok(!r.text.includes('secret upstream detail'))
  } finally { await t.close() }
  // A route that sends its headers and then hangs is named as too slow.
  const slow = await fakeApp('claude', async (_c, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); await new Promise((r) => setTimeout(r, 2500)); res.end() })
  const s = await boot([slow])
  try {
    const r = await post(s.port, ok)
    assert.equal(r.status, 503)
    assert.match(JSON.parse(r.text).detail, /Claude took too long/)
  } finally { await s.close() }
})

test('when the main agent\'s provider cannot be read, nothing goes to a cloud model (it might be private)', async () => {
  const claude = await fakeApp('claude', good('claude-haiku-4-5'))
  // The real route reader (no override) against a Hermes that does not answer.
  const t = await boot([claude], { options: { lookupRoutes: undefined, upstreamOrigin: 'http://127.0.0.1:9', hermesKey: 'fixture-key-not-a-secret' } })
  try {
    const r = await post(t.port, ok)
    assert.equal(r.status, 503)
    const body = JSON.parse(r.text)
    assert.equal(body.error, 'lookup_primary_unknown')
    assert.match(body.detail, /nothing was sent/)
    assert.equal(claude.calls.length, 0, 'no connection app was read or called')
  } finally { await t.close() }
})

test('the ChatGPT app\'s relayed frames (event name only, done {ok, model}, error {ok:false, error:{code}}) and plain JSON answers work', async () => {
  const frame = (res, name, data) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
  const relayed = await fakeApp('chatgpt', (_c, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    frame(res, 'delta', { text: 'The Timaeus is a late dialogue ' })
    res.write(': heartbeat\n\n')
    frame(res, 'delta', { text: 'in which Plato describes a divine craftsman shaping the cosmos from pre-existing chaos.' })
    frame(res, 'done', { ok: true, model: 'gpt-5.4-mini', usage: { output_tokens: 30 } }); res.end()
  })
  const t = await boot([relayed])
  try {
    const events = lines((await post(t.port, ok)).text)
    assert.deepEqual([events.at(-1).type, events.at(-1).model, events.at(-1).text], ['done', 'gpt-5.4-mini', ANSWER])
  } finally { await t.close() }
  const failing = await fakeApp('chatgpt', (_c, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); frame(res, 'error', { ok: false, error: { code: 'limit' } }); res.end() })
  const f = await boot([failing])
  try { assert.match(JSON.parse((await post(f.port, ok)).text).detail, /ChatGPT is at its usage limit/) } finally { await f.close() }
  // A non-streaming JSON answer, from a dated snapshot of the fast model.
  const plain = await fakeApp('claude', (_c, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, model: 'claude-haiku-4-5-20251001', content: ANSWER, usage: {} })) })
  const j = await boot([plain])
  try {
    const events = lines((await post(j.port, ok)).text)
    assert.deepEqual([events.at(-1).type, events.at(-1).model, events.at(-1).text], ['done', 'claude-haiku-4-5-20251001', ANSWER])
  } finally { await j.close() }
})

test('a Hermes that answers without a provider is treated as unknown: nothing goes to a cloud model', async () => {
  const claude = await fakeApp('claude', good('claude-haiku-4-5'))
  const hermes = http.createServer((_q, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"providers":[]}') })
  await new Promise((r) => hermes.listen(0, '127.0.0.1', r))
  const t = await boot([claude], { options: { lookupRoutes: undefined, upstreamOrigin: `http://127.0.0.1:${hermes.address().port}`, hermesKey: 'fixture-key-not-a-secret' } })
  try {
    const r = await post(t.port, ok)
    assert.equal(r.status, 503); assert.equal(JSON.parse(r.text).error, 'lookup_primary_unknown')
    assert.equal(claude.calls.length, 0)
  } finally { await t.close(); await new Promise((r) => hermes.close(r)) }
})

test('hidden threads and private agents are refused before any route is read', async () => {
  let read = 0
  const lookup = createLookup({ routes: async () => { read += 1; return { routes: [], skipped: [] } } })
  for (const gates of [{ isHiddenSession: () => true }, { isPrivate: () => true }]) {
    const sent = []
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify({ ...ok, session: 'wizard_hidden_1' }))]), { method: 'POST', headers: { 'content-type': 'application/json' } })
    await lookup.handle(request, {}, { sendJson: (_res, status, value) => sent.push([status, value.error]), readBody: async (req) => Buffer.concat(await req.toArray()), ...gates })
    assert.deepEqual(sent, [[403, 'private_thread']], JSON.stringify(Object.keys(gates)))
  }
  assert.equal(read, 0, 'no route was read')
})

test('bad input is a plain 400 before any inference', async () => {
  const claude = await fakeApp('claude', good('claude-haiku-4-5'))
  const t = await boot([claude])
  try {
    const bad = [{}, { text: '' }, { text: '   ' }, { text: '???' }, { text: 'x'.repeat(1201) }, { text: 'a '.repeat(201).trim() },
      { text: 'ok', before: 'y'.repeat(1601) }, { text: 'ok', extra: 1 }, { text: 'ok', frame: 'a\nb' }, { text: 'ok', agent: 'Bad Agent' }, { text: 'ok\u0000x' }, { text: 5 }]
    for (const body of bad) {
      const r = await post(t.port, body)
      assert.equal(r.status, 400, JSON.stringify(body).slice(0, 60))
      assert.equal(JSON.parse(r.text).error, 'invalid_request')
    }
    assert.equal((await post(t.port, '{nope', { raw: true })).status, 400)
    assert.equal((await post(t.port, '{}', { raw: true, headers: { 'content-type': 'text/plain' } })).status, 415)
    assert.equal((await post(t.port, JSON.stringify({ text: 'ok', before: 'z'.repeat(20000) }), { raw: true })).status, 413)
    assert.equal(claude.calls.length, 0, 'no connection app was called')
  } finally { await t.close() }
})

// wizard-ux issue 2991: a word, a sentence or a whole paragraph is explained; the selection reaches the model whole,
// with its context, under the one prompt that handles both.
test('a word, a sentence and a full paragraph each reach the model whole with their context', async () => {
  const claude = await fakeApp('claude', good('claude-haiku-4-5'))
  const t = await boot([claude])
  const sentence = "The demiurge appears in Plato's Timaeus as a craftsman who shapes the world from an eternal model."
  const paragraph = `${sentence} ${'He looks to the unchanging forms and makes the visible cosmos as good a likeness of them as matter allows. '.repeat(8)}`.trim()
  try {
    assert.ok(paragraph.length > 900 && paragraph.length <= 1200 && paragraph.split(/\s+/u).length <= 200, `paragraph ${paragraph.length}`)
    for (const text of ['demiurge', sentence, paragraph]) {
      const before = 'Context before. ', after = ' Context after.'
      const r = await post(t.port, { text, before, after, frame: 'Philosopher', agent: 'main' })
      assert.equal(r.status, 200, `${text.length} chars`)
      assert.equal(lines(r.text).at(-1).text, ANSWER)
      const content = inferCalls(claude).at(-1).body.messages[0].content
      assert.ok(content.includes(`Selected text:\n${text}`), 'the selection is sent whole')
      assert.ok(content.includes(`${before}${text}${after}`), 'with its passage')
    }
    assert.match(SYSTEM_RESEARCH, /1–3 plain English sentences/)
    for (const prompt of [SYSTEM_RESEARCH, SYSTEM_OWN_CONTEXT]) assert.match(prompt, /never exceeding 70 words or 700 characters\. Write one single paragraph with no line breaks/)
    assert.match(SYSTEM_RESEARCH, /Never say that the context, thread, passage or excerpt does not provide or explain it/)
    // Over the limit is still a plain 400 that names it, before any inference.
    const n = claude.calls.length
    const over = await post(t.port, { text: `${paragraph} ${'more '.repeat(60)}`.trim() })
    assert.equal(over.status, 400); assert.match(JSON.parse(over.text).detail, /1200 characters and 200 words/)
    assert.equal(claude.calls.length, n)
  } finally { await t.close() }
})

test('a full paragraph plus 800 characters each side fits the passage the model reads', () => {
  const text = 'w '.repeat(200).trim().padEnd(1200, 'x')
  const parsed = parseLookup({ text, before: `${'a'.repeat(900)}END`, after: `START${'b'.repeat(900)}` })
  assert.equal(parsed.text.length, 1200)
  assert.equal(passageOf(parsed).length, 2800)
})

test('only the nearest 800 characters each side reach the model', () => {
  const parsed = parseLookup({ text: 'term', before: `${'a'.repeat(900)}END`, after: `START${'b'.repeat(900)}` })
  assert.equal(parsed.before.length, 800); assert.ok(parsed.before.endsWith('END'))
  assert.equal(parsed.after.length, 800); assert.ok(parsed.after.startsWith('START'))
  assert.ok(passageOf(parsed).length <= 1604)
})

test('incognito threads are refused before any route is read or called', async () => {
  const claude = await fakeApp('claude', good('claude-haiku-4-5'))
  const t = await boot([claude])
  try {
    const r = await post(t.port, { ...ok, session: 'incog_abc123' })
    assert.equal(r.status, 403); assert.equal(JSON.parse(r.text).error, 'private_thread')
    assert.equal(claude.calls.length, 0)
  } finally { await t.close() }
})

test('a closed client aborts the connection app call', async () => {
  let aborted = false
  const claude = await fakeApp('claude', async (_c, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(`event: delta\ndata: ${JSON.stringify({ type: 'delta', text: 'Starting ' })}\n\n`)
    res.on('close', () => { aborted = true })
    await new Promise((r) => setTimeout(r, 1200)); res.end()
  })
  const t = await boot([claude])
  try {
    await new Promise((resolve) => {
      const req = http.request({ hostname: '127.0.0.1', port: t.port, path: '/wizard/v1/lookup/stream', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
        res.once('data', () => { req.destroy(); resolve() })
      })
      req.on('error', () => {}); req.end(JSON.stringify(ok))
    })
    const started = Date.now()
    while (Date.now() - started < 1000 && !aborted) await new Promise((r) => setTimeout(r, 25))
    assert.ok(aborted, 'the upstream infer request was closed')
  } finally { await t.close() }
})

test('no persistence: nothing is written under the state directory', async () => {
  const claude = await fakeApp('claude', good('claude-haiku-4-5'))
  const t = await boot([claude])
  try {
    await post(t.port, ok)
    assert.deepEqual(readdirSync(t.home), [])
    // And structurally: the module imports no filesystem, database or logging.
    const source = readFileSync(new URL('../server/lookup.mjs', import.meta.url), 'utf8')
    assert.ok(!/node:(fs|sqlite)|console\.|process\.stderr|process\.stdout/u.test(source))
    // Look up depends on no external lookup helper (Wisdom's broker) any more.
    assert.ok(!/WIZARD_LOOKUP_(URL|TOKEN)/u.test(source))
  } finally { await t.close() }
})

test('completion rules: format and length are tidied; only an empty answer or the term itself is refused', () => {
  const plain = (value, options) => completion(value, 'term', options)
  assert.equal(plain('A short but valid plain sentence here.'), 'A short but valid plain sentence here.')
  for (const [raw, tidy] of [
    ['line one\nline two here ok', 'line one line two here ok'],
    ['**bold** answer text here', 'bold answer text here'],
    ['## Timaeus\n\nA late dialogue *by* `Plato`.', 'A late dialogue by Plato.'],
    ['It has two parts\n- the body of the world\n- its soul', 'It has two parts: the body of the world; its soul.'],
    ['1. A dialogue by Plato.\n2) It is late.', 'A dialogue by Plato. It is late.'],
    ['See [the dialogue](https://example.com/a_(b)) by Plato [2].', 'See the dialogue by Plato.'],
    ['Plato wrote this dialogue late (https://example.com/x). Source: https://example.com.', 'Plato wrote this dialogue late.'],
    ['The init_file and 2 * 3 * 4 stay as written.', 'The init_file and 2 * 3 * 4 stay as written.'],
  ]) assert.equal(plain(raw), tidy)
  // Over the limits: the last full sentence inside them, never one split at an abbreviation.
  const sentence = 'Here Dr. Smith explains how the U.S. approach differs from the older one in a few plain words. '
  assert.equal(plain(sentence.repeat(12)), sentence.repeat(3).trim())
  assert.equal(plain('这是一个关于宇宙起源的对话。'.repeat(80)), '这是一个关于宇宙起源的对话。'.repeat(50))
  const endless = plain('word '.repeat(300))
  assert.equal(endless.split(' ').length, 70); assert.match(endless, /word…$/)
  assert.ok(plain('x'.repeat(5000)).length <= 700)
  // An answer that never finished keeps only its full sentences.
  assert.equal(plain('A late dialogue by Plato. It says that the', { partial: true }), 'A late dialogue by Plato.')
  for (const cut of ['It says that the', 'An incomplete explanation '.repeat(40)]) assert.throws(() => plain(cut, { partial: true, shown: true }))
  for (const bad of ['', ' \n ', '**', 'Term', '**Term**.', 'https://example.com/a']) assert.throws(() => plain(bad, { shown: true }), undefined, bad)
  // Two words: not worth a pop on their own, but never taken back once read.
  assert.throws(() => plain('Too short')); assert.equal(plain('Too short', { shown: true }), 'Too short')
})

// Issue 1027: Ask AI showed a whole answer, wiped it and streamed a different one from the next subscription.
const pieces = (text) => text.match(/[\s\S]{1,80}/gu).map((part) => ({ type: 'delta', text: part }))
test('an answer that streamed in stays: a long, formatted or oddly ended one is tidied by the same route, with no reset', async () => {
  const sentence = 'The Timaeus is a late dialogue by Plato about a divine craftsman. '
  const long = `**Timaeus** is by Plato.\n${sentence.repeat(14)}`.trim()
  assert.ok(long.length >= 900 && long.length < 1400)
  const cases = [
    [[...pieces(long), { type: 'done', model: 'claude-haiku-4-5' }], 'claude-haiku-4-5', /^Timaeus is by Plato\. The Timaeus .* craftsman\.$/],
    [[...pieces(sentence.repeat(40)), { type: 'done', model: 'claude-haiku-4-5' }], 'claude-haiku-4-5', /^The Timaeus .* craftsman\.$/],
    [[...pieces('and one endless sentence '.repeat(80)), { type: 'done', model: 'claude-haiku-4-5' }], 'claude-haiku-4-5', /^and one endless .*…$/],
    [[...pieces(ANSWER), { type: 'done', model: 'claude-sonnet-5' }], 'claude-sonnet-5', /^The Timaeus .* chaos\.$/],
    [pieces(`${ANSWER} And then it`), 'claude-haiku-4-5', /^The Timaeus .* chaos\.$/], // the stream ends without its done
  ]
  for (const [events, model, text] of cases) {
    const claude = await fakeApp('claude', (_c, res) => sse(res, events))
    const chatgpt = await fakeApp('chatgpt', good('gpt-5.4-mini'))
    const t = await boot([claude, chatgpt], { primary: 'anthropic' })
    try {
      const got = lines((await post(t.port, ok)).text)
      assert.deepEqual(got.filter((e) => e.type !== 'delta').map((e) => e.type), ['done'], 'one done, no reset')
      assert.equal(got.at(-1).provider, 'claude'); assert.equal(got.at(-1).model, model); assert.match(got.at(-1).text, text)
      assert.ok(got.at(-1).text.length <= 700 && got.at(-1).text.split(' ').length <= 70 && !/[*\n]/.test(got.at(-1).text))
      assert.equal(got.at(-1).note, undefined)
      assert.equal(inferCalls(chatgpt).length, 0, 'no second subscription')
    } finally { await t.close() }
  }
})

test('a route that breaks part-way still resets and falls back, and the done says so; one that fails unseen does neither', async () => {
  for (const [failure, resets, note] of [
    [(_c, res) => sse(res, [...pieces(ANSWER), { type: 'error', code: 'provider_error' }]), 1, 'Claude stopped part-way; answered by ChatGPT'],
    [(_c, res) => sse(res, pieces('The Timaeus is a')), 1, 'Claude stopped part-way; answered by ChatGPT'],
    [(_c, res) => sse(res, [...pieces(ok.text), { type: 'done', model: 'claude-haiku-4-5' }]), 1, 'Claude gave an unusable answer; answered by ChatGPT'],
    [(_c, res) => { res.writeHead(429); res.end() }, 0, undefined],
    [(_c, res) => sse(res, [{ type: 'error', code: 'signed_out' }]), 0, undefined],
  ]) {
    const claude = await fakeApp('claude', failure)
    const chatgpt = await fakeApp('chatgpt', good('gpt-5.4-mini'))
    const t = await boot([claude, chatgpt], { primary: 'anthropic' })
    try {
      const got = lines((await post(t.port, ok)).text)
      assert.equal(got.filter((e) => e.type === 'reset').length, resets)
      assert.deepEqual([got.at(-1).type, got.at(-1).provider, got.at(-1).text, got.at(-1).note], ['done', 'chatgpt', ANSWER, note])
    } finally { await t.close() }
  }
})

// Issue 987: Look up failed on the first tap after a minute idle ("Claude did not answer; ChatGPT offers no fast model;
// Tinfoil failed"), and Retry worked.
const hermesWith = async (provider) => {
  const hermes = http.createServer((_q, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ provider, providers: [] })) })
  await new Promise((r) => hermes.listen(0, '127.0.0.1', r))
  return hermes
}
const grantFile = (t, outgoing) => {
  mkdirSync(join(dirname(t.appsJsonPath), 'grants'), { recursive: true })
  writeFileSync(join(dirname(t.appsJsonPath), 'grants', 'agent-service.json'), JSON.stringify({ outgoing }), { mode: 0o600 })
}
const STANDARD_ONLY = { models: [{ id: 'gpt-5.5', tier: 'standard', abilities: ['text'] }, { id: 'gpt-realtime-mini', tier: 'fast', abilities: ['realtime_voice'] }] }

test('a cold primary connection read slower than 2 s still answers from the primary on the first tap', async () => {
  // Like the Claude app after 60 s idle: connected, its usage read failed, and the answer took 2.3 s.
  const claude = await fakeApp('claude', good('claude-haiku-4-5'), { error: { code: 'unreachable' } }, { connectionDelayMs: 2300 })
  const chatgpt = await fakeApp('chatgpt', good('gpt-5.5'), STANDARD_ONLY)
  const hermes = await hermesWith('anthropic')
  const t = await boot([claude, chatgpt], { options: { lookupRoutes: undefined, upstreamOrigin: `http://127.0.0.1:${hermes.address().port}`, hermesKey: 'fixture-key-not-a-secret', lookupLimits: {} } })
  try {
    const r = await post(t.port, ok)
    assert.equal(r.status, 200, r.text)
    assert.deepEqual([lines(r.text).at(-1).provider, lines(r.text).at(-1).model], ['claude', 'claude-haiku-4-5'])
  } finally { await t.close(); await new Promise((r) => hermes.close(r)) }
})

test('a refused or reset connection is asked once more on the same route, then the next route answers', async () => {
  // One reset on /api/infer: the same route answers.
  let resets = 1
  const flaky = (_c, res) => { if (resets > 0) { resets -= 1; res.socket.destroy(); return } good('claude-haiku-4-5')(_c, res) }
  const claude = await fakeApp('claude', flaky)
  const chatgpt = await fakeApp('chatgpt', good('gpt-5.4-mini'))
  const t = await boot([claude, chatgpt], { primary: 'anthropic' })
  try {
    const events = lines((await post(t.port, ok)).text)
    assert.equal(events.at(-1).provider, 'claude')
    assert.equal(inferCalls(claude).length, 2)
    assert.equal(inferCalls(chatgpt).length, 0)
    // Two resets in a row: only one retry on Claude, then ChatGPT answers.
    resets = 2
    const again = lines((await post(t.port, ok)).text)
    assert.equal(again.at(-1).provider, 'chatgpt')
    assert.equal(inferCalls(claude).length, 4)
  } finally { await t.close() }
  // The route check too: one refused /api/connection read is asked again before the route is dropped.
  const app = await fakeApp('claude', good('claude-haiku-4-5'))
  const u = await boot([app])
  let refused = 1
  const fetchImpl = async (url, init) => {
    if (refused > 0) { refused -= 1; throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }) }
    return fetch(url, init)
  }
  try {
    const found = await fastModelRoutes(u.appsJsonPath, { primary: 'anthropic', fetchImpl })
    assert.deepEqual(found.routes.map((route) => route.model), ['claude-haiku-4-5'])
    refused = 2
    assert.deepEqual((await fastModelRoutes(u.appsJsonPath, { primary: 'anthropic', fetchImpl })).skipped.map((row) => row.code), ['unreachable'])
  } finally { await u.close() }
  assert.equal(transientSocketError(Object.assign(new Error('x'), { cause: { code: 'ECONNRESET' } })), true)
  assert.equal(transientSocketError(Object.assign(new Error('x'), { name: 'AbortError' })), false)
})

test('a ChatGPT catalogue without a fast text model is left out of the failure message when another route explains it', async () => {
  const claude = await fakeApp('claude', good('claude-haiku-4-5'), { status: 'not_connected', error: { code: 'signed_out' } })
  const chatgpt = await fakeApp('chatgpt', good('gpt-5.5'), STANDARD_ONLY)
  const t = await boot([claude, chatgpt], { primary: 'anthropic' })
  try {
    const body = JSON.parse((await post(t.port, ok)).text)
    assert.match(body.detail, /Claude is signed out/)
    assert.doesNotMatch(body.detail, /offers no fast model/)
  } finally { await t.close() }
  // When it is the only thing that explains the failure, it is still named.
  const alone = await fakeApp('chatgpt', good('gpt-5.5'), STANDARD_ONLY)
  const a = await boot([alone])
  try { assert.match(JSON.parse((await post(a.port, ok)).text).detail, /ChatGPT offers no fast model/) } finally { await a.close() }
})

test('a Tinfoil route without its grant key is skipped, never called; with the key it answers as the fallback', async () => {
  const GRANT = 'k'.repeat(64)
  const claude = await fakeApp('claude', (_c, res) => { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end('{"type":"error","code":"unreachable"}') })
  const chatgpt = await fakeApp('chatgpt', good('gpt-5.5'), STANDARD_ONLY)
  // Like wizard-tinfoil: /api/infer only for a caller whose grant it holds.
  const tinfoil = await fakeApp('tinfoil', (call, res) => call.headers['x-wizard-grant'] !== GRANT
    ? (res.writeHead(403, { 'Content-Type': 'application/json' }), res.end('{"type":"error","code":"provider_error","message":"Unknown caller grant."}'))
    : good('deepseek-v4-1-flash')(call, res))
  const hermes = await hermesWith('anthropic')
  const t = await boot([claude, chatgpt, tinfoil], { options: { lookupRoutes: undefined, upstreamOrigin: `http://127.0.0.1:${hermes.address().port}`, hermesKey: 'fixture-key-not-a-secret' } })
  try {
    grantFile(t, { 'wizard-messenger': 'm'.repeat(64) })
    const r = await post(t.port, ok)
    assert.equal(r.status, 503)
    const body = JSON.parse(r.text)
    assert.equal(body.detail, 'Ask AI could not get an answer: Claude did not answer. Tap Retry to try again.')
    assert.equal(inferCalls(tinfoil).length, 0, 'no call that could only be refused')
    // The App Manager provisions the key: Tinfoil answers as the fallback, with the key.
    grantFile(t, { 'wizard-messenger': 'm'.repeat(64), 'wizard-tinfoil': GRANT })
    await new Promise((r) => setTimeout(r, 50))
    const events = lines((await post(t.port, ok)).text)
    assert.deepEqual([events.at(-1).type, events.at(-1).provider], ['done', 'tinfoil'])
    assert.equal(inferCalls(tinfoil).at(-1).headers['x-wizard-grant'], GRANT)
  } finally { await t.close(); await new Promise((r) => hermes.close(r)) }
  // A Tinfoil primary with no key: a clear private reason, nothing sent anywhere.
  const cloud = await fakeApp('claude', good('claude-haiku-4-5'))
  const own = await fakeApp('tinfoil', good('deepseek-v4-1-flash'))
  const h2 = await hermesWith('custom:wizard-tinfoil')
  const u = await boot([cloud, own], { options: { lookupRoutes: undefined, upstreamOrigin: `http://127.0.0.1:${h2.address().port}`, hermesKey: 'fixture-key-not-a-secret' } })
  try {
    const r = await post(u.port, ok)
    assert.equal(r.status, 503)
    assert.match(JSON.parse(r.text).detail, /private subscription: Tinfoil is not set up for Ask AI yet\. Nothing was sent to a cloud model/)
    assert.equal(inferCalls(cloud).length + inferCalls(own).length, 0)
  } finally { await u.close(); await new Promise((r) => h2.close(r)) }
})
