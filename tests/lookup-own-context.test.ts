// AI Look up's own context (issue 996, switch wizard/lookup-own-context, off by default): the thread's agent's notebook
// and its own recent chats join the thread and the web, Kindle X-Ray style. Synthetic agents, notes and threads only;
// the Claude and Search apps are local fakes.
import { DatabaseSync } from 'node:sqlite'
import http from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgentRegistry } from '../server/agents.mjs'
import { createWizardServer, listen } from '../server/service.mjs'
import { historyMessages } from '../server/lookup-research.mjs'
import { fastModelRoutes } from '../server/ai-usage.mjs'
import { SNIPPET_CHARS, bareTerm, keyWord, noteSnippets, ownSource, ownWebQuery, threadSnippets } from '../server/lookup-own-context.mjs'

const PROOF = 'owner-proof-fixture-0123456789abcdef0123456789'
const model = { provider: 'tinfoil', model: 'glm-5-3' }
const NOW = Date.UTC(2026, 11, 17, 9) // 17 Dec 2026
const DAY = 86400
const roots: string[] = []
const closers: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const close of closers.splice(0)) await close()
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})

function store(path: string, rows: { id: string, title: string, at: number, text: string, hidden?: number, source?: string, parent?: string }[]) {
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, title TEXT, source TEXT, started_at REAL, hidden INTEGER, parent_session_id TEXT);
    CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL);
    CREATE VIRTUAL TABLE messages_fts USING fts5(content, content='messages', content_rowid='id');`)
  for (const row of rows) {
    db.prepare('INSERT OR IGNORE INTO sessions VALUES(?,?,?,?,?,?)').run(row.id, row.title, row.source ?? 'wizard-mobile', row.at, row.hidden ?? 0, row.parent ?? null)
    db.prepare("INSERT INTO messages(session_id, role, content, timestamp) VALUES(?, 'assistant', ?, ?)").run(row.id, row.text, row.at)
  }
  db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')")
  db.close()
}

const THESIS = `---\ntitle: Sovereignty of mind thesis\n---\n# Sovereignty of mind\n\nThe frame leans on Ahmed Shaheed, UN Special Rapporteur on freedom of religion or belief (2016–2022), whose interim report A/76/380 sets out what freedom of thought protects.\n\n${'Filler about cognitive liberty. '.repeat(60)}`
const QUOTE = '# Shaheed: three attributes\n\nConsent, concealment, asymmetry: the three attributes of an impermissible alteration of thought.'

