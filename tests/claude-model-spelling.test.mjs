import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { LockedRunBridge, canonicalModelRoute, healSpellingMismatch, runtimeMatches } from '../server/locked-run-bridge.mjs'
const route = { model: 'glm-5-3', provider: 'custom:tinfoil-operator' }
const start = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'synthetic-key' }, body: JSON.stringify(body) })
const frame = (name, p) => `event: ${name}\ndata: ${JSON.stringify(p)}\n\n`
const stream = text => new Response(text, { headers: { 'Content-Type': 'text/event-stream' } })
// Issue 874: the picker's dotted Fable id (claude-fable-5.1) runs on Hermes as claude-fable-5-1.
const fable = { model: 'claude-fable-5.1', provider: 'anthropic' }
test('a dotted Claude Fable lock is sent with the dashed id Hermes runs and reports (issue 874)', async () => {
 const calls = []
 const b = new LockedRunBridge({ origin: 'http://localhost:8865', log: () => {}, fetchImpl: async (_, init) => {
  const body = JSON.parse(init.body); calls.push(body)
  return stream(frame('run.started', { run_id: 'run_fable', runtime: { model: '', provider: '', requested: { model: body.model, provider: body.provider }, model_lock: 'accepted' } })
   + frame('run.completed', { runtime: { model: 'claude-fable-5-1', provider: 'anthropic', model_lock: 'confirmed' } }))
 } })
 const r = await b.fetch('http://localhost:8865/v1/runs', start({ session_id: 'wizard_synthetic', input: 'synthetic text', ...fable, require_model_lock: true }))
 assert.equal(r.status, 202)
 assert.equal(calls[0].model, 'claude-fable-5-1'); assert.equal(calls[0].provider, 'anthropic')
 await Promise.all([...b.streams])
 assert.equal([...b.entries.values()][0].state, 'completed')
})
test('a thread whose stored route is the dotted Fable id heals on its next send (issue 874)', async () => {
 const calls = []
 const b = new LockedRunBridge({ origin: 'http://localhost:8865', sessionRoute: () => ({ ...fable }), log: () => {}, fetchImpl: async (_, init) => {
  const body = JSON.parse(init.body); calls.push(body)
  return stream(frame('run.started', { run_id: 'run_stored', runtime: { model: body.model, provider: body.provider, model_lock: 'accepted' } }))
 } })
 await b.fetch('http://localhost:8865/v1/runs', start({ session_id: 'wizard_synthetic', input: 'synthetic text' }))
 assert.equal(calls[0].model, 'claude-fable-5-1')
})
test('only Claude ids on the Anthropic route change; Opus, ChatGPT, Tinfoil and other routes keep theirs (issue 874)', () => {
 for (const kept of [{ model: 'claude-opus-5-5', provider: 'anthropic' }, { model: 'gpt-5.5', provider: 'openai-codex' }, route,
  { model: 'anthropic/claude-fable-5.1', provider: 'openrouter' }, { model: 'claude-sonnet-4.5', provider: 'copilot' }])
  assert.equal(canonicalModelRoute(kept), kept)
 assert.deepEqual(canonicalModelRoute({ ...fable, version: 3 }), { model: 'claude-fable-5-1', provider: 'anthropic', version: 3 })
 assert.equal(canonicalModelRoute({ model: 'claude-fable-5.1', provider: 'claude-subscription-directsdk-experimental' }).model, 'claude-fable-5-1')
})
test('runtimeMatches treats the dotted and dashed spelling of one Claude model as the same model (issue 874)', () => {
 assert.equal(runtimeMatches({ model: 'claude-fable-5-1', provider: 'anthropic' }, fable), true)
 assert.equal(runtimeMatches({ model: 'claude-opus-5-5', provider: 'anthropic' }, fable), false)
 assert.equal(runtimeMatches({ model: 'claude-fable-5-1', provider: 'openrouter' }, fable), false)
 assert.equal(runtimeMatches({ model: 'gpt-5-5', provider: 'openai-codex' }, { model: 'gpt-5.5', provider: 'openai-codex' }), false)
})
test('a run Hermes failed only on the Fable spelling is reported completed; real mismatches still fail (issue 874)', async () => {
 const mismatch = (expected, actual, provider = 'anthropic') => ({ status: 'failed', output: null,
  error: `confirmed model lock runtime mismatch: expected provider=${provider} model=${expected}; actual provider=${provider} model=${actual}` })
 let answer = mismatch('claude-fable-5.1', 'claude-fable-5-1')
 const b = new LockedRunBridge({ origin: 'http://localhost:8865', fetchImpl: async () => new Response(JSON.stringify(answer), { headers: { 'Content-Type': 'application/json' } }) })
 let value = await (await b.fetch('http://localhost:8865/v1/runs/run_fable')).json()
 assert.equal(value.status, 'completed'); assert.equal(value.error, undefined)
 answer = mismatch('claude-fable-5.1', 'claude-opus-5-5')
 value = await (await b.fetch('http://localhost:8865/v1/runs/run_fable')).json()
 assert.equal(value.status, 'failed')
 assert.equal(healSpellingMismatch({ status: 'failed', error: { message: mismatch('claude-fable-5.1', 'claude-fable-5-1').error } }).status, 'completed')
 assert.equal(healSpellingMismatch(mismatch('gpt-5.5', 'gpt-5-5', 'openai-codex')), null)
})
test('a Fable send journalled with the dotted id before the upgrade replays under its key (issue 874)', async () => {
 let calls = 0
 const b = new LockedRunBridge({ origin: 'http://localhost:8865', log: () => {}, fetchImpl: async () => { calls++; return stream('') } })
 const body = { session_id: 'wizard_synthetic', input: 'synthetic text', ...fable, require_model_lock: true }
 const key = createHash('sha256').update('wizard_synthetic\0synthetic-key').digest('hex')
 b.entries.set(key, { sessionId: 'wizard_synthetic', ...fable, runId: 'run_old', state: 'running', createdAt: Date.now(),
  requestHash: createHash('sha256').update(JSON.stringify({ ...body, ...fable })).digest('hex') })
 const r = await b.fetch('http://localhost:8865/v1/runs', start(body))
 assert.equal(r.headers.get('Idempotency-Replayed'), 'true'); assert.equal((await r.json()).run_id, 'run_old'); assert.equal(calls, 0)
})
