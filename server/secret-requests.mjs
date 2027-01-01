// Credential requests as a card in WizardOS chat (secret-drop issue 3, docs/secret-requests.md).
//
// An agent asks with the gateway tool `wizard_secret_request`. This Service makes the request at the box's Secret Drop
// app, so the name on the card is the agent signed in on the gateway, never a tool argument. It keeps the request's two
// private parts: the one-time submit capability stays here, and the pickup secret reaches the agent only encrypted to the
// agent's own key. The reply carries a card line with the request id; the shell draws the card from `view`, encrypts the
// value in the browser to the agent's key and hands the ciphertext to `submit`. No value is ever readable here.
//
// Off unless the owner's switch wizard/chat-secret-requests is on; every call reads the switch again. Ids, labels and
// ciphertext are never logged.
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { appApiOrigin } from './ai-usage.mjs'
import { hpkeSeal } from './hpke-seal.mjs'

export const SECRET_REQUESTS_SWITCH = 'wizard/chat-secret-requests'
export const SECRET_REQUESTS_PATH = '/wizard/v1/secret-requests'
export const SECRET_REQUEST_ID = /^[0-9a-f]{64}$/u
export const MAX_ENVELOPE = 64 * 1024
const APP = 'secret-drop', TOOL_NAME = 'wizard_secret_request'
const SUITE = 'HPKE-base/DHKEM-X25519-HKDF-SHA256/HKDF-SHA256/AES-256-GCM', INFO = 'wizard-secret-drop/v1'
const TOKEN = /^[A-Za-z0-9_-]{43}$/u, B64U = /^[A-Za-z0-9_-]+$/u, KEY_NAME = /^[A-Z][A-Z0-9_]{2,127}$/u
const DONE = new Set(['picked_up', 'expired', 'superseded', 'cancelled'])
const NOT_REACHED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH']) // the request never left this box's network
const KEEP = 500, FRESH_MS = 3000, TIMEOUT_MS = 10_000

const TOOL = {
  name: TOOL_NAME,
  description: '[WizardOS] Ask the owner for an API key, token or password with a secure card in this WizardOS chat. Use it instead of a Secret Drop link whenever the owner is talking to you in WizardOS Chats; in any other app (Telegram, mail) send the link as the Secret Drop skill says. Never ask for a secret in plain chat. Your public key comes from `secret_drop_client.py keygen` (Secret Drop skill). Returns the card line for your reply and the command that lets you pick the value up.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['key', 'label', 'public_key'], properties: {
    key: { type: 'string', maxLength: 128, description: 'Env var to fill, uppercase, ending in _API_KEY, _TOKEN, _SECRET, _PASSWORD, _PASS, _URL, _URI or _CREDENTIAL.' },
    label: { type: 'string', maxLength: 160, description: "What you ask for, as the owner reads it, e.g. 'OpenAI API key'." },
    public_key: { type: 'string', maxLength: 64, description: 'Your X25519 public key, base64url, from keygen.' },
    ttl_minutes: { type: 'integer', minimum: 5, maximum: 300, description: 'How long the card works, 120 when left out.' },
  } },
}

const text = (value, isError = false) => ({ content: [{ type: 'text', text: value }], ...(isError ? { isError: true } : {}) })
const line = (value, max) => String(value ?? '').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, max).trim()
const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const refuse = (status, code) => Object.assign(new Error(code), { status, code })

/** `on()` = the owner's switch; `apps()` = the apps.json rows; `allowed(agentId)` = the app ids an agent may use, null for
 * every app; `labelOf(agentId)` = the agent's name as the owner knows it; `path` = where requests are kept ('' = memory). */