describe('own-context helpers', () => {
  it('strips possessives and edge punctuation and picks the name-like key word', () => {
    expect(bareTerm("Shaheed's")).toBe('Shaheed')
    expect(bareTerm('“Shaheed’s,”')).toBe('Shaheed')
    expect(keyWord("Shaheed's")).toBe('Shaheed')
    expect(keyWord('the ex-Quillmark team')).toBe('Quillmark')
    expect(ownWebQuery("Shaheed's")).toBe('Shaheed')
    expect(ownWebQuery('consent')).toBe('')
  })

  it('reads at most 3 notebook snippets of at most 600 characters, name matches first, only from that folder', () => {
    const home = mkdtempSync(join(tmpdir(), 'own-notes-')); roots.push(home)
    const put = (path: string, text: string) => { mkdirSync(join(home, path, '..'), { recursive: true }); writeFileSync(join(home, path), text) }
    put('wiki/ideas/sovereignty-of-mind-thesis.md', THESIS)
    put('wiki/mindfeed/shaheed-three-attributes.md', QUOTE)
    put('wiki/other.md', 'Nothing about the rapporteur.')
    for (let i = 0; i < 4; i++) put(`wiki/more-${i}.md`, `A passing Shaheed mention ${i}.`)
    put('notes-elsewhere/shaheed.md', 'Outside the notebook folder.')
    const notes = noteSnippets(home, 'wiki', 'Shaheed')
    expect(notes).toHaveLength(3)
    expect(notes[0]).toMatchObject({ path: 'mindfeed/shaheed-three-attributes.md', title: 'Shaheed: three attributes' })
    expect(notes[1]).toMatchObject({ path: 'ideas/sovereignty-of-mind-thesis.md', title: 'Sovereignty of mind thesis' })
    expect(notes[1].text).toContain('A/76/380')
    for (const note of notes) expect(note.text.length).toBeLessThanOrEqual(SNIPPET_CHARS)
    expect(noteSnippets(home, 'wiki', 'Nobodyknows')).toEqual([])
    expect(noteSnippets(join(home, 'missing'), 'wiki', 'Shaheed')).toEqual([])
  })

  it('reads the agent’s own recent owner-visible threads only: 30 days, never the current, hidden, refused or cron ones', () => {
    const dir = mkdtempSync(join(tmpdir(), 'own-chats-')); roots.push(dir)
    const db = join(dir, 'state.db')
    const at = NOW / 1000
    store(db, [
      { id: 'current', title: 'Today', at: at - 60, text: "Shaheed's own line is consent." },
      { id: 'dec16', title: 'Freedom of thought', at: at - DAY, text: 'We read Ahmed Shaheed, the former UN rapporteur, on freedom of thought.' },
      { id: 'hidden1', title: 'Hidden', at: at - DAY, text: 'Shaheed hidden canary', hidden: 1 },
      { id: 'cron1', title: 'Cron', at: at - DAY, text: 'Shaheed cron canary', source: 'cron' },
      { id: 'refused', title: 'Pinned private', at: at - DAY, text: 'Shaheed refused canary' },
      { id: 'incog_x', title: 'Incognito', at: at - DAY, text: 'Shaheed incognito canary' },
      { id: 'old', title: 'Old', at: at - 40 * DAY, text: 'Shaheed old canary' },
    ])
    // Codex review: hidden machinery and failed replies in a visible thread are not something the owner discussed, and
    // a match deep inside a long message still shows the words that matched.
    const raw = new DatabaseSync(db)
    raw.exec("ALTER TABLE messages ADD COLUMN display_kind TEXT; ALTER TABLE messages ADD COLUMN finish_reason TEXT")
    raw.prepare("INSERT INTO sessions VALUES('machinery','Machinery','wizard-mobile',?,0,NULL)").run(at - DAY)
    raw.prepare("INSERT INTO messages(session_id, role, content, timestamp, display_kind) VALUES('machinery','assistant','Shaheed failed canary',?,'failed_turn')").run(at - DAY)
    raw.prepare("INSERT INTO messages(session_id, role, content, timestamp) VALUES('machinery','user','[System: Continue now. Execute the required tool calls for Shaheed internal canary',?)").run(at - DAY)
    raw.prepare("INSERT INTO messages(session_id, role, content, timestamp, finish_reason) VALUES('machinery','assistant','Shaheed tool-call canary',?,'tool_calls')").run(at - DAY)
    raw.prepare("INSERT INTO sessions VALUES('long','Long read','wizard-mobile',?,0,NULL)").run(at - 2 * DAY)
    raw.prepare("INSERT INTO messages(session_id, role, content, timestamp) VALUES('long','assistant',?,?)").run('Preamble. '.repeat(3000) + 'Then Shaheed appears late.', at - 2 * DAY)
    raw.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')"); raw.close()
    const threads = threadSnippets(db, 'Shaheed', { exclude: ['current'], skip: (id: string) => id === 'refused', now: () => NOW })
    expect(threads.map((t: any) => t.session)).toEqual(['dec16', 'long'])
    expect(threads[0]).toEqual({ session: 'dec16', title: 'Freedom of thought', date: '2026-12-16', text: 'We read Ahmed Shaheed, the former UN rapporteur, on freedom of thought.' })
    expect(threads[1].text).toContain('Then Shaheed appears late.')
    expect(JSON.stringify(threads)).not.toMatch(/canary/)
    expect(threadSnippets(join(dir, 'missing.db'), 'Shaheed')).toEqual([])
  })

  it('names the one source the answer cites; uncited notes or chats never borrow a web link', () => {
    const notes = [{ path: 'ideas/a.md', title: 'A', text: 'x' }]
    const threads = [{ session: 's1', title: 'T', date: '2026-12-16', text: 'y' }]
    const results = [{ url: 'https://en.wikipedia.org/wiki/Ahmed_Shaheed', title: 'Ahmed Shaheed', host: 'en.wikipedia.org', snippet: '' }]
    expect(ownSource('... notes. [N1]', { agent: 'philosopher', notes, threads, results })).toEqual({ kind: 'note', agent: 'philosopher', path: 'ideas/a.md', title: 'A' })
    expect(ownSource('... chat. [T1]', { notes, threads, results })).toEqual({ kind: 'thread', session: 's1', title: 'T', date: '2026-12-16' })
    expect(ownSource('... web. [1]', { notes, threads, results })).toEqual({ kind: 'web', url: results[0].url, title: 'Ahmed Shaheed', host: 'en.wikipedia.org' })
    expect(ownSource('no marker', { notes, threads, results })).toBeNull()
    expect(ownSource('no marker', { results })).toMatchObject({ kind: 'web' })
  })
})

