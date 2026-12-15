// wizard-os issue 1195: a send that failed for a reason Wizard has no name for said only "Not sent: Wizard could not
// deliver this message" and "The last request didn't finish", while the real error was on the box (or, for a
// model-locked start, not even kept). The failure now keeps its error and the Not sent line says it. Synthetic texts.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { failureReasonOf, unnamedFailureCopy, wordlessFailureCopy } from '../server/run-error.mjs'
import { DurableRunQueue, queueRequestHash } from '../server/run-queue.mjs'
import { upstreamError } from '../server/hermes-compat.mjs'
import { LockedRunBridge, hermesRefusal } from '../server/locked-run-bridge.mjs'

const REFUSAL = "Model 'gpt-6.1-terra' is not supported when using Codex with a ChatGPT account."
const dirs: string[] = []
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }) })

async function failedFirstSend(launch: (record: any) => Promise<any>) {
  const dir = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'failed-send-reason-'))
  dirs.push(dir)
  const q: any = new DurableRunQueue({ statePath: join(dir, 'q.sqlite3'), pollIntervalMs: 0, launch,
    lookup: async () => { throw new Error('no lookup expected') } })
  const body = JSON.stringify({ session_id: 'wizard_1195', input: 'https://x.com/synthetic/status/1', provider: 'openai-codex', model: 'gpt-6.1-terra', require_model_lock: true })
  await q.admit({ runtime: 'direct', sessionId: 'wizard_1195', idempotencyKey: 'k1195', requestHash: queueRequestHash('direct', body), body })
  await q.tick(true)
  const record = q.latestForSession('wizard_1195'), projection = q.latestProjections(['wizard_1195'])[0]
  q.close()
  return { record, projection }
}

describe('a failed send says the error it failed with (wizard-os#1195)', () => {
  it('Hermes refuses the run: its own words, not "could not start this queued work"', async () => {
    const { record, projection } = await failedFirstSend(async () => { throw upstreamError(400, JSON.stringify({ error: { message: REFUSAL, code: 'invalid_request' } })) })
    expect(record.status).toBe('failed')
    expect(projection.safeError).toBe(unnamedFailureCopy("Model 'gpt-6.1-terra' is not supported when using Codex with a ChatGPT account"))
    expect(projection.safeError).not.toMatch(/could not start this queued work|could not deliver/)
  })

  it('a model-locked start that fails inside Wizard keeps its error on the box and shows Hermes\' words', async () => {
    const thrown = Object.assign(new Error(`Selected model failed before acknowledgement: ${REFUSAL}`), { status: 422 })
    const { record, projection } = await failedFirstSend(async () => { throw thrown })
    expect(record.payload.error).toEqual({ message: thrown.message })
    expect(projection.safeError).toContain(`“Model 'gpt-6.1-terra' is not supported`)
    expect(projection.safeError).not.toContain('Selected model failed')
  })

  it('a run Hermes ends as failed with an error text shows that text (was: blank, only "didn\'t finish")', async () => {
    const { projection } = await failedFirstSend(async () => ({ upstreamRunId: 'run_' + 'a'.repeat(32),
      payload: { status: 'failed', error: 'Codex stream ended before response.completed (timeout after 600s)' } }))
    expect(projection.safeError).toBe(unnamedFailureCopy('Codex stream ended before response.completed (timeout after 600s)'))
  })

  it('a failure with no words of its own keeps the plain message (the Chats row still says could not deliver)', async () => {
    const { projection } = await failedFirstSend(async () => { throw Object.assign(new Error(''), { status: 422 }) })
    expect(projection.safeError).toBe('Wizard could not start this queued work.')
  })

  it('named failures keep their own words', async () => {
    const telegram = await failedFirstSend(async () => { throw upstreamError(403, JSON.stringify({ error: { message: 'refused', code: 'permission_denied' } })) })
    expect(telegram.projection.safeError).toMatch(/started in another app/)
    const preflight = await failedFirstSend(async () => ({ upstreamRunId: 'run_' + 'b'.repeat(32), payload: { status: 'failed', safe_error: 'Saved words.',
      error: { type: 'provider_preflight_failed', message: 'The selected AI provider could not start this request.' } } }))
    expect(preflight.projection.safeError).toBe('Saved words.')
  })

  it('reasons are short, one line and never carry a key', () => {
    const fake = ['sk', 'proj', 'Ab12', 'Cd34', 'Ef56', 'Gh78', 'Ij90'].join('-') // built at runtime: no key-shaped literal in the source
    expect(failureReasonOf({ status: 'failed', error: `Invalid key provided: ${fake} for this account` })).toBe('Invalid key provided: [redacted] for this account')
    expect(failureReasonOf({ status: 'failed', error: `Hermes rejected ${fake.replace(/-/g, '')} here` })).toBe('Hermes rejected [redacted] here')
    expect(failureReasonOf({ status: 'failed', error: 'x'.repeat(500) }).length).toBeLessThanOrEqual(200)
    expect(failureReasonOf({ status: 'failed', error: 'Hermes request failed' })).toBe('')
    expect(failureReasonOf({ status: 'failed', output: 'Your request was not processed.\n\nProvider said: Model overloaded, try later.' })).toBe('Model overloaded, try later')
    expect(failureReasonOf({ status: 'failed', error: { type: 'provider_sign_in_expired', message: 'Provider sign-in expired.' } })).toBe('')
  })
})

