// An external drive for the owner's photos (wizard-os issue 1949): what the main agent may know, and a card for the chat.
//
// The App Manager writes `external-drive.json` into the Service's own home while its switch wizard/external-drive is on
// (wam/external_drive.py): whether this Wizard can set up drives, the USB drives, the photo library's size and the
// progress of the one job. The tool is offered only while that reading is fresh. It starts nothing and has no way to:
// offering a drive answers with a card line for the reply, and only the owner's own Review and PIN on that card, which
// go to the App Manager and not through this Service, erase or copy anything.
import { readFileSync } from 'node:fs'

export const EXTERNAL_DRIVE_FILE = 'external-drive.json'
const SCHEMA = 'wizard.external-drive/1'
const FRESH_MS = 20 * 60_000
const MAX_BYTES = 256 * 1024
const TOOL = {
  name: 'wizard_external_drive',
  description: '[WizardOS] Set up an external USB drive plugged into this Wizard (the box, not the phone or laptop) and copy the owner\'s photos to it. Call it with no arguments before you offer anything: it says whether this Wizard can do it, which drives are plugged in, how many photos are in Photos, and the progress of a running copy. To offer it, call it again with drive and action: it answers with one card line to put in your reply. You can\'t erase or copy yourself, and a yes in the chat starts nothing: only the owner can, with Review on that card and the owner PIN. Never ask for that PIN and never suggest SSH or a terminal for this.',
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: {
      drive: { type: 'string', maxLength: 32, description: 'The id of a drive from the answer without arguments.' },
      action: { type: 'string', enum: ['erase', 'copy'], description: 'erase: everything on the drive goes, it becomes one empty drive for Mac, Windows and Wizard. copy: add the newest photos to a drive this Wizard set up before, without erasing it.' },
      photos: { type: 'boolean', description: 'With erase: copy the photos right after. On unless false.' },
    },
  },
}
const gb = (n) => Math.round((Number(n) || 0) / 1e9 * 10) / 10
const answer = (value, isError = false) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], ...(isError ? { isError: true } : {}) })

function reading(path, now) {
  try {
    const raw = readFileSync(path, 'utf8')
    const doc = raw.length <= MAX_BYTES ? JSON.parse(raw) : null
    return doc?.schema === SCHEMA && Array.isArray(doc.drives) && now - Date.parse(doc.checked_at) < FRESH_MS ? doc : null
  } catch { return null }
}

const PHASES = {
  erasing: 'erasing the drive', copying: 'copying', checking: 'reading every copied file back', waiting: 'waiting for the drive to be plugged back in',
  done: 'done', failed: 'did not finish', interrupted: 'stopped in the middle of erasing, needs a new card', stopped: 'stopped by the owner',
}
const jobOf = (job) => ({
  drive: job.drive?.id, name: job.drive?.name, state: PHASES[job.phase] || 'unknown', photos: job.files ?? undefined, on_the_drive: job.files_done ?? undefined,
  read_back: job.checked ?? undefined, not_copied: job.not_copied ?? undefined, message: job.message || undefined,
  started_at: job.started ? new Date(job.started * 1000).toISOString() : undefined,
})

/** Why there is nothing to copy, '' when there is. */
function noPhotos({ photos }) {
  if (!photos?.installed) return 'The Photos app is not installed. The owner gets it from the App Store, then turns on Photos › Phone backup.'
  if (photos.readable === false) return 'The photo library could not be read.'
  return photos.files ? '' : 'The library is empty. In the Wizard phone app the owner opens Photos and turns on Phone backup; the photos on the phone come here first.'
}

function state(doc) {
  if (!doc.able) return { can_set_up_drives: false, why: doc.why, next: 'Tell the owner why, and do not offer to set up a drive.' }
  const photos = doc.photos || {}
  return {
    can_set_up_drives: true,
    drives: doc.drives.map((d) => ({ id: d.id, name: d.name, serial_ends_in: d.serial_end || undefined, size_gb: gb(d.size), format: d.formats?.join(', ') || 'empty',
      opens_on_a_mac_now: Boolean(d.opens_on_mac), can_erase: Boolean(d.can_erase), set_up_by_this_wizard: Boolean(d.can_copy), ...(d.refused ? { refused: d.why } : {}) })),
    photos: noPhotos(doc) || { in_library: photos.files, gb: gb(photos.bytes) },
    ...(doc.job ? { last_job: jobOf(doc.job) } : {}),
    next: doc.drives.length ? 'To offer a drive, call this again with drive and action.' : 'No USB drive is plugged into the Wizard. Ask the owner to plug it into the box itself.',
    never: 'Originals are never deleted, in Photos or on the phone. Freeing space is a separate step the owner takes himself, only after a copy that is done.',
  }
}

function offer(doc, { drive, action, photos = true }, now) {
  if (!doc.able) return answer(`This Wizard can't set up drives: ${doc.why}`, true)
  const found = doc.drives.find((d) => d.id === drive)
  if (!found) return answer('No such drive is plugged in now. Call wizard_external_drive without arguments to see the drives.', true)
  if (found.refused || !found.can_erase) return answer(found.why || 'This drive can\'t be used.', true)
  if (action === 'copy' && !found.can_copy) return answer('Photos are only added to a drive this Wizard set up. This one would have to be erased first: offer erase, and say that everything on it goes.', true)
  const none = action === 'copy' || photos !== false ? noPhotos(doc) : ''
  if (none) return answer(`There are no photos to copy now. ${none}${action === 'erase' ? ' To set up the drive without photos, call this again with photos: false.' : ''}`, true)
  if (['erasing', 'copying', 'checking', 'waiting'].includes(doc.job?.phase)) return answer('This Wizard is still working on a drive. Its card shows the progress.', true)
  const id = [action, action === 'copy' || photos !== false ? 'photos' : 'only', drive, Math.floor(now / 1000)].join('.')
  return answer(`Put this line in your reply, on its own line, exactly as it is:\n[WIZARD_ACTION_V1]{"app":"external-drive","id":"${id}"}[/WIZARD_ACTION_V1]\nIt shows a card. Nothing has started. Tell the owner to tap Review on it; the card then shows the progress.`)
}

/** `mayUse(agentId)`: the main agent only. */
export function externalDriveTool({ path, mayUse, now = Date.now }) {
  return {
    list: (agentId) => (path && mayUse(agentId) && reading(path, now()) ? [TOOL] : []),
    call(name, args = {}, agentId) {
      if (name !== TOOL.name || !mayUse(agentId)) return undefined
      const doc = path ? reading(path, now()) : null
      if (!doc) return answer('There is no fresh reading of the drives. Either the owner has not turned on Settings › Try new features › Set up an external drive, or the App Manager is just restarting: if it is on, try again in a minute.', true)
      const { drive, action, photos } = args ?? {}
      if (Object.keys(args ?? {}).some((key) => !Object.hasOwn(TOOL.inputSchema.properties, key)) || (photos !== undefined && typeof photos !== 'boolean')) return answer('Those arguments don\'t fit. Use drive, action and photos.', true)
      if (drive === undefined && action === undefined) return answer(state(doc))
      if (typeof drive !== 'string' || !['erase', 'copy'].includes(action)) return answer('To offer a drive, pass both drive and action (erase or copy).', true)
      return offer(doc, { drive, action, photos }, now())
    },
  }
}