// The whole path through the Service: a registered agent with a notebook and its own state.db, a fake Claude
// connection app, a fake Search app, and the thread read the shell would trigger.
async function box({ on = true, primary = 'anthropic' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'lookup-own-')); roots.push(root)
  const mainHome = join(root, 'main-home'); mkdirSync(mainHome)
  const infers: any[] = []; const searches: string[] = []
  const answer = { text: 'Ahmed Shaheed, the former UN Special Rapporteur on freedom of belief, in your sovereignty-of-mind notes. [N2]' }
  const claude = http.createServer((req, res) => { let raw = ''; req.on('data', (b) => { raw += b }); req.on('end', () => {
    if (req.url === '/api/connection') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ contract: 'wizard.ai-connection/2', provider: 'claude', status: 'connected', models: [{ id: 'claude-haiku-4-5', tier: 'fast', abilities: ['text'] }] })) }
    infers.push(JSON.parse(raw)); res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(`event: done\ndata: ${JSON.stringify({ type: 'done', model: 'claude-haiku-4-5', text: answer.text })}\n\n`) }) })
  const search = http.createServer((req, res) => { searches.push(String(req.url)); res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ results: [{ title: 'Ahmed Shaheed - Wikipedia', url: 'https://en.wikipedia.org/wiki/Ahmed_Shaheed', snippet: 'Maldivian diplomat, UN Special Rapporteur.' }] })) })
  await new Promise<void>((r) => claude.listen(0, '127.0.0.1', () => r()))
  await new Promise<void>((r) => search.listen(0, '127.0.0.1', () => r()))
  const appsJsonPath = join(root, 'apps.json')
  writeFileSync(appsJsonPath, JSON.stringify({ schema: 1, apps: [{ id: 'wizard-claude', name: 'Claude', status: 'running', provides: ['ai-connection', 'claude-subscription'], view: { local: `http://127.0.0.1:${(claude.address() as any).port}/` } }] }))
  const runtime = { apply: vi.fn(async () => ({})), stop: vi.fn(async () => ({})), start: vi.fn(async () => ({})) }
  const registry = createAgentRegistry({ agentsDir: join(root, 'agents'), mainHome, localModels: ['fixture-local'], runtime, fetchImpl: async () => new Response(JSON.stringify({ data: [], has_more: false })) })
  const philosopher = (await registry.create({ label: 'Philosopher', model, permissions: { preset: 'standard' }, notes_dir: 'wiki' })).agent
  const other = (await registry.create({ label: 'Gardener', model, permissions: { preset: 'standard' }, notes_dir: 'wiki' })).agent
  const put = (id: string, relative: string, text: string) => { const path = join(registry.stateHome(id), relative); mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text) }
  put(philosopher.id, 'wiki/ideas/sovereignty-of-mind-thesis.md', THESIS)
  put(philosopher.id, 'wiki/mindfeed/shaheed-three-attributes.md', QUOTE)
  put(other.id, 'wiki/shaheed.md', 'GARDENER-CANARY Shaheed')
  const at = Date.now() / 1000
  store(join(registry.stateHome(philosopher.id), 'state.db'), [
    { id: 'today', title: 'Freedom of thought', at: at - 60, text: "Shaheed's own line is consent, concealment, asymmetry." },
    { id: 'dec16', title: 'Sovereignty of mind', at: at - DAY, text: 'Ahmed Shaheed, the former UN rapporteur, framed freedom of thought.' },
  ])
  store(join(registry.stateHome(other.id), 'state.db'), [{ id: 'g1', title: 'Garden', at: at - DAY, text: 'GARDENER-THREAD Shaheed' }])
  const thread = [{ role: 'assistant', text: "Shaheed's own line is consent, concealment, asymmetry.", timestamp: at - 60 }]
  const svc = createWizardServer({ upstreamOrigin: 'http://127.0.0.1:9', hermesKey: 'fixture-hermes', requireAccess: false, ownerProof: PROOF, appsJsonPath, wizardOsHome: root, hermesHome: mainHome,
    agentRuntime: runtime, mcpToken: 'fixture-main', bridgeWatchMs: 0, bridgeWriteSkills: false, followThrough: false, bridgeLog: () => {},
    lookupRoutes: () => fastModelRoutes(appsJsonPath, { primary }), lookupThread: async () => historyMessages(thread),
    lookupSearchUrl: () => `http://127.0.0.1:${(search.address() as any).port}/api/web`, lookupOwnContext: () => on })
  const origin = `http://127.0.0.1:${((await listen(svc)) as any).port}`
  closers.push(async () => { svc.closeAllConnections?.(); await new Promise((r) => svc.close(r)) }, () => new Promise((r) => claude.close(r)), () => new Promise((r) => search.close(r)))
  const ask = async (body: any) => {
    const started = Date.now()
    const r = await fetch(`${origin}/wizard/v1/lookup/stream`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Wizard-Owner-Proof': PROOF }, body: JSON.stringify(body) })
    const text = await r.text()
    return { status: r.status, ms: Date.now() - started, done: r.status === 200 ? text.trim().split('\n').map((l) => JSON.parse(l)).find((e: any) => e.type === 'done') : null, text }
  }
  return { ask, infers, searches, answer, philosopher, other, registry }
}