export function createSecretRequests({ on, apps, address = 'local', allowed = () => new Set(), labelOf = () => '', path = '', fetchImpl = fetch, now = Date.now }) {
  let rows = []
  try { const saved = JSON.parse(readFileSync(path, 'utf8')); if (Array.isArray(saved?.requests)) rows = saved.requests.filter((row) => SECRET_REQUEST_ID.test(row?.id)) } catch { rows = [] }
  const readAt = new Map()
  const save = () => {
    rows = rows.slice(-KEEP)
    if (!path) return
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(`${path}.next`, JSON.stringify({ schema: 1, requests: rows }), { mode: 0o600 })
    chmodSync(`${path}.next`, 0o600)
    renameSync(`${path}.next`, path)
  }
  const app = () => { try { return apps().find((row) => row?.id === APP && row.status === 'running') || null } catch { return null } }
  const mayUse = (agentId) => { const ids = allowed(agentId); return !ids || ids.has(APP) }

  async function relay(method, route, { body, headers = {} } = {}) {
    const origin = appApiOrigin(app(), address)
    if (!origin) throw refuse(503, 'secret_drop_unavailable')
    try {
      const response = await fetchImpl(`${origin}${route}`, { method, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) })
      // 502 is the app's own front: its relay is not running, so nothing was taken.
      if (response.status !== 502) return { status: response.status, data: await response.json().catch(() => ({})) || {} }
    } catch (error) {
      if (!NOT_REACHED.has(error?.cause?.code)) throw refuse(504, 'no_answer') // it may have arrived
    }
    throw refuse(503, 'secret_drop_unavailable')
  }

  /** A request that is over keeps only what its card shows. It only moves forward: an older answer that arrives late
   * changes nothing. */
  const step = (status) => (DONE.has(status) ? 2 : status === 'submitted' ? 1 : 0)
  function settle(row, status) {
    if (step(status) <= step(row.status)) return
    row.status = status
    if (status !== 'pending') delete row.capability
    if (status === 'submitted' || status === 'picked_up') row.submitted_at ??= Math.floor(now() / 1000)
    if (DONE.has(status)) delete row.pickup
    save()
  }
  async function refresh(row, force = false) {
    if (DONE.has(row.status) || (!force && now() - (readAt.get(row.id) ?? -Infinity) < FRESH_MS)) return
    readAt.set(row.id, now())
    const over = now() >= row.expires_at * 1000
    try {
      const { status, data } = await relay('GET', `/api/v1/requests/${row.id}`, { headers: { 'x-secret-drop-pickup': row.pickup } })
      if (status === 200 && (data.status === 'pending' || data.status === 'submitted' || DONE.has(data.status))) return settle(row, data.status)
      if (status === 404) return settle(row, over ? 'expired' : 'cancelled') // the app forgot it: nothing can be picked up
    } catch { /* the app is away: the clock still counts */ }
    if (over) settle(row, 'expired')
  }

  const doc = (row) => ({ id: row.id, key: row.key, label: row.label, requester: row.requester, status: row.status, expires_at: row.expires_at,
    ...(row.submitted_at ? { submitted_at: row.submitted_at } : {}),
    ...(row.status === 'pending' ? { suite: SUITE, info: `${INFO}|${row.id}|${row.key}`, public_key: row.public_key } : {}) })
  const find = (id) => { const row = on() && SECRET_REQUEST_ID.test(id) ? rows.find((item) => item.id === id) : null; if (!row) throw refuse(404, 'not_found'); return row }

  async function create(args, agentId) {
    const { key, label, public_key: publicKey, ttl_minutes: ttl } = args
    const requester = line(labelOf(agentId), 80) || agentId
    const { status, data } = await relay('POST', '/api/v1/requests', { body: { key, label, requester, public_key: publicKey, ...(ttl === undefined ? {} : { ttl_minutes: ttl }) } })
    if (status === 401 || status === 403) return text('Secret Drop on this box needs its own agent token, which WizardOS does not hold. Send a link as the Secret Drop skill says.', true)
    if (status !== 201) return text(`Secret Drop refused the request: ${line(data.message, 300) || `HTTP ${status}`}`, true)
    const capability = String(data.request_url || '').split('#c=')[1] || '', id = String(data.request_id || '')
    if (!TOKEN.test(capability) || !TOKEN.test(data.pickup_secret) || sha256(capability) !== id || data.key !== key || !Number.isSafeInteger(data.expires_at)) return text('Secret Drop answered with something else than this request. Nothing was asked.', true)
    rows.push({ id, agent: agentId, key, label: line(data.label, 160), requester, public_key: publicKey, capability, pickup: data.pickup_secret, status: 'pending', expires_at: data.expires_at })
    save()
    for (const row of rows) if (row.id !== id && row.status === 'pending' && row.public_key === publicKey && row.key === key) readAt.delete(row.id) // replaced by this one
    const sealed = hpkeSeal(Buffer.from(publicKey, 'base64url'), `${INFO}/pickup|${id}`, data.pickup_secret).toString('base64url')
    const entry = app(), origins = [...new Set([appApiOrigin(entry, address), appApiOrigin(entry, 'local'), appApiOrigin(entry, 'internal')].filter(Boolean))]
    const state = `~/.secret-drop/${key}.request.json`
    return text(JSON.stringify({
      request_id: id, expires_at: new Date(data.expires_at * 1000).toISOString(),
      reply_line: `[WIZARD_ACTION_V1]${JSON.stringify({ app: APP, id })}[/WIZARD_ACTION_V1]`,
      accept_command: `python ~/.secret-drop/chat_request.py ${origins.map((origin) => `--relay ${origin}`).join(' ')} --request-id ${id} --key ${key} --sealed=${sealed} --key-file ~/.secret-drop/agent.key --state ${state}`,
      next: [
        `Run accept_command now (chat_request.py comes from the same address as client.py: GET /chat_request.py). It writes ${state}.`,
        'Put reply_line alone on its own line in your final reply, with one sentence on why you need it, and end your turn. The line becomes the card; do not describe or repeat it, and send no link.',
        `The owner's next message says when it is submitted. Then run: python ~/.secret-drop/secret_drop_client.py pickup --state ${state} --write-env <your env file>`,
      ],
    }, null, 2))
  }

  return {
    list: (agentId) => (on() && app() && mayUse(agentId) ? [TOOL] : []),
    async call(name, args, agentId) {
      if (name !== TOOL_NAME) return undefined
      if (!on()) return text('Secure cards in chat are off. Send a Secret Drop link instead, or the owner can turn them on in Settings › Try new features › Secure credential cards.', true)
      if (!mayUse(agentId)) return text('The owner has not given you Secret Drop. He can allow it in Connections.', true)
      const given = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
      if (Object.keys(given).some((name) => !Object.hasOwn(TOOL.inputSchema.properties, name)) || !KEY_NAME.test(given.key) || typeof given.label !== 'string' || !TOKEN.test(given.public_key)
        || (given.ttl_minutes !== undefined && !Number.isInteger(given.ttl_minutes))) return text('Those arguments do not fit. Pass key (an uppercase env var name), label and public_key (43 characters from keygen), and optionally ttl_minutes.', true)
      try { return await create(given, agentId) } catch (error) {
        if (error?.status === 503 || error?.status === 504) return text('Secret Drop is not running or not answering on this box. Nothing was asked.', true)
        return text('The request could not be made. Nothing was asked.', true)
      }
    },
    /** What the card shows, with the request's state now. */
    async view(id) { const row = find(id); await refresh(row); return doc(row) },
    /** The encrypted value, once. Returns the request as it is now; throws { status, code } when nothing was accepted. */
    async submit(id, envelope) {
      const row = find(id)
      const fits = envelope && typeof envelope === 'object' && Object.keys(envelope).sort().join() === 'ct,enc,suite,version' && envelope.version === 1 && envelope.suite === SUITE
        && typeof envelope.enc === 'string' && TOKEN.test(envelope.enc) && typeof envelope.ct === 'string' && B64U.test(envelope.ct)
      if (!fits) throw refuse(400, 'encrypted_only')
      if (row.status === 'pending' && now() >= row.expires_at * 1000) await refresh(row, true)
      if (row.status !== 'pending') throw refuse(409, row.status)
      const origin = appApiOrigin(app(), address)
      let answer
      try { answer = await relay('POST', '/api/submit', { body: envelope, headers: { origin, 'x-secret-drop-capability': row.capability } }) } catch (error) {
        if (error.status === 504) { await refresh(row, true); if (row.status === 'submitted' || row.status === 'picked_up') return doc(row) } // it arrived, only the answer got lost
        throw error
      }
      const { status, data } = answer
      if (status === 200) { settle(row, 'submitted'); return doc(row) }
      if (status === 429) throw refuse(429, 'slow_down')
      await refresh(row, true) // used, replaced or expired meanwhile: say which
      if (row.status !== 'pending') throw refuse(409, row.status)
      throw refuse(502, line(data.error, 40) || 'not_accepted')
    },
  }
}
