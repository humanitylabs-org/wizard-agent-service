import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { STATUS_INSTRUCTIONS, parseStatus } from '../server/thread-status.mjs'
import { ANCHOR_SECONDS, TITLE_INSTRUCTIONS, TITLE_MAX, isSentenceTitle, labelFrom, ThreadTitleStore, appTopicName, clashCandidates, undatedTitle, looksLikeOpener, looksLikeSentence, normalizeTitle, provisionalTitleFrom, titleContextLine, titleKey, titleToApply, topicFor } from '../server/thread-titles.mjs'
import { kinds, scene } from '../qa/agent-parity/fixture.mjs'
import { serverChecks } from '../qa/agent-parity/server-checks.mjs'
import { WIZARD_RUN_INSTRUCTIONS, createWizardServer, listen } from '../server/service.mjs'
import { createRoutedPresentation } from '../server/routed-presentation.mjs'
import { SubjectCatalog } from '../server/thread-subjects.mjs'

const directories: string[] = []
const servers: Array<ReturnType<typeof createServer>> = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})
const tempDir = async () => { const d = await mkdtemp(join(tmpdir(), 'wizard-titles-')); directories.push(d); return d }
const tag = (value: object) => `Reply.\n\n[WIZARD_STATUS_V1]${JSON.stringify(value)}[/WIZARD_STATUS_V1]`

describe('title format', () => {
  it('compacts proposals into a short project label', () => {
    expect(normalizeTitle('WizardOS - Desktop')).toBe('WizardOS · Desktop')
    expect(normalizeTitle('WizardOS: Phone app.')).toBe('WizardOS · Phone app')
    expect(normalizeTitle('"WizardOS — Voice"')).toBe('WizardOS · Voice')
    expect(normalizeTitle('  ')).toBe('')
    const long = normalizeTitle('WizardOS · An extremely long project name that keeps going and going')
    expect(long.length).toBeLessThanOrEqual(32)
    expect(long.endsWith(' ')).toBe(false)
  })

  it('knows a sentence title from a label', () => {
    expect(looksLikeSentence('Review 0xMovez post on X')).toBe(true)
    expect(looksLikeSentence('Send voice note with text and images together')).toBe(true)
    expect(looksLikeSentence('WizardOS · Desktop')).toBe(false)
    expect(looksLikeSentence('Wizard Topics')).toBe(false)
  })

  it('asks the agent for a title in the status line and to keep it unless the project changed', () => {
    expect(STATUS_INSTRUCTIONS).toContain('"title":"WizardOS · Desktop"')
    expect(STATUS_INSTRUCTIONS).toContain('Return the thread\'s current title exactly')
    expect(WIZARD_RUN_INSTRUCTIONS).toContain('project-level label')
    expect(WIZARD_RUN_INSTRUCTIONS).toContain("hand that tab over with the Browser app's handoff tool")
    expect(parseStatus(tag({ state: 'done', ask: 'Shipped', subject: 'DeFleur', title: 'WizardOS - Desktop' }))).toEqual({ state: 'done', ask: 'Shipped', subject: 'DeFleur', title: 'WizardOS · Desktop' })
    expect(parseStatus(tag({ state: 'done', ask: 'Shipped' }))).toEqual({ state: 'done', ask: 'Shipped' })
  })

  it('names the project home, broadens legacy features once and never narrows a project for a sub-ask', () => {
    expect(TITLE_INSTRUCTIONS).toContain('project-level label')
    expect(TITLE_INSTRUCTIONS).toContain('one to four words and at most 32 characters')
    expect(TITLE_INSTRUCTIONS).toContain('only when the project itself changes')
    expect(TITLE_INSTRUCTIONS).toContain('one-time broadening')
    expect(TITLE_INSTRUCTIONS).not.toContain('or to a different feature')
    expect(TITLE_INSTRUCTIONS).not.toContain('the project, then the feature')
    expect(TITLE_INSTRUCTIONS).not.toContain('Messenger · Chats features')
    const decide = (currentTitle: string, proposed: string, locked = false) => titleToApply({ currentTitle, proposed, record: { locked, appliedFor: null }, assistantAt: 1 })
    expect(decide('Messenger', 'Messenger · Settings buttons')).toBe('')
    expect(decide('Messenger #2', 'Messenger · Composer paste')).toBe('')
    expect(decide('Messenger · Composer paste', 'Messenger')).toBe('Messenger')
    expect(decide('Messenger · Composer paste', 'Messenger', true)).toBe('')
    expect(decide('Messenger', 'Video Editor')).toBe('Video Editor')
    expect(decide('WizardOS · Desktop', 'WizardOS · Phone app')).toBe('WizardOS · Phone app')
  })
})

