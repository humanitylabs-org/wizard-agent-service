import { mkdtempSync, mkdirSync, readFileSync, readdirSync, existsSync, rmSync, statSync, symlinkSync, writeFileSync, chmodSync, utimesSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { bridgeApps, createAgentBridge, createGatewayGrants, renderKernel, KERNEL_LIMIT, pointerSkills, writePointerSkills, writeAppSkills, appsDelta, renderDelta, ThreadAppSnapshots } from '../server/agent-bridge.mjs'
import { createWizardServer, listen } from '../server/service.mjs'

const PLUGIN = resolve(__dirname, '../hermes-plugin/wizard-os')
const TOKEN = 'test-token-0123456789'

// A tiny stock-shaped app MCP server (like hello-wizard): JSON responses, session id on initialize.
function fakeApp(tools = [{ name: 'wizard_time', description: 'Current UTC time.', inputSchema: { type: 'object', properties: {} } }]) {
  const calls = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    const msg = JSON.parse(body || '{}')
    calls.push({ method: msg.method, session: req.headers['mcp-session-id'] || '', auth: req.headers.authorization || '', grant: req.headers['x-wizard-grant'] || '', agent: req.headers['x-wizard-agent'] || '', label: req.headers['x-wizard-agent-label'] || '', provider: req.headers['x-wizard-agent-provider'] || '' })
    const send = (result) => { res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'app-s1' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })) }
    if (msg.id === undefined) { res.writeHead(202); res.end(); return }
    if (msg.method === 'initialize') return send({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake' } })
    if (msg.method === 'tools/list') return send({ tools })
    if (msg.method === 'tools/call') return send({ content: [{ type: 'text', text: `ran ${msg.params.name} ${JSON.stringify(msg.params.arguments)}` }] })
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'nope' } }))
  })
  return { server, calls }
}

function box(apps) {
  const dir = mkdtempSync(join(tmpdir(), 'wab-'))
  mkdirSync(join(dir, 'skills', 'hello-wizard'), { recursive: true })
  writeFileSync(join(dir, 'skills', 'hello-wizard', 'SKILL.md'), '---\nname: hello-wizard\n---\n')
  writeFileSync(join(dir, 'apps.json'), JSON.stringify({ schema: 1, apps }))
  return dir
}

const app = (id, port, extra = {}) => ({
  id, name: id.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join(' '), status: 'running', summary: `${id} summary`,
  provides: ['diagnostics'], mcp: { url: `http://127.0.0.1:${port}/mcp`, internal: `http://${id}:8799/mcp`, transport: 'streamable-http' },
  skill: `skills/${id}/SKILL.md`, ...extra,
})

async function rpc(base, body, session = '', token = TOKEN) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
  if (token) headers.Authorization = `Bearer ${token}`
  if (session) headers['Mcp-Session-Id'] = session
  const r = await fetch(`${base}/wizard/mcp`, { method: 'POST', headers, body: JSON.stringify(body) })
  const text = await r.text()
  return { status: r.status, session: r.headers.get('mcp-session-id') || '', json: text ? JSON.parse(text) : null }
}

const servers = []
afterEach(async () => { for (const s of servers.splice(0)) await new Promise((r) => s.close(() => r(undefined))) })

async function start(dir, extra = {}) {
  const svc = createWizardServer({
    upstreamOrigin: 'http://127.0.0.1:9', requireAccess: false, appsJsonPath: join(dir, 'apps.json'),
    settingsPath: join(dir, 'settings.json'), mcpToken: TOKEN, bridgeWatchMs: 50, bridgeLog: (l) => extra.logs?.push(l), ...extra.options,
  })
  servers.push(svc)
  const addr = await listen(svc)
  return `http://127.0.0.1:${addr.port}`
}

