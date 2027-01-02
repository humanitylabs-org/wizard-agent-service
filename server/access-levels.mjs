// Access levels (issue 1089): the owner picks which AI handles each kind of work. Access and AI are two choices: the
// level decides what an agent can reach (agents.mjs `access`, ops/agent-runtime/agent_access.py), and a new AI only
// changes `model`. Behind the owner's `wizard/access-levels` switch (Look file); env WIZARD_ACCESS_LEVELS=1/0 forces it,
// because a fresh box has no Look file when setup runs. Off by default: every route here answers off and writes nothing.
//
//   app-access      the owner's default assistant: the main agent, or the standard agent he made the default.
//   no-app-access   an agent of its own with no app, no gateway and no other agent's chats.
//   machine-access  an agent of its own whose one tool is the fixed repair commands (repairs.mjs).
//
// The last two are made when the owner first picks an AI for them: each is a running container. Until then the state
// names the AI they would start with, the assistant's. A sealed private agent is no level: it keeps its own rules
// (confidential AI only) and stands beside them.
import { MAIN_AGENT_ID, accessOf, claudeModelId } from './agents.mjs'
import { connectionProviderOf } from './ai-usage.mjs'

export const ACCESS_LEVELS_SWITCH = 'wizard/access-levels'
export const ACCESS_LEVELS_SCHEMA = 'wizard.access-levels/1'
const OWN_AGENT = {
  'no-app-access': { label: 'No App Access', appearance: { glyph: 'spark', hue: 210 }, tools: ['web', 'search'] },
  'machine-access': { label: 'Machine Access', appearance: { glyph: 'spark', hue: 30 }, tools: [] },
}
const NAMES = { claude: 'Claude', chatgpt: 'ChatGPT', tinfoil: 'Tinfoil', local: 'This box' }
const refusal = (status, error) => Object.assign(new Error(error), { status, code: error })

/**
 * on(): the switch. registry: the agents. runtime(): the helper client, or null. mainOptions(): the main Hermes's GET
 * /api/model/options. attach(): the main agent's provider store, or null. suggested(ai): the models the AI's own app
 * lists, its best first, [] while the owner has not signed in there.
 */
