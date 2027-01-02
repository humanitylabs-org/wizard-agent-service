// Repairs (issue 1089): all a Machine Access agent can do to the box, whichever AI it runs on. One tool with the fixed
// commands of the host helper (ops/agent-runtime/agent_access.py REPAIRS). Commands that only look run at once. Every
// other one becomes a card in the chat and waits for the owner's own Approve on it; the agent has no way to say yes.
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { atomicStoreWrite } from './thread-reference.mjs'

const LOOK = ['doctor', 'apps', 'slots']
const ONE_APP = ['start', 'stop', 'restart', 'update']
const WHOLE_BOX = ['start-all', 'runtipi-restart']
const KEEP = 100
const WAIT_MS = 60 * 60_000
const ID = /^repair_[a-f0-9]{24}$/u
const APP = /^[a-z0-9][a-z0-9-]{0,62}$/u
export const isRepairId = (id) => ID.test(id)
const TOOL = {
  name: 'wizard_repair',
  description: '[WizardOS] Check and repair this Wizard with fixed commands. doctor, apps and slots only look and answer at once. start, stop, restart and update need app (an id from apps); start-all and runtipi-restart act on the whole box. Those change something, so they answer with a card for the owner: put its line in your reply and end your turn. Call it again with only request (the id) to read what came of it. There is no other way to change this machine.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {
    command: { type: 'string', enum: [...LOOK, ...ONE_APP, ...WHOLE_BOX] },
    app: { type: 'string', maxLength: 63 },
    request: { type: 'string', maxLength: 40, description: 'A repair you asked for before.' },
  } },
}
const text = (value, isError = false) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], ...(isError ? { isError: true } : {}) })
const refuse = (status, code) => Object.assign(new Error(code), { status, code })

/** `on()` = the access levels switch; `mayUse(agentId)` = a Machine Access agent; `run({ command, app })` = the helper;
 * `path` = where requests are kept ('' = memory). */
export function createRepairs({ on, mayUse, run, path = '', now = Date.now }) {
  let rows = []
  try { if (path && existsSync(path)) rows = JSON.parse(readFileSync(path, 'utf8')).repairs.filter((row) => ID.test(row?.id)) } catch { rows = [] }
  // The Service stopped while it ran: nobody saw the end, so it is not called done.
  for (const row of rows) if (row.status === 'running') Object.assign(row, { status: 'failed', output: 'The Agent Service restarted before this finished. Run doctor to see where it stands.' })
  const save = () => { rows = rows.slice(-KEEP); if (path) atomicStoreWrite(path, `${JSON.stringify({ schema: 1, repairs: rows })}\n`) }
  const fresh = (row) => { if (row.status === 'waiting' && now() - row.at > WAIT_MS) { row.status = 'expired'; save() } return row }
  const shown = ({ id, command, app, status, output }) => ({ id, command, ...(app ? { app } : {}), status, ...(output ? { output } : {}) })

  async function perform(row) {
    try {
      const done = await run({ command: row.command, ...(row.app ? { app: row.app } : {}) })
      Object.assign(row, { status: done.ok ? 'done' : 'failed', output: String(done.output || '').slice(-6000) })
    } catch (error) { Object.assign(row, { status: 'failed', output: `The box refused it: ${error?.code || 'repair_failed'}` }) }
    save()
  }

  return {
    list: (agentId) => (on() && mayUse(agentId) ? [TOOL] : []),
    async call(name, args = {}, agentId) {
      if (name !== TOOL.name) return undefined
      if (!on() || !mayUse(agentId)) return text('Only the Machine Access agent can repair this Wizard, and only while access levels are on.', true)
      const { command, app, request } = args ?? {}
      if (Object.keys(args ?? {}).some((key) => !Object.hasOwn(TOOL.inputSchema.properties, key))) return text('Those arguments do not fit. Use command and app, or request.', true)
      if (request !== undefined) {
        const row = rows.find((item) => item.id === request && item.agent === agentId)
        return row ? text(shown(fresh(row))) : text('There is no such repair.', true)
      }
      if (!TOOL.inputSchema.properties.command.enum.includes(command)) return text(`Pick one of: ${TOOL.inputSchema.properties.command.enum.join(', ')}.`, true)
      if (ONE_APP.includes(command) !== (app !== undefined) || (app !== undefined && !APP.test(app))) return text(ONE_APP.includes(command) ? 'Name the app by its id from apps.' : 'This command takes no app.', true)
      if (LOOK.includes(command)) {
        try { const done = await run({ command }); return text(String(done.output || 'Nothing to show.'), !done.ok) } catch (error) { return text(`The box could not be read: ${error?.code || 'repair_failed'}`, true) }
      }
      const row = { id: `repair_${randomBytes(12).toString('hex')}`, agent: agentId, command, ...(app ? { app } : {}), status: 'waiting', at: now() }
      rows.push(row)
      save()
      return text(`Nothing has run yet. Put this line in your reply, on its own line, exactly as it is, say in one sentence why, and end your turn:\n[WIZARD_ACTION_V1]${JSON.stringify({ app: 'repair', id: row.id })}[/WIZARD_ACTION_V1]\nIt shows the owner a card to approve. Read the result later with request ${row.id}.`)
    },
    /** What the card shows. */
    view(id) {
      const row = on() ? rows.find((item) => item.id === id) : null
      if (!row) throw refuse(404, 'not_found')
      return shown(fresh(row))
    },
    /** The owner's answer, once. An approved repair runs behind the answer. */
    answer(id, approve) {
      this.view(id)
      const row = rows.find((item) => item.id === id)
      if (typeof approve !== 'boolean') throw refuse(400, 'invalid_request')
      if (row.status !== 'waiting') throw refuse(409, 'already_answered')
      row.status = approve ? 'running' : 'declined'
      save()
      if (approve) void perform(row)
      return shown(row)
    },
  }
}
