// AI Look up: a model's answer made plain (issue 1027). A format or length miss is tidied, never a reason to throw away
// an answer the owner has already read: markdown, list and source markers and links go, lines join into one paragraph,
// and a long answer ends at its last full sentence inside the limits.
export const MAX_ANSWER_CHARS = 700
export const MAX_ANSWER_WORDS = 70
// More than any answer the limits can keep; also bounds the work below on a runaway answer.
const MAX_RAW = 4000

const LIST = /^\s*(?:[*\-•+]|\d{1,2}[.)])\s+/u
const HEADING = /^\s*(?:#{1,6}\s+\S.*|\*\*(?:[^\s*]+\s+){0,7}[^\s*]*[^\s*.!?]\*\*:?)\s*$/u
const RULE = /^\s*(?:```.*|~~~.*|(?:[-*_]\s*){3,})$/u
const ENDED = /[.!?…:;,。!?][”"'’)\]]*$/u
const ABBREVIATION = /(?:^|[\s("“])(?:\p{Lu}|dr|mr|mrs|ms|st|prof|vs|etc|e\.g|i\.e|inc|jr|sr|ca?|approx|(?:\p{Lu}\.)+\p{Lu})\.$/iu

const wordCount = (text) => text.split(/\s+/u).filter(Boolean).length
const fits = (text) => text.length <= MAX_ANSWER_CHARS && wordCount(text) <= MAX_ANSWER_WORDS

// A bare web address, with the label or brackets that only introduced it.
const ADDRESS = String.raw`(?:\(\s*)?(?:\b(?:sources?|see|link)\s*:?\s*)?<?https?:\/\/[^\s<>)\]]*[^\s<>)\].,;:!?]>?(?:\s*\))?`
const ADDRESS_ONLY = new RegExp(`([.!?])\\s+${ADDRESS}\\.?(?=\\s|$)`, 'giu')
const ADDRESSES = new RegExp(`\\s*${ADDRESS}`, 'giu')

function inline(text) {
  return text
    .replace(/!?\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/gu, '$1')
    .replace(ADDRESS_ONLY, '$1') // a sentence that is nothing but an address
    .replace(ADDRESSES, '')
    .replace(/https?:\/\//giu, '')
    // Source markers: [2], [N1], [T1] (issues 988 and 996).
    .replace(/\s*\[[NT]?\d+\]/gu, '')
    .replace(/\*\*|```/gu, '')
    .replace(/(^|[\s(“"])\*(?=\S)([^*\n]*\S)\*(?=[\s).,;:!?”"]|$)/gu, '$1$2')
    .replace(/`([^`\n]*)`/gu, '$1')
}

/** One paragraph out of the answer's lines: headings and rules go, list items read as clauses of one sentence. */
function oneParagraph(value) {
  const lines = value.split(/\r?\n/u).filter((line) => !RULE.test(line))
  const body = lines.filter((line) => !HEADING.test(line))
  let out = ''
  let listed = false
  let gap = false
  for (const line of body.some((row) => row.trim()) ? body : lines) {
    if (!line.trim()) { gap = true; continue }
    const item = LIST.test(line)
    const text = inline(line.replace(/^\s*>+\s?/u, '').replace(LIST, '').replace(/^\s*#{1,6}\s+/u, '')).trim()
    if (!text) continue
    if (out && !ENDED.test(out)) {
      if (item) out += listed ? ';' : ':'
      else if (listed || gap) out += '.'
    }
    out += `${out ? ' ' : ''}${text}`
    listed = item
    gap = false
  }
  if (listed && out && !ENDED.test(out)) out += '.'
  return [...out].map((char) => (char.charCodeAt(0) < 32 ? ' ' : char)).join('').replace(/\s+/gu, ' ').trim()
}

/** The text up to its last full sentence inside the limits, or ''. */
function fullSentences(text) {
  let kept = ''
  for (const end of text.matchAll(/[.!?…]+["'”’)\]]*(?=\s|$)|[。!?]/gu)) {
    const upTo = text.slice(0, end.index + end[0].length)
    if (!fits(upTo)) break
    const next = text.slice(upTo.length).trimStart()
    if (ABBREVIATION.test(upTo) && next || /^\p{Ll}/u.test(next)) continue
    kept = upTo
  }
  return kept
}

/**
 * The answer as one plain paragraph inside the limits, or '' when nothing is left. `partial`: the answer never finished,
 * so only its full sentences count.
 */
export function plainAnswer(value, { partial = false } = {}) {
  const raw = String(value ?? '')
  const text = oneParagraph(raw.slice(0, MAX_RAW))
  if (fits(text) && !partial && raw.length <= MAX_RAW) return text
  const whole = fullSentences(text)
  if (partial || fits(text) || whole.length >= 12) return whole
  // One endless sentence (or a bare "Yes." before one): end on a word.
  const head = text.split(' ').slice(0, MAX_ANSWER_WORDS).join(' ').slice(0, MAX_ANSWER_CHARS - 1)
  const space = head.lastIndexOf(' ')
  return `${(head.length === MAX_ANSWER_CHARS - 1 && space > 0 ? head.slice(0, space) : head).replace(/[\s,;:]+$/u, '')}…`
}