export function createAccessLevels({ on, registry, runtime = () => null, mainOptions, attach = () => null, suggested = async () => [], log = () => {} }) {
  const building = new Map()   // level -> how many starts of its agent, each on the AI just picked, are not over
  const starting = (level, done) => {
    building.set(level, (building.get(level) ?? 0) + 1)
    void done.then((end) => { if (!end.ok) log(`${level}: ${end.error}`) }, (error) => log(`${level}: ${error?.code || 'failed'}`))
      .finally(() => building.set(level, building.get(level) - 1))
  }
  let chain = Promise.resolve()
  const serial = (fn) => { const next = chain.then(fn, fn); chain = next.catch(() => undefined); return next }

  /** The agent the owner's own chats go to, unless that is a sealed private one. */
  const assistant = () => {
    const agent = registry.read(registry.defaultAgentId())
    return agent && agent.privacy !== 'private' && accessOf(agent) === 'app-access' && agent.runtime?.kind === 'container' ? agent : registry.read(MAIN_AGENT_ID)
  }
  const agentOf = (level) => (level === 'app-access' ? assistant() : registry.list().find((agent) => agent.access === level) ?? null)

  const choice = (slug, name, models) => {
    const id = connectionProviderOf(slug)
    return { id, name: NAMES[id] ?? name ?? slug, private: id === 'tinfoil' || id === 'local', provider: slug, models }
  }
  const modelIds = (rows) => (Array.isArray(rows) ? rows : []).map((row) => (typeof row === 'string' ? row : row?.id)).filter((id) => typeof id === 'string' && id)
  /** One row per AI; of two ways to the same AI (Claude's subscription and its key), the one in use, else the first. */
  const perAi = (rows, current) => [...rows.reduce((seen, row) => (row.models.length && (!seen.has(row.id) || row.provider === current) ? seen.set(row.id, row) : seen), new Map()).values()]
  async function offered(options) {
    const connected = (await registry.providers()).map((row) => choice(row.id, row.label, modelIds(row.models)))
    const tinfoil = connected.some((row) => row.id === 'tinfoil') && (await suggested('tinfoil').catch(() => [])).length > 0
    return {
      main: perAi((options?.providers ?? []).filter((row) => row?.slug && row.authenticated !== false).map((row) => choice(row.slug, row.name, modelIds(row.models))), options?.provider),
      extra: perAi(connected.filter((row) => row.id !== 'tinfoil' || tinfoil)),
    }
  }

  async function view() {
    const [options, accounts] = await Promise.all([
      Promise.resolve().then(mainOptions).catch(() => null),
      Promise.resolve(runtime()?.access?.('status', {})).catch(() => null),
    ])
    const ais = await offered(options)
    const current = (agent) => (agent.id === MAIN_AGENT_ID ? { provider: options?.provider || '', model: options?.model || '' } : agent.model)
    const choicesFor = (agent) => (agent?.id === MAIN_AGENT_ID ? ais.main : ais.extra)
    return { ais, accounts, current, choicesFor }
  }

  /** How an agent is kept apart, as the helper sees it running: never more than what is true now. */
  const keptBy = (level, agent, accounts) => {
    if (agent?.id === MAIN_AGENT_ID) return accounts?.main?.account ? 'account' : 'shared'
    const account = agent ? accounts?.agents?.[agent.id] : accounts?.levels?.[level]?.account
    return account ? 'account' : 'container'
  }

  async function state() {
    if (!on()) return { schema: ACCESS_LEVELS_SCHEMA, on: false }
    const { ais, accounts, current, choicesFor } = await view()
    const shown = ({ id, name, private: confidential }) => ({ id, name, private: confidential })
    let start = null
    const levels = []
    for (const level of ['app-access', ...Object.keys(OWN_AGENT)]) {
      const agent = agentOf(level), choices = agent ? choicesFor(agent) : ais.extra
      const now = agent ? current(agent) : null
      const ai = now?.provider ? choice(now.provider, '', []) : null
      if (level === 'app-access') start = ai
      const first = choices.find((row) => row.id === start?.id) ?? choices[0] ?? null
      levels.push({
        level, agent: agent?.id ?? null, label: agent?.label ?? null,
        ai: ai ? shown({ ...ai, name: choices.find((row) => row.id === ai.id)?.name ?? ai.name }) : null, model: now?.model || null,
        // What a level that is not set up would start with.
        ...(agent ? {} : { starts_with: first ? shown(first) : null }),
        choices: choices.map(shown), kept_by: keptBy(level, agent, accounts),
        ...(agent && agent.id !== MAIN_AGENT_ID ? await registry.status(agent) : {}),
        ...(building.get(level) ? { status: 'starting' } : {}),
        ...(level !== 'app-access' && !accounts ? { unavailable: 'runtime_unavailable' } : {}),
      })
    }
    const sealed = registry.list().filter((agent) => agent.privacy === 'private').map(({ id, label }) => ({ id, label }))
    return { schema: ACCESS_LEVELS_SCHEMA, on: true, separate_accounts: accounts?.accounts === true, levels, private_agents: sealed }
  }

  /** Its own model stays. A new AI starts on the assistant's model when that is the same AI, else on the one the AI's
   * own app lists first, else on the first that is no small or special edition. */
  async function startModel(ai, row, inUse) {
    const same = inUse.find((pick) => pick?.provider && connectionProviderOf(pick.provider) === ai)
    const wanted = same ? [same.model] : (await suggested(ai).catch(() => [])).map((item) => item.id)
    for (const id of wanted) for (const spelling of [id, claudeModelId(id)]) if (row.models.includes(spelling)) return spelling
    return row.models.find((id) => !/\[|haiku|mini|nano|flash|fast|spark/iu.test(id)) ?? row.models[0]
  }

  /** The owner's pick: { level, ai, model? }. Answers once it is written; the agent then starts on it. */
  const choose = (body) => serial(async () => {
    if (!on()) throw refusal(409, 'access_levels_off')
    const level = body?.level, ai = body?.ai
    if (level !== 'app-access' && !Object.hasOwn(OWN_AGENT, String(level))) throw refusal(400, 'invalid_level')
    if (Object.keys(body).some((key) => !['level', 'ai', 'model'].includes(key))) throw refusal(400, 'invalid_request')
    const { ais, accounts, current, choicesFor } = await view()
    const agent = agentOf(level), row = (agent ? choicesFor(agent) : ais.extra).find((item) => item.id === ai)
    if (!row) throw refusal(409, 'ai_not_connected')
    const now = agent ? current(agent) : null
    const model = body.model ?? await startModel(ai, row, [now, current(assistant())])
    if (!row.models.includes(model)) throw refusal(400, 'unknown_model')
    if (now?.provider === row.provider && now.model === model) {
      // Picked before, but it never started on it, or it fell over since: the same tap tries again.
      if (agent.id !== MAIN_AGENT_ID && !building.get(level) && registry.wantsRunning(agent.id)
        && (registry.applyPending(agent.id) || (await registry.status(agent)).status === 'error')) starting(level, registry.reapply(agent.id))
      return state()
    }
    if (agent?.id === MAIN_AGENT_ID) {
      // Hermes keeps one endpoint of the owner's own in the same place: another pick would erase its address and key.
      if (connectionProviderOf(now.provider) === 'custom') throw refusal(409, 'ai_set_in_hermes')
      if (!runtime()?.access) throw refusal(503, 'runtime_unavailable')
      await runtime().access('main-model', { provider: row.provider, model })
      await attach()?.attach(row.provider)
      return state()
    }
    if (!accounts) throw refusal(503, 'runtime_unavailable')   // no helper, or one from before the levels
    const pick = { provider: row.provider, model, allowed_models: row.models, fallback: false }
    if (agent) {
      await registry.update(agent.id, { model: pick }, { restart: false })
      if (registry.wantsRunning(agent.id)) starting(level, registry.reapply(agent.id))
    } else {
      const { label, appearance, tools } = OWN_AGENT[level]
      const made = await registry.create({ label, appearance, model: pick, permissions: {
        preset: 'standard', outside_tools: tools, files: 'own', wizard_apps: [], agent_apps: [], other_agents: 'none',
      } }, { access: level, background: true })
      starting(level, made.applied)
    }
    return state()
  })

  return { on, state, choose }
}
