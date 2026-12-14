// Cloud switches (issue 949, DECISIONS no. 118, wizard-os docs/APP_SWITCHES.md "Cloud switches"): a Service feature
// that sends the owner's personal data to a model outside this box (the fast router: Tinfoil today, any provider
// tomorrow) runs only once the owner himself turned its switch on. Off by default on every box, existing ones too.
//
// The switches live in the owner's synced Look file (Pages/wizard-look/look.json, `tweaks[id] = {on, at}`), written
// only by the shell's owner-only Look sync. `at` is the shell's flip stamp: a real flip has at > 0, while a default,
// a preset or adopted older state is written with at 0 (wizard-ux web/core/look-sync.js). So only `on: true` with a
// flip stamp counts as the owner's own flip; anything else reads as off. Off means no model call at all: each
// feature falls back to what it did with no router (on the box, nothing sent).

/** Every Service cloud switch: what it sends and where (the declaration the shell catalog repeats). */
export const CLOUD_SWITCHES = Object.freeze({
  'wizard/cloud-result-reader': Object.freeze({
    sends: 'the end of every finished background task reply (it can quote mail, notes or meetings) and its run facts',
    to: 'the fast router model set in settings (Tinfoil today)',
  }),
  'wizard/cloud-alert-triage': Object.freeze({
    sends: 'borderline incoming app alerts: title, sender and a short snippet (e.g. a new mail)',
    to: 'the fast router model set in settings (Tinfoil today)',
  }),
  'wizard/cloud-auto-tags': Object.freeze({
    sends: 'the title and first message of chats it could not tag by their words alone',
    to: 'the fast router model set in settings (Tinfoil today)',
  }),
  'wizard/cloud-typed-guess': Object.freeze({
    sends: 'each first message you type in a new chat',
    to: 'the fast router model set in settings (Tinfoil today)',
  }),
})
export const RESULT_READER_CLOUD = 'wizard/cloud-result-reader'
export const ALERT_TRIAGE_CLOUD = 'wizard/cloud-alert-triage'
export const AUTO_TAGS_CLOUD = 'wizard/cloud-auto-tags'
export const TYPED_GUESS_CLOUD = 'wizard/cloud-typed-guess'

/** The owner's own flip of cloud switch `id` in his Look file text, or null: `{ at }` only when on with a flip stamp. */
export function ownerCloudFlip(lookText, id) {
  if (!Object.hasOwn(CLOUD_SWITCHES, id)) return null
  try {
    const look = typeof lookText === 'string' ? JSON.parse(lookText) : lookText
    const entry = look?.version === 1 ? look?.tweaks?.[id] : null
    return entry?.on === true && Number.isFinite(entry.at) && entry.at > 0 ? { at: entry.at } : null
  } catch { return null }
}

/**
 * `on(id)`: is cloud switch `id` on by the owner's own flip? Read from the Look file at most every `ttlMs` (one read
 * serves every switch); an unreadable or missing file reads as off.
 */
/** @param {{ readLook?: () => any, now?: () => number, ttlMs?: number }} [options] */
export function createCloudSwitches({ readLook, now = Date.now, ttlMs = 3000 } = {}) {
  let last = { at: -Infinity, text: null }
  return id => {
    const t = now()
    if (t - last.at >= ttlMs) {
      let text = null
      try { text = readLook?.() ?? null } catch { text = null }
      last = { at: t, text }
    }
    return Boolean(ownerCloudFlip(last.text, id))
  }
}

/** A router getter that answers only while cloud switch `id` is on by the owner's flip; off: null (no model call). */
export const gatedRouter = (cloudOn, id, router) => () => {
  if (!cloudOn(id)) return null
  try { return router() } catch { return null }
}