describe('when a title changes', () => {
  it('renames only on a different project, once per reply, never over a lock', () => {
    expect((titleToApply as any)({ currentTitle: 'WizardOS · Desktop', proposed: 'WizardOS · Desktop', record: null, assistantAt: 1 })).toBe('')
    expect((titleToApply as any)({ currentTitle: 'WizardOS · Desktop', proposed: 'WizardOS · desktop', record: null, assistantAt: 1 })).toBe('')
    expect((titleToApply as any)({ currentTitle: 'WizardOS · Desktop #2', proposed: 'WizardOS · Desktop', record: null, assistantAt: 1 })).toBe('')
    expect((titleToApply as any)({ currentTitle: 'Review 0xMovez post on X', proposed: 'DeFleur', record: null, assistantAt: 1 })).toBe('DeFleur')
    expect((titleToApply as any)({ currentTitle: 'A', proposed: 'B project', record: { locked: true }, assistantAt: 1 })).toBe('')
    expect((titleToApply as any)({ currentTitle: 'A', proposed: 'B project', record: { appliedFor: 7 }, assistantAt: 7 })).toBe('')
  })

  it('keeps a five-word post name with channels on and never stands in the channel name (issue 766)', () => {
    const record = { provisional: true, title: 'Where are the Mac app', appliedFor: null }
    const decide = (proposed: string, post: boolean) => titleToApply({ currentTitle: 'Where are the Mac app', proposed, record, assistantAt: 1, topic: topicFor({ subject: 'Reports' }), post, avoid: post ? ['Reports', 'Inbox'] : [], subject: 'Reports' })
    expect(decide('Mac app and forum readiness', true)).toBe('Mac app and forum readiness')
    expect(decide('Review the Mac app and forum readiness', true)).toBe('Mac app')
    expect(decide('Reports', true)).toBe('Mac app') // the channel's own name is never a post name, proposed or not
    expect(titleToApply({ currentTitle: 'Tokyo hotel booking', proposed: 'Reports', record: { appliedFor: null }, assistantAt: 1, post: true, avoid: ['Reports'] })).toBe('')
    expect(decide('Where are the Mac app', true)).toBe('Mac app') // an echoed placeholder never becomes the channel name
    expect(decide('Mac app and forum readiness and more', true)).not.toBe('Reports')
    // A chat in no channel: the agent may still name its subject, but the subject never stands in for a refused post name.
    const loose = (proposed: string) => titleToApply({ currentTitle: 'Where are the Mac app', proposed, record, assistantAt: 1, topic: topicFor({ subject: 'DeFleur' }), post: true, avoid: ['Reports'], subject: 'DeFleur' })
    expect(loose('DeFleur')).toBe('DeFleur')
    expect(loose('Review the DeFleur captions for me please')).toBe('DeFleur captions')
    expect(loose('Fix it')).toBe('Mac app')
    // Channels off: unchanged, a project label has one to four words.
    expect(decide('Mac app and forum readiness', false)).toBe('Reports')
    expect(looksLikeOpener('Mac app and forum readiness')).toBe(true)
    expect(looksLikeOpener('Mac app and forum readiness', { maxWords: 5 })).toBe(false)
    expect(looksLikeOpener('I need the Mac app', { maxWords: 5 })).toBe(true)
  })

  it('marks renames in the thread, quietly for a barely-seen opener title', async () => {
    let now = 1_000_000
    const path = join(await tempDir(), 'titles.json')
    const store: any = new ThreadTitleStore(path, { now: () => now })
    // The opener's sentence title, replaced minutes after the thread started: nothing to mark.
    store.recordRename('s1', { from: 'Send voice note with text', to: 'WizardOS · Voice notes', by: 'agent', assistantAt: 1, since: now - 120 })
    expect(store.visibleHistory('s1')).toEqual([])
    // Days later the work moves: the thread marks where.
    now += 2 * 86400
    store.recordRename('s1', { from: 'WizardOS · Voice notes', to: 'WizardOS · Desktop', by: 'agent', assistantAt: 2 })
    expect(store.visibleHistory('s1').map((r: any) => r.from)).toEqual(['WizardOS · Voice notes'])
    expect(new ThreadTitleStore(path).get('s1')?.title).toBe('WizardOS · Desktop')
    // James renames: locked.
    store.recordRename('s1', { from: 'WizardOS · Desktop', to: 'Captions', by: 'you' })
    expect(store.get('s1')?.locked).toBe(true)
    expect(ANCHOR_SECONDS).toBe(1800)
  })

  it('tells each run what the thread is called', () => {
    expect(titleContextLine('WizardOS · Desktop', {})).toContain('“WizardOS · Desktop”')
    const locked = titleContextLine('Captions', { locked: true })
    expect(locked).toContain('“Captions”, and that title is fixed')
    expect(locked).not.toMatch(/James|himself|herself/u)
  })
})

describe('label titles only (issue 694)', () => {
  const decide = (currentTitle: string, proposed: string, topic?: string, record: any = { locked: false, appliedFor: null, history: [{ by: 'agent' }] }) => (titleToApply as any)({ currentTitle, proposed, record, assistantAt: 9, topic })
  it('knows a sentence or task line from a label', () => {
    for (const sentence of ["Review everything in my inbox right now. Now we're trying to", 'Fix archive navigation after thread link', 'Add morning pinned card to inbox', 'Fix thread scroll position memory', 'Review everything in my inbox', 'Bro on music, I am', 'Plan a trip to the coast this summer with friends'])
      expect(looksLikeSentence(sentence) || isSentenceTitle(sentence), sentence).toBe(true)
    for (const label of ['Phone navigation redesign', 'Messenger sync bug', 'WizardOS · Desktop', 'Inbox', 'TSR podcast', 'Rabbit R1 setup', 'Node.js upgrade', 'WizardOS · Voice (8 Nov)'])
      expect(isSentenceTitle(label), label).toBe(false)
  })
  it('cuts a sentence down to a short label', () => {
    expect(labelFrom("Review everything in my inbox right now. Now we're trying to")).toBe('Inbox')
    expect(labelFrom('Fix archive navigation after thread link')).toBe('Archive navigation')
    expect(labelFrom('Add morning pinned card to inbox')).toBe('Morning pinned card')
    expect(labelFrom('Fix thread scroll position memory')).toBe('Thread scroll position memory')
    expect(labelFrom('Bro on music, I am')).toBe('Music')
    for (const title of ["Review everything in my inbox right now. Now we're trying to", 'Fix archive navigation after thread link', 'Can you please take a look at the extremely complicated spreadsheet formatting problem'])
      expect(labelFrom(title).length).toBeLessThanOrEqual(TITLE_MAX)
  })
  it('refuses a task-line proposal and keeps the label, on main and routed agents', () => {
    for (const topic of [undefined, '']) {
      for (const task of ['Fix archive navigation after thread link', 'Add morning pinned card to inbox', 'Fix thread scroll position memory']) expect(decide('Inbox', task, topic), `${task} ${topic}`).toBe('')
    }
    expect(decide('Inbox', 'Fix archive navigation after thread link', 'Mail')).toBe('') // a label stays, even with a topic
  })
  it('replaces a sentence title with a label even when the proposal is a sentence too', () => {
    const opener = "Review everything in my inbox right now. Now we're trying to"
    for (const topic of [undefined, '']) {
      expect(decide(opener, opener, topic)).toBe('Inbox')
      expect(decide(opener, 'Review everything in my inbox', topic)).toBe('Inbox')
      expect(decide('Inbox', opener, topic)).toBe('')
      expect(decide('Fix archive navigation after thread link', 'Fix archive navigation after thread link', topic)).toBe('Archive navigation')
    }
    expect(decide(opener, opener, 'Mail')).toBe('Mail') // a topic the Service knows wins
  })
  it('passes labels unchanged and never touches an owner-set title', () => {
    for (const label of ['Phone navigation redesign', 'Messenger sync bug', 'WizardOS · Desktop']) {
      expect(decide('Inbox', label)).toBe(label)
      expect(decide('Inbox', label, '')).toBe(label)
      expect(decide(label, label)).toBe('')
    }
    const owner = 'My very long owner title that I typed on purpose myself'
    expect(decide(owner, 'Fix the thing', undefined, { locked: true })).toBe('')
    expect(decide(owner, owner, '', { locked: true })).toBe('')
  })
  it('keeps the title cap the instructions name', () => {
    expect(TITLE_MAX).toBe(32)
    expect(TITLE_INSTRUCTIONS).toContain(`at most ${TITLE_MAX} characters`)
  })
})

