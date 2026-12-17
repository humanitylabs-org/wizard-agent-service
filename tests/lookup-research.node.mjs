// AI Look up research (issue 988, owner switch wizard/lookup-research, off by default): the wider thread and one quick
// web search through the installed Search app. Synthetic text only; the Claude, Tinfoil and Search apps are local fakes.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWizardServer, listen } from '../server/service.mjs'
import { SYSTEM } from '../server/lookup.mjs'
import { SYSTEM_RESEARCH, EARLIER_CHARS, citedSource, historyMessages, searchQuery, threadContext } from '../server/lookup-research.mjs'
import { appApiOrigin, fastModelRoutes } from '../server/ai-usage.mjs'

const FAST = { claude: 'claude-haiku-4-5', tinfoil: 'deepseek-v4-1-flash' }
function fakeApp(provider, answer) {
  const calls = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (b) => { raw += b })
    req.on('end', () => {
      calls.push({ path: req.url, body: raw ? JSON.parse(raw) : null })
      if (req.url === '/api/connection') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ contract: 'wizard.ai-connection/2', provider, status: 'connected', models: [{ id: FAST[provider], tier: 'fast', abilities: ['text'] }] }))
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`event: delta\ndata: ${JSON.stringify({ type: 'delta', text: answer })}\n\n`)
      res.end(`event: done\ndata: ${JSON.stringify({ type: 'done', model: FAST[provider] })}\n\n`)
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, calls, provider, url: `http://127.0.0.1:${server.address().port}` })))
}
function fakeSearch(status = 200) {
  const calls = []
  const server = http.createServer((req, res) => {
    calls.push(req.url)
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(status !== 200 ? '{"error":"web providers unavailable"}' : JSON.stringify({ q: 'Sierra', source: 'searxng', results: [
      { title: 'Sierra Club', url: 'https://www.sierraclub.org/', host: 'sierraclub.org', snippet: 'An environmental organization.' },
      { title: 'Sierra | The conversational AI platform', url: 'https://sierra.ai/', host: 'sierra.ai', snippet: 'Sierra builds AI agents for customer experience, founded by Bret Taylor.' },
      { title: 'bad', url: 'javascript:alert(1)', snippet: 'x' }] }))
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, calls, url: `http://127.0.0.1:${server.address().port}/wizard-search/api/web` })))
}
const infers = (app) => app.calls.filter((c) => c.path === '/api/infer')

// The Search app's row as a real install writes it once gateway routes are on (issue 991): the view is a same-origin
// path with no loopback view.local; only health and mcp.url carry its loopback port.
const boxSearchRow = (search) => {
  const port = new URL(search.url).port
  return { id: 'wizard-search', name: 'Search', status: 'running', provides: ['web-search', 'image-search'], view: { url: '/wizard-search/' },
    health: `http://127.0.0.1:${port}/api/health`, mcp: { url: `http://127.0.0.1:${port}/mcp`, internal: 'http://wizard-search:9288/mcp', transport: 'streamable-http' } }
}

