// Issue 803: filing one chat taught a channel its whole subject, and the tagger then tagged hundreds of chats with it
// (WizardOS chats got Reports and Reminders). Each "Done when" case of the issue, plus James's 2 Dec rule: automatic
// tagging adds at most one tag per chat; extra tags come only from the owner.
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createChannelStore, SUBJECT_LEARN_MIN } from '../server/channel-store.mjs'
import { createSpaceFiling, subjectOwnerChannel } from '../server/thread-spaces.mjs'
import { createAutoTagger, MASS_TAG_MAX } from '../server/auto-tags.mjs'
import { cleanupChannelTags } from '../server/channel-tag-cleanup.mjs'

const dirs: string[] = [], stores: any[] = []
afterEach(() => { stores.splice(0).forEach(s => s.close()); dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })) })
const id = (n: number) => `wizard_17962000000${String(n).padStart(2, '0')}_cccccccccccc`
const TITLES = ['Messenger sync bug', 'Wisdom update hold', 'Release notes', 'Tracker card', 'Shell layout', 'Box update', 'Calendar drag', 'Voice reconnect', 'Mail search', 'Notes switch', 'Maps route', 'Music queue']

// The Service's own pieces, wired the way service.mjs wires them (spaceFiling.apply then autoTagger.apply).
function box() {
  const d = mkdtempSync(join(tmpdir(), 'one-filing-')); dirs.push(d)
  const path = join(d, 'channels.sqlite')
  const store = createChannelStore(path); stores.push(store); store.migrateTags()
  const wizardos = store.create({ name: 'WizardOS' }), reports = store.create({ name: '📊 Reports' }), reminders = store.create({ name: '⏰ Reminders' })
  const notes = store.create({ name: 'Notebook' }), content = store.create({ name: '🎬 Content' })
  const filing = createSpaceFiling(join(d, 'ui-preferences.json'), store, { agentFiling: true, tags: true })
  const log: string[] = []
  const tagger = createAutoTagger({ store: () => store, on: () => true, log: (l: string) => log.push(l) })
  // A list rebuild row (row given) or a fresh status line (row null).
  const apply = (thread: string, status: any, row: any = null) => { filing.apply('hermes', thread, status); tagger.apply('hermes', thread, status, row); tagger.flush() }
  const tagged = (channel: string, n = 12) => Array.from({ length: n }, (_, i) => id(i)).filter(t => store.tagsOf('hermes', t).includes(channel))
  return { d, path, store, filing, tagger, apply, tagged, log, wizardos, reports, reminders, notes, content }
}