describe('routed agents keep label titles too (issue 694)', () => {
  it("replaces Hermes's derived opener title with a label and never applies a task line", async () => {
    const dir = await tempDir()
    const patches: string[] = []
    const registry = { agentsDir: join(dir, 'agents'), fetchAgent: async (_agent: unknown, _path: string, init: any) => { patches.push(JSON.parse(init.body).title); return new Response('{}') } }
    const p = createRoutedPresentation({ registry, subjects: new SubjectCatalog('') } as any)
    const agent = { id: 'synthetic-routed' }
    const status = (title: string) => ({ state: 'done', ask: 'Done', title })
    const opener = "Review everything in my inbox right now. Now we're trying to"
    let row: any = await p.project(agent, { id: 'r1', title: opener, title_source: 'derived' }, status('Review everything in my inbox'), 10, {})
    expect(row.title).toBe('Inbox')
    row = await p.project(agent, { id: 'r1', title: 'Inbox', title_source: 'user' }, status('Fix archive navigation after'), 11, {})
    row = await p.project(agent, { id: 'r1', title: 'Inbox', title_source: 'user' }, status('Add morning pinned card to inbox'), 12, {})
    expect(row.title).toBe('Inbox')
    expect(patches).toEqual(['Inbox'])
    // An owner title with no record of the agent's stays.
    row = await p.project(agent, { id: 'r2', title: 'My very long owner title that I typed', title_source: 'user' }, status('Messenger'), 13, {})
    expect(row.title).toBe('My very long owner title that I typed')
    expect(patches).toEqual(['Inbox'])
  })
})

