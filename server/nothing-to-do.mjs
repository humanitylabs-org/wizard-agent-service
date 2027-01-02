// Issue 1106: an ask that says the owner has nothing to do, or that the work waits on a build, a release, another
// person or a later step, is an update (fyi), never needs_you, whatever state the agent wrote.
//
// Hiding a real ask is worse than showing an empty one, so this only says true when a whole phrase says so and nothing
// else in the text asks the owner for anything (a step, a reply word, a choice, a question, a sign-in). Unsure: false.

const AUX = "(?:is |are |was |'s |'re )?"
const HERE = '(?:else |more |new |further |left |right now |currently |here |at the moment |on your (?:side|end) |for you |from you |from your side )*'
const OWNER_VERB = '(?:do|decide|approve|review|answer|reply(?: to)?|act on|test|try|check|confirm|pick|choose|install|sign|worry about)'
// The rest of a "no need to ..." clause, up to a word that starts something new: what follows is read for a step.
const REST = '(?:(?! (?:just|but|only|instead|simply|then|otherwise|unless|until|except|and|so|once|after|when|if)\\b)[^.,;:!?()\\n])*'
// The owner has nothing to do.
const NOTHING = new RegExp([
  `\\bnothing ${HERE}${AUX}${HERE}(?:to ${OWNER_VERB}|(?:needed|required|necessary|expected)|for you|from you|on your (?:side|end))\\b`,
  '\\bnothing (?:that )?you (?:need|have) to do\\b',
  '\\bnothing yet(?= *(?:$|[.,;:!?()]))',
  `\\bno (?:further |other |owner |user )?(?:action|reply|response|answer|decision|input|approval|steps?) ${AUX}(?:yet |currently )?(?:needed|required|necessary|from you|for you|on your (?:side|end))\\b`,
  `\\bno need (?:for you )?to ${REST}`,
  `\\byou (?:do not|don't|needn't|need not)(?: (?:need|have))?(?: to)? (?:do|reply|answer|act|decide|approve|review|test|check|install|worry|touch|change|restart|reinstall|update|start|send|sign|wait)\\b${REST}`,
].join('|'), 'giu')