describe('agent bridge: kernel', () => {
  it('skips the shell and the agent, keeps apps with MCP, sorts by id', () => {
    const apps = bridgeApps({ apps: [
      app('transcriber', 1, { provides: ['transcription', 'speech-to-text-engine'] }),
      { id: 'wizard-shell', provides: ['shell'], status: 'running' },
      app('hermes-agent', 2, { provides: ['agent'] }),
      { id: 'files', provides: ['files'], status: 'running', mcp: null },
      app('browser', 3, { provides: ['browser'] }),
    ] })
    expect(apps.map((a) => a.id)).toEqual(['browser', 'transcriber'])
  })

  it('the kernel is fixed, within KERNEL_LIMIT (1300) characters, and holds no app list', () => {
    const many = Array.from({ length: 20 }, (_, i) => app(`app-number-${String(i).padStart(2, '0')}`, 1000 + i, { provides: [`job-${i}`, 'short-form-video'] }))
    const none = renderKernel([])
    const full = renderKernel(bridgeApps({ apps: many }))
    expect(full).toBe(none)
    expect(full.length).toBeLessThanOrEqual(KERNEL_LIMIT)
    expect(full).toContain('`mcp__wizard__wizard_apps`')
    expect(full).toContain('wizard-job-<job>')
    expect(full).toContain('Never search the disk')
    expect(full).not.toContain('app-number')
    // Fallback / generic harness: a job -> app map, at most 12 lines.
    const map = renderKernel(bridgeApps({ apps: many }), { jobMap: true })
    expect(map.split('\n').filter((l) => l.startsWith('- ')).length).toBe(12)
    expect(renderKernel(bridgeApps({ apps: [app('hello-wizard', 1)] }), { harness: 'generic' })).toContain('- diagnostics -> Hello Wizard (`hello_wizard__*`)')
  })

  it('routes app development to the OS builder before ordinary job routing, including an empty box', () => {
    for (const apps of [[], bridgeApps({ apps: [app('hello-wizard', 1)] })]) {
      const text = renderKernel(apps)
      expect(text).toContain('To build, port, redesign or modify an app for WizardOS, first load `wizard-builder` with skill_view')
      expect(text.indexOf('wizard-builder')).toBeLessThan(text.indexOf('wizard-job-<job>'))
      expect(text).toContain('follow its coding and wam workflow')
      expect(text).toContain('For ordinary app use: Never search the disk')
      expect(text).toContain('Use the installed app for its job.')
      expect(text).not.toContain('An installed app beats')
    }
    // Non-Hermes harnesses retain their own discovery path, not a nonexistent skill_view tool.
    expect(renderKernel([], { harness: 'generic' })).not.toContain('skill_view')
  })

  it('tells every harness to ask the apps, not the owner or old chats, and to answer from the source of truth', () => {
    for (const opts of [{}, { harness: 'generic' }, { skillsIndex: false }, { jobMap: true }]) {
      const text = renderKernel(bridgeApps({ apps: [app('hello-wizard', 1)] }), opts)
      const lines = text.split('\n')
      expect(lines).toContain('Never ask the owner what an installed app can answer: call its tools first; if missing, list apps, retry once, never blame access. Never guess from old chats or call app URLs.')
      expect(lines).toContain('Answer from the source of truth: owning app for data, live checks for box state, release records for what shipped. Say none found only after checking. Report tool errors.')
      expect(text).toContain('Use registered exact names only.')
      // The rules follow the routing steps and precede any job map.
      expect(text.indexOf('Never ask the owner')).toBeGreaterThan(text.indexOf('Use the installed app for its job.'))
      if (text.includes('Jobs on this box:')) expect(text.indexOf('Answer from the source of truth')).toBeLessThan(text.indexOf('Jobs on this box:'))
      // Harness-neutral wording: no Hermes-only tool names in the two rules.
      for (const l of lines.filter((l) => l.startsWith('Never ask the owner') || l.startsWith('Answer from the source'))) {
        expect(l).not.toMatch(/skill_view|tool_call|mcp__/u)
      }
    }
    expect(renderKernel([]).length).toBeLessThanOrEqual(KERNEL_LIMIT)
    expect(renderKernel([], { harness: 'generic' }).length).toBeLessThanOrEqual(KERNEL_LIMIT)
  })

  it('a bug report or feature request reaches the Feedback app: owner words, file-it rule, send tool first (Miguel, 16 Dec 2026)', () => {
    const feedback = app('feedback', 8, { provides: ['feedback'] })
    const tools = { feedback: ['feedback_list', 'feedback_get', 'feedback_send'] }
    const skill = pointerSkills(bridgeApps({ apps: [feedback] }), { tools })['wizard-job-feedback']
    const meta = parseYaml(skill.split('---\n')[1])
    expect(meta.name).toBe('wizard-job-feedback')
    expect(meta.description).toMatch(/^Use when the owner asks to report a bug or something broken in Wizard, or asks for a feature, an idea or how his feedback is doing; file it with the Feedback app, never only in chat\./u)
    expect(skill).toContain('then tell the owner he can check its status in Feedback any time.')
    const listed = skill.split('\n').filter((l) => l.startsWith('  - `')).map((l) => l.match(/feedback__(\w+)`/u)[1])
    expect(listed).toEqual(['feedback_send', 'feedback_list', 'feedback_get'])
    const rows = renderKernel(bridgeApps({ apps: [feedback] }), { jobMap: true }).split('\n').filter((l) => l.startsWith('- '))
    expect(rows[0]).toMatch(/^- feedback, reporting a bug or asking for a feature \(file it there, never only in chat\) -> Feedback \(`/u)
    // JOB_ASKS order, not name order: messaging still leads (wizard-os issue 800), Feedback follows; both twins agree.
    const both = { apps: [feedback, app('messenger', 9, { provides: ['messaging'] }), app('aaa-tools', 7, { provides: ['a-job'] })] }
    const lead = renderKernel(bridgeApps(both), { jobMap: true }).split('\n').filter((l) => l.startsWith('- ')).map((l) => l.split(',')[0])
    expect(lead).toEqual(['- messaging', '- feedback', '- a job -> Aaa Tools (`mcp__wizard__aaa_tools__*`)'])
  })

  it('a draft request reaches the messaging app: owner words, draft rule, draft tools first, never cut from the job map (wizard-os issue 800)', () => {
    const messenger = app('messenger', 9, { provides: ['messaging'] })
    const tools = { messenger: ['messenger_status', 'messenger_public_identity', 'messenger_get_attachment', 'messenger_agent_chat_inbox', 'messenger_agent_chat_ack', 'messenger_agent_chat_post', 'messenger_draft_feedback', 'messenger_read_thread', 'messenger_list_chats', 'messenger_start_draft', 'messenger_create_draft'] }
    const skill = pointerSkills(bridgeApps({ apps: [messenger] }), { tools })['wizard-job-messaging']
    const description = skill.split('\n').find((l) => l.startsWith('description: '))
    expect(description).toMatch(/^description: Use when the owner asks to draft, write, reply to or message anyone \(WhatsApp, LINE, Telegram, Instagram, Slack, Signal\); save it as a draft in the app, never only in chat\./u)
    // The front matter is valid YAML (a ': ' inside the plain scalar would make Hermes skip the skill).
    const meta = parseYaml(skill.split('---\n')[1])
    expect(meta.name).toBe('wizard-job-messaging')
    expect(meta.description).toBe(description.slice('description: '.length))
    expect(skill).toContain('Text in chat is not a draft.')
    const listed = skill.split('\n').filter((l) => l.startsWith('  - `')).map((l) => l.match(/messenger__(\w+)`/u)[1])
    expect(listed.slice(0, 4)).toEqual(['messenger_create_draft', 'messenger_start_draft', 'messenger_list_chats', 'messenger_read_thread'])
    expect(listed).toHaveLength(8)
    // Other jobs keep their plain wording and tool order.
    expect(pointerSkills(bridgeApps({ apps: [app('hello-wizard', 1)] }))['wizard-job-diagnostics']).toContain('description: Use when the owner asks for diagnostics. ')
    // 20 apps sort before messaging: the job map's 12-line cap no longer cuts it off.
    const many = Array.from({ length: 20 }, (_, i) => app(`app-number-${String(i).padStart(2, '0')}`, 1000 + i, { provides: [`a-job-${i}`] }))
    for (const opts of [{ jobMap: true }, { skillsIndex: false }, { harness: 'generic' }]) {
      const rows = renderKernel(bridgeApps({ apps: [...many, messenger] }), opts).split('\n').filter((l) => l.startsWith('- '))
      expect(rows).toHaveLength(12)
      expect(rows[0]).toMatch(/^- messaging, drafting a message \(save it as a draft there, never only in chat\) -> Messenger \(`/u)
    }
  })

  it('writes one pointer skill per job, names real tools, and removes stale ones', () => {
    const dir = box([])
    const apps = bridgeApps({ apps: [app('hello-wizard', 1), app('transcriber', 2, { provides: ['transcription'], skill: '' })] })
    mkdirSync(join(dir, 'skills', '_jobs', 'old'), { recursive: true })
    mkdirSync(join(dir, 'skills', 'wizard-job-gone'), { recursive: true })
    const tools = { 'hello-wizard': [{ name: 'wizard_time', description: 'Current UTC time on the Wizard. Second sentence.' }, 'wizard_echo'] }
    expect(writePointerSkills(dir, apps, { tools })).toEqual(['wizard-job-diagnostics', 'wizard-job-transcription'])
    const diag = readFileSync(join(dir, 'skills', 'wizard-job-diagnostics', 'SKILL.md'), 'utf8')
    expect(diag).toContain('name: wizard-job-diagnostics')
    expect(diag).toContain('description: Use when the owner asks for diagnostics.')
    expect(diag).toContain("- Hello Wizard: load its skill `hello-wizard` with skill_view first (it holds the app's workflow and model rules), then call the tool whose purpose matches the request.\n  - `mcp__wizard__hello_wizard__wizard_time`: Current UTC time on the Wizard\n  - `mcp__wizard__hello_wizard__wizard_echo`\n  Its address (for files it serves): http://127.0.0.1:1\n")
    expect(diag).not.toContain('come first')
    expect(readFileSync(join(dir, 'skills', 'wizard-job-transcription', 'SKILL.md'), 'utf8')).toContain('- Transcriber: pick the tool whose purpose matches the request and call it.\n  - `mcp__wizard__transcriber__*`')
    expect(existsSync(join(dir, 'skills', '_jobs'))).toBe(false)
    expect(existsSync(join(dir, 'skills', 'wizard-job-gone'))).toBe(false)
    expect(existsSync(join(dir, 'skills', 'hello-wizard', 'SKILL.md'))).toBe(true) // app skills untouched
  })

  it('acceptance: three apps (two share a job, one has none), removal and idempotent re-runs', () => {
    const dir = box([])
    const video = app('defleur-video', 3, { name: 'DeFleur Video', provides: ['short-form-video', 'video-editing'] })
    const clipper = app('clipper', 4, { provides: ['short-form-video'], skill: '' })
    const notes = app('notes', 5, { provides: [] })
    const listing = () => readdirSync(join(dir, 'skills')).filter((n) => n.startsWith('wizard-job-')).sort()
    const read = (name) => readFileSync(join(dir, 'skills', name, 'SKILL.md'), 'utf8')
    const write = (apps) => { writeFileSync(join(dir, 'apps.json'), JSON.stringify({ schema: 1, apps })); return writePointerSkills(dir, bridgeApps({ apps })) }

    // Install all three: one pointer per job; the shared job names both apps; the app with no job gets none.
    expect(write([video, clipper, notes])).toEqual(['wizard-job-short-form-video', 'wizard-job-video-editing'])
    expect(listing()).toEqual(['wizard-job-short-form-video', 'wizard-job-video-editing'])
    expect(read('wizard-job-short-form-video')).toBe([
      '---',
      'name: wizard-job-short-form-video',
      'description: Use when the owner asks for short-form video. The installed Clipper or DeFleur Video app does it; call its tools, never search files.',
      '---',
      '',
      '# short-form video',
      '',
      '- Clipper: pick the tool whose purpose matches the request and call it.',
      '  - `mcp__wizard__clipper__*`',
      '  Its address (for files it serves): http://127.0.0.1:4',
      "- DeFleur Video: load its skill `defleur-video` with skill_view first (it holds the app's workflow and model rules), then call the tool whose purpose matches the request.",
      '  - `mcp__wizard__defleur_video__*`',
      '  Its address (for files it serves): http://127.0.0.1:3',
      '',
      'Tools are on the `wizard` MCP server. If one is not in your tool list, run it with tool_call and that exact name. Paths are relative to the owner\'s Files root.',
      '',
      'Written by WizardOS from apps.json and rebuilt when apps change. Do not edit.',
      '',
    ].join('\n'))
    expect(read('wizard-job-video-editing')).toContain('The installed DeFleur Video app does it')
    expect(read('wizard-job-video-editing')).not.toContain('Clipper')
    for (const name of listing()) expect(read(name)).not.toMatch(/notes/iu)

    // Re-running on the same apps.json changes nothing on disk (same bytes, same mtimes).
    const stat = (name) => statSync(join(dir, 'skills', name, 'SKILL.md')).mtimeMs
    const before = Object.fromEntries(listing().map((n) => [n, [read(n), stat(n)]]))
    const later = new Date(Date.now() + 5000)
    for (const name of listing()) utimesSync(join(dir, 'skills', name, 'SKILL.md'), later, later)
    const pinned = Object.fromEntries(listing().map((n) => [n, stat(n)]))
    expect(write([video, clipper, notes])).toEqual(Object.keys(before))
    expect(write([video, clipper, notes])).toEqual(Object.keys(before))
    for (const name of listing()) { expect(read(name)).toBe(before[name][0]); expect(stat(name)).toBe(pinned[name]) }

    // Uninstall Clipper: the shared pointer now names only DeFleur Video.
    write([video, notes])
    expect(listing()).toEqual(['wizard-job-short-form-video', 'wizard-job-video-editing'])
    expect(read('wizard-job-short-form-video')).not.toContain('Clipper')
    expect(read('wizard-job-short-form-video')).toContain('The installed DeFleur Video app does it')

    // Uninstall DeFleur Video: both of its pointers disappear; app skills (not ours) stay.
    expect(write([notes])).toEqual([])
    expect(listing()).toEqual([])
    expect(existsSync(join(dir, 'skills', 'hello-wizard', 'SKILL.md'))).toBe(true)

    // The Hermes plugin does the same removal when it is the writer (service down).
    write([video, clipper, notes])
    writeFileSync(join(dir, 'apps.json'), JSON.stringify({ schema: 1, apps: [clipper] }))
    const future = new Date(Date.now() + 10000)
    utimesSync(join(dir, 'apps.json'), future, future)
    const py = (code) => execFileSync('python3', ['-c', `import sys; sys.path.insert(0, ${JSON.stringify(PLUGIN)}); import kernel; from pathlib import Path; ${code}`, dir]).toString().trim()
    expect(py('print(kernel.refresh_pointer_skills(Path(sys.argv[1])))')).toBe("['wizard-job-short-form-video']")
    expect(listing()).toEqual(['wizard-job-short-form-video'])
    expect(read('wizard-job-short-form-video')).toBe(pointerSkills(bridgeApps({ apps: [clipper] }))['wizard-job-short-form-video'])
    // and is a no-op once its stamp is newer than apps.json
    const past = new Date(Date.now() - 10000)
    utimesSync(join(dir, 'apps.json'), past, past)
    expect(py('print(kernel.refresh_pointer_skills(Path(sys.argv[1])))')).toBe('None')
  })

  it('the Python plugin renders the same bytes as the service', () => {
    const fixtures = [
      [app('hello-wizard', 1), app('transcriber', 2, { provides: ['transcription', 'speech-to-text-engine'], status: 'stopped' })],
      Array.from({ length: 20 }, (_, i) => app(`app-number-${String(i).padStart(2, '0')}`, 1000 + i, { provides: [`job-${i}`] })),
      [...Array.from({ length: 14 }, (_, i) => app(`app-number-${String(i).padStart(2, '0')}`, 1000 + i, { provides: [`job-${i}`] })), app('messenger', 9, { provides: ['messaging'] })],
      [],
    ]
    const py = (code, reg) => execFileSync('python3', ['-c', `import sys,json; sys.path.insert(0, ${JSON.stringify(PLUGIN)}); import kernel; apps = kernel.bridge_apps(json.load(sys.stdin)); ${code}`], { input: JSON.stringify(reg) }).toString()
    for (const apps of fixtures) {
      const reg = { apps }
      const standalone = py("print(kernel.render_kernel(apps), end='')", reg)
      expect(standalone).toBe(renderKernel(bridgeApps(reg)))
      expect(standalone).toContain('Use registered exact names only.')
      expect(standalone).toContain('Report tool errors.')
      expect(py("print(kernel.render_kernel(apps, job_map=True), end='')", reg)).toBe(renderKernel(bridgeApps(reg), { jobMap: true }))
      expect(py("print(kernel.render_kernel(apps, 'generic'), end='')", reg)).toBe(renderKernel(bridgeApps(reg), { harness: 'generic' }))
      // An agent without the main skills index (any non-main agent): no pointer wording, its own jobs inline.
      const noIndex = renderKernel(bridgeApps(reg), { skillsIndex: false })
      expect(py("print(kernel.render_kernel(apps, skills_index=False), end='')", reg)).toBe(noIndex)
      expect(noIndex).not.toContain('wizard-job-<job>')
      expect(noIndex).toContain('Jobs on this box:')
      expect(JSON.parse(py('print(json.dumps(kernel.pointer_skills(apps)))', reg))).toEqual(pointerSkills(bridgeApps(reg)))
      const tools = Object.fromEntries(bridgeApps(reg).map((a) => [a.id, [{ name: 'run', description: 'Does it. Then more! And more.' }, { name: 'x', description: 'A'.repeat(140) }, 'bare', { name: `${a.prefix}_create_draft`, description: 'Saves a draft.' }, 'list_chats']]))
      expect(JSON.parse(py(`print(json.dumps(kernel.pointer_skills(apps, tools=${JSON.stringify(JSON.stringify(tools))} and json.loads(${JSON.stringify(JSON.stringify(tools))}))))`, reg))).toEqual(pointerSkills(bridgeApps(reg), { tools }))
    }
  })

  it('the plugin writes the pointers itself when the service has not', () => {
    const dir = box([app('hello-wizard', 1), app('transcriber', 2, { provides: ['transcription'] })])
    const out = execFileSync('python3', ['-c', `import sys; sys.path.insert(0, ${JSON.stringify(PLUGIN)}); import kernel; from pathlib import Path; print(kernel.refresh_pointer_skills(Path(sys.argv[1])))`, dir]).toString().trim()
    expect(out).toBe("['wizard-job-diagnostics', 'wizard-job-transcription']")
    expect(existsSync(join(dir, 'skills', 'wizard-job-transcription', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(dir, 'skills', '.wizard-jobs'))).toBe(true)
  })

  it('per-run delta is one line per new app, pointing at its wizard-job skill', () => {
    const before = { 'hello-wizard': 'running' }
    const apps = bridgeApps({ apps: [app('hello-wizard', 1), app('transcriber', 2, { provides: ['transcription'] })] })
    expect(appsDelta(apps, before).map((a) => a.id)).toEqual(['transcriber'])
    expect(renderDelta(appsDelta(apps, before))).toBe('WizardOS, new app: Transcriber for transcription; load `wizard-job-transcription`.')
    expect(renderDelta([])).toBe('')
    const snaps = new ThreadAppSnapshots('')
    expect(snaps.take('s1', before)).toEqual(before)
    expect(snaps.take('s1', { other: 'running' })).toEqual(before)
  })
})

describe('agent bridge: app skills for a containerised agent', () => {
  // The service's own skills folder (mounted into the agent) is not the App Manager's (read-only beside apps.json).
  const registry = (apps, skills = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'wab-reg-'))
    for (const [id, text] of Object.entries(skills)) { mkdirSync(join(dir, 'skills', id), { recursive: true }); writeFileSync(join(dir, 'skills', id, 'SKILL.md'), text) }
    writeFileSync(join(dir, 'apps.json'), JSON.stringify({ schema: 1, apps }))
    return dir
  }
  const shell = { id: 'wizard-ux', name: 'Wizard Shell', status: 'running', provides: ['shell'], mcp: null, skill: 'skills/wizard-ux/SKILL.md' }
  const secret = app('money', 7, { privacy: 'private' })
  const texts = { 'wizard-ux': '---\nname: wizard-interface\n---\nmanual', 'hello-wizard': '---\nname: hello-wizard\n---\nhello', money: '---\nname: money\n---\n' }
  const listing = (state) => readdirSync(join(state, 'skills')).filter((n) => !n.startsWith('.')).sort()

  it('copies every app skill the pointers name, skill-only apps included, and leaves private ones out unless allowed', () => {
    const reg = registry([app('hello-wizard', 9), shell, secret], texts)
    const state = mkdtempSync(join(tmpdir(), 'wab-state-'))
    expect(writeAppSkills(state, reg, JSON.parse(readFileSync(join(reg, 'apps.json'), 'utf8')).apps, { allowed: new Set(['hello-wizard']) })).toEqual(['hello-wizard', 'wizard-ux'])
    expect(readFileSync(join(state, 'skills', 'wizard-ux', 'SKILL.md'), 'utf8')).toBe(texts['wizard-ux'])
    expect(existsSync(join(state, 'skills', 'money'))).toBe(false)
    // every app (no per-agent list): the private one too
    expect(writeAppSkills(state, reg, [app('hello-wizard', 9), shell, secret])).toEqual(['hello-wizard', 'money', 'wizard-ux'])
  })

  it('removes the skills it wrote for apps that are gone, never a folder it did not write, and skips a shared folder', () => {
    const reg = registry([app('hello-wizard', 9), shell], texts)
    const state = mkdtempSync(join(tmpdir(), 'wab-state-'))
    mkdirSync(join(state, 'skills', 'wizard-job-diagnostics'), { recursive: true })
    mkdirSync(join(state, 'skills', 'owner-notes'), { recursive: true })
    writeAppSkills(state, reg, [app('hello-wizard', 9), shell])
    expect(listing(state)).toEqual(['hello-wizard', 'owner-notes', 'wizard-job-diagnostics', 'wizard-ux'])
    expect(writeAppSkills(state, reg, [shell])).toEqual(['wizard-ux'])
    expect(listing(state)).toEqual(['owner-notes', 'wizard-job-diagnostics', 'wizard-ux'])
    // a folder an owner made under an app's id is not overwritten
    mkdirSync(join(state, 'skills', 'hello-wizard'), { recursive: true }); writeFileSync(join(state, 'skills', 'hello-wizard', 'SKILL.md'), 'mine')
    expect(writeAppSkills(state, reg, [app('hello-wizard', 9), shell])).toEqual(['wizard-ux'])
    expect(readFileSync(join(state, 'skills', 'hello-wizard', 'SKILL.md'), 'utf8')).toBe('mine')
    // the App Manager's own folder (service on the host, WIZARD_OS_HOME = its home): nothing to copy
    expect(writeAppSkills(reg, reg, [app('hello-wizard', 9), shell])).toBe(null)
    // a path out of the registry is refused
    expect(writeAppSkills(state, reg, [{ ...shell, id: 'escape', skill: '../outside/SKILL.md' }])).toEqual([])
  })

  it('the bridge copies them on start and after apps.json changes, beside its pointer skills', () => {
    const reg = registry([app('hello-wizard', 9), shell], texts)
    const state = mkdtempSync(join(tmpdir(), 'wab-state-'))
    const bridge = createAgentBridge({ appsJsonPath: join(reg, 'apps.json'), osHome: state, watchIntervalMs: 0 })
    expect(listing(state)).toEqual(['hello-wizard', 'wizard-job-diagnostics', 'wizard-ux'])
    writeFileSync(join(reg, 'apps.json'), JSON.stringify({ schema: 1, apps: [shell] }))
    bridge.appsChanged()
    expect(listing(state)).toEqual(['wizard-ux'])
  })

  it('keeps an earlier copy while the App Manager has not written the skill yet, and reports it as pending', () => {
    const reg = registry([app('hello-wizard', 9), shell], texts)
    const state = mkdtempSync(join(tmpdir(), 'wab-state-'))
    expect(writeAppSkills(state, reg, [app('hello-wizard', 9), shell])).toEqual(['hello-wizard', 'wizard-ux'])
    rmSync(join(reg, 'skills', 'hello-wizard'), { recursive: true, force: true })
    const pending = new Set()
    expect(writeAppSkills(state, reg, [app('hello-wizard', 9), shell], { pending })).toEqual(['hello-wizard', 'wizard-ux'])
    expect([...pending]).toEqual(['hello-wizard'])
    expect(readdirSync(join(state, 'skills')).filter((n) => n.endsWith('.tmp'))).toEqual([]) // stamp written atomically
    expect(readFileSync(join(state, 'skills', 'hello-wizard', 'SKILL.md'), 'utf8')).toBe(texts['hello-wizard'])
    // once the app is gone from apps.json, its copy goes too
    expect(writeAppSkills(state, reg, [shell])).toEqual(['wizard-ux'])
    expect(listing(state)).toEqual(['wizard-ux'])
  })

  it('the bridge copies a skill that lands after apps.json named it', async () => {
    const reg = registry([app('hello-wizard', 9), shell], { 'wizard-ux': texts['wizard-ux'] })
    const state = mkdtempSync(join(tmpdir(), 'wab-state-'))
    const bridge = createAgentBridge({ appsJsonPath: join(reg, 'apps.json'), osHome: state, watchIntervalMs: 0, skillRetryMs: 20 })
    try {
      expect(existsSync(join(state, 'skills', 'hello-wizard'))).toBe(false)
      mkdirSync(join(reg, 'skills', 'hello-wizard'), { recursive: true })
      writeFileSync(join(reg, 'skills', 'hello-wizard', 'SKILL.md'), texts['hello-wizard'])
      for (let i = 0; i < 100 && !existsSync(join(state, 'skills', 'hello-wizard', 'SKILL.md')); i += 1) await new Promise((r) => setTimeout(r, 20))
      expect(readFileSync(join(state, 'skills', 'hello-wizard', 'SKILL.md'), 'utf8')).toBe(texts['hello-wizard'])
    } finally { bridge.close() }
  })

  it('an app skill behind a switch (the shell manual, wizard-ux issue 1437) is copied only while it is on and removed when it goes off', () => {
    const reg = registry([app('hello-wizard', 9), shell], texts)
    const state = mkdtempSync(join(tmpdir(), 'wab-state-'))
    let on = false
    const bridge = createAgentBridge({ appsJsonPath: join(reg, 'apps.json'), osHome: state, watchIntervalMs: 0, appSkillOn: (id: string) => (id === 'wizard-ux' ? on : true) })
    try {
      // off: exactly the skills the agent had without the manual
      expect(listing(state)).toEqual(['hello-wizard', 'wizard-job-diagnostics'])
      on = true; bridge.skillsChanged()
      expect(listing(state)).toEqual(['hello-wizard', 'wizard-job-diagnostics', 'wizard-ux'])
      expect(readFileSync(join(state, 'skills', 'wizard-ux', 'SKILL.md'), 'utf8')).toBe(texts['wizard-ux'])
      // an apps.json rewrite while on keeps it
      writeFileSync(join(reg, 'apps.json'), JSON.stringify({ schema: 1, apps: [app('hello-wizard', 9), shell], v: 2 }))
      bridge.appsChanged()
      expect(listing(state)).toContain('wizard-ux')
      on = false; bridge.skillsChanged()
      expect(listing(state)).toEqual(['hello-wizard', 'wizard-job-diagnostics'])
      // a gate that throws counts as off
      const other = mkdtempSync(join(tmpdir(), 'wab-state-'))
      const b2 = createAgentBridge({ appsJsonPath: join(reg, 'apps.json'), osHome: other, watchIntervalMs: 0, appSkillOn: (id: string) => { if (id === 'wizard-ux') throw new Error('x'); return true } })
      expect(listing(other)).toEqual(['hello-wizard', 'wizard-job-diagnostics'])
      b2.close()
    } finally { bridge.close() }
  })
})

