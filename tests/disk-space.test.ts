import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { diskTool } from '../server/disk-space.mjs'

const GB = 1024 ** 3
const doc = {
  schema: 'wizard.disk-space/1', percent: 78, total_bytes: 100 * GB, used_bytes: 74 * GB, free_bytes: 21 * GB,
  checked_at: '2026-12-28T16:00:00Z', measured_at: '2026-12-28T15:00:00Z', warn_at: [75, 90],
  folders: [
    { name: 'Files: holiday.mp4', bytes: 25 * GB, kind: 'files' }, { name: 'App programs (Docker images)', bytes: 20 * GB, kind: 'system' },
    { name: 'Messenger (app data)', bytes: 9 * GB, kind: 'app', app: 'messenger' }, { name: 'Notes (app data)', bytes: 2 * GB, kind: 'app', app: 'notes' },
    { name: 'Home folder: Private', bytes: GB, kind: 'home' },
  ],
  cleaned: { at: '2026-12-28T15:00:00Z', freed_bytes: 6 * GB, cleared: [{ name: 'uv cache', bytes: 6 * GB }], kept: [{ name: 'npm cache', reason: 'in use' }] },
}
let root: string, path: string, clock = Date.parse('2026-12-28T16:05:00Z')
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'disk-')); path = join(root, 'disk-space.json') })
afterEach(() => rmSync(root, { recursive: true, force: true }))
const write = (value: unknown) => writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
const read = (tool: any, agent?: string) => JSON.parse(tool.call('wizard_disk', {}, agent).content[0].text)

it('is offered only while the App Manager leaves a reading', () => {
  const tool = diskTool({ now: () => clock, path })
  expect(tool.list()).toEqual([])
  expect(tool.call('wizard_disk', {}).isError).toBe(true)
  for (const bad of ['', '{', '[]', { ...doc, schema: 'other' }, { ...doc, percent: 'x' }]) { write(bad); expect(tool.list()).toEqual([]) }
  write(doc)
  expect(tool.list().map((t) => t.name)).toEqual(['wizard_disk'])
  expect(tool.call('wizard_disk', { path: '/' }).isError).toBe(true)
  const at = clock
  clock += 3600_000
  expect(tool.list()).toEqual([]) // the App Manager stopped reading, or a restore brought an old one back
  clock = at
  expect(tool.call('wizard_devices', {})).toBeUndefined()
})

it('gives the percentage, the biggest folders and the last cleanup', () => {
  write(doc)
  const got = read(diskTool({ now: () => clock, path, allowed: () => null, sharedFiles: () => true }))
  expect(got).toMatchObject({ percent_used: 78, total_gb: 100, used_gb: 74, free_gb: 21, checked_at: doc.checked_at })
  expect(got.biggest.map((r: any) => `${r.name} ${r.gb}`)).toEqual(['Files: holiday.mp4 25', 'App programs (Docker images) 20', 'Messenger (app data) 9', 'Notes (app data) 2', 'Home folder: Private 1'])
  expect(got.last_cleanup).toEqual({ at: doc.cleaned.at, freed_gb: 6, cleared: ['uv cache'], not_cleared: ['npm cache: in use'] })
})

it('names only the apps and files that agent may use', () => {
  write(doc)
  const got = read(diskTool({ now: () => clock, path, allowed: () => new Set(['notes']) }), 'helper')
  expect(got.biggest.map((r: any) => `${r.name} ${r.gb}`)).toEqual(["The owner's files 26", 'App programs (Docker images) 20', 'Other apps 9', 'Notes (app data) 2'])
  expect(JSON.stringify(got)).not.toMatch(/holiday|Private|Messenger/)
})