describe('topic titles: the app or area, never the opener words', () => {
  const catalog = [{ id: 'messenger', name: 'Messenger' }, { id: 'notes', name: 'Notes' }, { id: 'wisdom', name: 'Wisdom' }, { id: 'money', name: 'Money' }, { id: 'meditate-next', name: 'Meditate (test)' }]

  it('names the topic from the status line app, then an app the text names, then the subject', () => {
    expect(appTopicName('messenger', catalog)).toBe('Messenger')
    expect(appTopicName('meditate-next', catalog)).toBe('Meditate')
    expect(appTopicName('wizard-music', catalog)).toBe('Music') // not in the catalogue: its id without the wizard- prefix
    expect(topicFor({ appId: 'wizard-music', catalog, texts: ['Notes app'], subject: 'Infrastructure' })).toBe('Music')
    expect(topicFor({ catalog, texts: ['Notes app having dumb popups'] })).toBe('Notes')
    expect(topicFor({ catalog, texts: ['Build ai lookup from wisdom'] })).toBe('Wisdom')
    expect(topicFor({ catalog, texts: ['WizardOS general thread'] })).toBe('WizardOS')
    expect(topicFor({ catalog, texts: ['I spent money on lunch'] })).toBe('') // a generic app word needs "app" after it
    expect(topicFor({ catalog, texts: ['Open the Money app'] })).toBe('Money')
    expect(topicFor({ catalog, texts: ['With Novaire right now, could'], subject: 'Infrastructure' })).toBe('Infrastructure')
    expect(topicFor({ catalog, texts: ['x'], subject: 'Wizard Apps' })).toBe('')
  })

  it('knows opener fragments from labels', () => {
    for (const opener of ['Bro on music, I am', 'My messenger isn\'t loading', 'With Novaire right now, could', 'Actually just realized I don\'t', 'Troubleshoot chat that won\'t', 'Mythological terms for lesser false gods']) expect(looksLikeOpener(opener), opener).toBe(true)
    for (const label of ['Music', 'Messenger', 'Notes', 'WizardOS · Voice', 'WizardOS · Phone app', 'TSR podcast', 'Tokyo trip', 'Rabbit R1 setup', 'VPS performance', 'GitHub sync']) expect(looksLikeOpener(label), label).toBe(false)
  })

  it('replaces an echoed placeholder or an opener-word proposal with the topic, and only then', () => {
    const placeholder = { provisional: true, locked: false, appliedFor: null, title: 'Bro on music, I am', history: [] }
    const decide = (currentTitle: string, proposed: string, record: any, topic?: string) => (titleToApply as any)({ currentTitle, proposed, record, assistantAt: 3, topic })
    // The agent repeats the placeholder (the live failure): topic wins; without a topic the placeholder is cut to a label (issue 694).
    expect(decide('Bro on music, I am', 'Bro on music, I am', placeholder, 'Music')).toBe('Music')
    expect(decide('Bro on music, I am', 'Bro on music, I am', placeholder, '')).toBe('Music')
    // The agent proposes opener words that differ from the placeholder.
    expect(decide('Bro on music, I am', 'Bro on music, I am going to', placeholder, 'Music')).toBe('Music')
    // A real label from the agent still wins over the Service's guess.
    expect(decide('Bro on music, I am', 'Wizard Music', placeholder, 'Music')).toBe('Wizard Music')
    // A sentence-titled agent thread gets the topic once the agent echoes it.
    expect(decide('Troubleshoot chat that won\'t', 'Troubleshoot chat that won\'t', { locked: false, appliedFor: null, history: [{ by: 'agent' }] }, 'Chats')).toBe('Chats')
    // Owner locks and per-reply once-only stay absolute.
    expect(decide('Mine', 'Mine too', { ...placeholder, locked: true }, 'Music')).toBe('')
    expect((titleToApply as any)({ currentTitle: 'Bro on music, I am', proposed: 'Bro on music, I am', record: { ...placeholder, appliedFor: 3 }, assistantAt: 3, topic: 'Music' })).toBe('')
    // Without a topic option (routed agents such as Philosopher) a sentence is never applied either (issue 694): cut to a label.
    expect(decide('Review 0xMovez post on X', 'Bro on music, I am', null)).toBe('Music')
    expect(decide('WizardOS · Chats', 'Messenger', null, 'Notes')).toBe('Messenger')
  })

  it('drops only the date the Service adds to a clashing title (issue 518)', async () => {
    const at = new Date(Date.UTC(2026, 10, 8, 13, 5))
    for (const dated of clashCandidates('Messenger', at, 'wizard_ab12')) expect(undatedTitle(dated)).toBe('Messenger')
    expect(undatedTitle('Messenger #2')).toBe('Messenger #2')
    expect(undatedTitle('Trip (Nov)')).toBe('Trip (Nov)')
    const directory = await mkdtemp(join(tmpdir(), 'plain-titles-'))
    let clock = Date.UTC(2026, 10, 14, 9) / 1000
    const store = new ThreadTitleStore(join(directory, 'titles.json'), { now: () => clock })
    store.recordRename('wizard_a', { from: 'Messenger · Composer', to: 'Vespa (14 Nov)', asked: 'Vespa', by: 'agent', since: 1 })
    expect(store.plainTitle('wizard_a', 'Vespa (14 Nov)')).toBe('Vespa')
    expect(store.plainTitle('wizard_a', 'Other (14 Nov)')).toBe('Other (14 Nov)') // not the title the Service applied
    expect(store.plainTitle('wizard_none', 'Vespa (14 Nov)')).toBe('Vespa (14 Nov)') // no record: never the Service's
    expect(store.visibleHistory('wizard_a')).toEqual([{ from: 'Messenger · Composer', to: 'Vespa (14 Nov)', at: clock, by: 'agent' }])
    expect(store.visibleHistory('wizard_a', { plain: true })).toEqual([{ from: 'Messenger · Composer', to: 'Vespa', at: clock, by: 'agent' }])
    // The agent named a date itself and Hermes took it as is: it stays.
    store.recordRename('wizard_e', { from: 'Plans', to: 'Launch (14 Nov)', asked: 'Launch (14 Nov)', by: 'agent', since: 1 })
    expect(store.plainTitle('wizard_e', 'Launch (14 Nov)')).toBe('Launch (14 Nov)')
    expect(store.visibleHistory('wizard_e', { plain: true }).map(({ to }) => to)).toEqual(['Launch (14 Nov)'])
    // The owner typed the date: it stays.
    store.recordRename('wizard_b', { from: 'Vespa', to: 'Party (14 Nov)', by: 'you' })
    expect(store.plainTitle('wizard_b', 'Party (14 Nov)')).toBe('Party (14 Nov)')
    // An owner title the Service had to date when respelling it: the date is the Service's.
    const twoWords = `Wizard${' '}OS notes`
    store.recordRename('wizard_c', { from: 'Old', to: twoWords, by: 'you' })
    store.respell('wizard_c', { from: twoWords, to: 'WizardOS notes (2 Nov)', asked: 'WizardOS notes', locked: true })
    expect(store.plainTitle('wizard_c', 'WizardOS notes (2 Nov)')).toBe('WizardOS notes')
    // A dated agent title renamed again: the note reads plain on both ends, and a rename that only moved the date is gone.
    store.recordRename('wizard_d', { from: '', to: 'Vespa (14 Nov)', asked: 'Vespa', by: 'agent', since: 1 })
    clock += 3600
    store.recordRename('wizard_d', { from: 'Vespa (14 Nov)', to: 'Music (14 Nov)', asked: 'Music', by: 'agent', since: 1 })
    expect(store.visibleHistory('wizard_d', { plain: true }).map(({ from, to }) => [from, to])).toEqual([['Vespa', 'Music']])
  })

  it('reads the date of a title dated before issue 518 from the day it was renamed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'plain-titles-legacy-'))
    const at = Date.UTC(2026, 10, 14, 18, 2) / 1000
    const threads = {
      wizard_dated: { title: 'Vespa (14 Nov 18:02)', locked: false, appliedFor: 1, history: [{ from: 'Plans', to: 'Vespa (14 Nov 18:02)', at, by: 'agent' }] },
      wizard_own: { title: 'Launch (20 Nov)', locked: false, appliedFor: 1, history: [{ from: 'Plans', to: 'Launch (20 Nov)', at, by: 'agent' }] },
      wizard_owner: { title: 'Party (14 Nov)', locked: true, appliedFor: 1, history: [{ from: 'Plans', to: 'Party (14 Nov)', at, by: 'you', quiet: true }] },
    }
    await writeFile(join(directory, 'titles.json'), JSON.stringify({ schema: 1, threads }))
    const store = new ThreadTitleStore(join(directory, 'titles.json'))
    expect(store.plainTitle('wizard_dated', 'Vespa (14 Nov 18:02)')).toBe('Vespa')
    expect(store.plainTitle('wizard_own', 'Launch (20 Nov)')).toBe('Launch (20 Nov)') // not the day it was applied
    expect(store.plainTitle('wizard_owner', 'Party (14 Nov)')).toBe('Party (14 Nov)')
  })

  it('puts a clash-free spelling on a title another thread holds: dated, never numbered', () => {
    const at = new Date(Date.UTC(2026, 10, 8, 13, 5))
    expect(clashCandidates('Messenger', at)).toEqual(['Messenger', 'Messenger (8 Nov)', 'Messenger (8 Nov 13:05)'])
    for (const c of clashCandidates('WizardOS · Phone app experience', at)) expect(c.length).toBeLessThanOrEqual(32)
    expect(clashCandidates('Messenger', at, 'wizard_ab12')).toEqual(['Messenger', 'Messenger (8 Nov)', 'Messenger (8 Nov 13:05)', 'Messenger (8 Nov 13:05 ab12)'])
    expect(titleKey('Messenger (8 Nov 13:05 ab12)')).toBe('messenger')
    expect(titleContextLine('Music, I am', { provisional: true })).toMatch(/only a placeholder/)
    expect(titleKey('Messenger (8 Nov)')).toBe('messenger')
    expect(titleKey('Messenger (8 Nov 13:05)')).toBe('messenger')
    expect(titleToApply({ currentTitle: 'Messenger (8 Nov)', proposed: 'Messenger', record: null, assistantAt: 1 })).toBe('')
  })

  it('cuts the first-message placeholder at the app the opener names', () => {
    expect(provisionalTitleFrom('The Notes app keeps showing dumb popups', catalog)).toBe('Notes')
    expect(provisionalTitleFrom('Fix the calendar sync bug on the phone app please', catalog)).toBe('Fix the calendar sync bug')
    expect(provisionalTitleFrom('Fix the calendar sync bug on the phone app please')).toBe('Fix the calendar sync bug')
    // Issue 726: an app named only in passing, late in the opener, is not its topic.
    const photos = [{ id: 'photos', name: 'Photos' }, { id: 'files', name: 'Files' }, { id: 'wizard-notes', name: 'Notes' }]
    expect(provisionalTitleFrom('Synology or Ugreen for a NAS system for my business and family, for all of our photos, videos, files', photos)).toBe('Synology or Ugreen for')
    expect(provisionalTitleFrom('Photos keep failing to upload from my phone', photos)).toBe('Photos')
    expect(provisionalTitleFrom('Why does sharing an album keep failing in the Photos app', photos)).toBe('Photos')
    expect(provisionalTitleFrom('The Notes app keeps showing dumb popups', photos)).toBe('Notes')
  })

  it('tells the agent a placeholder is not a label and apps are named plainly', () => {
    const line = titleContextLine('Bro on music, I am', { provisional: true })
    expect(line).toContain('never repeat it')
    expect(line).toContain('app or area')
    expect(TITLE_INSTRUCTIONS).toContain('plain name')
    expect(TITLE_INSTRUCTIONS).toContain('no number')
    expect(TITLE_INSTRUCTIONS).toContain('opening words')
  })
})

