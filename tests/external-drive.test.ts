import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { externalDriveTool } from '../server/external-drive.mjs'

const AT = Date.parse('2026-12-31T12:00:00Z'), DRIVE = '53911693f9c70efe'
const drive = { id: DRIVE, name: 'SanDisk Extreme', serial_end: '949A', size: 1e12, formats: ['Mac (APFS)'], opens_on_mac: true, can_erase: true, can_copy: false }
const doc = (more = {}) => ({ schema: 'wizard.external-drive/1', checked_at: '2026-12-31T11:59:00Z', able: true, drives: [drive], photos: { installed: true, readable: true, files: 1200, bytes: 9e9 }, job: null, ...more })
let root: string, path: string, clock = AT
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'drive-')); path = join(root, 'external-drive.json'); clock = AT })
afterEach(() => rmSync(root, { recursive: true, force: true }))
const tool = () => externalDriveTool({ path, mayUse: (id: string) => id === 'main', now: () => clock })
const write = (value: unknown) => writeFileSync(path, JSON.stringify(value))
const call = (args = {}, agent = 'main') => tool().call('wizard_external_drive', args, agent) as any
const said = (args = {}) => JSON.parse(call(args).content[0].text)

it('is there only for the main agent, and only with a fresh reading', () => {
  expect(tool().list('main')).toEqual([])
  expect(call().isError).toBe(true)
  write(doc())
  expect(tool().list('main')).toHaveLength(1)
  expect(tool().list('scout')).toEqual([])
  expect(call({}, 'scout')).toBeUndefined()
  clock = AT + 3600_000
  expect(tool().list('main')).toEqual([])
  expect(call().isError).toBe(true)
  write('nonsense')
  expect(tool().list('main')).toEqual([])
})

it('says what this box can do before anything is offered', () => {
  write(doc())
  expect(said()).toMatchObject({ can_set_up_drives: true, drives: [{ id: DRIVE, size_gb: 1000, can_erase: true, set_up_by_this_wizard: false }], photos: { in_library: 1200, gb: 9 } })
  write(doc({ able: false, why: 'No password-free account.', drives: [] }))
  expect(said()).toEqual({ can_set_up_drives: false, why: 'No password-free account.', next: expect.stringContaining('do not offer') })
  expect(call({ drive: DRIVE, action: 'erase' })).toMatchObject({ isError: true })
})

it('answers an offer with a card line, never with a start', () => {
  write(doc())
  const text = call({ drive: DRIVE, action: 'erase' }).content[0].text
  expect(text).toContain(`[WIZARD_ACTION_V1]{"app":"external-drive","id":"erase.photos.${DRIVE}.${AT / 1000}"}[/WIZARD_ACTION_V1]`)
  expect(text).toContain('Nothing has started')
  expect(call({ drive: DRIVE, action: 'erase', photos: false }).content[0].text).toContain(`"erase.only.${DRIVE}`)
})

it('offers no drive that is gone, refused, unfit or in use', () => {
  write(doc())
  expect(call({ drive: 'other', action: 'erase' }).isError).toBe(true)
  expect(call({ drive: DRIVE, action: 'copy' }).content[0].text).toContain('erased first')
  write(doc({ drives: [{ ...drive, can_erase: false }] }))
  expect(call({ drive: DRIVE, action: 'erase' }).isError).toBe(true)
  write(doc({ drives: [{ ...drive, can_erase: false, refused: 'system', why: 'WizardOS runs from this drive.' }] }))
  expect(call({ drive: DRIVE, action: 'erase' })).toMatchObject({ isError: true, content: [{ text: 'WizardOS runs from this drive.' }] })
  for (const phase of ['erasing', 'copying', 'checking', 'waiting']) {
    write(doc({ job: { phase } }))
    expect(call({ drive: DRIVE, action: 'erase' }).isError).toBe(true)
  }
  write(doc({ job: { phase: 'done' } }))
  expect(call({ drive: DRIVE, action: 'erase' }).isError).toBeUndefined()
})

it('offers no copy when there is nothing to copy, and a drive without photos still', () => {
  for (const [photos, why] of [[{ installed: false }, 'not installed'], [{ installed: true, readable: false, files: 0 }, 'could not be read'], [{ installed: true, readable: true, files: 0 }, 'library is empty']] as const) {
    write(doc({ photos, drives: [{ ...drive, can_copy: true }] }))
    expect(said().photos).toContain(why)
    for (const action of ['erase', 'copy']) expect(call({ drive: DRIVE, action })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining(why) }] })
    expect(call({ drive: DRIVE, action: 'erase', photos: false }).isError).toBeUndefined()
  }
})

it('takes no other arguments', () => {
  write(doc())
  for (const args of [{ command: 'mkfs' }, { drive: DRIVE }, { action: 'erase' }, { drive: DRIVE, action: 'format' }, { drive: DRIVE, action: 'erase', photos: 'yes' }, { drive: DRIVE, action: 'erase', pin: '482913' }]) expect(call(args).isError).toBe(true)
})

it('reports the progress of a job in plain words', () => {
  write(doc({ job: { id: 'j', phase: 'checking', drive: { id: DRIVE, name: 'SanDisk Extreme' }, files: 1200, files_done: 1200, checked: 300, started: AT / 1000 } }))
  expect(said().last_job).toEqual({ drive: DRIVE, name: 'SanDisk Extreme', state: 'reading every copied file back', photos: 1200, on_the_drive: 1200, read_back: 300, started_at: '2026-12-31T12:00:00.000Z' })
})