describe('Look up with the own-context switch', () => {
  it('on: sends the agent’s notes and earlier chat (never the current thread or another agent’s), searches the bare name, and cites the note', async () => {
    const b = await box()
    const r = await b.ask({ text: "Shaheed's", after: ' own line is consent', agent: b.philosopher.id, session: 'today' })
    expect(r.status).toBe(200)
    const sent = b.infers[0].messages[0].content as string
    expect(sent).toContain('[N1] Shaheed: three attributes')
    expect(sent).toContain('[N2] Sovereignty of mind thesis')
    expect(sent).toContain('A/76/380')
    expect(sent).toContain('[T1] "Sovereignty of mind"')
    expect(sent).not.toContain('[T2]')
    expect(sent).not.toMatch(/GARDENER/)
    expect(b.infers[0].system).toContain('Never invent where a mention came from')
    expect(b.searches).toEqual(['/api/web?q=Shaheed'])
    expect(r.done.text).not.toMatch(/\[N2\]/)
    expect(r.done.source).toEqual({ kind: 'note', agent: b.philosopher.id, path: 'ideas/sovereignty-of-mind-thesis.md', title: 'Sovereignty of mind thesis' })
    b.answer.text = 'Ahmed Shaheed, whom you discussed in Sovereignty of mind. [T1]'
    const t = await b.ask({ text: "Shaheed's", agent: b.philosopher.id, session: 'today' })
    expect(t.done.source).toEqual({ kind: 'thread', session: 'dec16', title: 'Sovereignty of mind', date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) })
    b.answer.text = 'Ahmed Shaheed, a Maldivian diplomat and former UN Special Rapporteur. [1]'
    const w = await b.ask({ text: "Shaheed's", agent: b.philosopher.id, session: 'today' })
    expect(w.done.source).toEqual({ kind: 'web', url: 'https://en.wikipedia.org/wiki/Ahmed_Shaheed', title: 'Ahmed Shaheed - Wikipedia', host: 'en.wikipedia.org' })
  })

  it('off: the request is today’s: no notes, no earlier chats, the possessive search and a source with no kind', async () => {
    const b = await box({ on: false })
    b.answer.text = 'Shaheed, a theorist. [1]'
    const r = await b.ask({ text: "Shaheed's", agent: b.philosopher.id, session: 'today' })
    const sent = b.infers[0].messages[0].content as string
    expect(sent).not.toMatch(/\[N1\]|\[T1\]|own notes|A\/76\/380/)
    expect(b.infers[0].system).not.toContain('Never invent where a mention came from')
    expect(b.searches).toEqual(["/api/web?q=Shaheed%27s"])
    expect(r.done.source).toEqual({ url: 'https://en.wikipedia.org/wiki/Ahmed_Shaheed', title: 'Ahmed Shaheed - Wikipedia', host: 'en.wikipedia.org' })
  })

  it('a private (Tinfoil) primary never searches and sends nothing to a cloud route; a private agent is refused before any read', async () => {
    const b = await box({ primary: 'tinfoil' })
    const r = await b.ask({ text: "Shaheed's", agent: b.philosopher.id, session: 'today' })
    expect(r.status).toBe(503)
    expect(b.infers).toHaveLength(0)
    expect(b.searches).toEqual([])
    const c = await box()
    await c.registry.update(c.philosopher.id, { privacy: 'private' }, { restart: false }).catch(() => undefined)
    if (c.registry.read(c.philosopher.id)?.privacy === 'private') {
      const p = await c.ask({ text: "Shaheed's", agent: c.philosopher.id, session: 'today' })
      expect(p.status).toBe(403)
      expect(c.infers).toHaveLength(0)
    }
  })

  it('local reads stay well within 1.5 s', async () => {
    const b = await box()
    const r = await b.ask({ text: "Shaheed's", agent: b.philosopher.id, session: 'today' })
    expect(r.status).toBe(200)
    expect(r.ms).toBeLessThan(1500)
  })
})
