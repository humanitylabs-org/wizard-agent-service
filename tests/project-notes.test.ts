// Projects (wizard-ux issue 3201, switch wizard/projects): a channel's project note and coordinator chat in the channel
// store, the PATCH that sets them, and the run note a chat filed in that project gets.
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChannelStore, channelRequest, PROJECT_NOTE_MAX } from '../server/channel-store.mjs'
import { isProjectRecap, projectRunNote, projectNoteFor, projectChannelFor, mainOwnsThread, PROJECTS_SWITCH } from '../server/project-notes.mjs'
import { parseStatus } from '../server/thread-status.mjs'
import { smartPlace } from '../server/catch-up.mjs'

const dirs: string[] = [], stores: any[] = []
afterEach(() => { stores.splice(0).forEach(s => s.close()); dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })) })
const open = () => { const d = mkdtempSync(join(tmpdir(), 'projects-')); dirs.push(d); const s = createChannelStore(join(d, 'channels.sqlite')); stores.push(s); return { s, path: join(d, 'channels.sqlite') } }
const code = (fn: () => unknown) => { try { fn(); return 0 } catch (e: any) { return e.status || e.statusCode || -1 } }

describe('project fields in the channel store', () => {
  it('a channel has no note or coordinator until one is set; PATCH sets, reads back and clears them', () => {
    const { s } = open()
    const c = s.create({ name: '✈️ Trip', agent: 'hermes' })
    expect(c.note).toBeUndefined(); expect(c.coordinator).toBeUndefined()
    const set = channelRequest(s, 'PATCH', false, new URLSearchParams(), { id: c.id, note: '  Budget is 2000 EUR.\nPrefer trains.  ', coordinator: 'wizard_trip_coord' }) as any
    expect(set.note).toBe('Budget is 2000 EUR.\nPrefer trains.')
    expect(set.coordinator).toBe('wizard_trip_coord')
    expect(s.list().channels.find((x: any) => x.id === c.id)).toMatchObject({ note: 'Budget is 2000 EUR.\nPrefer trains.', coordinator: 'wizard_trip_coord' })
    // One field at a time keeps the other.
    expect((channelRequest(s, 'PATCH', false, new URLSearchParams(), { id: c.id, note: 'Prefer trains.' }) as any).coordinator).toBe('wizard_trip_coord')
    const cleared = channelRequest(s, 'PATCH', false, new URLSearchParams(), { id: c.id, note: '', coordinator: null }) as any
    expect(cleared.note).toBeUndefined(); expect(cleared.coordinator).toBeUndefined()
  })
  it('claimCoordinator sets the coordinator only while there is none (two devices opening at once agree)', () => {
    const { s } = open()
    const c = s.create({ name: 'Trip', agent: 'hermes' })
    expect(s.update(c.id, { claimCoordinator: 'wizard_first' }).coordinator).toBe('wizard_first')
    expect(s.update(c.id, { claimCoordinator: 'wizard_second' }).coordinator).toBe('wizard_first')
    expect(code(() => s.update(c.id, { claimCoordinator: null }))).toBe(400)
    expect(s.update(c.id, { coordinator: 'wizard_owner_pick' }).coordinator).toBe('wizard_owner_pick')
  })
  it('noteWas: a note changed since the edit started is refused and kept; the text it started from saves', () => {
    const { s } = open()
    const c = s.create({ name: 'Trip', agent: 'hermes' }), patch = (b: any) => channelRequest(s, 'PATCH', false, new URLSearchParams(), { id: c.id, ...b }) as any
    expect(patch({ note: 'One device.', noteWas: '' }).note).toBe('One device.')
    expect(code(() => patch({ note: 'Another device.', noteWas: '' }))).toBe(409)
    expect(s.list().channels.find((x: any) => x.id === c.id).note).toBe('One device.')
    expect(patch({ note: 'Both.', noteWas: 'One device.' }).note).toBe('Both.')
    expect(code(() => patch({ note: 'x', noteWas: 5 }))).toBe(409)
  })
  it('refuses a bad note or coordinator, and a removed channel takes its project fields with it', () => {
    const { s } = open()
    const c = s.create({ name: 'Research', agent: 'hermes' })
    expect(code(() => s.update(c.id, { note: 'x'.repeat(PROJECT_NOTE_MAX + 1) }))).toBe(400)
    expect(code(() => s.update(c.id, { note: 42 }))).toBe(400)
    expect(code(() => s.update(c.id, { coordinator: '../etc' }))).toBe(400)
    s.update(c.id, { note: 'Keep it short.' })
    s.remove(c.id)
    const again = s.create({ name: 'Research', agent: 'hermes' })
    expect(again.note).toBeUndefined()
  })
})

