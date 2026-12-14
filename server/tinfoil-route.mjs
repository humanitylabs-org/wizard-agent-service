// Tinfoil only through a shipped attesting client (wizard-os issue 1623).
//
// The fast private model (result reader, alert triage, auto tags, private routing, the orb router) used to call
// whatever `fast_router` endpoint was set, and counted Tinfoil's bare inference host or any loopback port as private.
// Neither checks Tinfoil's enclave on the box: plain TLS to Tinfoil proves nothing about the enclave, and a loopback
// port is only attested when someone hand-installed a proxy there. The one attesting path every box ships is the
// Tinfoil app (wizard-tinfoil, official Tinfoil SDK: it verifies the enclave before every request, with no fallback),
// reached at its box-only `POST /api/infer` with the gateway's grant key, exactly as AI Look up does
// (ai-usage.mjs fastModelRoutes). This module finds that route and speaks it for the callers, which keep sending one
// OpenAI-style chat request and reading `choices[0].message.content`.
import { fastModelRoutes } from './ai-usage.mjs'

export const TINFOIL_APP_VIA = 'tinfoil-app'

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
// The port the stock tinfoil-proxy listens on (hand-installed on some boxes, wizard-lite's own installer).
const TINFOIL_PROXY_PORT = '3301'

/** A configured router that is a Tinfoil call: a `*.tinfoil.sh` host, the Tinfoil account, or a loopback tinfoil-proxy. */
export function tinfoilCall(router) {
  if (!router?.url) return false
  if (String(router.account || '').trim().toLowerCase() === 'tinfoil') return true
  try {
    const url = new URL(router.url)
    const host = url.hostname.toLowerCase()
    return host === 'tinfoil.sh' || host.endsWith('.tinfoil.sh') || (LOOPBACK.has(host) && url.port === TINFOIL_PROXY_PORT)
  } catch { return false }
}

/** The Tinfoil app's /api/infer limits (wizard-tinfoil app/server.py infer_payload). */
const SYSTEM_MAX = 4000
const MESSAGE_MAX = 8000
const MESSAGES_MAX = 16
const TOKENS_MAX = 1024

const chunks = (text, size) => {
  const out = []
  for (let at = 0; at < text.length; at += size) out.push(text.slice(at, at + size))
  return out
}

/** An OpenAI-style chat body -> the Tinfoil app's /api/infer body, or null when it cannot be sent whole. */
export function inferBody(asked, model) {
  const messages = Array.isArray(asked?.messages) ? asked.messages : []
  const text = value => typeof value === 'string' ? value : ''
  const system = messages.filter(m => m?.role === 'system').map(m => text(m.content)).filter(Boolean).join('\n\n')
  const turns = messages.filter(m => m?.role === 'user' || m?.role === 'assistant')
    .flatMap(m => chunks(text(m.content), MESSAGE_MAX).map(content => ({ role: m.role, content })))
  // A long instruction rides as the first user turns instead of being cut: nothing the caller wrote is dropped.
  const lead = system.length > SYSTEM_MAX ? chunks(system, MESSAGE_MAX).map(content => ({ role: 'user', content })) : []
  const all = [...lead, ...turns]
  if (!all.length || all.length > MESSAGES_MAX || all.some(m => !m.content)) return null
  const tokens = Number.isInteger(asked?.max_tokens) ? Math.min(TOKENS_MAX, Math.max(1, asked.max_tokens)) : 512
  return { model, ...(system && !lead.length ? { system } : {}), messages: all, max_tokens: tokens }
}

/** The answer text in the Tinfoil app's /api/infer SSE (`event: delta` ... `event: done {model, text}`). */
export function inferAnswer(sse) {
  let text = ''
  let done = null
  for (const frame of String(sse).replace(/\r\n/gu, '\n').split('\n\n')) {
    const lines = frame.split('\n')
    const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
    if (!data) continue
    const name = (lines.find(line => line.startsWith('event:')) || '').slice(6).trim()
    let event
    try { event = JSON.parse(data) } catch { return null }
    const kind = event?.type || name
    if (kind === 'error') return null
    if (kind === 'delta' && typeof event.text === 'string') text += event.text
    if (kind === 'done') done = event
  }
  if (!done) return null
  return { text: typeof done.text === 'string' && done.text.trim() ? done.text : text, model: typeof done.model === 'string' ? done.model : '' }
}

/** The fetch a router's call goes through: the caller's own, or for the Tinfoil app route an adapter onto /api/infer. */
export function routerFetch(router, fetchImpl = fetch) {
  if (router?.via !== TINFOIL_APP_VIA) return fetchImpl
  return async (url, init = {}) => {
    let asked = null
    try { asked = JSON.parse(String(init.body || '')) } catch { asked = null }
    const body = inferBody(asked, router.model)
    if (!body) return new Response(JSON.stringify({ error: 'request_too_large' }), { status: 413, headers: { 'Content-Type': 'application/json' } })
    const upstream = await fetchImpl(url, { method: 'POST', signal: init.signal, redirect: 'error',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', 'X-Wizard-Grant': router.grant },
      body: JSON.stringify(body) })
    if (!upstream.ok) return upstream
    const answer = inferAnswer(await upstream.text())
    if (!answer) return new Response(JSON.stringify({ error: 'provider_error' }), { status: 502, headers: { 'Content-Type': 'application/json' } })
    return new Response(JSON.stringify({ model: answer.model || router.model, choices: [{ index: 0, message: { role: 'assistant', content: answer.text } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
}

/**
 * The Tinfoil app's fast private model as a router, kept fresh in the background (the callers ask synchronously).
 * `current()` -> `{ url, model, key: '', account: 'tinfoil', via: 'tinfoil-app', grant }` or null (no Tinfoil app, not
 * connected, or no grant key for it). `grant(appId)` is the gateway's grant key for that app (agent-bridge.mjs).
 */
export function createTinfoilAppRoute({ appsJsonPath, grant = () => '', fetchImpl = fetch, address = 'local', ttlMs = 60_000, now = Date.now } = {}) {
  let cached = null
  let at = -Infinity
  let pending = null
  const load = async () => {
    try {
      const found = await fastModelRoutes(appsJsonPath, { primary: 'tinfoil', fetchImpl, address })
      const route = found.routes.find(r => r.provider === 'tinfoil' && r.private)
      const key = route ? String(grant(route.appId) || '') : ''
      cached = route && key ? { url: route.url, model: route.model, key: '', account: 'tinfoil', via: TINFOIL_APP_VIA, grant: key } : null
    } catch { cached = null }
    at = now()
  }
  const refresh = () => pending || (pending = load().finally(() => { pending = null }))
  return {
    current() {
      if (appsJsonPath && now() - at > ttlMs) refresh().catch(() => undefined)
      return cached
    },
    refresh,
  }
}