// The work waits on something that is not the owner. A plain "waiting for approval" may well be his: not listed.
const THING = '(?:build|release|version|update|deploy|deployment|publish|rollout|job|run|ci|tests?|checks?|helper|worker|server|service|import|export|download|upload|sync|index|backup|scan|render|image|fix|migration|upstream|vendor|supplier|support|team|bank|store|developer|maintainer|builder|queue|window|schedule|scheduled|next|later step|nightly|hourly|daily|weekly|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|them|him|her|someone|person|people)'
const WAITING = new RegExp(`\\b(?:waiting|waits) (?:on|for) (?:the |a |an |its |that |this )?(?:[\\w'-]+ ){0,2}?${THING}\\b`, 'iu')
// A name: a capital in the middle of a sentence ("Waiting on Glenn", "Waiting for Apple's review").
const WAITING_NAME = /\b[Ww]ait(?:ing|s) (?:on|for) (?!You|Your|I\b)\p{Lu}[\p{L}'-]+/u
const LATER = /\b(?:starts?|begins?|resumes?|continues?|follows)(?: \w+){0,2}? (?:after|once|when|as soon as)\b/iu

// Something only the owner can give, named without a verb. Checked for the "waiting" and "later" phrases, which do not
// say by themselves that he has nothing to do.
const OWNER_GIVES = /\b(?:you|your|yours|owner|owner's|user|user's|approv\w*|permission|consent|decision|choice|cho(?:ose|sen)|pick(?:ed)?|go-ahead|okay|ok|reply|answer|confirmation|confirmed|accepted|signature|signed|paid|payment|pass(?:word|code|key)|pin|code|credentials?|access|log-?ins?|log(?:ged)? in|sign(?:ed)?[ -]?in|scanned|pair(?:ed|ing)?|plugged|installed|tested|tried|restarted|reviewed|opened|connected|reconnected|switched|turned|enabled|allowed|granted|sent|filled|chosen|renewed|details?|address|number|name|photos?|uploaded|submitted|selected|charged|keys?|files?|unlock(?:ed)?|touch id|face id|qr)\b/iu
// "Once the box is unpacked": somebody has to do that, and it may be him. What a build does by itself is fine.
const DONE_BY_WHOM = /\b(?:is|are|be|been|gets?|once|when|after) (?!(?:finish|publish|releas|deploy|merg|complet|land|updat|fix|index|process|migrat|queu|schedul|plann|need)ed\b)\w+ed\b/iu
// ... unless the sentence says whose it is ("Waiting for Glenn's answer", "Waiting on Miguel to approve").
const SOMEONE_ELSES = /\b([Ww]ait(?:ing|s) (?:on|for)) (?!You|Your)\p{Lu}[\p{L}-]+(?:'s (?:approval|decision|choice|go-ahead|okay|ok|reply|answer|confirmation|signature)| to (?!be )\w+)/gu

const STEP = '(?:reply|answer|respond|say|tell|let|pick|choose|decide|approve|accept|confirm|sign|log|install|update|scan|tap|click|press|open|enter|send|pay|review|read|test|try|check|connect|reconnect|restart|reboot|plug|unplug|allow|grant|give|add|set|call|email|message|upload|share|download|buy|book|select|switch|turn|type|paste|unlock|renew|verify|provide|submit|merge|fill|free|clear|complete|invite|ask|write|go|use|visit|look|watch|listen|delete|remove|cancel|run|start|stop|schedule|move|rate|vote|order|return|charge|top|transfer|register|create|make|finish|authori[sz]e|enable|disable|link|pair|join|leave|record|take|put|get|bring|print|post|swap|replace|change|reset|retry|refresh|close|reopen|keep|mark|ship|back|dismiss|claim|reserve|upgrade|subscribe)'
// The rest of the text still asks for something.
const WANTS = new RegExp([
  '\\?',
  '\\b(?:reply|respond|answer|say|type) (?:with )?["\'“‘]?(?!is\\b|was\\b|needed\\b|required\\b|yet\\b)\\w',
  '\\byou(?:\'ll)? (?:need|must|should|have|still need|still have|can (?:approve|reply|pick|choose|accept|confirm|sign|decide))\\b',
  '\\b(?:until|once|after|when|before) you\\b',
  '\\bneeds? you(?:r)?\\b',
  '\\byour (?:call|decision|choice|approval|turn|ok|okay|answer|reply|go-ahead|input|help|confirmation|signature|password|review|move|yes)\\b',
  '\\b(?:waiting|waits) (?:on|for) (?:you|your)\\b',
  '\\b(?:except|other than|apart from|besides|beyond|aside from)\\b',
  '\\b(?:for|awaiting|needs?) (?:approval|review|a decision|sign-?off|confirmation)\\b',
  // A need or a step named inside a sentence: "the next step is to restart your phone", "a restart is needed".
  '\\b(?:needed|required|must|should|has to|have to|needs (?:a|an|to)|missing|next step|last step|(?:step|thing) (?:left|remains|remaining))\\b',
  `\\b(?:is|are|was|remains|left|have|time|try|remember|want) to ${STEP}\\b`,
  `(?<!\\b(?:will|'ll|can't|not) )\\b${STEP} (?:your|it|them)\\b`,
  '\\b(?:expired|failed|declined|locked out|signed out|logged out|access denied)\\b',
  '(?:^|\\W)(?:[a-z]|\\d)\\)? or (?:[a-z]|\\d)(?=$|\\W)',
].join('|'), 'iu')
// Many of those words are nouns too: "Update goes out tonight" is news, "Update the app" is a step.
const NEWS = "(?! (?:is|are|was|were|will|has|have|had|goes|starts?|begins?|runs?|ships?|lands?|continues?|follows?|comes?|arrives?|finishes|resumes?|happens?|stays?|still|in progress|after|once|when)\\b|'s\\b)"
const LEAD = '(?:(?:please|just|only|simply|then|now|next|so|and|but|or|first|instead|otherwise|to|when ready) )*'
const STEP_FIRST = new RegExp(`^${LEAD}${STEP}\\b${NEWS}`, 'iu')
const CLAUSES = /(?:[.:](?=\s|$)|[;!?,()\n–—]| - )\s*|\s(?=(?:but|just|only|then|so|otherwise|and|instead|unless|until)\s)/u

// "Nothing else needed, just a yes", "Nothing to do but the photo upload": what follows is the one thing he does owe.
const ONE_THING_LEFT = /\u0000[\s,;:.–—-]*(?:but|just|only|save for|bar)\b/iu

// No list of steps is ever complete ("Refresh the page", "Ship it when ready"), so every clause that is left must also
// read as news: somebody or something, then what it does. Anything else is taken for a step.
const DOES = "(?:is|are|was|were|isn't|aren't|will|won't|has|have|had|hasn't|does|did|doesn't|goes|starts|begins|runs|ships|lands|continues|follows|comes|arrives|finishes|resumes|happens|stays|works|waits|waiting|takes|keeps|gets|builds|installs|restarts|updates|checks|picks|sends|handles|went|started|landed|shipped|finished|arrived|passed|worked|came|running|building|underway|in progress|on its way)"
const NEWS_CLAUSE = new RegExp(`^(?:(?:and|but|then|so|because|since|as|while|until|once|after|when|if) )*(?:\\S+ (?:\\S+ ){0,7}?${DOES}\\b|(?:I|we|you|he|she|it|they|that|there|this|everything)'(?:s|ll|re|ve|m)\\b|(?:still |now |just )*waiting\\b|(?:I|we|he|she|it|they) \\w+)`, 'iu')
const AND_DOES = new RegExp(`^(?:(?:and|then|but|so) ${DOES}|starts|begins|continues|resumes|follows|lands|ships|runs|goes)\\b`, 'iu')
// Where, when or a stray word of the phrase itself: "yet", "on the server", "until Friday", "there is".
const ASIDE = /^(?:(?:there(?: is|'s| are)?|here|yet|now|right now|for now|still|currently|today|tonight|tomorrow|so far|at the moment|automatically|thanks|ok|okay|all (?:done|good|set)|(?:just )?an? (?:update|progress note|status note))(?: |$))*(?:(?:on|in|for|from|about|at|with|by|before|after|during|until|this|next) [\w' -]{1,40})?$/iu
const SUBORDINATE = /\s(?:when|once|after|if|until|unless|that|what|which|who|how|where|because|since|while|as)\s/iu
const readsAsNews = clause => {
  const text = clause.replaceAll('\u0000', ' ').replace(/\s+/gu, ' ').trim()
  const head = text.split(SUBORDINATE)[0]
  return ASIDE.test(text) || ASIDE.test(head) || NEWS_CLAUSE.test(head) || AND_DOES.test(head)
}

const asksForSomething = text => WANTS.test(text)
  || text.split(CLAUSES).some(clause => STEP_FIRST.test(clause.replaceAll('\u0000', ' ').trim()) || !readsAsNews(clause))

/** Does this ask tell the owner there is nothing for him to do (or that the work waits on something else)? */
export function nothingToDo(ask) {
  const text = String(ask ?? '').replace(/[’‘]/gu, "'").replace(/\s+/gu, ' ').trim()
  if (!text || text.endsWith('…')) return false // a clipped ask may have lost the step it ends with
  const rest = text.replace(NOTHING, ' \u0000 ')
  if (rest !== text) return !ONE_THING_LEFT.test(rest) && !DONE_BY_WHOM.test(rest) && !asksForSomething(rest)
  if (!WAITING.test(text) && !WAITING_NAME.test(text) && !LATER.test(text)) return false
  const others = text.replace(SOMEONE_ELSES, '$1 them')
  return !OWNER_GIVES.test(others) && !DONE_BY_WHOM.test(others) && !asksForSomething(others)
}

/** A status line's own ask. A line that also carries answer choices or a confirm gate waits on the owner all the same. */
export const nothingToDoStatus = value => value?.confirm !== true
  && !(value?.options && typeof value.options === 'object' && Object.keys(value.options).length)
  && nothingToDo(value?.ask ?? value?.line ?? value?.summary)

/** A tracker item: its ask says so, or its title does and its ask names no step either. */
export function nothingToDoItem(item) {
  const ask = String(item?.ask || item?.summary || '').trim()
  return ask ? nothingToDo(ask) || nothingToDo(`${item.title}. ${ask}`) && nothingToDo(item.title) : nothingToDo(item?.title)
}