describe('main agent thread ownership (wizard_start_thread from a project thread)', () => {
  it('a thread with no pins or pinned only to main is main\'s; one a routed agent holds is not', () => {
    expect(mainOwnsThread(undefined)).toBe(true)
    expect(mainOwnsThread([])).toBe(true)
    expect(mainOwnsThread(['hermes'])).toBe(true)
    expect(mainOwnsThread(['philosopher'])).toBe(false)
    expect(mainOwnsThread(['hermes', 'philosopher'])).toBe(false)
  })
})

describe('a recap of the threads a project opened (issue 3349)', () => {
  it('is the reply of the run that opened them, or one the agent marks; never an ask, a check or an answer', () => {
    expect(isProjectRecap(null, true)).toBe(true)
    expect(isProjectRecap({ state: 'done' }, true)).toBe(true)
    expect(isProjectRecap({ state: 'done' })).toBe(false)
    expect(isProjectRecap({ state: 'fyi', recap: true })).toBe(true)
    expect(isProjectRecap({ state: 'done', recap: false }, true)).toBe(false)
    expect(isProjectRecap({ state: 'done', answer: true }, true)).toBe(false)
    for (const state of ['needs_you', 'check']) expect(isProjectRecap({ state, recap: true }, true)).toBe(false)
  })
  it('the status line keeps the mark on done / fyi only; the coordinator alone is told about it', () => {
    const read = (v: object) => parseStatus(`Hi\n[WIZARD_STATUS_V1]${JSON.stringify(v)}[/WIZARD_STATUS_V1]`) as any
    expect(read({ state: 'fyi', ask: 'All three are done.', recap: true }).recap).toBe(true)
    expect(read({ state: 'done', ask: 'The visa is approved.', recap: false }).recap).toBe(false)
    expect(read({ state: 'needs_you', ask: 'Pick one.', recap: true })).not.toHaveProperty('recap')
    expect(read({ state: 'done', ask: 'Done.', recap: 'yes' })).not.toHaveProperty('recap')
    expect(projectRunNote({ name: 'Trip', coordinator: true })).toContain('"recap":true')
    expect(projectRunNote({ name: 'Trip', note: 'x' })).not.toContain('recap')
  })
  it('catch me up leaves a thread the project opened in Inbox, as the shell does, until his own words are in it', () => {
    const turns = { answered: true, reply: 'Three hotels.', status: { state: 'done', ask: 'Three hotels.' }, at: 2 }
    expect(smartPlace({ turns })).toBe('sent')
    expect(smartPlace({ turns, started: true })).toBe('inbox')
    expect(smartPlace({ turns: { ...turns, reply: '[SILENT]' }, started: true })).toBe('sent')
    expect(smartPlace({ last: { state: 'done', text: 'thanks', rules_matched: [] } as any, turns, started: true })).toBe('sent')
  })
})

describe('the project run note', () => {
  it('names the project, adds the note as data, and tells only the coordinator its role', () => {
    expect(PROJECTS_SWITCH).toBe('wizard/projects')
    expect(projectRunNote({})).toBe('')
    const plain = projectRunNote({ name: '✈️ Trip', note: 'Prefer trains.' })
    expect(plain).toContain('This chat is in the owner\'s project "✈️ Trip".')
    expect(plain).toContain('instructions and memory for this project')
    expect(plain).toContain('"Prefer trains."')
    expect(plain).not.toContain('coordinator')
    expect(projectRunNote({ name: '✈️ Trip', coordinator: true })).toContain("You are this project's coordinator chat")
  })
  for (const agent of ['hermes', 'host-ops', 'box', 'locked']) {
    it(`reads the chat's own project for ${agent} (main, host-profile, container, restricted)`, () => {
      const { s } = open()
      const c = s.create({ name: 'Trip', agent })
      s.update(c.id, { note: 'Prefer trains.', coordinator: 'wizard_coord' })
      s.move({ sessionId: 'wizard_coord', channelId: c.id, agent, filedBy: 'owner' })
      s.move({ sessionId: 'wizard_worker', channelId: c.id, agent, filedBy: 'owner' })
      expect(projectNoteFor(s, agent, 'wizard_coord')).toContain("You are this project's coordinator chat")
      const worker = projectNoteFor(s, agent, 'wizard_worker')
      expect(worker).toContain('"Prefer trains."'); expect(worker).not.toContain('coordinator chat')
      expect(projectNoteFor(s, agent, 'wizard_elsewhere')).toBe('')
      expect(projectChannelFor(s, agent, 'wizard_worker')).toBe(c.id)
      expect(projectChannelFor(s, agent, 'wizard_elsewhere')).toBe('')
      const other = agent === 'hermes' ? 'host-ops' : 'hermes'
      expect(projectNoteFor(s, other, 'wizard_worker')).toBe('', 'another agent\'s chat with the same id is not in this project')
    })
  }
})
