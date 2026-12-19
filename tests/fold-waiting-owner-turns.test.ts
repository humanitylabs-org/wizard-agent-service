import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DurableRunQueue, queueRequestHash } from '../server/run-queue.mjs'
import { restoreOwnerTurns } from '../server/service.mjs'
import { runCheck } from '../qa/agent-parity/checks.mjs'
import { kinds } from '../qa/agent-parity/fixture.mjs'

// Issue 804 (James, 2 Dec 2026): "I haven't even finished making the first decisions yet and then every button tap
// queues another response from the agent." Owner messages waiting behind a running turn in one thread now reach the
// agent as ONE follow-up turn, in order, each with its own words and taps line.

const directories: string[] = []
const queues: DurableRunQueue[] = []
afterEach(async () => {
  for (const queue of queues.splice(0)) queue.close()
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

const SID = 'wizard_fold_thread'
const tap = (label: string, group: string) => `Tapped ${label} · ${group}\n[WIZARD_TAPS_V1]{"taps":[{"group":"${group}","button":"b","label":"${label}"}]}`

async function harness(options: { fail?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'as804-fold-'))
  directories.push(directory)
  const upstream = new Map<string, { status: string, output?: string }>()
  const launched: Array<{ key: string, body: any, trustedPaths: string[] }> = []
  const folds: Array<{ carrier: string, folded: string[] }> = []
  let busy = true
  const queue = new DurableRunQueue({
    statePath: join(directory, 'queue.sqlite3'), maxActive: 8, pollIntervalMs: 0, retryDelayMs: 50,
    activeSessionIds: async () => (busy ? [SID] : []), canDispatch: () => true,
    onFolded: (carrier: any, folded: any[]) => folds.push({ carrier: carrier.publicRunId, folded: folded.map((r) => r.publicRunId) }),
    launch: async (record: any) => {
      if (options.fail) throw Object.assign(new Error('refused'), { status: 400 })
      const id = `run_${launched.length + 1}`
      launched.push({ key: record.idempotencyKey, body: JSON.parse(record.body), trustedPaths: record.trustedPaths })
      upstream.set(id, { status: 'running' })
      return { upstreamRunId: id, status: 'running', payload: { status: 'running', run_id: id } }
    },
    lookup: async (record: any) => ({ payload: { ...upstream.get(record.upstreamRunId), run_id: record.upstreamRunId } }),
  })
  queues.push(queue)
  await queue.initialize()
  const send = async (input: unknown, { key = crypto.randomUUID(), sessionId = SID, extra = {}, trustedPaths = [] as string[], continuation = null as any } = {}) => {
    const body = JSON.stringify({ session_id: sessionId, input, model: 'fixture-model', provider: 'anthropic', require_model_lock: true, ...extra })
    return (await queue.admit({ runtime: 'direct', sessionId, idempotencyKey: key, requestHash: queueRequestHash('direct', body), body, trustedPaths, continuation })).record
  }
  const free = async () => { busy = false; await queue.tick(true) }
  return { queue, upstream, launched, folds, send, free }
}

describe('run queue: waiting owner messages fold into one turn (issue 804)', () => {
  it('three waiting owner messages start exactly one turn, in order, each with its own words and taps line', async () => {
    const h = await harness()
    const words = [tap('Turn it on', 'Smart inbox'), tap('Drop it', 'Quiet typing'), 'Also check the calendar']
    const ids = []
    for (const word of words) ids.push((await h.send(word, { key: `wos-${crypto.randomUUID()}` })).publicRunId)
    expect(h.launched).toHaveLength(0)
    await h.free()
    expect(h.launched).toHaveLength(1)
    expect(h.launched[0].body.input).toBe(words.join('\n\n'))
    expect((h.launched[0].body.input.match(/\[WIZARD_TAPS_V1\]/g) || [])).toHaveLength(2)
    expect(h.launched[0].body.model).toBe('fixture-model')
    expect(h.folds).toEqual([{ carrier: ids[0], folded: ids.slice(1) }])
    // Each message keeps its own words and run id, and follows the one turn.
    for (const [index, id] of ids.entries()) {
      const record = h.queue.get(id)!
      expect(JSON.parse(record.body).input).toBe(words[index])
      expect(record.status).toBe('running')
      expect(record.upstreamRunId).toBe('run_1')
      expect(h.queue.publicPayload(id)!.run_id).toBe(id)
    }
    h.upstream.set('run_1', { status: 'completed', output: 'One reply to all three' })
    for (const id of ids) expect((await h.queue.refreshRun(id))!.status).toBe('completed')
    for (const id of ids) expect(h.queue.publicPayload(id)!.output).toBe('One reply to all three')
    await h.queue.tick(true)
    expect(h.launched).toHaveLength(1)
    expect((await h.queue.summary()).queued).toBe(0)
  })

  it('messages admitted in the same millisecond keep the order they were sent in (issue 1012)', async () => {
    const h = await harness()
    const words = ['One', 'Two', 'Three', 'Four', 'Five', 'Six']
    const frozen = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    try { for (const word of words) await h.send(word) } finally { frozen.mockRestore() }
    const kept = (h.queue as any).database.prepare('SELECT body, created_at FROM wizard_run_queue ORDER BY created_at, public_run_id').all()
    expect(kept.map((row: any) => JSON.parse(row.body).input)).toEqual(words)
    expect(new Set(kept.map((row: any) => row.created_at)).size).toBe(words.length)
    await h.free()
    expect(h.launched.map((run) => run.body.input)).toEqual([words.join('\n\n')])
  })

  it('a single waiting message is sent exactly as before', async () => {
    const h = await harness()
    const record = await h.send([{ role: 'user', content: [{ type: 'text', text: 'Only one' }] }])
    await h.free()
    expect(h.launched).toHaveLength(1)
    expect(h.launched[0].body.input).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Only one' }] }])
    expect(h.queue.get(record.publicRunId)!.foldBody).toBeNull()
  })

  it('attachments stay with their message and every trusted path goes with the one turn', async () => {
    const h = await harness()
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }
    await h.send('First words', { trustedPaths: ['/opt/data/a.txt'] })
    await h.send([{ role: 'user', content: [{ type: 'text', text: 'With a photo' }, image] }], { trustedPaths: ['/opt/data/b.png'] })
    await h.free()
    expect(h.launched).toHaveLength(1)
    expect(h.launched[0].body.input).toEqual([{ role: 'user', content: [{ type: 'text', text: 'First words' }, { type: 'text', text: '\n\n' }, { type: 'text', text: 'With a photo' }, image] }])
    expect(h.launched[0].trustedPaths.sort()).toEqual(['/opt/data/a.txt', '/opt/data/b.png'])
  })

  it('service sends, other routes and machine words keep their own turns, and end a run of folded messages', async () => {
    const h = await harness()
    await h.send('Owner one')
    await h.send('Owner two')
    await h.send('Scheduled check', { key: 'schedule:job:1' })
    await h.send('Owner three')
    await h.send('Owner on another model', { extra: { model: 'fixture-other' } })
    await h.send('[Relayed by Mail] not the owner')
    await h.free()
    const inputs = () => h.launched.map((run) => run.body.input)
    expect(inputs()).toEqual(['Owner one\n\nOwner two'])
    for (let turn = 1; turn < 5; turn += 1) {
      h.upstream.set(`run_${turn}`, { status: 'completed', output: 'ok' })
      await h.queue.tick(true); await h.queue.tick(true)
    }
    expect(inputs()).toEqual(['Owner one\n\nOwner two', 'Scheduled check', 'Owner three', 'Owner on another model', '[Relayed by Mail] not the owner'])
  })

  it('a helper continuation is never folded', async () => {
    const h = await harness()
    await h.send('Owner words')
    await h.send('Owner words again', { key: 'wizard-follow-through-x', continuation: { kind: 'watch' } })
    await h.free()
    expect(h.launched.map((run) => run.body.input)).toEqual(['Owner words'])
  })

  it('a folded message can no longer be withdrawn or changed on its own (the shell sends a later word as a new message)', async () => {
    const h = await harness()
    await h.send('One')
    const second = await h.send('Two')
    await h.free()
    await expect(h.queue.cancel(second.publicRunId)).rejects.toMatchObject({ status: 409 })
    await expect(h.queue.appendGuidance(second.publicRunId, 'more')).rejects.toMatchObject({ status: 409, code: 'dispatch_already_attempted' })
  })

  it('a turn Wizard could not start fails for every folded message, and Retry on any of them resends all of them', async () => {
    const h = await harness({ fail: true })
    const first = await h.send('First')
    const second = await h.send('Second')
    await h.free()
    expect(h.queue.get(first.publicRunId)!.status).toBe('failed')
    expect(h.queue.get(second.publicRunId)!.status).toBe('failed')
    expect(h.queue.savedRetry(SID)!.publicRunId).toBe(first.publicRunId)
    const { record } = await h.queue.retrySaved(second.publicRunId, SID)
    expect(JSON.parse(record.body).input).toBe('First')
    expect(JSON.parse(h.queue.get(record.publicRunId)!.foldBody!).input).toBe('First\n\nSecond')
    expect(h.queue.get(second.publicRunId)!.mergedInto).toBe(record.publicRunId)
  })

  it('folded messages keep their state across a restart', async () => {
    const h = await harness()
    const a = await h.send('A'); const b = await h.send('B')
    await h.free()
    h.queue.close(); queues.pop()
    const again = new DurableRunQueue({ statePath: (h.queue as any).statePath, pollIntervalMs: 0, activeSessionIds: async () => [], launch: async () => { throw new Error('no second launch') }, lookup: async () => ({ payload: { status: 'completed', output: 'done' } }) })
    queues.push(again)
    await again.initialize()
    expect(again.get(b.publicRunId)!.mergedInto).toBe(a.publicRunId)
    expect((await again.refreshRun(b.publicRunId))!.status).toBe('completed')
    expect(again.get(a.publicRunId)!.status).toBe('completed')
  })
})

