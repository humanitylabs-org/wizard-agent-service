// Secret-free admission hint from host Hermes, via the Claude connector.
import { readFileSync } from 'node:fs'
import { aiConnectionApps } from './ai-usage.mjs'

export const CLAUDE_POOL_SAFE_ERROR = 'Claude is temporarily unavailable for this model on both subscriptions. Your message is saved; retry after a limit resets.'

export function cooldownsBlockModel(payload, model, now = Date.now()) {
  const evidence = payload?.modelCooldowns
  if (payload?.provider !== 'claude' || payload?.owner !== 'hermes'
    || evidence?.contract !== 'wizard.model-cooldowns/1'
    || !Number.isFinite(evidence.observedAt)
    || Math.abs(now - evidence.observedAt * 1000) > 10_000
    || !Array.isArray(evidence.grants) || evidence.grants.length !== 2) return false
  const ids = new Set()
  return evidence.grants.every(grant => {
    if (!grant || typeof grant.id !== 'string' || !/^[a-f0-9]{24}$/.test(grant.id) || ids.has(grant.id)) return false
    ids.add(grant.id)
    const until = grant.models?.[model]
    return grant.models && typeof grant.models === 'object' && !Array.isArray(grant.models)
      && typeof until === 'number' && Number.isFinite(until)
      && until * 1000 > now + 10_000 && until * 1000 < now + 30 * 24 * 60 * 60 * 1000
  })
}

export async function confirmedClaudePoolExhaustion(body, {
  appsJsonPath, address = 'internal', fetchImpl = fetch, now = () => Date.now(),
} = {}) {
  if (body?.provider !== 'anthropic' || !/^claude-[a-zA-Z0-9._-]{1,100}$/.test(body.model || '')
    || body.require_model_lock !== true || !appsJsonPath) return false
  const origin = claudeAppOrigin(appsJsonPath, address)
  if (!origin) return false
  return cooldownsBlockModel(await readJson(`${origin}/api/model-cooldowns`, fetchImpl, 2_000), body.model, now())
}

function claudeAppOrigin(appsJsonPath, address) {
  try {
    const apps = aiConnectionApps(JSON.parse(readFileSync(appsJsonPath, 'utf8')), address)
    const url = apps.find(a => a.appId === 'wizard-claude' && a.provider === 'claude')?.url || ''
    return url.endsWith('/api/connection') ? url.slice(0, -'/api/connection'.length) : ''
  } catch { return '' }
}

async function readJson(url, fetchImpl, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, { headers: { Accept: 'application/json' },
      redirect: 'error', signal: controller.signal, cache: 'no-store' })
    if (!response.ok || Number(response.headers.get('content-length')) > 256 * 1024) return null
    const text = await response.text()
    return text.length > 256 * 1024 ? null : JSON.parse(text)
  } catch { return null } finally { clearTimeout(timer) }
}

/**
 * What the agent's own Claude sign-ins can do for `model` right now (claude-connection issue 45), from the same
 * secret-free evidence: { state: 'ready' } when one works, { state: 'paused', why: 'limit' | 'connection' } when a
 * healthy one is only held back for a while, { state: 'signed_out' } when every one needs a new sign-in, or null
 * when the evidence doesn't say (an older agent plugin, no Claude app).
 */
export function claudePoolState(payload, model = '', now = Date.now()) {
  const evidence = payload?.modelCooldowns
  if (payload?.provider !== 'claude' || payload?.owner !== 'hermes' || evidence?.contract !== 'wizard.model-cooldowns/1'
    || !Number.isFinite(evidence.observedAt) || Math.abs(now - evidence.observedAt * 1000) > 10_000
    || !Array.isArray(evidence.grants) || !evidence.grants.length
    || evidence.grants.some(grant => !['ready', 'paused', 'signed_out'].includes(grant?.state))) return null
  const held = []
  for (const grant of evidence.grants) {
    if (grant.state === 'signed_out') continue
    if (grant.state === 'paused') { held.push(grant.why === 'limit' ? 'limit' : 'connection'); continue }
    const until = grant.models?.[model]
    if (!(Number.isFinite(until) && until * 1000 > now)) return { state: 'ready' }
    held.push('limit')
  }
  return held.length ? { state: 'paused', why: held.includes('limit') ? 'limit' : 'connection' } : { state: 'signed_out' }
}

/**
 * The answer for one failed send, without holding the run queue: undefined until the first read after the failure is
 * in, then the last read, renewed in the background every `freshMs` while a
 * sign-in is held back, and five times slower otherwise. Reading the app's account list first makes the agent re-check every
 * sign-in (an expired or refused one is renewed or leaves the line), which can take a while on a cold cache.
 */
export function createClaudePoolCheck({ appsJsonPath, address = 'internal', fetchImpl = fetch, now = () => Date.now(),
  route = async () => null, freshMs = 60_000 } = {}) {
  const checks = new Map() // public run id -> { at, pending, value }
  const read = async record => {
    const selected = await route(record)
    if (selected?.provider !== 'anthropic' || !/^claude-/i.test(selected.model || '')) return null
    const origin = claudeAppOrigin(appsJsonPath, address)
    if (!origin) return null
    await readJson(`${origin}/api/connection`, fetchImpl, 45_000)
    return claudePoolState(await readJson(`${origin}/api/model-cooldowns`, fetchImpl, 5_000), selected.model, now())
  }
  return record => {
    const known = checks.get(record.publicRunId)
    if (known && (known.pending || now() - known.at < (known.value?.state === 'paused' ? freshMs : 5 * freshMs))) return known.value
    if (checks.size > 200) checks.clear()
    const check = { at: now(), pending: true, value: known?.value }
    checks.set(record.publicRunId, check)
    read(record).catch(() => null).then(value => Object.assign(check, { value, at: now(), pending: false }))
    return check.value
  }
}
