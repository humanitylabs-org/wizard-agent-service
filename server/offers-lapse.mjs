// Offers lapse (issue 898, owner switch `wizard/offers-lapse`, off by default; James, 9 Dec 2026: "it's really annoying
// to have something marked need me that I have to actively say, I don't want to do this when we're clearly working on
// something else in that thread").
//
// The owner's own asks (and blockers on them) carry forward until they are done. Offers the agent raised itself
// ("want me to…", "tap X to get…") lapse as soon as the owner's next message is about something else:
//   - the contract (OFFERS_INSTRUCTIONS, added to the Thread tracker's instructions) tells the agent to tag them
//     `"origin":"offer"` and to let them go instead of restating them;
//   - the tracker ledger (thread-items.mjs lapseOffers) lapses an open offer that the next final reply after an owner
//     message does not move on (not listed, or restated unchanged), and keeps it lapsed when it is restated later;
//   - the list row (projectClosedAsks) never stays Needs you on an ask that is lapsed or that the owner marked done.
// With the switch off none of this runs: agents are not told about `origin`, nothing lapses and rows are unchanged.

import { sameAsk } from './owner-done.mjs'

export const OFFERS_LAPSE_SWITCH = 'wizard/offers-lapse'

export const OFFERS_INSTRUCTIONS = 'Offers lapse. Two kinds of ask: the owner\'s own asks (and blockers on them) carry forward until they are done, exactly as above. Offers you raised yourself (an optional extra, draft or next step: "want me to…", "tap X to get…", "I can also…") are not the owner\'s asks: give each such item "origin":"offer". An offer lapses as soon as the owner\'s next message is about something else: in that reply list it once as done (it lapsed), then never restate it, never ask it again and never keep the thread status or the item at needs_you for it. A lapsed offer is not an unlisted open ask and is never restated. Only when the owner takes an offer up (or brings it up again) does it become his ask.'

const itemText = item => String(item?.ask || item?.title || '')
const clip = (value, max) => {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text
}

/** Ledger items the owner is done with: offers that lapsed, asks he marked done and asks a done reply settled (issue
 *  983), all still done in the ledger. */
export function closedAsks(ledgerItems = []) {
  return (Array.isArray(ledgerItems) ? ledgerItems : []).filter(item => item && item.state === 'done' && (item.lapsed_at || item.owner_done_at || item.settled_at))
}

/** The row as the lists and the thread header show it once lapsed offers and owner-done asks are applied: a
 *  needs_you whose ask and open items are all closed carries no attention (the next open needs_you item of that
 *  reply takes its place), and no attention lists a closed item. Anything else is returned unchanged. */
export function projectClosedAsks(row, ledgerItems = []) {
  const attention = row?.wizard_attention
  if (!attention || typeof attention !== 'object') return row
  const closed = closedAsks(ledgerItems)
  if (!closed.length) return row
  const ids = new Set(closed.map(item => item.id))
  const isClosed = item => ids.has(item?.id)
  const textClosed = text => closed.some(item => sameAsk(item.ask, text) || sameAsk(item.title, text))
  const items = Array.isArray(attention.items) ? attention.items : []
  const open = items.filter(item => !isClosed(item))
  if (!['needs_you', 'check'].includes(attention.state)) {
    return open.length === items.length ? row : { ...row, wizard_attention: { ...attention, items: open } }
  }
  const askItem = items.find(item => sameAsk(itemText(item), attention.ask)) ?? (items.length === 1 ? items[0] : null)
  const covered = textClosed(attention.ask) || (!!askItem && isClosed(askItem)) || (items.length > 0 && !open.length)
  if (!covered) return open.length === items.length ? row : { ...row, wizard_attention: { ...attention, items: open } }
  const next = open.find(item => item !== askItem && (item.state ?? 'needs_you') === 'needs_you' && itemText(item))
  const { wizard_attention: _gone, ...rest } = row
  if (!next) return rest
  return { ...rest, wizard_attention: { state: 'needs_you', ask: clip(itemText(next), 140), items: open.filter(item => item !== askItem), ...(attention.subject ? { subject: attention.subject } : {}) } }
}
