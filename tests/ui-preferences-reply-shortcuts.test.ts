import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { validateUiPreferences, sanitizeUiPreferences, patchUiPreferences, readUiPreferences, updateUiPreferences } from '../server/ui-preferences.mjs'

// wizard-ux issue 2186 (switch wizard/reply-shortcuts): the owner's reply shortcuts under the text selection menu, and
// the app Save sends selected words to, are kept on the box so every device shows the same list. Edits are item
// operations, so a phone and a computer editing at once never erase each other's change.
const DEFAULTS = [
  { id: 'expand', label: 'Expand', text: 'Expand on this.' },
  { id: 'clarify', label: 'Clarify', text: 'What do you mean here? Plain words, no internal references.' },
  { id: 'example', label: 'Example', text: 'Give me a concrete example.' },
]
const chipKey = (id: string) => ['replyShortcuts', id].join('/') // one chip's own key
const seed = { op: 'seed', key: 'replyShortcuts', items: DEFAULTS }
const withBox = (fn: (file: string) => void) => {
  const dir = mkdtempSync(join(tmpdir(), 'reply-shortcuts-'))
  try { fn(join(dir, 'prefs.json')) } finally { rmSync(dir, { recursive: true, force: true }) }
}

describe('replyShortcuts and saveTo ui preferences', () => {
  it('accept a list of chips and an app id, refuse anything else, and have no default', () => {
    for (const v of [[], DEFAULTS]) expect(validateUiPreferences({ replyShortcuts: v })).toEqual({ replyShortcuts: v })
    for (const v of [null, 'x', [{ id: 'a', label: 'A' }], [{ id: 'A b', label: 'A', text: 'x' }], [{ id: 'a', label: '', text: 'x' }],
      [{ id: 'a', label: 'x'.repeat(25), text: 'x' }], [{ id: 'a', label: 'A', text: 'x'.repeat(501) }], [{ id: 'a', label: 'A', text: 'line\u0000' }],
      [{ id: 'a', label: 'A', text: 'x', more: 1 }], [DEFAULTS[0], DEFAULTS[0]], Array.from({ length: 31 }, (_, i) => ({ id: `c${i}`, label: 'C', text: 'x' }))])
      expect(() => validateUiPreferences({ replyShortcuts: v })).toThrow('invalid_preferences')
    for (const v of ['', 'notes', 'mindfeed', 'wizard-notes', 'my_app.v2']) expect(validateUiPreferences({ saveTo: v })).toEqual({ saveTo: v })
    for (const v of [null, 'Notes', '../x', '-x', 'a'.repeat(65), 3]) expect(() => validateUiPreferences({ saveTo: v })).toThrow('invalid_preferences')
    expect(sanitizeUiPreferences({}).replyShortcuts).toBeUndefined()
    expect(sanitizeUiPreferences({}).saveTo).toBeUndefined()
  })

  it('seed fills an absent list once; a later seed never replaces what another device stored', () => withBox(file => {
    updateUiPreferences(file, { readyOrder: 'priority' })
    patchUiPreferences(file, { ops: [seed, { op: 'add', key: 'replyShortcuts', item: { id: 'counter', label: 'Counter', text: "What's the strongest counterpoint?" } }] })
    expect(readUiPreferences(file).replyShortcuts.map((c: any) => c.id)).toEqual(['expand', 'clarify', 'example', 'counter'])
    // The other device had not pulled: it seeds again, then removes Example. Counter stays.
    patchUiPreferences(file, { ops: [seed, { op: 'remove', key: 'replyShortcuts', item: 'example' }] })
    expect(readUiPreferences(file)).toMatchObject({ readyOrder: 'priority' })
    expect(readUiPreferences(file).replyShortcuts.map((c: any) => c.id)).toEqual(['expand', 'clarify', 'counter'])
  }))

  it('rename, move, add (idempotent) and reset to defaults', () => withBox(file => {
    patchUiPreferences(file, { ops: [seed, { op: 'set', key: chipKey('clarify'), item: { label: 'Huh?', text: 'Say that plainly.' } }] })
    expect(readUiPreferences(file).replyShortcuts[1]).toEqual({ id: 'clarify', label: 'Huh?', text: 'Say that plainly.' })
    patchUiPreferences(file, { ops: [seed, { op: 'move', key: 'replyShortcuts', item: 'example', items: ['expand'] }] })
    expect(readUiPreferences(file).replyShortcuts.map((c: any) => c.id)).toEqual(['example', 'expand', 'clarify'])
    patchUiPreferences(file, { ops: [seed, { op: 'move', key: 'replyShortcuts', item: 'example', items: [], after: ['clarify'] }] })
    expect(readUiPreferences(file).replyShortcuts.map((c: any) => c.id)).toEqual(['expand', 'clarify', 'example'])
    const add = { op: 'add', key: 'replyShortcuts', item: { id: 'c-1', label: 'Mine', text: 'My question.' } }
    patchUiPreferences(file, { ops: [seed, add] }); patchUiPreferences(file, { ops: [seed, add] })
    expect(readUiPreferences(file).replyShortcuts.filter((c: any) => c.id === 'c-1')).toHaveLength(1)
    // A rename or move of a chip another device removed changes nothing.
    patchUiPreferences(file, { ops: [seed, { op: 'remove', key: 'replyShortcuts', item: 'c-1' }, { op: 'set', key: chipKey('c-1'), item: { label: 'X', text: 'Y' } }, { op: 'move', key: 'replyShortcuts', item: 'c-1', items: ['expand'] }] })
    expect(readUiPreferences(file).replyShortcuts.map((c: any) => c.id)).toEqual(['expand', 'clarify', 'example'])
    patchUiPreferences(file, { ops: [{ op: 'remove', key: 'replyShortcuts', item: 'expand' }, { op: 'reset', key: 'replyShortcuts', items: DEFAULTS }] })
    expect(readUiPreferences(file).replyShortcuts).toEqual(DEFAULTS)
  }))

  it('a malformed operation is a 400 and writes nothing', () => withBox(file => {
    patchUiPreferences(file, { ops: [seed] })
    for (const bad of [{ op: 'add', key: 'replyShortcuts', item: { id: 'x', label: 'X' } }, { op: 'seed', key: 'replyShortcuts', items: [{ id: 'bad id', label: 'X', text: 'Y' }] },
      { op: 'set', key: chipKey('x'), item: { label: '', text: 'Y' } }, { op: 'move', key: 'replyShortcuts', item: 'x', items: ['BAD'] }, { op: 'front', key: 'replyShortcuts', items: [] }])
      expect(() => patchUiPreferences(file, { ops: [bad] })).toThrow('invalid_preferences')
    expect(readUiPreferences(file).replyShortcuts).toEqual(DEFAULTS)
  }))
})