describe('the Agent Service applies titles through Hermes', () => {
  async function fixture({ titleSource = 'llm', startedAgo = 5 * 86400, title = 'Review 0xMovez post on X' as string | null, queued = false, apps = null as null | Array<{ id: string, name: string }>, others = [] as Array<[string, string]>, extra = {} as Record<string, unknown>, proposal = 'DeFleur', subject = 'DeFleur' } = {}) {
    const directory = await tempDir()
    const now = Date.now() / 1000
    const statePath = join(directory, 'state.db')
    const state = new DatabaseSync(statePath)
    state.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, started_at REAL, title TEXT, title_source TEXT);
      CREATE TABLE messages (session_id TEXT, role TEXT, finish_reason TEXT, content TEXT, display_kind TEXT, timestamp REAL, active INTEGER DEFAULT 1);
      CREATE TABLE session_turn_leases (conversation_id TEXT, expires_at REAL);
    `)
    state.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run('wizard_t1', now - startedAgo, title, title === null ? null : titleSource)
    for (const [id, held] of others) state.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(id, now - 86400, held, 'user')
    state.close()
    if (apps) await writeFile(join(directory, 'apps.json'), JSON.stringify({ schema: 1, apps }))
    const reply: Record<string, string> = { title: proposal, subject }
    const clock = { bump: 0 }
    const patches: Array<{ id: string, body: any }> = []
    const runs: any[] = []
    const upstream = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://x')
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const raw = Buffer.concat(chunks).toString('utf8')
      res.setHeader('Content-Type', 'application/json')
      if (url.pathname === '/v1/capabilities') { res.end(JSON.stringify({ features: {} })); return }
      if (req.method === 'POST' && url.pathname === '/v1/runs') { runs.push(JSON.parse(raw)); res.end(JSON.stringify({ run_id: 'run_1', status: 'running' })); return }
      const patch = url.pathname.match(/^\/api\/sessions\/([^/]+)$/)
      if (patch && req.method === 'PATCH') {
        const body = JSON.parse(raw)
        patches.push({ id: patch[1], body })
        const db = new DatabaseSync(statePath)
        // Hermes keeps session titles unique.
        if (db.prepare('SELECT 1 FROM sessions WHERE title = ? AND id != ?').get(body.title, patch[1])) { db.close(); res.statusCode = 400; res.end(JSON.stringify({ error: 'Title already in use' })); return }
        db.prepare("UPDATE sessions SET title = ?, title_source = 'user' WHERE id = ?").run(body.title, patch[1])
        db.close()
        res.end(JSON.stringify({ session: { id: patch[1], title: body.title } }))
        return
      }
      if (url.pathname === '/api/sessions') {
        const db = new DatabaseSync(statePath, { readOnly: true })
        const title = (db.prepare('SELECT title FROM sessions WHERE id = ?').get('wizard_t1') as any).title
        db.close()
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'wizard_t1', source: 'api_server', title, message_count: 2, last_active: now }] }))
        return
      }
      if (/^\/api\/sessions\/wizard_t1\/messages$/.test(url.pathname)) {
        res.end(JSON.stringify({ data: [
          { role: 'user', timestamp: now - 60, content: 'Go' },
          { role: 'assistant', display_kind: 'final', timestamp: now - 10 + clock.bump, content: tag({ state: 'done', ask: 'Shipped captions', subject: 'DeFleur', ...reply }) },
        ] }))
        return
      }
      res.statusCode = 404; res.end('{}')
    })
    servers.push(upstream)
    const upstreamAddress = await listen(upstream) as any
    const app = createWizardServer({
      requireJoinedDelegationCapability: false,
      upstreamOrigin: `http://127.0.0.1:${upstreamAddress.port}`,
      hermesKey: 'fixture-key',
      requireAccess: false,
      hermesStatePath: statePath,
      archivedSessionReader: () => [],
      threadTitleStatePath: join(directory, 'titles.json'),
      ...(apps ? { appsJsonPath: join(directory, 'apps.json') } : {}),
      ...(queued ? { runQueueStatePath: join(directory, 'queue.sqlite3'), dispatchHealthReader: () => true, activeSessionReader: () => [] } : {}),
      ...extra,
    })
    servers.push(app)
    const origin = `http://127.0.0.1:${(await listen(app) as any).port}`
    const list = async () => (await (await fetch(`${origin}/wizard/hermes/api/sessions?limit=20`)).json()).data[0]
    return { origin, list, patches, runs, reply, statePath, clock, directory }
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 150))

  // WizardOS is one word (James, 8 Nov 2026): stored titles are respelled once, keeping who owns them.
  const TWO = `Wizard${' '}OS`
  const receipt = async (directory: string) => {
    for (let i = 0; i < 40; i += 1) {
      try { return JSON.parse(await (await import('node:fs/promises')).readFile(join(directory, 'titles.json.wizardos-respell.json'), 'utf8')) } catch { await settle() }
    }
    throw new Error('no respell receipt')
  }
  it('respells a stored agent title once and the agent may still rename it', async () => {
    const { list, patches, reply, directory } = await fixture({ title: `${TWO} · Desktop`, extra: { respellDelayMs: 5 } })
    reply.title = 'WizardOS · Desktop'
    const done = await receipt(directory)
    expect(done.renamed).toEqual([expect.objectContaining({ id: 'wizard_t1', from: `${TWO} · Desktop`, to: 'WizardOS · Desktop', locked: false })])
    expect(done.titles_before).toEqual([expect.objectContaining({ id: 'wizard_t1', title: `${TWO} · Desktop` })])
    expect(patches).toEqual([{ id: 'wizard_t1', body: { title: 'WizardOS · Desktop' } }])
    expect((await list()).title).toBe('WizardOS · Desktop'); await settle()
    const stored = JSON.parse(await (await import('node:fs/promises')).readFile(join(directory, 'titles.json'), 'utf8')).threads.wizard_t1
    expect(stored).toMatchObject({ title: 'WizardOS · Desktop', locked: false })
    expect(stored.history.at(-1)).toMatchObject({ by: 'agent', quiet: true, to: 'WizardOS · Desktop' })
    expect(patches).toHaveLength(1)
  })
  it("respells the owner's own title and keeps it locked", async () => {
    const { list, patches, directory } = await fixture({ title: `My ${TWO} notes`, titleSource: 'user', extra: { respellDelayMs: 5 } })
    const done = await receipt(directory)
    expect(done.renamed).toEqual([expect.objectContaining({ to: 'My WizardOS notes', locked: true })])
    expect((await list()).title).toBe('My WizardOS notes'); await settle()
    expect(patches).toEqual([{ id: 'wizard_t1', body: { title: 'My WizardOS notes' } }])
  })
  it('a title the one-time respell could not fix is tried again on the next start', async () => {
    const { directory: dir } = await fixture({ title: `${TWO} · Desktop`, extra: { respellStoredTitles: false } })
    const fs = await import('node:fs/promises')
    await fs.writeFile(join(dir, 'titles.json.wizardos-respell.json'), JSON.stringify({ schema: 1, renamed: [], failed: ['wizard_t1'], passes: 1 }))
    const { patches } = await fixture({ title: `${TWO} · Desktop`, extra: { respellDelayMs: 5, threadTitleStatePath: join(dir, 'titles.json') } })
    let done: any = null
    for (let i = 0; i < 40 && !(done?.passes >= 2); i += 1) { await settle(); done = JSON.parse(await fs.readFile(join(dir, 'titles.json.wizardos-respell.json'), 'utf8')) }
    expect(done).toMatchObject({ passes: 2, failed: [] })
    expect(done.renamed).toEqual([expect.objectContaining({ id: 'wizard_t1', to: 'WizardOS · Desktop' })])
    expect(patches).toEqual([{ id: 'wizard_t1', body: { title: 'WizardOS · Desktop' } }])
  })
  it("dates an owner's respelled title when another thread already holds the one-word spelling", async () => {
    const startedAgo = 5 * 86400
    // A short base title: with a two-digit day, "Voice routing" plus the date passes the 32-character cap and is clipped.
    const { directory } = await fixture({ title: `${TWO} · Voice`, titleSource: 'user', startedAgo, others: [['wizard_old', 'WizardOS · Voice']], extra: { respellDelayMs: 5 } })
    const done = await receipt(directory)
    const day = new Date(Date.now() - startedAgo * 1000)
    const dated = `WizardOS · Voice (${day.getUTCDate()} ${day.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' })})`
    expect(done).toMatchObject({ failed: [] })
    expect(done.renamed).toEqual([expect.objectContaining({ id: 'wizard_t1', to: dated, locked: true })])
  })
  it('a respell already running for the thread is awaited, not recorded as failed', async () => {
    const { list, directory } = await fixture({ title: `${TWO} · Desktop`, extra: { respellDelayMs: 0 } })
    await list()
    const done = await receipt(directory)
    expect(done.failed).toEqual([])
    expect(done.renamed.map((entry: any) => entry.id)).toEqual(['wizard_t1'])
  })
  it('shows WizardOS before the stored title is fixed, and spells an owner rename in one word', async () => {
    const { origin, list, patches } = await fixture({ title: `${TWO} plans`, titleSource: 'user', extra: { respellStoredTitles: false } })
    expect((await list()).title).toBe('WizardOS plans'); await settle()
    expect(patches).toEqual([{ id: 'wizard_t1', body: { title: 'WizardOS plans' } }])
    const renamed = await fetch(`${origin}/wizard/hermes/api/sessions/wizard_t1`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: `${TWO.toLowerCase()} roadmap` }) })
    expect(renamed.ok).toBe(true)
    expect(patches.at(-1)).toEqual({ id: 'wizard_t1', body: { title: 'WizardOS roadmap' } })
  })

  it('renames a sentence-titled thread from the status line once, then marks it in the thread only', async () => {
    const { list, patches } = await fixture()
    await list(); await settle()
    expect(patches).toEqual([{ id: 'wizard_t1', body: { title: 'DeFleur' } }])
    const row = await list(); await settle()
    expect(row.title).toBe('DeFleur')
    expect(row.wizard_title_was).toBeUndefined()
    expect(row.wizard_title_renames).toEqual([expect.objectContaining({ from: 'Review 0xMovez post on X', to: 'DeFleur', by: 'agent' })])
    expect(patches).toHaveLength(1)
  })

  it('leaves a title James set alone and remembers his own renames', async () => {
    const { origin, list, patches } = await fixture({ titleSource: 'user' })
    await list(); await settle()
    expect(patches).toEqual([])
    const renamed = await fetch(`${origin}/wizard/hermes/api/sessions/wizard_t1`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Movez thread' }) })
    expect(renamed.ok).toBe(true)
    const row = await list(); await settle()
    expect(row.title).toBe('Movez thread')
    expect(row.wizard_title_was).toBeUndefined()
    expect(patches).toHaveLength(1)
  })

  it('names a new thread from its first message within the send, then lets the agent title replace it', async () => {
    const { origin, list, patches, reply } = await fixture({ title: null, startedAgo: 5, queued: true })
    reply.title = 'Calendar'
    const sent = await fetch(`${origin}/wizard/hermes/v1/runs`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'first-send-1' }, body: JSON.stringify({ session_id: 'wizard_t1', input: [{ role: 'user', content: [{ type: 'text', text: 'Hey, can you fix the calendar sync bug please' }] }] }) })
    expect(sent.ok).toBe(true)
    await settle()
    expect(patches).toEqual([{ id: 'wizard_t1', body: { title: 'Fix the calendar sync bug' } }])
    const row = await list(); await settle()
    expect(row.title).toBe('Fix the calendar sync bug') // the list shows the placeholder before the first reply ends
    // The first final reply carries the agent's own title: it replaces the placeholder, never the reverse.
    expect(patches.map((patch) => patch.body.title)).toEqual(['Fix the calendar sync bug', 'Calendar'])
    const after = await list()
    expect(after.title).toBe('Calendar')
    expect(after.wizard_title_provisional).toBeUndefined()
    expect(patches).toHaveLength(2)
  })

  const firstSend = (origin: string, key: string, text: string) => fetch(`${origin}/wizard/hermes/v1/runs`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify({ session_id: 'wizard_t1', input: [{ role: 'user', content: [{ type: 'text', text }] }] }) })

  it('replaces an opener placeholder the agent repeats with the app name', async () => {
    const { origin, list, patches, reply } = await fixture({ title: null, startedAgo: 5, queued: true, apps: [{ id: 'messenger', name: 'Messenger' }] })
    reply.title = 'Fix my chat window thing' // the agent repeats the placeholder the Service cut from the opener
    reply.app_id = 'messenger'
    await firstSend(origin, 'first-send-3', 'Fix my chat window thing now please')
    await settle()
    expect(patches.map((patch) => patch.body.title)).toEqual(['Fix my chat window thing'])
    await list(); await settle()
    expect(patches.map((patch) => patch.body.title)).toEqual(['Fix my chat window thing', 'Messenger'])
    const after = await list()
    expect(after.title).toBe('Messenger')
  })

  it('keeps the opener words as the placeholder when an app name is only an ordinary word late in it (issue 726)', async () => {
    const { origin, patches } = await fixture({ title: null, startedAgo: 5, queued: true, apps: [{ id: 'photos', name: 'Photos' }, { id: 'files', name: 'Files' }] })
    await firstSend(origin, 'first-send-726', 'Synology or Ugreen for a NAS system for my business and family, for all of our photos, videos, files')
    await settle()
    expect(patches.map((patch) => patch.body.title)[0]).toBe('Synology or Ugreen for')
  })

  it('dates a second thread on the same app instead of numbering it', async () => {
    const { origin, list, patches, reply, statePath } = await fixture({ title: null, startedAgo: 5, queued: true, apps: [{ id: 'messenger', name: 'Messenger' }] })
    const db = new DatabaseSync(statePath)
    db.prepare("INSERT INTO sessions VALUES ('wizard_other', 1, 'Messenger', 'llm')").run(); db.close()
    reply.title = 'Fix my chat window thing'
    reply.app_id = 'messenger'
    await firstSend(origin, 'first-send-4', 'Fix my chat window thing now please')
    await settle(); await list(); await settle()
    const titles = patches.map((patch) => patch.body.title)
    expect(titles[0]).toBe('Fix my chat window thing')
    expect(titles.slice(1)).toEqual(clashCandidates('Messenger').slice(0, 2))
    expect(titles.join('|')).not.toMatch(/#\d/u)
    expect((await list()).title).toBe('Messenger') // issue 518: the date the Service added is not shown
  })

  it('lists a dated clash title without its date, for everyone (issue 518)', async () => {
    const { origin, list, patches, reply, statePath } = await fixture({ title: null, startedAgo: 5, queued: true, apps: [{ id: 'messenger', name: 'Messenger' }] })
    const db = new DatabaseSync(statePath)
    db.prepare("INSERT INTO sessions VALUES ('wizard_other', 1, 'Messenger', 'llm')").run(); db.close()
    reply.title = 'Messenger'
    reply.app_id = 'messenger'
    await firstSend(origin, 'first-send-plain', 'Fix my chat window thing now please')
    await settle(); await list(); await settle()
    expect(patches.at(-1)?.body.title).toBe(clashCandidates('Messenger')[1]) // Hermes keeps a unique title
    expect((await list()).title).toBe('Messenger')
  })

  it('never puts a placeholder over a title that exists or one James set', async () => {
    const { origin, patches } = await fixture({ titleSource: 'user', queued: true })
    await fetch(`${origin}/wizard/hermes/v1/runs`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'first-send-2' }, body: JSON.stringify({ session_id: 'wizard_t1', input: [{ role: 'user', content: [{ type: 'text', text: 'Fix the calendar sync bug' }] }] }) })
    await settle()
    expect(patches).toEqual([])
  })

  // Issue 694: a thread title is always a short label, never the opener's sentence or a task line.
  const INBOX_OPENER = "Review everything in my inbox right now. Now we're trying to"
  it('ends with a label when the agent echoes a sentence title back (issue 694)', async () => {
    const { list, patches, reply } = await fixture({ title: INBOX_OPENER, titleSource: 'derived', startedAgo: 60, subject: '', proposal: INBOX_OPENER })
    await list(); await settle()
    expect(patches.map((patch) => patch.body.title)).toEqual(['Inbox'])
    expect((await list()).title).toBe('Inbox')
  })
  it('keeps a label when the agent proposes a task line (issue 694)', async () => {
    const { list, patches, reply, clock } = await fixture({ title: 'Inbox', titleSource: 'llm', subject: '', proposal: 'Fix archive navigation after thread link' })
    for (const task of ['Fix archive navigation after thread link', 'Add morning pinned card to inbox', 'Fix thread scroll position memory']) {
      reply.title = task
      clock.bump += 1
      await list(); await settle()
    }
    expect(patches).toEqual([])
    expect((await list()).title).toBe('Inbox')
  })
  it('a new chat opened with a long first message has a label after its first reply, even when the agent echoes the opener (issue 694)', async () => {
    const { origin, list, patches, reply } = await fixture({ title: null, startedAgo: 5, queued: true, subject: '', proposal: 'Review everything in my inbox right' })
    const opener = 'Can you review everything in my inbox right now and tell me what needs an answer today'
    await firstSend(origin, 'first-send-694', opener)
    await settle()
    const placeholder = patches[0]?.body.title
    reply.title = placeholder
    await list(); await settle()
    const after = (await list()).title
    expect(after).toBe('Inbox')
    expect(after.length).toBeLessThanOrEqual(32)
  })
  // Issue 766: with channels on, the title is the chat's post name (two to five words), and a fallback is never the channel's own name.
  const channelChat = async (proposal: string, opener = 'Hey, where are the Mac app and the forum at') => {
    const directory = await tempDir()
    const { createChannelStore } = await import('../server/channel-store.mjs')
    const store = createChannelStore(join(directory, 'channels.sqlite'))
    const reports = (store.create as any)({ name: 'Reports' })
    store.close?.()
    const setup = await fixture({ title: null, startedAgo: 5, queued: true, subject: 'Reports', proposal, extra: { channelStore: true, wizardOsHome: directory } })
    setup.reply.channel = reports.id
    await firstSend(setup.origin, 'first-send-766', opener)
    await settle()
    return setup
  }
  it('keeps a five-word post name in a channel instead of the channel name (issue 766)', async () => {
    const { list, patches } = await channelChat('Mac app and forum readiness')
    await list(); await settle()
    expect(patches.map((patch) => patch.body.title).slice(1)).toEqual(['Mac app and forum readiness'])
    expect((await list()).title).toBe('Mac app and forum readiness')
  })
  it('never falls back to the channel name for an unusable post name (issue 766)', async () => {
    const { list, patches } = await channelChat('Review the Mac app and forum readiness')
    await list(); await settle()
    const titles = patches.map((patch) => patch.body.title).slice(1)
    expect(titles).toEqual(['Mac app'])
    expect((await list()).title).not.toMatch(/^Reports/u)
  })
  it('repairs stored sentence titles once on update and never touches an owner-set title (issue 694)', async () => {
    const { list, patches, directory, statePath } = await fixture({ title: 'Fix archive navigation after thread link', titleSource: 'llm', others: [['wizard_mine', 'My very long owner title that I typed on purpose myself']], subject: '', proposal: 'Fix archive navigation after thread link', extra: { titleRepairDelayMs: 5, respellStoredTitles: false } })
    const fs = await import('node:fs/promises')
    let done: any = null
    for (let i = 0; i < 40 && !done; i += 1) { await settle(); try { done = JSON.parse(await fs.readFile(join(directory, 'titles.json.label-repair.json'), 'utf8')) } catch { /* not yet */ } }
    expect(done).toMatchObject({ failed: [] })
    expect(done.repaired).toEqual([expect.objectContaining({ id: 'wizard_t1', from: 'Fix archive navigation after thread link', to: 'Archive navigation' })])
    expect(patches).toEqual([{ id: 'wizard_t1', body: { title: 'Archive navigation' } }])
    const db = new DatabaseSync(statePath, { readOnly: true })
    expect((db.prepare('SELECT title FROM sessions WHERE id = ?').get('wizard_mine') as any).title).toBe('My very long owner title that I typed on purpose myself')
    db.close()
    expect((await list()).title).toBe('Archive navigation')
  })

  it('tells the next run the current title', async () => {
    const { origin, runs } = await fixture()
    const sent = await fetch(`${origin}/wizard/hermes/v1/runs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: 'wizard_t1', input: 'hi' }) })
    expect(sent.ok).toBe(true)
    expect(String(runs[0].instructions)).toContain('This thread is currently titled “Review 0xMovez post on X”.')
  })
})

// Real Service HTTP routes; disposable synthetic runtimes, never existing owner agents.
describe('project-title runtime parity', () => {
  for (const kind of kinds) {
    it(`delivers and applies the same project rule on ${kind}`, async () => {
      const s = await scene(kind)
      try {
        const created = await s.request('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'wizard_parity', source: 'wizard-mobile' }) })
        expect(created.status).toBe(201)
        await serverChecks['automatic-titles'](s)
      } finally { await s.close() }
    })
  }
})
