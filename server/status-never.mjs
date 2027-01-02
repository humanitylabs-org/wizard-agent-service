// Per-agent status limits (issue 748): states an agent may never put on a thread. James, 29 Nov 2026: "Philosopher
// should never mark threads needs you, that's for the builder." Only the agent that builds and ships work asks the
// owner to act; a thinking partner ends with done, fyi or check and keeps any question in the reply text.
//
// agent.json: `"status": { "never": ["needs_you"] }`. Without a `status.never` list, an agent named Philosopher (id
// `philosopher`, or a label whose letters spell it, such as "🧠 Philosopher") gets ["needs_you"] on every install; an
// explicit list, even an empty one, wins. The main agent and every other agent keep the full contract.
//
// The Service enforces it whatever the model writes: the agent's status lines are rewritten where they enter the
// Service (its run and history reads, `demoteStatusResponse`), and every place that files a status (list rows, the
// agent inbox, the thread tracker) runs them through `demoteStatus` as well, so a state.db read or an older stored
// record never puts the thread on Needs you either.

const MARKER = /\[WIZARD_STATUS_V1\]\s*([\s\S]*?)\s*\[\/WIZARD_STATUS_V1\]/gu
const NEVER_STATES = new Set(['needs_you'])
const NONE = Object.freeze(new Set())
const NEVER_NEEDS_YOU = Object.freeze(new Set(['needs_you']))
const letters = value => String(value ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/gu, '')

/** The states this agent may never set (a Set; empty for the main agent and most agents). */
export function statusNever(agent) {
  if (!agent || typeof agent !== 'object' || agent.id === 'hermes') return NONE
  const listed = agent.status?.never
  if (Array.isArray(listed)) {
    const states = listed.map(s => String(s ?? '').trim().toLowerCase().replace(/[\s-]+/gu, '_')).filter(s => NEVER_STATES.has(s))
    return states.length ? new Set(states) : NONE
  }
  return letters(agent.id) === 'philosopher' || letters(agent.label) === 'philosopher' ? NEVER_NEEDS_YOU : NONE
}

export const neverNeedsYou = never => never instanceof Set && never.has('needs_you')

const stateOf = value => {
  const state = String(value ?? '').trim().toLowerCase().replace(/[\s-]+/gu, '_')
  return state === 'needs' || state === 'needsyou' || state === 'waiting' ? 'needs_you' : state
}

/** A status (normalized or raw) with needs_you made fyi and needs_you items made done. Same object when unchanged. */
export function demoteStatus(status, never) {
  if (!neverNeedsYou(never) || !status || typeof status !== 'object' || Array.isArray(status)) return status
  let out = status
  if (stateOf(status.state) === 'needs_you') out = { ...out, state: 'fyi' }
  if (status.confirm === true) { out = out === status ? { ...out } : out; delete out.confirm }
  if (Array.isArray(status.items) && status.items.some(item => stateOf(item?.state) === 'needs_you')) {
    out = { ...out, items: status.items.map(item => stateOf(item?.state) === 'needs_you' ? { ...item, state: 'done' } : item) }
  }
  return out
}

/** Text with every status marker demoted (same string when nothing changes). */
export function demoteStatusText(text, never) {
  if (!neverNeedsYou(never) || typeof text !== 'string' || !text.includes('[WIZARD_STATUS_V1]')) return text
  return text.replace(MARKER, (whole, json) => {
    let value
    try { value = JSON.parse(json) } catch { return whole }
    const next = demoteStatus(value, never)
    return next === value ? whole : `[WIZARD_STATUS_V1]${JSON.stringify(next)}[/WIZARD_STATUS_V1]`
  })
}

/** Every string inside a JSON-like value demoted. Returns the same value when nothing changed. */
export function demoteStatusDeep(value, never, depth = 0) {
  if (depth > 8) return value
  if (typeof value === 'string') return demoteStatusText(value, never)
  if (Array.isArray(value)) {
    let changed = false
    const out = value.map(item => { const next = demoteStatusDeep(item, never, depth + 1); if (next !== item) changed = true; return next })
    return changed ? out : value
  }
  if (value && typeof value === 'object') {
    let out = value
    for (const [key, item] of Object.entries(value)) {
      const next = demoteStatusDeep(item, never, depth + 1)
      if (next !== item) { if (out === value) out = { ...value }; out[key] = next }
    }
    return out
  }
  return value
}