describe('agent bridge: MCP gateway', () => {
  it('needs the token and refuses proxied (off-box) requests', async () => {
    const dir = box([])
    const base = await start(dir)
    expect((await rpc(base, { jsonrpc: '2.0', id: 1, method: 'ping' }, '', '')).status).toBe(401)
    expect((await rpc(base, { jsonrpc: '2.0', id: 1, method: 'ping' }, '', 'wrong')).status).toBe(401)
    const r = await fetch(`${base}/wizard/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'X-Forwarded-For': '100.64.0.1', 'Content-Type': 'application/json' }, body: '{}' })
    expect(r.status).toBe(403)
  })

  it('proxies app tools as <app>__<tool> with an [App · jobs] prefix, adds wizard_apps, logs without arguments', async () => {
    const a = fakeApp([{ name: 'wizard_time', description: 'Current UTC time.', inputSchema: { type: 'object', properties: {} } }, { name: 'wizard_echo', description: 'Echo.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }])
    servers.push(a.server)
    const port = (await listen(a.server)).port
    const dir = box([app('hello-wizard', port), { id: 'wizard-shell', provides: ['shell'], status: 'running' }])
    const logs = []
    const base = await start(dir, { logs })
    const init = await rpc(base, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't' } } })
    expect(init.status).toBe(200)
    expect(init.json.result.capabilities.tools.listChanged).toBe(true)
    expect(init.json.result.instructions).toContain('wizard-job-<job>')
    const list = await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, init.session)
    const names = list.json.result.tools.map((t) => t.name)
    expect(names.filter(name => !name.startsWith('spaces_'))).toEqual(['wizard_apps', 'wizard_catch_up', 'wizard_devices', 'wizard_time_zone', 'wizard_transcribe', 'wizard_capabilities', 'wizard_agents__list', 'wizard_agents__memory_read', 'wizard_agents__skills_list', 'wizard_agents__skill_read', 'wizard_agents__notes_list', 'wizard_agents__notes_read', 'hello_wizard__wizard_time', 'hello_wizard__wizard_echo'])
    expect(names).toContain('spaces_list')
    expect(list.json.result.ttlMs).toBe(24 * 60 * 60 * 1000)
    expect(list.json.result.cacheScope).toBe('private')
    expect(list.json.result.tools.find(t => t.name === 'hello_wizard__wizard_time').description).toBe('[Hello Wizard · diagnostics] Current UTC time.')
    const call = await rpc(base, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'hello_wizard__wizard_echo', arguments: { text: 'secret-arg' } } }, init.session)
    expect(call.json.result.content[0].text).toBe('ran wizard_echo {"text":"secret-arg"}')
    const meta = await rpc(base, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'wizard_apps', arguments: {} } }, init.session)
    expect(meta.json.result.content[0].text).toContain('Hello Wizard (hello-wizard), running: diagnostics.')
    const callLogs = logs.filter((l) => l.includes('"event":"call"')).map((l) => JSON.parse(l))
    expect(callLogs[0]).toMatchObject({ app: 'hello-wizard', tool: 'wizard_echo', ok: true })
    expect(typeof callLogs[0].ms).toBe('number')
    expect(logs.join('\n')).not.toContain('secret-arg')
  })

  it('names the calling agent\'s AI provider with the grant key only (wizard-messenger issue 895)', async () => {
    const keyed = fakeApp(); const plain = fakeApp()
    servers.push(keyed.server, plain.server)
    const dir = box([app('messenger', (await listen(keyed.server)).port), app('hello-wizard', (await listen(plain.server)).port)])
    mkdirSync(join(dir, 'grants'))
    writeFileSync(join(dir, 'grants', 'agent-service.json'), JSON.stringify({ outgoing: { messenger: 'b2'.repeat(32) } }), { mode: 0o600 })
    let provider = 'claude'
    const base = await start(dir, { options: { bridgeProviderOf: async (id) => (id === 'hermes' ? provider : '') } })
    const init = await rpc(base, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'messenger__wizard_time', arguments: {} } }, init.session)
    await rpc(base, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'hello_wizard__wizard_time', arguments: {} } }, init.session)
    expect(keyed.calls.find((c) => c.method === 'tools/call').provider).toBe('claude')
    expect(plain.calls.every((c) => c.provider === '')).toBe(true) // no grant key: no agent headers at all
    provider = 'Not a slug!'
    await rpc(base, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'messenger__wizard_time', arguments: {} } }, init.session)
    expect(keyed.calls.filter((c) => c.method === 'tools/call').at(-1).provider).toBe('') // unreadable: nothing, never a guess
  })

  it('reads the main agent\'s provider from Hermes and names it as its connection (claude, chatgpt)', async () => {
    const keyed = fakeApp()
    let asks = 0
    const hermes = createServer((req, res) => {
      if (req.url === '/api/model/options') asks++
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(req.url === '/api/model/options' ? { provider: 'openai-codex' } : {}))
    })
    servers.push(keyed.server, hermes)
    const dir = box([app('messenger', (await listen(keyed.server)).port)])
    mkdirSync(join(dir, 'grants'))
    writeFileSync(join(dir, 'grants', 'agent-service.json'), JSON.stringify({ outgoing: { messenger: 'c3'.repeat(32) } }), { mode: 0o600 })
    const base = await start(dir, { options: { upstreamOrigin: `http://127.0.0.1:${(await listen(hermes)).port}` } })
    const init = await rpc(base, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'messenger__wizard_time', arguments: {} } }, init.session)
    await rpc(base, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'messenger__wizard_time', arguments: {} } }, init.session)
    expect(keyed.calls.filter((c) => c.method === 'tools/call').map((c) => c.provider)).toEqual(['chatgpt', 'chatgpt'])
    expect(asks).toBe(1) // kept a minute
  })

  it('sends the gateway grant key from grants/agent-service.json and names the calling agent only to that app', async () => {
    const keyed = fakeApp(); const plain = fakeApp(); const bad = fakeApp()
    servers.push(keyed.server, plain.server, bad.server)
    const dir = box([app('messenger', (await listen(keyed.server)).port), app('hello-wizard', (await listen(plain.server)).port), app('odd-app', (await listen(bad.server)).port)])
    mkdirSync(join(dir, 'grants'))
    const KEY = 'a1'.repeat(32) // what the App Manager mints: 32 random bytes, hex
    const file = join(dir, 'grants', 'agent-service.json')
    writeFileSync(file, JSON.stringify({ outgoing: { messenger: KEY, 'odd-app': 'short' } }), { mode: 0o600 }) // malformed keys are never sent
    const base = await start(dir)
    const init = await rpc(base, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'messenger__wizard_time', arguments: {} } }, init.session)
    await rpc(base, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'hello_wizard__wizard_time', arguments: {} } }, init.session)
    await rpc(base, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'odd_app__wizard_time', arguments: {} } }, init.session)
    expect(keyed.calls.length).toBeGreaterThan(0)
    expect(keyed.calls.every((c) => c.grant === KEY && c.auth === '')).toBe(true) // Authorization is left alone
    const call = keyed.calls.find((c) => c.method === 'tools/call')
    expect(call.agent).toBe('hermes')
    expect(decodeURIComponent(call.label).length).toBeGreaterThan(0)
    expect(keyed.calls.filter((c) => c.method === 'tools/list').every((c) => c.agent === 'hermes')).toBe(true) // wizard-os issue 2076
    for (const other of [plain, bad]) {
      expect(other.calls.length).toBeGreaterThan(0)
      expect(other.calls.every((c) => c.grant === '' && c.auth === '' && c.agent === '' && c.label === '')).toBe(true)
    }
    // A revoke (the App Manager drops the key) applies to the next call, without a restart.
    writeFileSync(file, JSON.stringify({ outgoing: {} }), { mode: 0o600 })
    const t = new Date(Date.now() + 5000); utimesSync(file, t, t)
    const before = keyed.calls.length
    await rpc(base, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'messenger__wizard_time', arguments: {} } }, init.session)
    expect(keyed.calls.slice(before).every((c) => c.grant === '' && c.agent === '')).toBe(true)
  })

  it('reads no grant keys from a symlinked, oversized or malformed gateway grants file, and never from the old app-mcp-keys files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wz-grants-'))
    mkdirSync(join(dir, 'grants'))
    const KEY = 'b2'.repeat(32)
    const real = join(dir, 'elsewhere.json')
    writeFileSync(real, JSON.stringify({ outgoing: { messenger: KEY } }), { mode: 0o600 })
    symlinkSync(real, join(dir, 'grants', 'agent-service.json'))
    expect(createGatewayGrants({ osHome: dir }).key('messenger')).toBe('')
    rmSync(join(dir, 'grants', 'agent-service.json'))
    writeFileSync(join(dir, 'grants', 'agent-service.json'), '{not json')
    expect(createGatewayGrants({ osHome: dir }).key('messenger')).toBe('')
    writeFileSync(join(dir, 'grants', 'agent-service.json'), JSON.stringify({ outgoing: { messenger: KEY }, pad: 'x'.repeat(70 * 1024) }))
    expect(createGatewayGrants({ osHome: dir }).key('messenger')).toBe('')
    mkdirSync(join(dir, 'app-mcp-keys'))
    writeFileSync(join(dir, 'app-mcp-keys', 'messenger'), KEY + '\n', { mode: 0o600 })
    rmSync(join(dir, 'grants', 'agent-service.json'))
    expect(createGatewayGrants({ osHome: dir }).key('messenger')).toBe('')
    // An in-place rewrite of the same size within one mtime tick (a rotation) is still seen: no utime here.
    const f = join(dir, 'grants', 'agent-service.json')
    writeFileSync(f, JSON.stringify({ outgoing: { messenger: KEY } }), { mode: 0o600 })
    const fresh = createGatewayGrants({ osHome: dir })
    expect(fresh.key('messenger')).toBe(KEY)
    writeFileSync(f, JSON.stringify({ outgoing: { messenger: 'c3'.repeat(32) } }))
    expect(fresh.key('messenger')).toBe('c3'.repeat(32))
    rmSync(f)
    execFileSync('mkfifo', [f]) // a FIFO never blocks the gateway
    expect(createGatewayGrants({ osHome: dir }).key('messenger')).toBe('')
    rmSync(f)
    // A file others may read or write holds no key (the spec says 0600).
    writeFileSync(f, JSON.stringify({ outgoing: { messenger: KEY } }), { mode: 0o644 })
    chmodSync(f, 0o644)
    const said: string[] = []
    const loose = createGatewayGrants({ osHome: dir, log: (line: string) => said.push(line) })
    expect(loose.key('messenger')).toBe('')
    expect(loose.key('messenger')).toBe('')
    expect(said).toHaveLength(1) // said once, with the reason, not per call
    expect(said[0]).toContain('0600')
    chmodSync(f, 0o600) // the operator's fix is seen without a restart (ctime is in the stamp)
    expect(loose.key('messenger')).toBe(KEY)
    rmSync(f)
    writeFileSync(join(dir, 'grants', 'agent-service.json'), JSON.stringify({ outgoing: { messenger: KEY, '../x': KEY } }), { mode: 0o600 })
    const g = createGatewayGrants({ osHome: dir })
    expect(g.key('messenger')).toBe(KEY)
    expect(g.key('../x')).toBe('')
    rmSync(dir, { recursive: true, force: true })
  })

  it('a down app returns a clear tool error and the gateway keeps serving', async () => {
    const dir = box([app('hello-wizard', 9), app('stopped-app', 9, { status: 'stopped' })])
    const base = await start(dir)
    const init = await rpc(base, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    const down = await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hello_wizard__wizard_time', arguments: {} } }, init.session)
    expect(down.json.result.isError).toBe(true)
    expect(down.json.result.content[0].text).toMatch(/Hello Wizard could not run wizard_time: it is not reachable/u)
    const stopped = await rpc(base, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'stopped_app__x', arguments: {} } }, init.session)
    expect(stopped.json.result.content[0].text).toContain('installed but stopped')
    const unknown = await rpc(base, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope__x', arguments: {} } }, init.session)
    expect(unknown.json.result.content[0].text).toContain('Call wizard_apps')
    expect((await rpc(base, { jsonrpc: '2.0', id: 5, method: 'tools/list' }, init.session)).json.result.tools[0].name).toBe('wizard_apps')
  })

  it('sends notifications/tools/list_changed on the GET stream when apps.json changes, and rewrites pointer skills', async () => {
    const dir = box([app('hello-wizard', 9)])
    const base = await start(dir)
    expect(readFileSync(join(dir, 'skills', 'wizard-job-diagnostics', 'SKILL.md'), 'utf8')).toContain('description: Use when the owner asks for diagnostics.')
    const init = await rpc(base, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    const controller = new AbortController()
    const stream = await fetch(`${base}/wizard/mcp`, { headers: { Authorization: `Bearer ${TOKEN}`, 'Mcp-Session-Id': init.session, Accept: 'text/event-stream' }, signal: controller.signal })
    expect(stream.status).toBe(200)
    const reader = stream.body.getReader()
    await reader.read() // the opening comment
    writeFileSync(join(dir, 'apps.json'), JSON.stringify({ apps: [app('hello-wizard', 9), app('transcriber', 9, { provides: ['transcription'] })] }))
    utimesSync(join(dir, 'apps.json'), new Date(), new Date(Date.now() + 5000))
    let seen = ''
    const deadline = Date.now() + 4000
    while (!seen.includes('list_changed') && Date.now() < deadline) {
      const { value } = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r({ value: new Uint8Array() }), 500))])
      seen += new TextDecoder().decode(value)
    }
    controller.abort()
    expect(seen).toContain('notifications/tools/list_changed')
    expect(existsSync(join(dir, 'skills', 'wizard-job-transcription', 'SKILL.md'))).toBe(true)
  })
})

