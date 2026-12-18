// Issue 1004: Hermes ends a turn whose model produced nothing as `completed`, with only its "⚠️ No reply: …" notice as
// the output. The thread showed the owner's message and nothing else (routed agents), or called the notice a reply
// "produced but not saved" (main), and Retry was refused because the run was not failed. Synthetic texts only.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { noReplyFailure, noReplyRun, refusalCopy } from '../server/run-error.mjs'
import { DurableRunQueue, queueRequestHash } from '../server/run-queue.mjs'

const NOTICE = "⚠️ No reply: claude-fable-5-1 didn't produce a reply this time, even after retries. Send `continue` to try again, or switch models with /model."
const REFUSED = "⚠️ Claude's safety filter refused this request, so the model didn't answer. Try another model or reword it.\n\nProvider said: Output blocked by content filtering policy"
const dirs: string[] = []
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }) })

describe('noReplyRun / noReplyFailure (issue 1004)', () => {
  it('reads a completed run whose output is only the no-reply notice, in plain words without CLI hints', () => {
    expect(noReplyRun({ status: 'completed', output: NOTICE })?.kind).toBe('no_reply')
    const shown = noReplyFailure({ status: 'completed', output: NOTICE })
    expect(shown?.safeError).toBe("No reply: claude-fable-5-1 didn't produce a reply this time, even after retries. Your message is saved: tap Retry, or choose another model.")
    expect(shown?.safeError).not.toMatch(/continue|\/model|produced but not saved/)
    expect(shown?.runError).toBeNull()
  })
  it('an empty completed output with an empty-response exit is a no-reply turn too', () => {
    expect(noReplyFailure({ status: 'completed', output: '', turn_exit_reason: 'empty_response_exhausted' })?.safeError)
      .toBe('No reply: The AI model sent back no answer, even after retries. Your message is saved: tap Retry, or choose another model.')
  })
  it('a refusal notice is the #942 refusal: provider_refusal and its copy', () => {
    const shown = noReplyFailure({ status: 'completed', output: REFUSED, runtime: { provider: 'claude-subscription' } })
    expect(shown?.runError?.code).toBe('provider_refusal')
    expect(shown?.safeError).toBe(refusalCopy('claude-subscription'))
    expect(noReplyRun({ status: 'completed', output: 'x', failure_reason: 'content_policy_blocked' })?.kind).toBe('refusal')
  })
  it('real replies, partial replies, failed runs and empty runs without an exit reason are not no-reply turns', () => {
    expect(noReplyRun({ status: 'completed', output: 'Here is the answer.' })).toBeNull()
    expect(noReplyRun({ status: 'completed', output: `The answer is 4${'\n\n'}${NOTICE}` })).toBeNull()
    expect(noReplyRun({ status: 'completed', output: 'Your safety filter refused question is interesting.' })).toBeNull()
    expect(noReplyRun({ status: 'failed', output: NOTICE })).toBeNull()
    expect(noReplyRun({ status: 'completed', output: '' })).toBeNull()
    expect(noReplyRun({ status: 'completed', output: '', turn_exit_reason: 'text_response(stop)' })).toBeNull()
  })
})

async function completedWith(payload: any) {
  const dir = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'no-reply-1004-'))
  dirs.push(dir)
  const q: any = new DurableRunQueue({ statePath: join(dir, 'q.sqlite3'), pollIntervalMs: 0, launch: async () => ({}),
    lookup: async () => { throw new Error('no lookup expected') }, canDispatch: async () => false } as any)
  const body = JSON.stringify({ session_id: 'wizard_1004', input: 'Synthetic question', provider: 'claude-subscription', model: 'claude-fable-5-1' })
  const { record } = await q.admit({ runtime: 'direct', sessionId: 'wizard_1004', idempotencyKey: 'k1004', requestHash: queueRequestHash('direct', body), body })
  q._update(record.publicRunId, { status: 'completed', payload: { status: 'completed', ...payload }, terminalAt: Date.now() / 1000 })
  return { q, id: record.publicRunId }
}

describe('the run queue reads a no-reply turn as failed, and never re-runs it (issue 1004)', () => {
  it('projection failed with the line, Retry offered, no #882 saved reply, stored row still completed', async () => {
    const { q, id } = await completedWith({ output: NOTICE, turn_exit_reason: 'empty_response_exhausted', usage: { input_tokens: 9, output_tokens: 0, total_tokens: 9 } })
    try {
      const projection = q.latestProjections(['wizard_1004'])[0]
      expect(projection.status).toBe('failed')
      expect(projection.safeError).toMatch(/^No reply: claude-fable-5-1 didn't produce a reply/)
      const saved = q.savedRetry('wizard_1004')
      expect(saved?.publicRunId).toBe(id)
      expect(saved?.status).toBe('failed')
      expect(q.savedReply('wizard_1004')).toBeNull()
      expect(q.get(id).status).toBe('completed')
      const { record } = q._retrySavedRow(id, 'wizard_1004', { model: 'gpt-6.1-terra', provider: 'openai-codex' })
      expect(JSON.parse(record.body)).toMatchObject({ input: 'Synthetic question', model: 'gpt-6.1-terra', provider: 'openai-codex' })
    } finally { q.close() }
  })
  it('a refusal notice projects provider_refusal with the refusal copy', async () => {
    const { q } = await completedWith({ output: REFUSED })
    try {
      const projection = q.latestProjections(['wizard_1004'])[0]
      expect(projection.status).toBe('failed')
      expect(projection.runError?.code).toBe('provider_refusal')
      expect(projection.safeError).toBe(refusalCopy(projection.runError.provider))
    } finally { q.close() }
  })
  it('a completed real reply is untouched: completed, no Retry, still the #882 saved reply', async () => {
    const { q } = await completedWith({ output: 'Synthetic real answer', usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 } })
    try {
      expect(q.latestProjections(['wizard_1004'])[0].status).toBe('completed')
      expect(q.savedRetry('wizard_1004')).toBeNull()
      expect(q.savedReply('wizard_1004')?.output).toBe('Synthetic real answer')
    } finally { q.close() }
  })
})
