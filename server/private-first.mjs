// Private first (wizard-os DECISIONS 115, spec/AGENTS.md section 10, issue 545). Behind the owner's
// `wizard/private-first-setup` switch (Look file, like the Channels switch); env WIZARD_PRIVATE_FIRST=1 forces it
// on and 0 forces it off, because a fresh box has no Look file when setup runs. Off by default: with it off nothing
// here runs and every route answers off.
//
// With it on:
// - Tinfoil connected first on a fresh box creates one private agent (private preset, Tinfoil, no fallback), makes
//   it the box's default agent, gives it every installed app and binds every app that sends work to an agent to it.
//   The standard agent (the main Hermes) stays off: hidden, with no apps.
// - A Claude or ChatGPT sign-in switches the standard agent on (shown again), attaches that provider to it and
//   suggests its model only when it has none. The private agent's model, providers and apps are never touched.
// - Apps installed later start on the default private agent only (agents.mjs syncApps, option privateFirstAgent).
// - The main-agent provider attach protection (issue 428) is on (service.mjs mainProviderAttachOn).
// No agent runtime on the box yet (issue 582): private first stays on (DECISIONS 115: Tinfoil never lands on the
// standard agent), names `reason: runtime_unavailable` in its state, refuses the hand-off with a 503 before writing
// anything and logs it. Freshness is kept as it was, so the box moves over by itself once its runtime is there (the
// App Manager installs it: `wam agent-runtime`).
// Existing installs are not migrated: a box that already has agents, an owner app choice for the main agent or a
// main model the first time this runs gets only what it asks for (a private Tinfoil agent, the provider attached),
// never a new default, new app lists or new bindings.
// Standard first (wizard-ux issue 1800, the Welcome's switch `wizard/standard-first-setup`): the Welcome asks once,
// after Connect your AI, whether to set up private AI (POST /wizard/v1/private-first {offer}). `setup` records an
// opt-in that turns private first on for this box (an env `0` still wins). During the first run (the Welcome not
// finished, no other agent) it also marks the box fresh, so the Tinfoil hand-off that follows makes the private agent
// the default with every app (DECISIONS 115), also when Claude or ChatGPT gave the standard agent a model first; that
// standard agent then stays shown with its apps. `later` and `declined` are only remembered (`offer` in the state).
// Private agent ahead (issue 809, on for everyone, switch `wizard/private-agent-ahead` removed): Tinfoil's Connect
// waited for the whole private agent build (pull, Runtipi install, restart: about 40 s), because the hand-off ran
// the runtime apply before it answered, and the Welcome waits for that answer. Now the hand-off writes the agent
// (record, default, apps, bindings) and answers at once; the build runs behind it, and the state says
// `private_agent_ready` (false while it builds) and `private_agent_error` (it failed). Before any private agent
// exists, the first state read asks the runtime helper once to fetch the images such an agent needs, so the build
// no longer downloads anything.
// A failed build is applied again (issue 979): one miss (the Tinfoil key not readable yet, a pull that failed) used to
// leave the private agent unbuilt for good and every chat on 'Waiting for Wizard'. The Service retries it after
// `retryMs` (30 s), doubling up to 10 min, while private first is on and the agent is still the private default, and
// at once when Tinfoil hands off again (the owner connected it again, so the key may be new).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { MAIN_AGENT_ID, isConfidentialProvider, isStandardOnlyApp } from './agents.mjs'

export const PRIVATE_FIRST_SWITCH = 'wizard/private-first-setup'
export const PRIVATE_FIRST_SCHEMA = 'wizard.private-first/1'
const SLUG_RE = /^[a-z0-9][a-z0-9._:-]{0,99}$/u
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,119}$/u

const readJson = (path) => {
  try { return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null } catch { return null }
}
const writeJson = (path, value) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, path)
}
const refusal = (status, error, detail = '') => Object.assign(new Error(detail || error), { status, code: error })

/**
 * on(): the switch. registry: the agent registry. agentsDir: where `.private-first.json` (this module's record) and
 * `.main-agent.json` live. mainOptions(): the main Hermes's GET /api/model/options. setDefaultAgent(id): writes the
 * owner's default agent. bindings(): the app bindings (or null). attach: the main-agent provider attach store.
 * runtime(): true when the box has an agent runtime that can create container agents (issue 582).
 */
export const PRIVATE_FIRST_OFFERS = ['setup', 'later', 'declined']

/**
 * firstRun(): true while the box's first run is not finished (the Welcome has not posted setup/seen). blocked(): true
 * when the box forces private first off (env WIZARD_PRIVATE_FIRST=0), which an opt-in never overrides.
 */