describe('history: a folded turn shows as the messages the owner sent (issue 804)', () => {
  const body = (input: string) => JSON.stringify({ session_id: SID, input })
  const records = [
    { publicRunId: 'wizardq_a', upstreamRunId: 'run_7', status: 'completed', createdAt: 100, body: body('First'), foldBody: body('First\n\nSecond\n\nThird'), payload: { created_at: 100.4 } },
    { publicRunId: 'wizardq_b', upstreamRunId: 'run_7', status: 'completed', createdAt: 101, body: body('Second'), mergedInto: 'wizardq_a', payload: {} },
    { publicRunId: 'wizardq_c', upstreamRunId: 'run_7', status: 'completed', createdAt: 102, body: body('Third'), mergedInto: 'wizardq_a', payload: {} },
  ]
  const queue = { admittedForSession: () => records }
  const read = (rows: object[], rowMeta: unknown = null, options = {}) => JSON.parse(restoreOwnerTurns(Buffer.from(JSON.stringify({ object: 'list', data: rows })), queue, SID, rowMeta, options).toString()).data
  const reply = { id: 11, session_id: SID, role: 'assistant', timestamp: 140, content: 'One reply' }

  it('Hermes 0.23 internal row, matched by its submission id: three owner bubbles, then the one reply', () => {
    const rows = read([{ id: 10, session_id: SID, role: 'user', display_kind: 'internal_notification', timestamp: 130, content: 'First\n\nSecond\n\nThird' }, reply],
      () => new Map([[10, { submission_id: 'run_7' }]]))
    expect(rows.map((row: any) => [row.role, row.content, row.display_kind])).toEqual([
      ['user', 'First', undefined], ['user', 'Second', undefined], ['user', 'Third', undefined], ['assistant', 'One reply', undefined]])
    expect(rows.slice(1, 3).map((row: any) => row.id)).toEqual(['queue-wizardq_b', 'queue-wizardq_c'])
  })
  it('matched by its words when the ids are unreadable (restricted agent), and on a plain row', () => {
    for (const kind of ['internal_notification', null]) {
      const rows = read([{ id: 10, session_id: SID, role: 'user', display_kind: kind, timestamp: 130, content: 'First\n\nSecond\n\nThird' }, reply], null, { ownerText: true })
      expect(rows.filter((row: any) => row.role === 'user').map((row: any) => row.content)).toEqual(['First', 'Second', 'Third'])
    }
  })
  it('still split once retention moved the queue rows into the owner-turn ledger', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'as804-ledger-'))
    directories.push(directory)
    const ledgerQueue = new DurableRunQueue({ statePath: join(directory, 'queue.sqlite3'), pollIntervalMs: 0, keepOwnerTurns: true,
      activeSessionIds: async () => [SID], launch: async () => ({ upstreamRunId: 'run_9', status: 'running', payload: { status: 'running', run_id: 'run_9' } }),
      lookup: async () => ({ payload: { status: 'completed', output: 'ok' } }) })
    queues.push(ledgerQueue)
    await ledgerQueue.initialize()
    for (const words of ['First', 'Second', 'Third']) {
      const sent = JSON.stringify({ session_id: SID, input: [{ role: 'user', content: [{ type: 'text', text: words }] }] })
      await ledgerQueue.admit({ runtime: 'direct', sessionId: SID, idempotencyKey: crypto.randomUUID(), requestHash: queueRequestHash('direct', sent), body: sent })
    }
    ;(ledgerQueue as any).activeSessionIds = async () => []
    await ledgerQueue.tick(true)
    const db = (ledgerQueue as any).database
    ;(ledgerQueue as any)._keepOwnerTurns(db.prepare('SELECT * FROM wizard_run_queue').all())
    db.exec('DELETE FROM wizard_run_queue')
    const kept = ledgerQueue.admittedForSession('direct', SID)
    expect(kept.map((r: any) => Boolean(r.ownerTurnLedger))).toEqual([true, true, true])
    const rows = JSON.parse(restoreOwnerTurns(Buffer.from(JSON.stringify({ object: 'list', data: [
      { id: 10, session_id: SID, role: 'user', display_kind: 'internal_notification', timestamp: Date.now() / 1000 + 1, content: [{ type: 'text', text: 'First' }, { type: 'text', text: '\n\n' }, { type: 'text', text: 'Second' }, { type: 'text', text: '\n\n' }, { type: 'text', text: 'Third' }] },
    ] })), ledgerQueue, SID, () => new Map([[10, { submission_id: 'run_9' }]])).toString()).data
    expect(rows.map((row: any) => row.content)).toEqual(['First', 'Second', 'Third'])
  })
  it('a routed agent without its owner-turn switch changes only the folded row', () => {
    const other = { id: 9, session_id: SID, role: 'user', display_kind: 'internal_notification', timestamp: 50, content: 'Earlier' }
    const rows = read([other, { id: 10, session_id: SID, role: 'user', display_kind: 'internal_notification', timestamp: 130, content: 'First\n\nSecond\n\nThird' }, reply], null, { ownerText: true, foldedOnly: true })
    expect(rows[0]).toEqual(other)
    expect(rows.filter((row: any) => row.role === 'user' && !row.display_kind).map((row: any) => row.content)).toEqual(['First', 'Second', 'Third'])
  })
})

describe('parity: every runtime kind folds waiting owner messages into one turn', () => {
  for (const kind of kinds) it(kind, async () => {
    const result = await runCheck(kind, 'fold-waiting-owner-turns')
    expect(result.reason ?? '').toBe('')
    expect(result.status).toBe('pass')
  }, 60_000)
})