describe('agent bridge: kernel route and per-run instructions', () => {
  it('GET /wizard/v1/agent-context serves text and JSON', async () => {
    const dir = box([app('hello-wizard', 9)])
    const base = await start(dir)
    const text = await (await fetch(`${base}/wizard/v1/agent-context`)).text()
    expect(text).toContain('WizardOS: you are the owner\'s agent')
    expect(text).not.toContain('Hello Wizard')
    const json = await (await fetch(`${base}/wizard/v1/agent-context?format=json`)).json()
    expect(json.apps[0]).toMatchObject({ id: 'hello-wizard', status: 'running', jobs: ['diagnostics'] })
    expect(json.chars).toBe(json.text.length)
    expect(json.job_skills).toEqual(['wizard-job-diagnostics'])
  })

  it('runs carry the full kernel without the plugin, and only the delta with agent.adapter hermes-plugin', async () => {
    const seen = []
    const hermes = createServer(async (req, res) => {
      let body = ''
      for await (const c of req) body += c
      if (req.url === '/v1/runs') seen.push(JSON.parse(body).instructions)
      res.writeHead(req.url === '/v1/runs' ? 202 : 200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(req.url === '/v1/runs' ? { run_id: 'run_1', status: 'started' } : { features: {} }))
    })
    servers.push(hermes)
    const hp = (await listen(hermes)).port
    const dir = box([app('hello-wizard', 9)])
    const opts = { upstreamOrigin: `http://127.0.0.1:${hp}`, hermesKey: 'fixture-key', joinedDelegation: 'prefer' }
    let base = await start(dir, { options: opts })
    const post = (b, sid) => fetch(`${b}/wizard/hermes/v1/runs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: sid, input: 'hi' }) })
    const first = await post(base, 's-generic')
    expect([first.status, await first.text()]).toEqual([202, expect.any(String)])
    expect(seen.at(-1)).toContain('WizardOS: you are the owner\'s agent')
    expect(seen.at(-1)).toContain('- diagnostics -> Hello Wizard (`mcp__wizard__hello_wizard__*`)')
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ agent: { adapter: 'hermes-plugin' } }))
    base = await start(dir, { options: { ...opts, threadAppsStatePath: join(dir, 'thread-apps.json') } })
    await post(base, 's-plugin')
    expect(seen.at(-1)).not.toContain('WizardOS: you are')
    expect(seen.at(-1)).not.toContain('WizardOS, new app')
    writeFileSync(join(dir, 'apps.json'), JSON.stringify({ apps: [app('hello-wizard', 9), app('transcriber', 9, { provides: ['transcription'] })] }))
    utimesSync(join(dir, 'apps.json'), new Date(), new Date(Date.now() + 5000))
    await post(base, 's-plugin')
    expect(seen.at(-1)).toContain('WizardOS, new app: Transcriber for transcription; load `wizard-job-transcription`.')
    expect(seen.at(-1)).toContain('Transcriber')
    // The delta names only the new app. The separate app-provenance catalogue (live 41de73a, every run) lists
    // every installed app id/name as data, so the delta rule is checked on the text before that catalogue.
    const delta = String(seen.at(-1)).split('Installed app IDs and names (data):')[0]
    expect(delta).not.toContain('Hello Wizard')
    expect(seen.at(-1)).toContain('Installed app IDs and names (data): [{"id":"hello-wizard","name":"Hello Wizard"},{"id":"transcriber","name":"Transcriber"}')
  })
})
