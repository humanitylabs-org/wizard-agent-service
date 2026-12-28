// The box's disk for agents (wizard-app-manager issue 1887): how full it is and what uses the space, read-only.
//
// The App Manager writes `disk-space.json` into the Service's own home every few minutes while its switch
// wizard/disk-space is on (wam/disk_space.py) and removes it when the switch goes off, so the tool is offered only while
// there is a fresh reading (one a restore brought back is not). An agent sees the names of what it may use anyway: other apps and, without the shared files, the owner's files are added up nameless.
import { readFileSync } from 'node:fs'

const TOOL = {
  name: 'wizard_disk',
  description: "[WizardOS] How full this Wizard's disk is, the biggest folders, and what the last automatic cleanup cleared. Read-only. Use it when the owner asks about storage or disk space, and for a storage line in a report; never guess from your own folder's size.",
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
}
const SCHEMA = 'wizard.disk-space/1'
const MAX_BYTES = 256 * 1024
const FRESH_MS = 3600_000
const gb = (n) => Math.round((Number(n) || 0) / 1024 ** 3 * 10) / 10
const list = (value) => (Array.isArray(value) ? value.filter((row) => row && typeof row === 'object' && typeof row.name === 'string') : [])

function reading(path, now) {
  try {
    const raw = readFileSync(path, 'utf8')
    const doc = raw.length <= MAX_BYTES ? JSON.parse(raw) : null
    return doc?.schema === SCHEMA && Number.isFinite(doc.percent) && now - Date.parse(doc.checked_at) < FRESH_MS ? doc : null
  } catch { return null }
}

/** `allowed(agentId)`: the app ids the agent may use, null for every app. `sharedFiles(agentId)`: whether it may read
 * the owner's files. */
export function diskTool({ path, allowed = () => new Set(), sharedFiles = () => false, now = Date.now }) {
  const rows = (doc, agentId) => {
    const apps = allowed(agentId), files = sharedFiles(agentId), sums = new Map()
    for (const row of list(doc.folders)) {
      const name = row.kind === 'app' ? (!apps || apps.has(row.app) ? row.name : 'Other apps')
        : row.kind === 'files' || row.kind === 'home' ? (files ? row.name : "The owner's files") : row.name
      sums.set(name, (sums.get(name) || 0) + (Number(row.bytes) || 0))
    }
    return [...sums].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, bytes]) => ({ name, gb: gb(bytes) }))
  }
  return {
    list: () => (path && reading(path, now()) ? [TOOL] : []),
    call(name, args = {}, agentId) {
      if (name !== TOOL.name) return undefined
      if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) return { isError: true, content: [{ type: 'text', text: 'wizard_disk takes no arguments.' }] }
      const doc = path ? reading(path, now()) : null
      if (!doc) return { isError: true, content: [{ type: 'text', text: 'There is no current disk reading on this Wizard.' }] }
      const cleaned = doc.cleaned
      return { content: [{ type: 'text', text: JSON.stringify({
        percent_used: doc.percent, total_gb: gb(doc.total_bytes), used_gb: gb(doc.used_bytes), free_gb: gb(doc.free_bytes),
        checked_at: doc.checked_at, owner_is_warned_at_percent: doc.warn_at,
        biggest: rows(doc, agentId), biggest_measured_at: doc.measured_at,
        ...(cleaned ? { last_cleanup: { at: cleaned.at, freed_gb: gb(cleaned.freed_bytes), cleared: list(cleaned.cleared).map((row) => row.name), not_cleared: list(cleaned.kept).map((row) => `${row.name}: ${row.reason}`) } } : {}),
      }) }] }
    },
  }
}