// registry: true puts the Search app in apps.json the real-box way and lets the Service find it itself (no URL override).
async function boot(apps, { primary = 'anthropic', on = true, thread = [], search = null, registry = false, options = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lookup-research-'))
  const appsJsonPath = join(dir, 'apps.json')
  writeFileSync(appsJsonPath, JSON.stringify({ schema: 1, apps: [...apps.map((app) => ({ id: `wizard-${app.provider}`, name: app.provider, status: 'running',
    provides: app.provider === 'tinfoil' ? ['ai-connection', 'tinfoil-api-key'] : ['ai-connection', `${app.provider}-subscription`], view: { local: `${app.url}/` } })),
  ...(registry && search ? [boxSearchRow(search)] : [])] }))
  const reads = []
  const server = createWizardServer({ requireAccess: false, agentBridge: false, followThrough: false, appsJsonPath,
    lookupRoutes: () => fastModelRoutes(appsJsonPath, { primary }), lookupResearch: () => on,
    lookupThread: async (scope) => { reads.push(scope); return historyMessages(thread) }, ...(registry ? {} : { lookupSearchUrl: () => search?.url || '' }), ...options })
  const { port } = await listen(server)
  const ask = async (body) => {
    const r = await fetch(`http://127.0.0.1:${port}/wizard/v1/lookup/stream`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const text = await r.text()
    return { status: r.status, events: r.status === 200 ? text.trim().split('\n').map((l) => JSON.parse(l)) : [], text }
  }
  const close = async () => {
    await new Promise((r) => server.close(r))
    for (const app of [...apps, ...(search ? [search] : [])]) await new Promise((r) => app.server.close(r))
    rmSync(dir, { recursive: true, force: true })
  }
  return { ask, close, reads }
}

// Fixture A: the codename is defined earlier in the thread (newest first, as Hermes' order=latest page sends it).
const THREAD_A = [
  { role: 'user', text: 'Principal was offline about twelve days.', timestamp: 300 },
  { role: 'assistant', text: 'Noted. I will keep an eye on the vendor.', timestamp: 200 },
  { role: 'user', text: 'Call notes: our CRM vendor, which we call Principal, keeps every customer record.', timestamp: 100 },
]
const PRINCIPAL = { text: 'Principal', before: '', after: ' was offline about twelve days.', frame: 'Wizard · Call notes · 16 Dec', agent: 'hermes', session: 'wizard_a' }
const SIERRA = { text: 'ex-Sierra', before: "Met the new hire today, she's ", after: '.', frame: 'Wizard · Hiring', session: 'wizard_b' }

test('switch off: the request is exactly today\'s (fixed prompt, one passage, no thread read, no search)', async () => {
  const claude = await fakeApp('claude', 'Principal here is a word used as a name for something in this one message.')
  const search = await fakeSearch()
  const t = await boot([claude], { on: false, thread: THREAD_A, search })
  try {
    const r = await t.ask(PRINCIPAL)
    assert.equal(r.status, 200)
    const [call] = infers(claude)
    assert.equal(call.body.system, SYSTEM)
    assert.equal(call.body.messages[0].content, 'Explain the selected text as used in this passage, compactly. The passage is a chat message in the thread "Wizard · Call notes · 16 Dec".\n\nSelected text:\nPrincipal\n\nPassage:\nPrincipal was offline about twelve days.')
    assert.equal(t.reads.length, 0)
    assert.equal(search.calls.length, 0)
    assert.equal(r.events.at(-1).source, undefined)
  } finally { await t.close() }
})

test('Fixture A: a name defined earlier in the thread reaches the model with the title; no web search', async () => {
  const claude = await fakeApp('claude', 'Principal is your CRM vendor: the thread calls it Principal, and it was offline for about twelve days.')
  const search = await fakeSearch()
  const t = await boot([claude], { thread: THREAD_A, search })
  try {
    const r = await t.ask(PRINCIPAL)
    assert.equal(r.status, 200)
    assert.deepEqual(t.reads, [{ agent: 'hermes', session: 'wizard_a', signal: t.reads[0].signal }])
    const [call] = infers(claude)
    assert.equal(call.body.system, SYSTEM_RESEARCH)
    const content = call.body.messages[0].content
    assert.ok(content.includes('Thread: "Wizard · Call notes · 16 Dec"'))
    assert.ok(content.includes('our CRM vendor, which we call Principal'), 'the earlier definition is read')
    assert.ok(content.indexOf('which we call Principal') < content.indexOf('Noted. I will keep'), 'oldest first')
    assert.ok(content.includes('The message the text was selected in:\nPrincipal was offline about twelve days.'))
    assert.equal(search.calls.length, 0, 'the thread resolves it: no search')
    const done = r.events.at(-1)
    assert.match(done.text, /CRM vendor/)
    assert.equal(done.source, undefined)
  } finally { await t.close() }
})

test('Fixture B: an unknown hyphenated name is searched with the term only, and the answer carries the cited source', async () => {
  const claude = await fakeApp('claude', 'Ex-Sierra most likely means she used to work at Sierra, the conversational AI company founded by Bret Taylor. [2]')
  const search = await fakeSearch()
  const thread = [{ role: 'user', text: "Met the new hire today, she's ex-Sierra.", timestamp: 2 }, { role: 'assistant', text: 'Great, welcome her aboard from me.', timestamp: 1 }]
  const t = await boot([claude], { thread, search })
  try {
    const r = await t.ask(SIERRA)
    assert.equal(r.status, 200)
    // Only the term (without ex-) reaches the search request: no passage, no thread text.
    assert.deepEqual(search.calls, ['/wizard-search/api/web?q=Sierra'])
    const content = infers(claude)[0].body.messages[0].content
    assert.ok(content.includes('Web results for "Sierra":\n[1] Sierra Club (sierraclub.org)'))
    assert.ok(content.includes('[2] Sierra | The conversational AI platform (sierra.ai)'))
    assert.ok(!content.includes('javascript:'))
    const done = r.events.at(-1)
    assert.equal(done.text, 'Ex-Sierra most likely means she used to work at Sierra, the conversational AI company founded by Bret Taylor.')
    assert.deepEqual(done.source, { url: 'https://sierra.ai/', title: 'Sierra | The conversational AI platform', host: 'sierra.ai' })
  } finally { await t.close() }
})

test('Fixture B on a fresh box (Claude primary, Tinfoil connected as a fallback): the term is still searched', async () => {
  const claude = await fakeApp('claude', 'Ex-Sierra most likely means she used to work at Sierra, the conversational AI company. [2]')
  const tinfoil = await fakeApp('tinfoil', 'Never used here.')
  const search = await fakeSearch()
  const t = await boot([claude, tinfoil], { search })
  try {
    const r = await t.ask(SIERRA)
    assert.equal(r.status, 200)
    assert.deepEqual(search.calls, ['/wizard-search/api/web?q=Sierra'])
    assert.equal(r.events.at(-1).provider, 'claude')
    assert.equal(r.events.at(-1).source.url, 'https://sierra.ai/')
    assert.equal(infers(tinfoil).length, 0)
  } finally { await t.close() }
})

test('a real install\'s Search app (relative view url, port in health) is found and searched: the answer carries a source', async () => {
  const claude = await fakeApp('claude', 'Ex-Sierra most likely means she used to work at Sierra, the conversational AI company. [2]')
  const search = await fakeSearch()
  const t = await boot([claude], { search, registry: true })
  try {
    const r = await t.ask(SIERRA)
    assert.equal(r.status, 200)
    // Only the term reaches the app's own API on its loopback port.
    assert.deepEqual(search.calls, ['/api/web?q=Sierra'])
    assert.deepEqual(r.events.at(-1).source, { url: 'https://sierra.ai/', title: 'Sierra | The conversational AI platform', host: 'sierra.ai' })
  } finally { await t.close() }
})

test('a real install\'s Search app with a Tinfoil primary: still never searched (privacy unchanged)', async () => {
  const tinfoil = await fakeApp('tinfoil', 'Ex-Sierra most likely means a former employee of a company called Sierra.')
  const search = await fakeSearch()
  const t = await boot([tinfoil], { primary: 'tinfoil', search, registry: true })
  try {
    const r = await t.ask(SIERRA)
    assert.equal(r.status, 200)
    assert.equal(search.calls.length, 0)
  } finally { await t.close() }
})

test('appApiOrigin: the Search app as real installs register it, alongside and in a container', () => {
  const row = { id: 'wizard-search', view: { url: '/wizard-search/' }, health: 'http://127.0.0.1:19289/api/health',
    mcp: { url: 'http://127.0.0.1:19289/mcp', internal: 'http://wizard-search:9288/mcp' } }
  assert.equal(appApiOrigin(row), 'http://127.0.0.1:19289')
  assert.equal(appApiOrigin(row, 'internal'), 'http://wizard-search:9288')
  // Never a non-loopback health, or an internal host that is not the app itself.
  assert.equal(appApiOrigin({ ...row, health: 'http://203.0.113.9:19289/api/health' }), '')
  assert.equal(appApiOrigin({ ...row, mcp: { internal: 'http://evil:9288/mcp' } }, 'internal'), '')
})

test('a search failure still gives the most likely meaning, says nothing was found, and shows no source', async () => {
  const claude = await fakeApp('claude', 'Ex-Sierra most likely means she used to work at a company called Sierra; the thread does not say which, and a web search found nothing.')
  const search = await fakeSearch(503)
  const t = await boot([claude], { search })
  try {
    const r = await t.ask(SIERRA)
    assert.equal(r.status, 200)
    assert.equal(search.calls.length, 1)
    assert.ok(infers(claude)[0].body.messages[0].content.includes('A web search for "Sierra" found nothing usable.'))
    assert.equal(r.events.at(-1).type, 'done')
    assert.equal(r.events.at(-1).source, undefined)
  } finally { await t.close() }
})

test('no Search app installed: answered from the thread, no search', async () => {
  const claude = await fakeApp('claude', 'Ex-Sierra most likely means she used to work at a company called Sierra.')
  const t = await boot([claude])
  try {
    const r = await t.ask(SIERRA)
    assert.equal(r.status, 200)
    assert.ok(!infers(claude)[0].body.messages[0].content.includes('web search'))
  } finally { await t.close() }
})

test('a Tinfoil primary keeps its private route: thread to Tinfoil only, never the search, never Claude', async () => {
  const claude = await fakeApp('claude', 'Cloud answer that must never be used here.')
  const tinfoil = await fakeApp('tinfoil', 'Ex-Sierra most likely means she used to work at a company called Sierra.')
  const search = await fakeSearch()
  const t = await boot([claude, tinfoil], { primary: 'custom:wizard-tinfoil', search })
  try {
    const r = await t.ask(SIERRA)
    assert.equal(r.status, 200)
    assert.equal(r.events.at(-1).provider, 'tinfoil')
    assert.equal(search.calls.length, 0)
    assert.equal(infers(claude).length, 0)
    assert.equal(infers(tinfoil)[0].body.system, SYSTEM_RESEARCH)
  } finally { await t.close() }
})

test('an unreadable primary (maybe private) sends nothing: no search, no model', async () => {
  const claude = await fakeApp('claude', 'Never used.')
  const search = await fakeSearch()
  const t = await boot([claude], { search, options: { lookupRoutes: async () => ({ routes: [], skipped: [], primary: 'unknown' }) } })
  try {
    const r = await t.ask(SIERRA)
    assert.equal(r.status, 503)
    assert.equal(search.calls.length, 0)
    assert.equal(infers(claude).length, 0)
  } finally { await t.close() }
})

test('an incognito thread is refused before any thread read, search or model call', async () => {
  const claude = await fakeApp('claude', 'Never used.')
  const search = await fakeSearch()
  const t = await boot([claude], { search })
  try {
    const r = await t.ask({ ...SIERRA, session: 'incog_x' })
    assert.equal(r.status, 403)
    assert.equal(search.calls.length, 0)
    assert.equal(infers(claude).length, 0)
  } finally { await t.close() }
})

test('threadContext: the selected message is found, earlier messages nearest first within the bound, later ones after', () => {
  const long = 'x'.repeat(2000)
  const rows = [...Array.from({ length: 8 }, (_, i) => ({ role: 'user', text: `m${i} ${long}` })),
    { role: 'user', text: "she's ex-Sierra now" }, { role: 'assistant', text: 'after one' }]
  const c = threadContext(rows, { text: 'ex-Sierra', before: "she's ", after: ' now' })
  assert.equal(c.anchored, true)
  assert.ok(c.earlier.reduce((n, m) => n + m.text.length, 0) <= EARLIER_CHARS)
  assert.ok(c.earlier.at(-1).text.startsWith('m7'), 'the nearest earlier message is kept')
  assert.ok(!c.earlier.some((m) => m.text.startsWith('m0')), 'the oldest is dropped first')
  assert.deepEqual(c.later, [{ role: 'assistant', text: 'after one' }])
})

test('searchQuery: names the thread never mentions elsewhere; never a plain word or a long passage', () => {
  const none = { earlier: [], later: [] }
  assert.equal(searchQuery({ text: 'ex-Sierra', before: "she's " }, none), 'Sierra')
  assert.equal(searchQuery({ text: 'Principal' }, { earlier: [{ text: 'which we call Principal' }], later: [] }), '')
  assert.equal(searchQuery({ text: 'GPT-6 Luna' }, none), 'GPT-6 Luna')
  assert.equal(searchQuery({ text: 'offline' }, none), '')
  assert.equal(searchQuery({ text: 'The synthetic parity sentence says that every kind of agent explains it.' }, none), '')
  assert.equal(searchQuery({ text: 'Sierra', after: ' and Sierra again' }, none), '')
})

test('citedSource: the cited result, else the first; none without results', () => {
  const rows = [{ url: 'https://a.example/', title: 'A', host: 'a.example' }, { url: 'https://b.example/', title: 'B', host: 'b.example' }]
  assert.equal(citedSource('It is B. [2]', rows).url, 'https://b.example/')
  assert.equal(citedSource('It is A.', rows).url, 'https://a.example/')
  assert.equal(citedSource('It is [9].', rows).url, 'https://a.example/')
  assert.equal(citedSource('It is A.', []), null)
})

test('historyMessages: newest-first pages come back oldest first, by seconds or ISO stamps, without machine blocks', () => {
  assert.deepEqual(historyMessages([{ role: 'user', text: 'b', timestamp: 2 }, { role: 'assistant', text: 'a [WIZARD_TWEAK_V1]{"x":1}[/WIZARD_TWEAK_V1]', timestamp: 1 }, { role: 'tool', text: 'x', timestamp: 3 }]),
    [{ role: 'assistant', text: 'a' }, { role: 'user', text: 'b' }])
  assert.deepEqual(historyMessages([{ role: 'user', text: 'old', timestamp: '2026-12-16T10:00:00Z' }, { role: 'user', text: 'new', timestamp: '2026-12-17T10:00:00Z' }]).map((m) => m.text), ['old', 'new'])
  assert.deepEqual(historyMessages([{ role: 'user', text: 'newest' }, { role: 'user', text: 'oldest' }]).map((m) => m.text), ['oldest', 'newest'])
})