describe('one filing teaches nothing (issue 803)', () => {
  it('filing one WizardOS chat into Reports tags no other WizardOS chat and adds no (Reports, wizardos) row', () => {
    const b = box()
    for (let n = 0; n < 12; n++) b.apply(id(n), { subject: 'WizardOS', channel: b.wizardos.id }, { title: TITLES[n] })
    expect(b.tagged(b.wizardos.id)).toHaveLength(12)
    // The owner files one into Reports (main channel) and tags another with Reminders.
    b.store.move({ sessionId: id(1), channelId: b.reports.id, agent: 'hermes', filedBy: 'owner' })
    b.store.addTag({ sessionId: id(2), channelId: b.reminders.id, agent: 'hermes', by: 'owner' }); b.tagger.learnOwner('hermes', id(2), b.reminders.id, true)
    // Several list rebuilds and fresh status lines later:
    for (let pass = 0; pass < 3; pass++) for (let n = 0; n < 12; n++) b.apply(id(n), { subject: 'WizardOS', channel: b.wizardos.id }, pass === 2 ? null : { title: TITLES[n] })
    expect(b.tagged(b.reports.id)).toEqual([id(1)])
    expect(b.tagged(b.reminders.id)).toEqual([id(2)])
    expect(b.store.channelSubjects(b.reports.id)).toEqual([])
    expect(b.store.channelSubjects(b.reminders.id)).toEqual([])
    // Owner-added tags stay as they are.
    expect(b.store.tagsOf('hermes', id(2))).toEqual([b.wizardos.id, b.reminders.id])
  })

  it('three WizardOS chats filed into Reports still do not teach Reports "wizardos": the WizardOS channel is named after it', () => {
    const b = box()
    for (let n = 0; n < 12; n++) b.apply(id(n), { subject: 'WizardOS' }, { title: TITLES[n] })
    for (const n of [0, 1, 2, 3]) b.store.move({ sessionId: id(n), channelId: b.reports.id, agent: 'hermes', filedBy: 'owner' })
    for (let n = 0; n < 12; n++) b.apply(id(n), { subject: 'WizardOS' }, { title: TITLES[n] })
    expect(subjectOwnerChannel('wizardos', b.reports.id, b.store.list({ agent: 'hermes' }).channels)?.id).toBe(b.wizardos.id)
    expect(b.store.channelSubjects(b.reports.id)).toEqual([])
    expect(b.tagged(b.reports.id)).toEqual([id(0), id(1), id(2), id(3)])
    // A lesson the old code wrote (one filing) no longer counts anywhere.
    b.store.learnSubject(b.reports.id, 'wizardos')
    b.apply(id(20), { subject: 'WizardOS', channel: b.reports.id })
    expect(b.store.tagsOf('hermes', id(20))).toEqual([b.wizardos.id])
  })

  it('a subject no channel is named after is learned only past the bar, and learning tags no existing chat', () => {
    const b = box()
    const garden = (n: number) => `Garden plan ${n}`
    for (let n = 0; n < 12; n++) b.apply(id(n), { subject: 'Gardening' }, { title: garden(n) })
    expect(b.tagged(b.notes.id)).toEqual([])
    // Owner files chats 0..2 into Notebook, one at a time; the lesson comes with the third.
    for (const n of [0, 1]) { b.store.move({ sessionId: id(n), channelId: b.notes.id, agent: 'hermes', filedBy: 'owner' }); b.apply(id(n), { subject: 'Gardening' }, { title: garden(n) }) }
    expect(b.store.channelSubjects(b.notes.id)).toEqual([])
    b.store.move({ sessionId: id(2), channelId: b.notes.id, agent: 'hermes', filedBy: 'owner' }); b.apply(id(2), { subject: 'Gardening' }, { title: garden(2) })
    expect(SUBJECT_LEARN_MIN).toBe(3)
    expect(b.store.channelSubjects(b.notes.id)).toEqual(['gardening'])
    // Learning retro-tags nothing: the next list rebuilds and the nightly pass leave the other chats alone.
    for (let n = 0; n < 12; n++) b.apply(id(n), { subject: 'Gardening' }, { title: garden(n) })
    b.tagger.sweep('hermes', Array.from({ length: 12 }, (_, n) => ({ id: id(n), title: garden(n), subject: 'Gardening', first: 'plan the beds' })))
    expect(b.tagged(b.notes.id)).toEqual([id(0), id(1), id(2)])
    // A chat whose status line arrives after the lesson gets it.
    b.apply(id(5), { subject: 'Gardening', title: garden(5) })
    expect(b.store.tagsOf('hermes', id(5))).toEqual([b.notes.id])
  })

  it('three filings are not enough when they are not most of that subject’s owner filings', () => {
    const b = box()
    for (let n = 0; n < 8; n++) b.apply(id(n), { subject: 'Gardening' }, { title: `Garden ${n}` })
    for (const n of [0, 1, 2, 3, 4]) b.store.move({ sessionId: id(n), channelId: b.content.id, agent: 'hermes', filedBy: 'owner' })
    for (const n of [5, 6, 7]) b.store.move({ sessionId: id(n), channelId: b.notes.id, agent: 'hermes', filedBy: 'owner' })
    for (let n = 0; n < 8; n++) b.apply(id(n), { subject: 'Gardening' }, { title: `Garden ${n}` })
    expect(b.store.channelSubjects(b.notes.id)).toEqual([])
    expect(b.store.channelSubjects(b.content.id)).toEqual(['gardening'])
    // The owner tag route counts the same way: 4 of 7 still holds it; 3 of 6 is not most.
    b.store.removeTag({ sessionId: id(3), channelId: b.content.id, agent: 'hermes', by: 'owner' }); b.tagger.learnOwner('hermes', id(3), b.content.id, false)
    expect(b.store.channelSubjects(b.content.id)).toEqual(['gardening'])
    b.store.removeTag({ sessionId: id(2), channelId: b.content.id, agent: 'hermes', by: 'owner' }); b.tagger.learnOwner('hermes', id(2), b.content.id, false)
    expect(b.store.channelSubjects(b.content.id)).toEqual([])
  })

  it('a lesson follows the chats: moving them out, or more filings elsewhere, takes it away (Codex review)', () => {
    const b = box()
    for (let n = 0; n < 6; n++) b.apply(id(n), { subject: 'Gardening' }, { title: `Garden ${n}` })
    for (const n of [0, 1, 2]) { b.store.move({ sessionId: id(n), channelId: b.notes.id, agent: 'hermes', filedBy: 'owner' }); b.apply(id(n), { subject: 'Gardening' }, { title: `Garden ${n}` }) }
    expect(b.store.channelSubjects(b.notes.id)).toEqual(['gardening'])
    // The owner moves all three to Content: Notebook keeps no evidence and no lesson.
    for (const n of [0, 1, 2]) { b.store.move({ sessionId: id(n), channelId: b.content.id, agent: 'hermes', filedBy: 'owner' }); b.apply(id(n), { subject: 'Gardening', ask: 'moved' }, { title: `Garden ${n}` }) }
    expect(b.store.channelSubjects(b.notes.id)).toEqual([])
    expect(b.store.channelSubjects(b.content.id)).toEqual(['gardening'])
    // Three more filed into Notebook: Content's 3 of 6 is no longer most, so its lesson goes; Notebook's 3 of 6 is not most either.
    for (const n of [3, 4, 5]) { b.store.move({ sessionId: id(n), channelId: b.notes.id, agent: 'hermes', filedBy: 'owner' }); b.apply(id(n), { subject: 'Gardening' }, { title: `Garden ${n}` }) }
    expect(b.store.channelSubjects(b.content.id)).toEqual([])
    expect(b.store.channelSubjects(b.notes.id)).toEqual([])
  })

  it('the agent’s add-tag route gives an untagged chat its one tag and refuses a second', () => {
    const b = box()
    b.apply(id(1), { subject: 'Life', title: 'Fence paint' })
    expect(b.store.tagsOf('hermes', id(1))).toEqual([])
    expect(b.tagger.agentTags('hermes', id(1), [b.notes.id, b.content.id])).toMatchObject({ added: [b.notes.id], refused: [{ channel: b.content.id, reason: 'the chat already has its tag; more come only from the owner' }] })
    expect(b.tagger.agentTags('hermes', id(1), [b.notes.id]).added).toEqual([b.notes.id])
    expect(b.store.tagsOf('hermes', id(1))).toEqual([b.notes.id])
    expect(b.tagger.runNote('hermes', id(1))).toContain('a chat that already has a tag gets no second one')
  })

  it('a chat gets one automatic tag, its main one; a learned cover never tags a chat whose subject has its own channel', () => {
    const b = box()
    b.store.learnCover(b.content.id, 'Wisdom')
    b.apply(id(1), { subject: 'WizardOS', title: 'Wisdom update hold' })
    expect(b.store.tagsOf('hermes', id(1))).toEqual([b.wizardos.id])
    // A chat that fits Reports by kind and Content by its subject: one tag, the subject's.
    b.apply(id(2), { subject: 'Content', channels: [b.reports.id, b.content.id] }, { title: 'Clips roundup', wizard_first_request: 'Give me a roundup of this week\u2019s clips' })
    expect(b.store.tagsOf('hermes', id(2))).toEqual([b.content.id])
  })

  it('a pass that would put one tag on more than a handful of chats writes none and logs', () => {
    const b = box()
    b.store.setCovers(b.notes.id, ['compost'])
    const rows = Array.from({ length: MASS_TAG_MAX + 3 }, (_, n) => ({ id: id(n), title: `Compost batch ${n}`, subject: 'Life', first: 'turn it' }))
    b.tagger.sweep('hermes', rows)
    expect(b.tagged(b.notes.id, rows.length)).toEqual([])
    expect(b.log.some(l => l.includes(`Notebook not tagged on ${rows.length} chats in one pass`))).toBe(true)
    // A handful is fine.
    b.tagger.sweep('hermes', rows.slice(0, MASS_TAG_MAX))
    expect(b.tagged(b.notes.id, rows.length)).toHaveLength(MASS_TAG_MAX)
  })

  it('the cleanup removes extra agent tags and the lessons the rule would not learn, only with --apply, keeping owner tags', () => {
    const b = box()
    b.store.addTag({ sessionId: id(1), channelId: b.wizardos.id, agent: 'hermes', by: 'agent' })
    b.store.addTag({ sessionId: id(1), channelId: b.reports.id, agent: 'hermes', by: 'agent' })
    b.store.addTag({ sessionId: id(1), channelId: b.reminders.id, agent: 'hermes', by: 'owner' })
    b.store.learnSubject(b.reports.id, 'wizardos'); b.store.learnCover(b.reports.id, 'WizardOS')
    const dry = cleanupChannelTags(b.path)
    expect(dry).toMatchObject({ applied: false, backup: '', extraTags: { count: 1, byChannel: { '📊 Reports': 1 } }, subjects: [{ channel: '📊 Reports', subject: 'wizardos', why: 'another channel is named after it' }], covers: [{ channel: '📊 Reports', phrase: 'WizardOS' }] })
    expect(b.store.tagsOf('hermes', id(1))).toEqual([b.wizardos.id, b.reports.id, b.reminders.id])
    const done = cleanupChannelTags(b.path, { apply: true })
    expect(existsSync(done.backup)).toBe(true)
    expect(b.store.tagsOf('hermes', id(1))).toEqual([b.wizardos.id, b.reminders.id])
    expect(b.store.channelSubjects(b.reports.id)).toEqual([])
    const db = new DatabaseSync(done.backup, { readOnly: true }); expect(db.prepare('SELECT COUNT(*) AS n FROM tags').get()).toEqual({ n: 3 }); db.close()
    expect(cleanupChannelTags(b.path).extraTags.count).toBe(0)
  })
})