export function createPrivateFirst({ on, registry, agentsDir, mainOptions, setDefaultAgent, bindings = () => null, attach = () => null, runtime = () => true, firstRun = () => false, blocked = () => false, log = () => {}, retryMs = 30_000 }) {
  const recordPath = join(agentsDir, '.private-first.json')
  const record = () => {
    const value = readJson(recordPath)
    return value?.schema === 1 ? value : null
  }
  const save = (patch) => writeJson(recordPath, { ...(record() ?? { schema: 1 }), ...patch, schema: 1 })
  const isOn = () => { try { return on() === true } catch { return false } }
  /** The owner chose Set up private AI in the Welcome (issue 1800): private first is on for this box. */
  const optedIn = () => record()?.opt_in === true
  const hasRuntime = () => { try { return runtime() === true } catch { return false } }
  let toldNoRuntime = false
  const noRuntime = (what) => {
    if (toldNoRuntime && what === 'state') return
    toldNoRuntime = true
    log(`${what}: switch on, but this box has no agent runtime yet (WIZARD_AGENT_RUNTIME_URL/TOKEN unset), so the private agent can't be made; it is made once the runtime is there`)
  }
  // One change at a time: the provider images call on every start, and two images can start together.
  let chain = Promise.resolve()
  const serial = (fn) => {
    const next = chain.then(fn, fn)
    chain = next.catch(() => undefined)
    return next
  }

  const otherAgents = () => registry.list().filter((agent) => agent.id !== MAIN_AGENT_ID && agent.runtime?.kind !== 'external')

  // Private agent ahead (issue 809, on for everyone). `builds` in the record: per agent id, the background build's
  // { state: 'building' | 'ready' | 'failed', error, at }. `building` holds this process's builds in flight.
  const building = new Map()
  const buildOf = (id) => {
    const row = id ? record()?.builds?.[id] : null
    return row && ['building', 'ready', 'failed'].includes(row.state) ? row : null
  }
  const saveBuild = (id, row) => save({ builds: { ...(record()?.builds ?? {}), [id]: { ...row, at: Math.floor(Date.now() / 1000) } } })
  // Issue 979: the wait before applying a failed build again, after `tries` failed applies.
  const MAX_RETRY_MS = 10 * 60_000
  const retryDelay = (tries) => Math.min(MAX_RETRY_MS, Math.max(1, Number(retryMs) || 30_000) * 2 ** Math.max(0, Math.min(20, tries - 1)))
  const retryTimers = new Map()
  let closed = false
  /** The Service is closing: no more retries from this process (its writer lease is going away). */
  function close() {
    closed = true
    for (const timer of retryTimers.values()) clearTimeout(timer)
    retryTimers.clear()
  }
  function followBuild(id, applied) {
    const run = Promise.resolve(applied).then((outcome) => outcome, () => ({ ok: false, error: 'runtime_failed' })).then((outcome) => {
      const ok = outcome?.ok === true
      // A newer build of the same agent (restarted after this one) owns the record. A closing Service leaves it
      // `building`, so the next process applies it again.
      if (building.get(id) === run && !closed) {
        const tries = ok ? 0 : (Number(buildOf(id)?.tries) || 0) + 1
        saveBuild(id, ok ? { state: 'ready' } : { state: 'failed', error: String(outcome?.error || 'runtime_failed').slice(0, 80), tries, retry_at: Date.now() + retryDelay(tries) })
        building.delete(id)
        if (!ok && outcome?.error !== 'agent_stopped') scheduleRetry(id, retryDelay(tries))
      }
      log(`private agent ${id} ${ok ? 'ready' : `build failed: ${outcome?.error || 'runtime_failed'}`}`)
    })
    building.set(id, run)
    return run
  }
  /** A build this process did not finish (the Service restarted while it ran): apply the agent again. */
  function resumeBuild(id) {
    if (building.has(id) || !registry.reapply) return
    log(`private agent ${id}: build was cut short, applying it again`)
    followBuild(id, registry.reapply(id))
  }
  /** Issue 979: a failed build of the default private agent, applied again (now, or when its wait is over). */
  /**
   * Issue 985: the provider app hands over its current private picks again after each model refresh (Tinfoil adds
   * Kimi). An existing private agent on that provider gets the new ones added to its choices; its default model and
   * the models it already has stay. Written without a restart, so a chat it is answering is never cut. Skipped while
   * its build runs or after a failed one (the next hand-off adds them).
   */
  async function addHandedModels(id, provider, body) {
    const agent = registry.read(id)
    if (!agent || agent.model?.provider !== provider || building.has(id) || buildOf(id)?.state === 'failed') return
    const known = new Set(((await registry.agentOptions()).providers ?? []).find((item) => item.id === provider)?.models?.map((m) => m.id) ?? [])
    const have = agent.model.allowed_models ?? [agent.model.model]
    const add = [body?.model, ...(Array.isArray(body?.models) ? body.models : [])]
      .filter((m, at, all) => typeof m === 'string' && known.has(m) && !have.includes(m) && all.indexOf(m) === at)
    if (!add.length) return
    try {
      await registry.update(id, { model: { model: agent.model.model, allowed_models: [...have, ...add] } }, { restart: false })
      log(`private agent ${id}: added ${add.join(', ')} to its models`)
    } catch (error) { log(`private agent ${id}: adding models failed: ${error?.code || error?.message}`) }
  }

  function retryBuild(id, why) {
    clearTimeout(retryTimers.get(id)); retryTimers.delete(id)
    if (closed || !id || building.has(id) || !registry.reapply || !isOn() || !hasRuntime()) return false
    // The owner stopped it after the failure: leave it stopped (Codex review on PR 980).
    try { if (registry.wantsRunning?.(id) === false) return false } catch { return false }
    const failed = buildOf(id)
    if (privateAgentId() !== id || failed?.state !== 'failed') return false
    saveBuild(id, { state: 'building', tries: Number(failed.tries) || 1 })
    log(`private agent ${id}: build failed before, applying it again (${why})`)
    followBuild(id, registry.reapply(id))
    return true
  }
  function scheduleRetry(id, ms) {
    if (closed || retryTimers.has(id)) return
    const timer = setTimeout(() => { retryTimers.delete(id); retryBuild(id, 'retry') }, ms)
    timer.unref?.()
    retryTimers.set(id, timer)
  }
  /** A failed build whose wait is over is applied now; otherwise it waits for its timer (also after a restart). */
  function retryDue(id, { now = true } = {}) {
    const build = buildOf(id)
    if (build?.state !== 'failed' || building.has(id)) return
    // retry_at: when this failure may be applied again (ms); a record from an older Service has only `at` (s).
    const due = Number(build.retry_at) || (Number(build.at) || 0) * 1000 + retryDelay(Number(build.tries) || 1)
    const left = due - Date.now()
    if (left <= 0 && now) retryBuild(id, 'retry')
    else scheduleRetry(id, Math.max(left, 0))
  }
  let prepared = false
  /** Before any private agent: the runtime helper fetches what a Tinfoil agent needs, once per process. */
  function prepareAhead() {
    if (prepared || !registry.prepareRuntime || !hasRuntime()) return
    prepared = true
    Promise.resolve().then(() => registry.prepareRuntime('tinfoil')).then((result) => {
      log(result?.ok ? 'runtime prepared for a private agent' : `runtime prepare skipped: ${result?.error || 'unknown'}`)
    }, () => log('runtime prepare skipped: failed'))
  }

  /** The default private agent this switch set up, while it still exists and is private. */
  function privateAgentId() {
    const id = record()?.private_agent
    const agent = typeof id === 'string' ? registry.read(id) : null
    return agent?.privacy === 'private' ? agent.id : null
  }

  /**
   * Fresh or not is decided once, at the first call with the switch on, and kept: a fresh box has no other agent,
   * no owner app choice for the main agent and no main model yet. Hermes unreachable: no decision (503, retried).
   */
  async function freshness() {
    const kept = record()
    if (kept && typeof kept.fresh === 'boolean') return kept.fresh
    let options = null
    try { options = await mainOptions() } catch { options = null }
    if (!options || typeof options !== 'object') throw refusal(503, 'main_agent_unavailable')
    const fresh = !otherAgents().length && !existsSync(join(agentsDir, '.main-agent.json')) && !String(options.model ?? '').trim()
    save({ fresh, decided_at: Math.floor(Date.now() / 1000) })
    return fresh
  }

  function state() {
    const kept = record()
    // Decided as early as the switch is seen on (issue 575), not at the first hand-off: a provider image asks for the
    // state before it registers anything, so a model it adds to the main Hermes later never makes a fresh box look old.
    // Kept with no runtime too (issue 582): once one is there, the box moves over as the first run it was.
    const switchOn = isOn()
    if (switchOn && typeof kept?.fresh !== 'boolean') serial(() => freshness()).catch(() => undefined)
    const ready = switchOn && hasRuntime()
    if (switchOn && !ready) noRuntime('state')
    const privateAgent = privateAgentId()
    // Issue 809: the default private agent's build is named while it runs (or failed).
    let readiness = {}
    // Only where the hand-off can come (private first on, a runtime there): never pull images for nothing.
    if (!privateAgent && ready) prepareAhead()
    const build = buildOf(privateAgent)
    if (build) {
      if (build.state === 'building') resumeBuild(privateAgent)
      if (build.state === 'failed') retryDue(privateAgent)
      readiness = { private_agent_ready: build.state === 'ready', ...(build.state === 'failed' ? { private_agent_error: build.error || 'runtime_failed' } : {}) }
    }
    return {
      schema: PRIVATE_FIRST_SCHEMA, on: switchOn, ...(switchOn && !ready ? { reason: 'runtime_unavailable' } : {}),
      standard_agent: MAIN_AGENT_ID, private_agent: privateAgent, ...readiness,
      // The Welcome's private AI offer (issue 1800): 'setup', 'later', 'declined', or null while not answered.
      offer: PRIVATE_FIRST_OFFERS.includes(kept?.offer) ? kept.offer : null,
      // Off only on a fresh box whose private agent was set up and no Claude or ChatGPT sign-in has come yet.
      standard_on: !(privateAgentId() && kept?.fresh === true && kept?.standard_on !== true),
    }
  }

  /** Tinfoil (or another confidential provider) connected: the box's private agent, created on first run. */
  function ensurePrivateAgent(body) {
    return serial(async () => {
      if (!isOn()) throw refusal(409, 'private_first_off')
      const provider = typeof body?.provider === 'string' ? body.provider.trim() : ''
      if (!isConfidentialProvider(provider)) throw refusal(400, 'confidential_provider_required')
      const existing = privateAgentId()
      // Issue 979: Tinfoil connected again after the build failed (the key may be there now): apply it again at once.
      if (existing) {
        await addHandedModels(existing, provider, body)
        return { ok: true, agent: existing, created: false, ...(retryBuild(existing, 'Tinfoil connected again') ? { building: true } : {}) }
      }
      if (!hasRuntime()) {
        noRuntime('private agent refused')
        throw refusal(503, 'runtime_unavailable', 'this box has no agent runtime')
      }
      const fresh = await freshness()
      if (!fresh) {
        // Not migrated: an existing box keeps its default and app lists. Its oldest private agent on this provider
        // answers; with none, a plain private agent is added (the private preset's own app rules apply).
        const mine = otherAgents().filter((agent) => agent.privacy === 'private' && agent.model?.provider === provider)
          .sort((a, b) => (Number(a.created_at) || 0) - (Number(b.created_at) || 0) || String(a.id).localeCompare(String(b.id)))[0]
        if (mine) {
          await addHandedModels(mine.id, provider, body)
          return { ok: true, agent: mine.id, created: false }
        }
      }
      const known = ((await registry.agentOptions()).providers ?? []).find((item) => item.id === provider)?.models?.map((m) => m.id) ?? []
      if (!known.length) throw refusal(409, 'provider_has_no_models')
      const asked = [body?.model, ...(Array.isArray(body?.models) ? body.models : [])].filter((m) => typeof m === 'string' && known.includes(m))
      const allowed = [...new Set(asked.length ? asked : [known[0]])]
      const apps = fresh ? (await registry.agentOptions()) : null
      // Every installed app but the Claude and ChatGPT connection apps: those only ever serve the standard agent
      // (issue 598). agentOptions entries carry no provides line, so ask the registry.
      const standardOnly = registry.standardOnlyApps?.() ?? new Set()
      const ids = (list) => list.map((app) => app.id).filter((id) => !standardOnly.has(id))
      // Issue 809: the build runs behind the answer (followed in `builds`).
      const { agent, applied } = await registry.create({
        label: 'Private',
        permissions: {
          preset: 'private',
          // First run: the private agent is the box's agent, so it gets every installed app (spec section 10).
          ...(fresh ? { wizard_apps: ids(apps.wizard_apps), agent_apps: ids(apps.agent_apps) } : {}),
        },
        model: { provider, model: allowed[0], allowed_models: allowed, fallback: false },
      }, { background: true })
      if (applied) { saveBuild(agent.id, { state: 'building' }); followBuild(agent.id, applied) }
      if (!fresh) return { ok: true, agent: agent.id, created: true, ...(applied ? { building: true } : {}) }
      save({ private_agent: agent.id, private_at: Math.floor(Date.now() / 1000) })
      setDefaultAgent(agent.id)
      for (const binding of bindings()?.list() ?? []) {
        try { bindings().set(binding.app_id, { agent: agent.id, is_default: false }) } catch (error) { log(`binding ${binding.app_id}: ${error?.code || error?.message}`) }
      }
      if (record()?.standard_on !== true) {
        // The standard agent stays off until Claude or ChatGPT is connected: hidden, with no apps.
        await registry.update(MAIN_AGENT_ID, { hidden: true, permissions: { wizard_apps: [], agent_apps: [] } })
      }
      return { ok: true, agent: agent.id, created: true, ...(applied ? { building: true } : {}) }
    })
  }

  /** Claude or ChatGPT connected: the standard agent (the main Hermes) on, with that provider attached. */
  function ensureStandardAgent(body) {
    return serial(async () => {
      if (!isOn()) throw refusal(409, 'private_first_off')
      const provider = typeof body?.provider === 'string' ? body.provider.trim() : ''
      if (!SLUG_RE.test(provider) || isConfidentialProvider(provider)) throw refusal(400, 'invalid_provider')
      const model = typeof body?.model === 'string' ? body.model.trim() : ''
      if (model && !MODEL_RE.test(model)) throw refusal(400, 'invalid_model')
      // Claude or ChatGPT connected before Tinfoil: the box now runs on the standard agent, so a later Tinfoil sign-in
      // is no first run any more and never takes over the default, the apps or the bindings (Codex review on PR 547).
      // Not after the owner chose Set up private AI in the first run (issue 1800): the private agent they asked for
      // still becomes the default, and this standard agent stays on beside it.
      if (await freshness() && !privateAgentId() && !optedIn()) save({ fresh: false })
      const main = registry.read(MAIN_AGENT_ID)
      // After a private first run the standard agent is shown again with the no apps it was left with; the owner
      // ticks each one (spec section 5).
      if (main?.hidden === true && main?.role !== 'recovery') await registry.update(MAIN_AGENT_ID, { hidden: false })
      save({ standard_on: true, standard_at: Math.floor(Date.now() / 1000) })
      await attach()?.attach(provider)
      let options = null
      try { options = await mainOptions() } catch { options = null }
      // The model is only a suggestion: applied (by the caller, inside Hermes) only when the agent has none.
      const applyModel = Boolean(model) && Boolean(options) && !String(options.model ?? '').trim()
      return { ok: true, agent: MAIN_AGENT_ID, apply_model: applyModel, ...(applyModel ? { model } : {}) }
    })
  }

  /** The Welcome's answer to its private AI offer (issue 1800): {offer: 'setup' | 'later' | 'declined'}. */
  function answerOffer(body) {
    return serial(async () => {
      const choice = body?.offer
      if (!PRIVATE_FIRST_OFFERS.includes(choice)) throw refusal(400, 'invalid_offer')
      const at = Math.floor(Date.now() / 1000)
      if (choice !== 'setup') { save({ offer: choice, offer_at: at }); return state() }
      let isBlocked = false
      try { isBlocked = blocked() === true } catch { isBlocked = false }
      if (isBlocked) throw refusal(409, 'private_first_off')
      const patch = { offer: 'setup', offer_at: at, opt_in: true, opt_in_at: at }
      let first = false
      try { first = firstRun() === true } catch { first = false }
      if (!privateAgentId() && first && !otherAgents().length) {
        let options = null
        try { options = await mainOptions() } catch { options = null }
        if (!options || typeof options !== 'object') throw refusal(503, 'main_agent_unavailable')
        patch.fresh = true
        patch.decided_at = at
        // Claude or ChatGPT already answers on the standard agent: it stays shown, with its apps.
        if (String(options.model ?? '').trim()) { patch.standard_on = true; patch.standard_at = record()?.standard_at ?? at }
      } else if (typeof record()?.fresh !== 'boolean') {
        // After the first run (or with another agent there) an opt-in is never a first run: decided now, so a later
        // state read can't call the box fresh because its main agent happens to have no model.
        patch.fresh = false
        patch.decided_at = at
      }
      save(patch)
      log(`offer: set up private AI${patch.fresh ? ' (first run)' : ''}`)
      return state()
    })
  }

  // Issue 979: after a restart, a failed build is retried without waiting for a state read.
  try { const id = privateAgentId(); if (id) retryDue(id, { now: false }) } catch { /* no record yet */ }

  return { close, on: isOn, optedIn, state, privateAgentId, ensurePrivateAgent, ensureStandardAgent, answerOffer }
}
