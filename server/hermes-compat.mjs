// Hermes v0.22.1 public HTTP contract. No authority over Hermes state.
export function upstreamError(status, raw, retryAfter) {
  let payload
  try { payload = JSON.parse(String(raw)) } catch { payload = null }
  const error = payload?.error
  return Object.assign(new Error(typeof error?.message === 'string' ? error.message : 'Hermes request failed'), {
    status, code: typeof error?.code === 'string' ? error.code : '',
    upstreamError: error && typeof error === 'object' ? error : undefined,
    retryAfter,
  })
}

export function retryDelaySeconds(value, fallback, now = Date.now()) {
  if (typeof value !== 'string' || value.length > 128) return fallback
  const seconds = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : (Date.parse(value) - now) / 1000
  // A finite server delay is never shortened; absurd/unparseable dates aren't timers.
  return Number.isFinite(seconds) && seconds >= 0 ? Math.max(fallback, seconds) : fallback
}

export function admissionFailure(error) {
  const code = error?.code
  const messages = {
    // 9 Nov 2026: a thread started in another app (Telegram) is listed in Chats, but Hermes refuses every reply
    // WizardOS sends into it (gateway/session_api_turn.py: foreign session source). Retry can never succeed.
    permission_denied: 'This chat was started in another app, such as Telegram, so WizardOS can’t add to it. Your message is saved. Reply in that app, or start a new chat.',
    idempotency_key_conflict: 'This reply conflicts with an earlier delivery. It was not sent again.',
    admission_conflict: 'Hermes could not identify this admission safely. It was not sent again.',
    // wizard-ux issue 1973: a reply sent on the thread's saved route (the phone could not name one) into a thread that has
    // none. Picking a model saves one, so Retry then works.
    no_model_route: 'Couldn’t tell which AI runs this chat · tap the model name, pick one, then Retry',
    // wizard-os issue 1195: the chat's model lock has no route on this Hermes (api_server _runtime_lock_error). The same
    // send can never go through on it; another model can.
    model_lock_unavailable: 'This chat’s model isn’t available on this Wizard right now · tap the model name, pick another, then Retry',
  }
  return messages[code] || null
}

export function validateRecoveryIdentity(body, current) {
  if (!body || Object.keys(body).sort().join(',') !== 'admission_id,execution_generation'
      || typeof body.admission_id !== 'string' || !Number.isSafeInteger(body.execution_generation)) {
    throw Object.assign(new Error('invalid_params'), { status: 400, code: 'invalid_params' })
  }
  // Do not require status=unknown here: upstream accepts an exact repeat of a committed receipt.
  if (body.admission_id !== current.admission_id || body.execution_generation !== current.execution_generation) {
    throw Object.assign(new Error('stale_generation'), { status: 409, code: 'stale_generation' })
  }
}
