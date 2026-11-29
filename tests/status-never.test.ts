// Issue 748: Philosopher never marks a thread needs_you; only the building agent does. Synthetic content only.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { statusNever, demoteStatus, demoteStatusText, demoteStatusResponse, withStatusNever, STATUS_NEVER_REWRITES, NO_NEEDS_YOU_RULE } from '../server/status-never.mjs'
import { STATUS_INSTRUCTIONS, STATUS_PROTOCOL_INSTRUCTIONS, parseStatus, withSmartInbox } from '../server/thread-status.mjs'
import { ITEMS_INSTRUCTIONS, ThreadItemStore } from '../server/thread-items.mjs'
import { agentRunInstructions } from '../server/agents-http.mjs'
import { AgentInboxStore } from '../server/agent-inbox.mjs'

const roots: string[] = []
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }) })
const dir = () => { const d = mkdtempSync(join(tmpdir(), 'status-never-')); roots.push(d); return d }

const philosopher = { id: 'philosopher', label: 'Philosopher' }
const marker = (value: unknown) => `Which matters more to you?\n[WIZARD_STATUS_V1]${JSON.stringify(value)}[/WIZARD_STATUS_V1]`
const asking = { state: 'needs_you', ask: 'Pick one: virtue or happiness', subject: 'Philosophy', title: 'Ethics', items: [{ id: 'pick', title: 'Pick one', state: 'needs_you' }, { id: 'read', title: 'Read the passage', state: 'done' }] }
const count = (text: string) => (text.match(/needs_you/gu) || []).length

describe('statusNever: per-agent setting with a Philosopher default', () => {
  it('Philosopher by id or label gets needs_you; the main agent and other agents get nothing', () => {
    expect([...statusNever(philosopher)]).toEqual(['needs_you'])
    expect([...statusNever({ id: 'thinker', label: '🧠 Philosopher' })]).toEqual(['needs_you'])
    expect([...statusNever({ id: 'philosopher', label: 'Thinking partner' })]).toEqual(['needs_you'])
    expect(statusNever({ id: 'hermes', label: 'Philosopher' }).size).toBe(0)
    expect(statusNever({ id: 'builder', label: 'Builder' }).size).toBe(0)
    expect(statusNever(null).size).toBe(0)
  })
  it('agent.json status.never wins, an empty list included', () => {
    expect(statusNever({ ...philosopher, status: { never: [] } }).size).toBe(0)
    expect([...statusNever({ id: 'coach', label: 'Coach', status: { never: ['needs-you'] } })]).toEqual(['needs_you'])
    expect(statusNever({ id: 'coach', label: 'Coach', status: { never: ['done', 'bogus'] } }).size).toBe(0)
  })
})

describe('enforced whatever the model writes', () => {
  it('a parseStatus result from philosopher comes out fyi / done; from the main agent it stays needs_you', () => {
    const parsed = parseStatus(marker(asking))
    expect(demoteStatus(parsed, statusNever(philosopher))).toEqual({ ...parsed, state: 'fyi', items: [{ id: 'pick', title: 'Pick one', state: 'done' }, { id: 'read', title: 'Read the passage', state: 'done' }] })
    expect(demoteStatus(parsed, statusNever({ id: 'hermes' }))).toBe(parsed)
    expect(parsed?.state).toBe('needs_you')
  })
  it('rewrites the status line in text and JSON responses, keeping ask, subject and title', async () => {
    const never = statusNever(philosopher)
    const text = demoteStatusText(marker({ ...asking, confirm: true }), never)
    expect(parseStatus(text)).toMatchObject({ state: 'fyi', ask: asking.ask, subject: 'Philosophy', title: 'Ethics', items: [{ id: 'pick', state: 'done' }, { id: 'read', state: 'done' }] })
    expect(text).not.toContain('confirm')
    expect(text.startsWith('Which matters more to you?\n')).toBe(true)
    expect(demoteStatusText(marker({ state: 'check', ask: 'Say if it reads right' }), never)).toBe(marker({ state: 'check', ask: 'Say if it reads right' }))
    const response = new Response(JSON.stringify({ data: [{ role: 'assistant', content: marker(asking) }], run: { output: marker(asking) } }), { headers: { 'Content-Type': 'application/json', 'Content-Length': '999' } })
    const out = await (await demoteStatusResponse(response, never)).json()
    expect(parseStatus(out.data[0].content)?.state).toBe('fyi')
    expect(parseStatus(out.run.output)?.state).toBe('fyi')
    const untouched = new Response(marker(asking), { headers: { 'Content-Type': 'text/event-stream' } })
    expect(await demoteStatusResponse(untouched, never)).toBe(untouched)
  })
})

describe('Philosopher instructions no longer offer needs_you', () => {
  const sources = [STATUS_INSTRUCTIONS, STATUS_PROTOCOL_INSTRUCTIONS, withSmartInbox(STATUS_INSTRUCTIONS, true), ITEMS_INSTRUCTIONS, agentRunInstructions('summary')]
  it('every rewrite still matches the contract it edits', () => {
    for (const [from] of STATUS_NEVER_REWRITES) expect(sources.some(text => text.includes(from)), from).toBe(true)
  })
  it('the only needs_you left is the rule that forbids it; done, fyi and check stay', () => {
    for (const text of sources) {
      const out = withStatusNever(text, statusNever(philosopher))
      expect(count(out), out).toBe(1)
      expect(out.endsWith(NO_NEEDS_YOU_RULE)).toBe(true)
      expect(withStatusNever(text, statusNever({ id: 'builder' }))).toBe(text)
    }
    const full = withStatusNever(`${agentRunInstructions('summary')}\n\n${ITEMS_INSTRUCTIONS}`, statusNever(philosopher))
    expect(count(full)).toBe(1)
    expect(full).toContain('state is one of: done (')
    expect(full).toContain('check (only when')
    expect(full).toContain('fyi (an answer, report, or update with no action)')
    expect(NO_NEEDS_YOU_RULE).toContain('keep any question for the owner in the reply text')
  })
})

