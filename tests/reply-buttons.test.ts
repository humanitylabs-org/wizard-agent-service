import { describe, it, expect } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { scene, post, kinds } from '../qa/agent-parity/fixture.mjs'
import { REPLY_BUTTONS_INSTRUCTIONS, replyButtonsNote } from '../server/reply-buttons.mjs'

// Tap-to-answer buttons inside agent replies (wizard-ux issue 1889, on for everyone; the Look-file switch
// wizard/reply-buttons was removed). The actual upstream run of the main agent and of every routed kind
// (host-profile, container, restricted) carries the one buttons note, whatever an older Look file still says.
const NAMED_ROW_RULES = ['directly under the item or question it decides, never collected together at the end of the reply', 'One decision per group', 'never "Item 1", "Q2"', 'Labels say the outcome', '"Turn it on" / "Drop it" / "Test first"', 'make sense on its own', '("All four") instead of repeating identical rows']
const runs = (s: any) => s.seen.filter((r: any) => r.method === 'POST' && r.path.endsWith('/v1/runs'))
// An older shell may still have saved the removed switch in the Look file: it changes nothing now.
const look = (s: any, on: boolean | null) => {
  const dir = join(s.root, 'Pages', 'wizard-look'); mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'look.json'), JSON.stringify({ version: 1, skin: null, tweaks: on === null ? {} : { 'wizard/reply-buttons': { on, at: Date.now() } } }))
}

describe('reply buttons: every agent is told, no switch', () => {
  it('the note names the marker, 1 to 6 buttons, and the taps message', () => {
    for (const part of ['[WIZARD_BUTTONS_V1]{"group":', '"buttons":[{"id":', '1 to 6 buttons', 'Tapped Turn it on · Smart inbox switch', '[WIZARD_TAPS_V1]', 'arrive together']) expect(REPLY_BUTTONS_INSTRUCTIONS).toContain(part)
  })
  it('every row explains itself: one named group directly under its item, outcome labels, a two-item example (issue 696)', () => {
    for (const rule of NAMED_ROW_RULES) expect(REPLY_BUTTONS_INSTRUCTIONS).toContain(rule)
    // The example: two items, each followed by its own group, not the groups stacked at the end.
    const lines = REPLY_BUTTONS_INSTRUCTIONS.split('\n')
    const at = lines.indexOf('Example with two items, each followed by its own group:')
    expect(at).toBeGreaterThan(-1)
    const ex = lines.slice(at + 1, at + 5)
    expect(ex.map(l => l.startsWith('[WIZARD_BUTTONS_V1]'))).toEqual([false, true, false, true])
    const groups = ex.filter(l => l.startsWith('[WIZARD_BUTTONS_V1]')).map(l => JSON.parse(l.slice('[WIZARD_BUTTONS_V1]'.length, -'[/WIZARD_BUTTONS_V1]'.length)))
    expect(groups.map(g => g.group)).toEqual(['Smart inbox switch', 'Typed messages go quiet'])
    for (const g of groups) for (const b of g.buttons) expect(b.label).not.toMatch(/^(yes|no|approve|decline)$/i)
    expect(replyButtonsNote()).toBe(REPLY_BUTTONS_INSTRUCTIONS)
  })
  it('a recommended option may be marked primary, at most one, never by position (wizard-ux issue 3231)', () => {
    for (const part of ['"primary":true', 'at most one per group', 'Leave it out when the options are equal', 'never mark a button just because it comes first']) expect(REPLY_BUTTONS_INSTRUCTIONS).toContain(part)
  })
  it('one round of decisions at a time: buttons end the turn, wait for the answers, at most three groups, answers arrive as one form (issue 804)', () => {
    const note = REPLY_BUTTONS_INSTRUCTIONS
    expect(note).toContain('A reply that contains buttons ends your turn')
    expect(note).toContain('Wait for the owner\'s answers to that reply before you raise any new decision')
    expect(note).toContain('never put a question that depends on an earlier answer alongside it: it goes in the next round')
    expect(note).toContain('At most three button groups per reply')
    expect(note).toContain('arrive together, as one message, once every group in your reply is answered, or when the owner sends only some of them')
    expect(note).not.toContain('several taps a few seconds apart arrive together')
    // The note's own example stays within its rule.
    expect((note.match(/^\[WIZARD_BUTTONS_V1\]/gm) || []).length).toBeLessThanOrEqual(3)
  })
  for (const kind of kinds) it(`main and routed runs alike / ${kind}`, async () => {
    const s: any = await scene(kind, ({ root }: any) => ({ pagesRoot: join(root, 'Pages'), pagesGitDir: join(root, 'pages-history.git'), pagesWatch: false }))
    try {
      let n = 0
      const send = async (input: string) => {
        const id = `wizard_buttons_${++n}`, before = runs(s).length // a fresh thread each time: the last run may still be going
        expect((await s.request('/api/sessions', post({ id, source: 'wizard-mobile', hidden: true }))).status).toBe(201)
        expect((await s.request('/v1/runs', post({ session_id: id, input }))).status).toBe(202)
        expect(runs(s).length).toBe(before + 1)
        return String(runs(s).at(-1).body.instructions || '')
      }
      const plain = await send('no Look file')
      expect(plain).toContain(REPLY_BUTTONS_INSTRUCTIONS)
      for (const rule of NAMED_ROW_RULES) expect(plain).toContain(rule)
      look(s, false)
      expect(await send('an old saved off')).toContain(REPLY_BUTTONS_INSTRUCTIONS)
      look(s, null)
      expect(await send('Look file without it')).toContain(REPLY_BUTTONS_INSTRUCTIONS)
    } finally { await s.close() }
  }, 30_000)
})