// Issue 964: the first chat on a fresh Mac ended as "Needs retry · Claude Opus — The last request didn't finish" with no
// reason. Shapes taken from a real Hermes v0.23.3 run (a model stream that stops without an error ends `failed` with no
// error and no copy) and from Hermes' own failure copies ("Details:", "⚠️ No reply:", turn_exit_reason). Synthetic texts.
describe('a run Hermes ended with few or no words still names what happened (issue 964)', () => {
  const ended = (payload: any) => failedFirstSend(async () => ({ upstreamRunId: 'run_' + 'c'.repeat(32), payload: { status: 'failed', ...payload } }))

  it('nothing at all: the model ended the turn without an answer and without an error (was: no line)', async () => {
    const { record, projection } = await ended({ output: '' })
    expect(record.status).toBe('failed')
    expect(projection.safeError).toBe(wordlessFailureCopy({ status: 'failed', output: '' }))
    expect(projection.safeError).toMatch(/^The AI model ended this turn without an answer and without an error\. Your message is saved/)
  })

  it('a partial answer with no error says the reply stopped partway', async () => {
    const { projection } = await ended({ output: 'Synthetic partial answer' })
    expect(projection.safeError).toMatch(/^The answer stopped partway through/)
  })

  it('Hermes\' "Details:" line is the reason, also when the copy rides the error', async () => {
    const copy = 'Hermes hit repeated errors and stopped this turn so it would not keep retrying.\n\nDetails: Native request failed: error_during_execution'
    expect((await ended({ output: copy })).projection.safeError).toBe(unnamedFailureCopy('Native request failed: error_during_execution'))
    expect((await ended({ error: copy })).projection.safeError).toBe(unnamedFailureCopy('Native request failed: error_during_execution'))
  })

  it('Hermes\' "No reply" explanation and its turn_exit_reason are the reason', async () => {
    const noReply = await ended({ output: '⚠️ No reply: the model provider didn\'t answer after all retries. Send /retry, or switch models with /model.' })
    expect(noReply.projection.safeError).toBe(unnamedFailureCopy('The model provider didn\'t answer after all retries. Send /retry, or switch models with /model'))
    const exit = await ended({ output: '', turn_exit_reason: 'empty_response_exhausted' })
    expect(exit.projection.safeError).toBe(unnamedFailureCopy('The AI model sent back no answer, even after retries'))
    const unknown = await ended({ output: '', turn_exit_reason: 'synthetic_new_reason' })
    expect(unknown.projection.safeError).toBe(unnamedFailureCopy('Hermes ended the turn early (synthetic_new_reason)'))
    // Real Hermes v0.23.3 copy for a model whose reasoning used the whole output budget (no error, no exit reason).
    const budget = await ended({ output: '⚠️ **No visible answer was produced.** The model hit its output-token limit on every continuation attempt.\n\nTo fix this:\n→ Lower reasoning effort' })
    expect(budget.projection.safeError).toBe(unnamedFailureCopy('No visible answer was produced. The model hit its output-token limit on every continuation attempt'))
    const partialThenNotice = await ended({ output: 'Synthetic partial answer\n\n⚠️ No reply: streaming stopped early and only a partial response was recovered.' })
    expect(partialThenNotice.projection.safeError).toBe(unnamedFailureCopy('Streaming stopped early and only a partial response was recovered'))
  })

  it('Wizard\'s own lines and errors are never replaced', async () => {
    expect((await ended({ output: '', safe_error: 'Saved words.' })).projection.safeError).toBe('Saved words.')
    expect((await ended({ error: 'Synthetic own error' })).projection.safeError).toBe(unnamedFailureCopy('Synthetic own error'))
    expect(wordlessFailureCopy({ status: 'completed', output: '' })).toBe('')
    expect(wordlessFailureCopy({ status: 'failed', error: { type: 'provider_sign_in_expired' } })).toBe('')
  })
})