/** A JSON response from the agent with its status lines demoted. Other responses (streams, errors) pass unchanged. */
export async function demoteStatusResponse(response, never) {
  if (!neverNeedsYou(never) || !response?.ok || !response.body) return response
  if (!String(response.headers.get('content-type') || '').includes('application/json')) return response
  const raw = Buffer.from(await response.arrayBuffer())
  let body = raw
  if (raw.includes('WIZARD_STATUS_V1')) {
    try {
      const parsed = JSON.parse(raw.toString('utf8'))
      const next = demoteStatusDeep(parsed, never)
      if (next !== parsed) body = Buffer.from(JSON.stringify(next))
    } catch { /* not JSON after all: pass the bytes on unchanged */ }
  }
  const headers = new Headers(response.headers)
  headers.delete('content-length'); headers.delete('content-encoding')
  return new Response(body, { status: response.status, statusText: response.statusText, headers })
}

// Status instructions without needs_you. Each pair is an exact sentence of STATUS_INSTRUCTIONS, its Smart inbox
// variant or ITEMS_INSTRUCTIONS (thread-status.mjs, thread-items.mjs); tests/status-never.test.ts fails when one of
// them no longer matches, so a changed contract can never quietly offer needs_you again.
export const NO_NEEDS_YOU_RULE = 'This agent never marks a thread needs_you: end every final reply with done, fyi or check, and keep any question for the owner in the reply text (state fyi).'
export const STATUS_NEVER_REWRITES = Object.freeze([
  ['{"state":"needs_you","ask":"Decide whether to ship the desks preview",', '{"state":"fyi","ask":"Three readings of the passage, and the one I lean to",'],
  ['needs_you (only when the user\'s request cannot move forward until they do one specific thing: decide, approve, reply, install, scan, or act; an optional next step or an idea you could pursue is not needs_you, use done or fyi; work waiting on a build, release, another person or a later step is fyi, never needs_you; an ask that says there is nothing to do is never needs_you; implementing requested work is never an optional next step), ', ''],
  ['needs_you (a blocker only: the work cannot move until the user decides, approves, answers an unclear instruction, or gives missing information, access or a step only they can take, or until you hear their judgment where it is the missing piece: a choice between options, taste only they can judge (look, feel, wording), or a real-device behaviour you could not verify yourself, asked only once the change is running where they will try it; if you have what you need to file, build or finish, do it now and never bounce it back; an optional next step or an idea you could pursue is not needs_you, use done or fyi; work waiting on a build, release, another person or a later step is fyi, never needs_you; an ask that says there is nothing to do is never needs_you; implementing requested work is never an optional next step), ', ''],
  ['an answer you need from the user is needs_you', 'a question for the user goes in the reply text (fyi)'],
  ['when you need the user\'s answer, use needs_you; ', 'a question for the user goes in the reply text (fyi); '],
  [', or use needs_you with one reply word that starts it ("Fix plan is ready. Reply build to implement it")', ', or use fyi and ask in the reply whether to start it'],
  ['For needs_you, first say what is waiting in everyday words, then the exact thing to do ("Phone update for everyone is ready. Reply ship to send it", "Two desk layouts to choose from. Pick A or B"); if the action is a reply word, the sentence says what that word does. ', ''],
  ['Use needs_you when the user has a concrete step to take now that moves their request along, even if a helper continues; say the helper continues in the reply text, not in the ask. ', 'When the user has a step to take, ask it in the reply text and use fyi. '],
  [' Never claim needs_you for something a running helper will replace.', ''],
  [', needs_you (the owner must decide, approve, try or do one thing), done', ', done'],
  ['otherwise as needs_you)', 'otherwise as done)'],
  ['(running, needs_you or blocked)', '(running or blocked)'],
  ['An item is needs_you only when there is one specific thing for the owner to do; its title and optional ask text must name that action (for example, \'Reply resend to send it\'); optional follow-ups are done. ', 'An item never waits on the owner: a step for the owner goes in the reply text and the item is done. '],
  ['"Reply <word> and I\'ll retry" or "I\'ll do X once you say so" is needs_you, never blocked.', '"Reply <word> and I\'ll retry" or "I\'ll do X once you say so" is done (ask it in the reply text), never blocked.'],
  ['must be needs_you (naming the word to reply, for example \'Reply go and I\'ll start it\') or done', 'must be done'],
])

/** Run instructions for an agent that may never use needs_you (unchanged text for every other agent). */
export function withStatusNever(text, never) {
  if (!neverNeedsYou(never) || typeof text !== 'string' || !text) return text
  let out = text
  for (const [from, to] of STATUS_NEVER_REWRITES) out = out.replaceAll(from, to)
  return `${out}\n\n${NO_NEEDS_YOU_RULE}`
}