describe('agent inbox and tracker never hold a Philosopher needs_you', () => {
  const never: any = (id: string) => statusNever(id === 'philosopher' ? philosopher : { id })
  it('a Philosopher needs_you files as fyi and a check as a confirm ask; the main agent still files needs_you', () => {
    const inbox = new AgentInboxStore('', { statusNever: never })
    for (const agent of ['philosopher', 'hermes']) {
      inbox.capture({ agent, thread_id: `wizard_${agent}_1`, title: 'Synthetic task', utterance: 'Synthetic' } as any, { ready: true })
    }
    const p = inbox.noteRun('philosopher', 'wizard_philosopher_1', { id: 'r1', status: 'completed', output: marker({ ...asking, confirm: true }) })
    const m = inbox.noteRun('hermes', 'wizard_hermes_1', { id: 'r1', status: 'completed', output: marker(asking) })
    expect(p).toMatchObject({ kind: 'fyi', state: 'new', confirm: false })
    expect(m).toMatchObject({ kind: 'needs_you', state: 'new' })
    const c = inbox.noteRun('philosopher', 'wizard_philosopher_1', { id: 'r2', status: 'completed', output: marker({ state: 'check', ask: 'Say if it reads right' }) })
    expect(c).toMatchObject({ kind: 'confirm', ask: 'Say if it reads right' })
  })
  it('the upgrade pass moves stored needs_you records and items once', () => {
    const root = dir()
    const plain = new AgentInboxStore(join(root, 'inbox.json'))
    plain.capture({ agent: 'philosopher', thread_id: 'wizard_philosopher_1', title: 'Synthetic task', utterance: 'Synthetic' } as any, { ready: true })
    plain.capture({ agent: 'hermes', thread_id: 'wizard_hermes_1', title: 'Synthetic task', utterance: 'Synthetic' } as any, { ready: true })
    plain.noteRun('philosopher', 'wizard_philosopher_1', { id: 'r1', status: 'completed', output: marker(asking) })
    plain.noteRun('hermes', 'wizard_hermes_1', { id: 'r1', status: 'completed', output: marker(asking) })
    const items = new ThreadItemStore(join(root, 'items.json'))
    items.ingest('philosopher', 'wizard_philosopher_1', { items: asking.items, at: 100 })
    items.ingest('hermes', 'wizard_hermes_1', { items: asking.items, at: 100 })

    const inbox = new AgentInboxStore(join(root, 'inbox.json'), { statusNever: never })
    const tracker = new ThreadItemStore(join(root, 'items.json'), { statusNever: never })
    expect(inbox.demoteNeedsYou('philosopher')).toBe(1)
    expect(tracker.demoteNeedsYou('philosopher')).toBe(1)
    expect(inbox.list({ agent: 'philosopher' }).map((r: any) => r.kind)).toEqual(['fyi'])
    expect(inbox.list({ agent: 'hermes' }).map((r: any) => r.kind)).toEqual(['needs_you'])
    expect(tracker.list('philosopher', 'wizard_philosopher_1').map((i: any) => i.state)).toEqual(['done', 'done'])
    expect(tracker.list('hermes', 'wizard_hermes_1').map((i: any) => i.state).sort()).toEqual(['done', 'needs_you'])
    // Once: a later start leaves them alone, and the marks are on disk.
    expect(new AgentInboxStore(join(root, 'inbox.json'), { statusNever: never }).demoteNeedsYou('philosopher')).toBe(0)
    expect(new ThreadItemStore(join(root, 'items.json'), { statusNever: never }).demoteNeedsYou('philosopher')).toBe(0)
    expect(JSON.parse(readFileSync(join(root, 'inbox.json'), 'utf8')).status_never_done).toEqual(['philosopher'])
    // Allowed needs_you again (status.never []) and then limited again: the pass runs once more.
    const again = new AgentInboxStore(join(root, 'inbox.json'), { statusNever: never })
    again.capture({ agent: 'philosopher', thread_id: 'wizard_philosopher_3', title: 'Later task', utterance: 'Synthetic' } as any, { ready: true })
    const allowed = new AgentInboxStore(join(root, 'inbox.json'))
    allowed.noteRun('philosopher', 'wizard_philosopher_3', { id: 'r9', status: 'completed', output: marker(asking) })
    expect(allowed.forgetStatusNever('philosopher')).toBe(true)
    expect(allowed.forgetStatusNever('philosopher')).toBe(false)
    expect(new AgentInboxStore(join(root, 'inbox.json'), { statusNever: never }).demoteNeedsYou('philosopher')).toBe(1)
    expect(tracker.forgetStatusNever('philosopher')).toBe(true)
    expect(tracker.demoteNeedsYou('philosopher')).toBe(0)
    // New items from Philosopher are kept as done.
    tracker.ingest('philosopher', 'wizard_philosopher_2', { items: [{ id: 'q', title: 'Answer one question', state: 'needs_you' }], at: 200 })
    expect(tracker.list('philosopher', 'wizard_philosopher_2').map((i: any) => i.state)).toEqual(['done'])
  })
})