describe('the model-locked start keeps Hermes\' words', () => {
  it('reads Hermes\' JSON refusal', () => {
    expect(hermesRefusal(JSON.stringify({ error: { message: REFUSAL } }))).toBe(REFUSAL)
    expect(hermesRefusal(JSON.stringify({ error: 'session_busy' }))).toBe('session_busy')
    expect(hermesRefusal('<html>')).toBe('')
  })

  it('an error before the run starts carries its message', async () => {
    const stream = `event: error\ndata: ${JSON.stringify({ message: REFUSAL })}\n\nevent: done\ndata: {}\n\n`
    const bridge = new LockedRunBridge({ origin: 'http://hermes.invalid', log: () => {},
      fetchImpl: async () => new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }) })
    const send = bridge.fetch('http://hermes.invalid/v1/runs', { method: 'POST', headers: { 'Idempotency-Key': 'k' },
      body: JSON.stringify({ session_id: 'wizard_1195', input: 'hi', model: 'gpt-6.1-terra', provider: 'openai-codex', require_model_lock: true }) })
    await expect(send).rejects.toThrow(`Selected model failed before acknowledgement: ${REFUSAL}`)
  })

  it('a refused start carries Hermes\' words', async () => {
    const bridge = new LockedRunBridge({ origin: 'http://hermes.invalid', log: () => {},
      fetchImpl: async () => new Response(JSON.stringify({ error: { message: REFUSAL } }), { status: 400, headers: { 'Content-Type': 'application/json' } }) })
    const send = bridge.fetch('http://hermes.invalid/v1/runs', { method: 'POST', headers: { 'Idempotency-Key': 'k' },
      body: JSON.stringify({ session_id: 'wizard_1195', input: 'hi', model: 'gpt-6.1-terra', provider: 'openai-codex', require_model_lock: true }) })
    await expect(send).rejects.toThrow(`Selected model was rejected before execution (400): ${REFUSAL}`)
  })

  it('a refusal no retry can change fails the send; a busy session still retries', async () => {
    const refused = (status: number, error: any) => new LockedRunBridge({ origin: 'http://hermes.invalid', log: () => {},
      fetchImpl: async () => new Response(JSON.stringify({ error }), { status, headers: { 'Content-Type': 'application/json' } }) })
      .fetch('http://hermes.invalid/v1/runs', { method: 'POST', headers: { 'Idempotency-Key': 'k' },
        body: JSON.stringify({ session_id: 'wizard_1195', input: 'hi', model: 'gpt-6.1-terra', provider: 'openai-codex', require_model_lock: true }) })
      .then(() => null, (e: any) => e)
    const unroutable = await refused(409, { message: 'Requested Browser model lock cannot be routed; refusing silent global fallback', code: 'model_lock_unavailable' })
    expect(unroutable.status).toBe(422)
    expect((await refused(400, { message: REFUSAL })).status).toBe(422)
    expect((await refused(409, 'session_busy')).status).toBe(409)
    expect((await refused(503, { message: 'restarting' })).status).toBe(503)
    // In the queue: the unroutable lock ends as a failed send that says why, not a send retried for ever.
    const { record, projection } = await failedFirstSend(async () => { throw unroutable })
    expect(record.status).toBe('failed')
    expect(projection.safeError).toBe('This chat’s model isn’t available on this Wizard right now · tap the model name, pick another, then Retry')
    expect(record.payload.error).toEqual({ message: unroutable.message, code: 'model_lock_unavailable' })
  })
})
