import { createHash } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWizardServer, listen } from '../../server/service.mjs'
import { installSupervisorAssets } from '../../server/supervisor-assets.mjs'
import { agentSocketPath } from '../../server/agent-sockets.mjs'
import { PRESETS } from '../../server/agents.mjs'

export const kinds = ['main', 'host-profile', 'container', 'restricted']
// Where scenes live. Agent ingress sockets sit under the scene (<root>/os/agents/<id>/gateway/ingress.sock) and the
// Service refuses socket paths over 103 bytes (agent-sockets.mjs). macOS's per-user $TMPDIR (/var/folders/…/T/) is
// long enough to push them past that, so scenes use /tmp there (resolved, so path comparisons stay exact).
export const sceneTmp = () => process.platform === 'darwin' ? realpathSync('/tmp') : tmpdir()
export const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLh6wAAAABJRU5ErkJggg==', 'base64')
export const image = `data:image/png;base64,${png.toString('base64')}`
export const owner = { 'X-Wizard-Owner-Proof': 'parity-synthetic-owner-proof-0123456789abcdef' }
export const post = body => ({ method: 'POST', headers: { ...owner, 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify(body) })

// Real Wizard server, synthetic upstream API. Restricted really uses an ingress
// Unix socket; profile really uses /p/<profile>. No production agent is opened.
export async function scene(kind, serverOptions = {}) {
  // The main agent's provider as Hermes reports it (/api/model/options); a check may switch it (Look up's primary).
  let mainSessionsDown = false // (a check's own switch: the main agent cannot take a new thread)
  let mainProvider = 'anthropic'
  const supervisorParity = serverOptions.supervisorParity === true
  const followUpParity = serverOptions.followUpParity === true
  // Generated per scene: the main agent's gateway credential when the follow-up gateway is under test.
  const mainMcpToken = `parity-main-mcp-${crypto.randomUUID()}`
  const heavyToken = crypto.randomUUID() + crypto.randomUUID() // generated synthetic loopback capability
  const agentGatewayToken = crypto.randomUUID() + crypto.randomUUID()
  const optionOverrides = { ...serverOptions }
  delete optionOverrides.followUpParity
  delete optionOverrides.supervisorParity
  const root = mkdtempSync(join(sceneTmp(), 'parity-'))
  const id = kind === 'main' ? 'hermes' : 'parity-agent'
  const osHome = join(root, 'os'), folder = join(osHome, 'agents', id)
  mkdirSync(folder, { recursive: true })
  const seen = [], sessions = new Map(), runs = new Map(), keys = new Map(), placed = [], placedStreams = []
  const heldAdmissions = new Map() // session id -> promise: Hermes is slow to accept this thread's next run
  const refusedAdmissions = new Map() // session id -> { status, error, hits }: Hermes refuses this thread's sends
  const hermesHome = join(root, 'hermes')
  const agentHome = kind === 'host-profile' ? join(hermesHome, 'profiles', 'parity-profile') : kind === 'main' ? join(root, 'main-home') : join(folder, 'home')
  mkdirSync(agentHome, { recursive: true })
  const publicPath = name => ['container', 'restricted'].includes(kind) ? `/opt/data/${name}` : join(agentHome, name)
  const media = { png: publicPath('synthetic.png'), text: publicPath('synthetic.txt') }
  writeFileSync(join(agentHome, 'synthetic.png'), png)
  writeFileSync(join(agentHome, 'synthetic.txt'), 'PARITY_SYNTHETIC_DOCUMENT\n')
  const stt = { text: 'Synthetic voice words.' }
  const signin = { ready: false, pool: null }
  const titleDb = new DatabaseSync(join(root, 'hermes-state.db'))
  // Hermes keeps its state.db in WAL mode, so the Service's list worker reads it while this writer commits (issue 584).
  titleDb.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=2000')
  titleDb.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, title_source TEXT, started_at REAL,
    source TEXT, model TEXT, ended_at REAL, end_reason TEXT, message_count INTEGER DEFAULT 0,
    parent_session_id TEXT, last_activity_at REAL, pinned INTEGER DEFAULT 0, archived INTEGER DEFAULT 0, hidden INTEGER DEFAULT 0);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, finish_reason TEXT, content TEXT, display_kind TEXT, display_metadata TEXT, timestamp REAL, active INTEGER DEFAULT 1);
    CREATE TABLE session_turn_leases (conversation_id TEXT, expires_at REAL);`)
  if (serverOptions.fixtureSelectorLock) titleDb.exec('ALTER TABLE sessions ADD COLUMN model_config TEXT')
  const searchDb = serverOptions.fixtureSearchIndex && kind!=='main' ? new DatabaseSync(join(agentHome,'state.db')) : null
  if(searchDb) searchDb.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=2000')
  if(searchDb) searchDb.exec('CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id TEXT,role TEXT,finish_reason TEXT,content TEXT,display_kind TEXT,timestamp REAL); CREATE TABLE sessions(id TEXT PRIMARY KEY,source TEXT,model TEXT,title TEXT,started_at REAL,ended_at REAL,end_reason TEXT,message_count INTEGER,parent_session_id TEXT,last_activity_at REAL,pinned INTEGER,archived INTEGER,hidden INTEGER)')
  const searchStore=searchDb||titleDb
  if(serverOptions.fixtureSearchIndex) searchStore.exec("CREATE VIRTUAL TABLE messages_fts_trigram USING fts5(content,content='messages',content_rowid='id',tokenize='trigram')")
  let hasSearchIndex=!!serverOptions.fixtureSearchIndex
  // Seed each disposable database in one transaction. Per-row autocommits can
  // block this shared client/server event loop past HTTP's idle keep-alive
  // deadline, making the next pooled request race an expired socket (ECONNRESET).
  const transaction = (db, write) => {
    db.exec('BEGIN')
    try { write(); db.exec('COMMIT') }
    catch (error) { db.exec('ROLLBACK'); throw error }
  }
  const syncMessages = () => {
    transaction(titleDb, () => {
      titleDb.exec('DELETE FROM messages')
      const insert = titleDb.prepare('INSERT INTO messages(session_id,role,finish_reason,content,display_kind,display_metadata,timestamp) VALUES(?,?,?,?,?,?,?)')
      for (const row of sessions.values()) for (const m of row.messages) insert.run(row.id,m.role,m.finish_reason || (m.role === 'assistant' ? 'stop' : null), typeof m.content === 'string' ? m.content : JSON.stringify(m.content),m.display_kind || (m.role === 'assistant' ? 'final' : null),m.display_metadata ? JSON.stringify(m.display_metadata) : null,m.timestamp)
      if (hasSearchIndex && !searchDb) titleDb.exec("INSERT INTO messages_fts_trigram(messages_fts_trigram) VALUES('rebuild')")
    })
    if (searchDb) transaction(searchDb, () => {
      searchDb.exec('DELETE FROM messages; DELETE FROM sessions')
      const putSession=searchDb.prepare('INSERT INTO sessions(id,source,title,started_at,message_count,parent_session_id,last_activity_at,pinned,archived,hidden) VALUES(?,?,?,?,?,?,?,?,?,?)')
      for(const row of sessions.values()) putSession.run(row.id,row.source||'wizard-mobile',row.title||'',row.created_at,row.messages.length,null,row.messages.at(-1)?.timestamp||row.created_at,0,row.archived?1:0,row.hidden?1:0)
      const put=searchDb.prepare('INSERT INTO messages(session_id,role,finish_reason,content,display_kind,timestamp) VALUES(?,?,?,?,?,?)')
      for(const row of titleDb.prepare('SELECT * FROM messages').all()) put.run(row.session_id,row.role,row.finish_reason,row.content,row.display_kind,row.timestamp)
      if (hasSearchIndex) searchDb.exec("INSERT INTO messages_fts_trigram(messages_fts_trigram) VALUES('rebuild')")
    })
  }
  writeFileSync(join(root, 'subjects.json'), JSON.stringify({ subjects: ['Parity QA'] }))
  writeFileSync(join(root, 'apps.json'), JSON.stringify({ apps: [{ id:'parity-qa',name:'Synthetic Parity App',view:'/parity/',agent_binding:true }] }))
  let sequence = 0
  // The parity Tinfoil app (wizard-os issue 1623): the fast private model is reached only through the Tinfoil app's
  // box-only /api/infer (ai-connection/2 SSE, gateway grant). It is served by the Hermes fixture below (one more path,
  // never recorded in `seen`); its model is the check's fake chat-completions server named by a loopback (127.0.0.1)
  // fast_router in settings. Any other host is not this box's Tinfoil model, so there is no route.
  const tinfoilGrant = `parity-tinfoil-${crypto.randomUUID()}`
  const TINFOIL_INFER = '/parity-tinfoil/api/infer'
  /** The Tinfoil app's model: the loopback fast_router in settings, read at call time, or null. */
  const tinfoilModel = () => {
    let fast = null
    try { fast = JSON.parse(readFileSync(join(osHome, 'settings.json'), 'utf8')).fast_router } catch { fast = null }
    let url = null
    try { url = new URL(fast?.endpoint) } catch { url = null }
    return url && url.hostname === '127.0.0.1' && fast.model ? { endpoint: url.href, model: fast.model } : null
  }
  const tinfoilInfer = async (req, res, raw) => {
    const target = tinfoilModel()
    if (!target || req.headers['x-wizard-grant'] !== tinfoilGrant) { res.writeHead(403).end(); return }
    try {
      const body = JSON.parse(raw)
      const upstream = await fetch(target.endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: body.model, temperature: 0, max_tokens: body.max_tokens,
          messages: [...(body.system ? [{ role: 'system', content: body.system }] : []), ...body.messages] }) })
      if (!upstream.ok) { res.writeHead(upstream.status).end(); return }
      const text = String((await upstream.json())?.choices?.[0]?.message?.content ?? '')
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(`event: delta\ndata: ${JSON.stringify({ type: 'delta', text })}\n\nevent: done\ndata: ${JSON.stringify({ type: 'done', model: body.model, text })}\n\n`)
    } catch { res.writeHead(502).end() }
  }
  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://fixture')
    const path = url.pathname.replace(/^\/p\/parity-profile/, '')
    let raw = ''; for await (const chunk of req) raw += chunk
    if (url.pathname === TINFOIL_INFER && req.method === 'POST') return tinfoilInfer(req, res, raw)
    const body = raw && !path.startsWith('/v1/audio/') ? JSON.parse(raw) : null
    seen.push({ path: url.pathname, method: req.method, body, headers: req.headers, localPort: req.socket.localPort ?? null })
    const json = (status, value, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(value)) }
    // Media-only acceptance seals the disposable runtime after session seeding,
    // including restricted Unix ingress, not just the browser's write fence.
    if (serverOptions.fixtureReadOnly?.() && !['GET', 'HEAD'].includes(req.method)) return json(403, { error: 'fixture_read_only' })
    const streamRun = run => {
        if (serverOptions.fixtureEventScript) return scriptedEvents(run, res, true)
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        if (!serverOptions.fixtureHoldEvents) return res.end('event: tool.progress\ndata: {"name":"fixture","message":"working"}\n\nevent: run.completed\ndata: {"output":"Fixture reply"}\n\n')
        res.write(`event: run.started\ndata: ${JSON.stringify(run)}\n\n`)
        const timer=setInterval(()=>{if(['completed','failed','cancelled','interrupted'].includes(run.status))res.end(`event: run.${run.status}\ndata: ${JSON.stringify(run)}\n\n`);else res.write(': synthetic heartbeat\n\n')},250)
        res.on('close',()=>clearInterval(timer));return
      }
    if (kind !== 'main' && req.headers.authorization === 'Bearer parity-main-secret' && !url.pathname.startsWith('/p/') && path.startsWith('/api/sessions')) return json(path === '/api/sessions' && !(mainSessionsDown && req.method === 'POST') ? 200 : 404, path === '/api/sessions' ? { data: [], has_more: false } : { error: 'not_found' })
    if (path === '/health') return json(stt.health || 200, { status: 'ok', provider: 'local', model: 'fixture-stt', ...(stt.privacy ? { privacy: stt.privacy } : {}) })
    if (path === '/v1/models') return json(200, { data: [] })
    if (path === '/v1/audio/transcriptions') return json(200, { text: stt.text, model: 'fixture-stt' })
    if (path === '/v1/capabilities') return json(200, { features: {} })
    if (path === '/api/model/options') return json(200, { model: 'fixture-model', provider: mainProvider, providers: [{ slug: 'anthropic', authenticated: true, models: ['fixture-model', 'fixture-other'] }] })
    const locked = path.match(/^\/api\/sessions\/([^/]+)\/chat\/stream$/)
    if (locked && req.method === 'POST') {
      const sessionId=locked[1],key=req.headers['idempotency-key']
      if(key&&keys.has(key))return streamRun(keys.get(key))
      if([...runs.values()].some(r=>r.session_id===sessionId&&r.status==='running'))return json(409,{error:'session_busy'})
      const run={run_id:`fixture-run-${++sequence}`,session_id:sessionId,status:'running',created_at:Date.now()/1000,runtime:{model:body.model,provider:body.provider,model_lock:'accepted'}}
      runs.set(run.run_id,run);if(key)keys.set(key,run)
      const content=Array.isArray(body.message)?body.message.map(p=>p.type==='text'?p.text:'[screenshot]').join('\n'):body.message
      sessions.get(sessionId)?.messages.push({id:`user-${sequence}`,role:'user',content,timestamp:run.created_at})
      syncMessages();return streamRun(run)
    }
    if (path === '/api/sessions' && req.method === 'POST') {
      // Stock Hermes refuses a new session whose title another session holds (400 invalid_title), like a rename.
      if (serverOptions.fixtureUniqueTitles && typeof body.title === 'string' && body.title
        && [...sessions.values()].some(other => other.id !== (body.id || body.session_id) && other.title === body.title)) return json(400, { error: 'invalid_title' })
      // Like stock Hermes, on request: a session that exists already is a 409, not a new one.
      if (serverOptions.fixtureSessionConflict && sessions.has(body.id || body.session_id)) return json(409, { error: 'session_exists' })
      const row = { ...body, id: body.id || body.session_id, created_at: Date.now() / 1000, messages: [] }
      sessions.set(row.id, row); titleDb.prepare('INSERT OR REPLACE INTO sessions (id,title,title_source,started_at) VALUES (?, ?, ?, ?)').run(row.id, row.title || '', row.title_source || 'llm', row.created_at); return json(201, { session: row })
    }
    if (path === '/api/sessions') {
      const offset = Number(url.searchParams.get('offset') || 0), limit = Number(url.searchParams.get('limit') || 100)
      const rows = [...sessions.values()].filter(row => !((searchDb || serverOptions.fixtureHideArchived) && row.archived) && !(serverOptions.fixtureHideHidden && row.hidden)
        // Stock Hermes takes one `source=` (an unknown or Wizard source is stored as api_server).
        && (!url.searchParams.get('source') || url.searchParams.get('source') === (['api_server', 'hermes_browser', 'cli', 'telegram', 'discord', 'slack', 'desktop', 'dashboard'].includes(row.source) ? row.source : 'api_server'))).map(row => ({ ...row, message_count: row.messages.length, latest_message: row.messages.at(-1), last_active: row.messages.at(-1)?.timestamp || row.created_at,
        // Stock Hermes lists each session's start time (gateway/session_live_listing.py s.started_at).
        started_at: row.started_at ?? row.created_at,
        // Stock Hermes marks a session with a live turn as running; opt-in so older contracts keep their rows.
        ...(serverOptions.fixtureSessionStatus && [...runs.values()].some(r => r.session_id === row.id && ['queued', 'running'].includes(r.status)) ? { status: 'running' } : {}) }))
      return json(200, { data: rows.slice(offset, offset + limit), has_more: offset + limit < rows.length })
    }
    const sm = path.match(/^\/api\/sessions\/([^/]+)(?:\/(messages|model))?$/)
    if (sm) {
      const row = sessions.get(sm[1]); if (!row) return json(404, { error: 'not_found' })
      if (req.method === 'DELETE') { sessions.delete(sm[1]); return json(200, { ok: true }) }
      if (sm[2] === 'messages') {
        const offset = Number(url.searchParams.get('offset') || 0), limit = Number(url.searchParams.get('limit') || 100)
        const rows = url.searchParams.get('order') === 'latest' ? [...row.messages].reverse() : row.messages
        return json(200, { data: url.searchParams.get('order') === 'latest' ? rows.slice(offset, offset + limit).reverse() : rows.slice(offset, offset + limit), has_more: offset + limit < rows.length })
      }
      if (req.method === 'PATCH' || sm[2] === 'model') {
        // Stock Hermes keeps titles unique (hermes_state_titles.py); opt-in so older contracts keep their renames.
        if (serverOptions.fixtureUniqueTitles && req.method === 'PATCH' && typeof body.title === 'string'
          && [...sessions.values()].some(other => other.id !== row.id && other.title === body.title)) return json(400, { error: `Title '${body.title}' is already in use` })
        Object.assign(row, body)
        if (typeof body.title === 'string') titleDb.prepare('UPDATE sessions SET title=? WHERE id=?').run(body.title, row.id)
        if (serverOptions.fixtureSelectorLock && sm[2] === 'model' && body.model && body.provider) {
          const config = JSON.stringify({ browser_model_lock: { confirmed: true, model: body.model, provider: body.provider, updated_at: Date.now() } })
          titleDb.prepare('UPDATE sessions SET model=?,model_config=? WHERE id=?').run(body.model, config, row.id)
        }
      }
      // Stock Hermes' session read names its message count (api_server _session_response), as its list does.
      return json(200, { session: req.method === 'GET' ? { ...row, message_count: row.messages.length } : row })
    }
    if (path === '/v1/runs' && req.method === 'POST') {
      await heldAdmissions.get(body.session_id)
      // Session authority refuses an admission with its reason as the code (409 not_found: the thread was deleted).
      const refusal = refusedAdmissions.get(body.session_id)
      if (refusal) { refusal.hits++; return json(refusal.status, { error: refusal.error }) }
      const key = req.headers['idempotency-key']
      if (key && keys.has(key)) return json(202, keys.get(key), { 'Idempotency-Replayed': 'true' })
      if ([...runs.values()].some(r=>r.session_id===body.session_id&&r.status==='running')) return json(409,{error:'session_busy'})
      const at = Date.now() / 1000, run = { run_id: `fixture-run-${++sequence}`, session_id: body.session_id, status: 'running', created_at: at }
      runs.set(run.run_id, run); if (key) keys.set(key, run)
      const row = sessions.get(body.session_id)
      if (row) {
        const input = typeof body.input === 'string' ? body.input : body.input[0].content
        const content = Array.isArray(input) ? input.map(p => p.type === 'text' ? p.text : '[screenshot]').join('\n') : input
        row.messages.push({ id: `user-${sequence}`, role: 'user', timestamp: at, content })
      }
      syncMessages();return json(202, run)
    }
    const rm = path.match(/^\/v1\/runs\/([^/]+)(?:\/(events|stop|steer|approval|clarify))?$/)
    if (rm) {
      const run = runs.get(rm[1]); if (!run) return json(404, { error: 'not_found' })
      if (rm[2] === 'stop') run.status = 'cancelled'
      if (rm[2] === 'events') return serverOptions.fixtureEventScript ? scriptedEvents(run, res) : streamRun(run)
      return json(200, rm[2] ? { ok: true } : run)
    }
    return json(404, { error: 'fixture_route_missing', path })
  }
  // Opt-in scripted run stream. A test appends frames with push(); `oldest` drops older frames the way a runtime's
  // retention does. GET /v1/runs/<id>/events (the shape stock Hermes serves) numbers every frame (`id:` + data.seq)
  // and replays the run from its oldest retained frame on each read, after a replay.truncated notice when frames are
  // gone. A model-locked turn's single chat/stream response carries the same frames in Hermes' session vocabulary,
  // which the Service's locked-run bridge numbers and replays itself.
  const eventScripts = new Map()
  const eventScript = runId => {
    let script = eventScripts.get(runId)
    if (!script) {
      script = { frames: [], oldest: 1, reads: 0, open: new Set(),
        push(event, fields = {}) { const seq = script.frames.length + 1; script.frames.push({ event, run_id: runId, ...fields, seq }); for (const wake of script.open) wake(); return seq } }
      eventScripts.set(runId, script)
    }
    return script
  }
  const SESSION_NAMES = { 'message.delta': 'assistant.delta' }
  const scriptedEvents = (run, res, session = false) => {
    const script = eventScript(run.run_id)
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
    let sent
    if (session) { res.write(`event: run.started\ndata: ${JSON.stringify(run)}\n\n`); sent = script.frames.length }
    else {
      script.reads += 1; sent = script.oldest - 1
      if (script.oldest > 1) res.write(`event: replay.truncated\ndata: ${JSON.stringify({ event: 'replay.truncated', run_id: run.run_id, oldest_retained_seq: script.oldest })}\n\n`)
    }
    const wake = () => {
      for (const frame of script.frames.slice(sent)) {
        sent = frame.seq
        if (session) { const { seq: _q, event, ...rest } = frame; res.write(`event: ${SESSION_NAMES[event] || event}\ndata: ${JSON.stringify({ ...rest, tool_name: rest.tool })}\n\n`) }
        else res.write(`id: ${frame.seq}\nevent: ${frame.event}\ndata: ${JSON.stringify(frame)}\n\n`)
      }
      if (script.frames.some(f => /^run\.(completed|failed|cancelled|interrupted)$/.test(f.event))) { script.open.delete(wake); clearInterval(beat); res.end() }
    }
    const beat = setInterval(() => res.write(': synthetic heartbeat\n\n'), 250)
    script.open.add(wake); res.on('close', () => { script.open.delete(wake); clearInterval(beat) })
    wake()
  }
  const upstream = createServer(handler), socket = createServer(handler)
  const upstreamOrigin = `http://127.0.0.1:${(await listen(upstream)).port}`
  const tinfoilAppRoute = { refresh: async () => {}, current: () => {
    const target = tinfoilModel()
    return target ? { url: `${upstreamOrigin}${TINFOIL_INFER}`, model: target.model, key: '', account: 'tinfoil', via: 'tinfoil-app', grant: tinfoilGrant } : null
  } }
  // An unrestricted container has a different TCP origin from main. Reusing
  // main's origin would accidentally invoke the main model-lock bridge.
  const containerUpstream = kind === 'container' ? createServer(handler) : null
  const containerPort = containerUpstream ? (await listen(containerUpstream)).port : Number(new URL(upstreamOrigin).port)
  if (kind !== 'main') {
    const runtime = kind === 'host-profile' ? { kind: 'profile', profile: 'parity-profile' } : { kind: 'container', app_id: 'agent-parity-agent', port: containerPort, ...(kind === 'restricted' ? { isolation: 'restricted' } : {}) }
    const preset = PRESETS.find(p => p.id === 'standard')
    const allowedModels = ['fixture-model', 'fixture-other', ...(serverOptions.fixtureSelectorLock ? ['claude-sonnet-5-5', 'claude-opus-5-5'] : [])]
    writeFileSync(join(folder, 'agent.json'), JSON.stringify({ schema: 1, id, label: 'Parity synthetic agent', harness: 'hermes', privacy: 'standard', appearance: { glyph: 'spark', hue: 45 }, model: { provider: 'anthropic', model: 'fixture-model', allowed_models: allowedModels, fallback: false }, permissions: { preset: 'standard', ...preset.permissions }, runtime, created_at: Date.now() / 1000 }))
    writeFileSync(join(folder, 'runtime.key'), 'parity-runtime-secret', { mode: 0o600 })
    writeFileSync(join(folder, 'gateway.key'), agentGatewayToken, { mode: 0o600 })
    if (kind === 'restricted') {
      const gateway = join(folder, 'gateway'); mkdirSync(gateway)
      const socketPath = join(gateway, 'ingress.sock')
      await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(socketPath, resolve) }); chmodSync(socketPath, 0o600)
    }
  }
  if (supervisorParity) installSupervisorAssets(agentHome)
  const options = { ...(supervisorParity ? { agentBridge: true, bridgeWriteSkills: false, mcpToken: mainMcpToken, agentGatewayUrl: 'http://gateway/wizard/mcp', supervisorStatePath: join(root, 'supervisor.sqlite3'), supervisorIntervalMs: 3_600_000, heavyToken } : {}), appsJsonPath:join(root,'apps.json'), tinfoilAppRoute, upstreamOrigin, sttOrigin: upstreamOrigin, hermesHome, hermesStatePath: kind === 'main' ? join(root, 'hermes-state.db') : '', agentArtifactDir: join(root, 'artifacts'), agentArtifactRoots: [agentHome], threadSeenStatePath: join(root, 'seen.json'), threadTitleStatePath: join(root, 'titles.json'), subjectsPath: join(root, 'subjects.json'), hermesKey: 'parity-main-secret', ownerProof: owner['X-Wizard-Owner-Proof'], requireAccess: false, wizardOsHome: osHome, settingsPath: join(osHome, 'settings.json'), agentBridge: followUpParity || supervisorParity, joinedDelegation: 'off', followThrough: false, requireJoinedDelegationCapability: false,
    runQueueStatePath: join(root, 'queue.sqlite3'), archivedSessionReader: () => [], pendingFirstSendReader: () => [], runQueuePollIntervalMs: 0, activeSessionReader: async () => [], dispatchHealthReader: () => true,
    providerSignInReady: async () => signin.ready,
    claudePoolCheck: () => signin.pool,
    mediaRoot: join(root, 'files'), mediaAgentRoot: '/fixture-owner-files', mediaIndexPath: join(root, 'media.json'), uploadStatePath: join(root, 'uploads.sqlite3'), uploadReserveBytes: 0,
    ...(followUpParity ? { mcpToken: mainMcpToken, schedulerStatePath: join(root, 'schedules.sqlite3'), schedulerEnabled: true, schedulerIntervalMs: 3_600_000 } : {}),
    agentRuntime: { place: async (agentId, payload) => { placed.push({ agentId, payload }); return { verified: true, path: `/opt/data/inbox/2026-10-22/${payload.filename}` } },
      // Large attachments (issue 464) arrive as a byte stream, not base64 JSON.
      placeStream: async (agentId, { filename, sha256, bytes, open }) => { const hash = createHash('sha256'); let size = 0; for await (const c of open()) { hash.update(c); size += c.length } placedStreams.push({ agentId, filename, sha256, bytes, size, digest: hash.digest('hex') }); return { verified: true, path: `/opt/data/inbox/2026-10-22/${sha256.slice(0, 16)}-large.bin` } } } }
  // A feature fixture may seed its own app/agent choices and state paths once,
  // after the common runtime exists but before the real Service starts.
  if (typeof serverOptions === 'function') serverOptions = serverOptions({ root, id, folder, osHome })
  let wizard, base
  const start = async () => {
    const priorScheduler = process.env.WIZARD_SCHEDULER
    if (followUpParity) process.env.WIZARD_SCHEDULER = '1'
    try { wizard = createWizardServer({ ...options, ...serverOptions, ...optionOverrides }); await wizard.agentSocketsReady; base = `http://127.0.0.1:${(await listen(wizard)).port}` }
    finally { if (priorScheduler === undefined) delete process.env.WIZARD_SCHEDULER; else process.env.WIZARD_SCHEDULER = priorScheduler }
  }
  await start()
  // Synchronous fixture snapshots can outlive a previous socket's keep-alive
  // deadline. A fresh connection avoids ECONNRESET unrelated to the contract.
  const request = (path, init = {}) => { syncMessages(); return fetch(`${base}/wizard/hermes${path}${path.includes('?') ? '&' : '?'}agent=${id}`, { ...init, headers: { ...owner, Connection: 'close', ...init.headers } }) }
  const closeServer = async s => { await new Promise(resolve => { s.closeAllConnections(); s.close(resolve) }); await s.drained }
  return { setMainProvider: (provider) => { mainProvider = provider }, setMainSessionsDown: down => { mainSessionsDown = down }, runtimePorts: { main: Number(new URL(upstreamOrigin).port), container: containerPort }, dropSearchIndex:()=>{ if(hasSearchIndex) searchStore.exec('DROP TABLE messages_fts_trigram'); hasSearchIndex=false }, kind, id, root, seen, sessions, runs, eventScript, placed, placedStreams, request, media, agentHome, stt, signin, origin: () => base, ownerHeaders: owner, get server() { return wizard },
    // The runtime's own gateway credential and transport, never owner proof: main and unrestricted agents over TCP,
    // a restricted agent only through its own per-agent socket.
    setSupervisorSeal: (privacy, shared) => {
      if (kind === 'main') throw Error('main privacy cannot be changed by this fixture')
      const path = join(folder, 'agent.json'), agent = JSON.parse(readFileSync(path, 'utf8'))
      agent.privacy = privacy; agent.permissions.shared_with_agents = shared
      writeFileSync(path, JSON.stringify(agent))
    },
    supervisor: async (action, args, extraHeaders = {}) => {
      const path = kind === 'main' ? `/wizard/internal/supervisor/${action}` : '/wizard/mcp'
      const token = kind === 'main' ? heavyToken : agentGatewayToken
      const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extraHeaders }
      const body = JSON.stringify(kind === 'main' ? args : {jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'supervisor_'+action,arguments:args}})
      const normalize = async response => {
        if (kind === 'main' || !response.ok) return response
        const reply = await response.json(), content = reply.result?.content || []
        const value = JSON.parse(content[0]?.text || '{}')
        return new Response(JSON.stringify(value), {status:value.status || 200})
      }
      if (kind !== 'restricted') return normalize(await fetch(`${base}${path}`, { method: 'POST', headers, body }))
      return normalize(await new Promise((resolve, reject) => {
        const req = httpRequest({ socketPath: join(folder, 'gateway', 'gateway.sock'), agent: false, path, method: 'POST', headers }, res => {
          let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk }); res.on('end', () => resolve(new Response(text, { status: res.statusCode, headers: res.headers })))
        })
        req.on('error', reject); req.end(body)
      }))
    },
    gatewayRpc: async (rpc) => {
      const token = kind === 'main' ? mainMcpToken : readFileSync(join(folder, 'gateway.key'), 'utf8')
      const headers = { Authorization: ['Bearer', token].join(' '), 'Content-Type': 'application/json', Accept: 'application/json' }
      if (kind !== 'restricted') return fetch(`${base}/wizard/mcp`, { method: 'POST', headers, body: JSON.stringify(rpc) })
      await wizard.agentSocketsReady
      const { request: unixRequest } = await import('node:http')
      return new Promise((resolve, reject) => {
        const req = unixRequest({ socketPath: agentSocketPath(join(osHome, 'agents'), id), path: '/wizard/mcp', method: 'POST', headers }, res => {
          let data = ''; res.on('data', c => { data += c }); res.on('end', () => resolve({ status: res.statusCode, json: async () => JSON.parse(data) }))
        })
        req.on('error', reject); req.end(JSON.stringify(rpc))
      })
    },
    agentMcp: async (method, params = {}, { sid = '' } = {}) => {
      syncMessages()
      const headers = { Authorization: `Bearer ${kind === 'main' ? (serverOptions.mcpToken ?? options.mcpToken) : agentGatewayToken}`, 'Content-Type': 'application/json', ...(sid ? { 'Mcp-Session-Id': sid } : {}) }
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
      if (kind !== 'restricted') return fetch(`${base}/wizard/mcp`, { method: 'POST', headers, body })
      return new Promise((resolve, reject) => {
        const req = httpRequest({ socketPath: join(folder, 'gateway', 'gateway.sock'), agent: false, path: '/wizard/mcp', method: 'POST', headers }, res => {
          let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk }); res.on('end', () => resolve(new Response(text, { status: res.statusCode, headers: res.headers })))
        })
        req.on('error', reject); req.end(body)
      })
    },
    // The MCP session's GET event stream on this kind's own gateway transport (restricted: Unix socket).
    // Returns { frames, close } where frames collects every chunk the gateway pushes.
    agentMcpStream: sid => new Promise((resolve, reject) => {
      const headers = { Authorization: `Bearer ${kind === 'main' ? (serverOptions.mcpToken ?? options.mcpToken) : agentGatewayToken}`, 'Mcp-Session-Id': sid, Accept: 'text/event-stream' }
      const target = kind === 'restricted' ? { socketPath: join(folder, 'gateway', 'gateway.sock') } : { host: new URL(base).hostname, port: new URL(base).port }
      const frames = []
      const req = httpRequest({ ...target, agent: false, path: '/wizard/mcp', method: 'GET', headers }, res => {
        res.setEncoding('utf8'); res.on('data', chunk => frames.push(chunk)); res.on('error', () => {})
        resolve({ status: res.statusCode, frames, close: () => { req.destroy(); res.destroy() } })
      })
      req.on('error', reject); req.end()
    }),
    // Hold Hermes' answer to POST /v1/runs for one thread until the returned release() is called.
    // Refuse every POST /v1/runs for one thread with `status` and Hermes' `{ error }` until the returned undo() is called.
    refuseAdmissions: (sessionId, status, error) => { const refusal = { status, error, hits: 0 }; refusedAdmissions.set(sessionId, refusal); return Object.assign(() => { refusedAdmissions.delete(sessionId) }, { refusal }) },
    holdAdmissions: sessionId => { let release; heldAdmissions.set(sessionId, new Promise(done => { release = done })); return () => { heldAdmissions.delete(sessionId); release() } },
    raw: (path, init = {}) => fetch(`${base}${path}`, { ...init, headers: { ...owner, Connection: 'close', ...init.headers } }),
    upload: (bytes, filename, mime) => fetch(`${base}/wizard/files/upload`, { method: 'POST', headers: { ...owner, 'Content-Type': 'application/octet-stream', 'X-Wizard-Mime': mime, 'X-Wizard-Filename': filename }, body: bytes }),
    restart: async () => { await closeServer(wizard); await start() },
    close: async () => { await closeServer(wizard); await closeServer(upstream); if (containerUpstream) await closeServer(containerUpstream); if (socket.listening) await closeServer(socket); searchDb?.close(); titleDb.close(); rmSync(root, { recursive: true, force: true }) } }
}
