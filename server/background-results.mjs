// Manual recovery of finished work. Canonical Hermes results are the durable source; the Service's existing
// run queue is the durable admission ledger. Discovery never starts a model and never writes Hermes state.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { atomicStoreWrite } from './store-migration.mjs'
import { readUndeliveredHelperReceipts, RECEIPT_PREFIX, receiptKey, completionDelegationId } from './delegation-receipts.mjs'
import { parseStatus } from './thread-status.mjs'
import { trackWork } from './speed-meter.mjs'

const ID = /^[A-Za-z0-9._:-]{1,180}$/
const WIZARD = /^(wizard_|wizard-assistant-)[A-Za-z0-9._:-]+$/
const ACTIVE = new Set(['queued', 'running', 'waiting_for_approval', 'stopping'])
const CATALOG_PAGE_SIZE = 50
const CATALOG_ROW_LIMIT = 50_000
const HISTORY_CONCURRENCY = 2
const RECEIPT_THREADS = 200
const READ_DEADLINE_MIN_MS = 5000
const READ_DEADLINE_MAX_MS = 10_000
const PREFIX = '[ASYNC DELEGATION BATCH COMPLETE'
const INTERNAL = /^\s*\[(?:ASYNC DELEGATION BATCH COMPLETE|Wizard follow-through|CONTEXT COMPACTION|CONTEXT SUMMARY|PRIOR CONTEXT|IMPORTANT:|System:|Your active task list|Your previous agent loop)/
const rowsOf = p => Array.isArray(p?.data) ? p.data : Array.isArray(p?.sessions) ? p.sessions : []
const textOf = row => typeof row?.content === 'string' ? row.content : Array.isArray(row?.content)
  ? row.content.filter(part => typeof part?.text === 'string').map(part => part.text).join('\n') : ''
const human = row => row?.role === 'user' && textOf(row).trim() && !INTERNAL.test(textOf(row)) && !['async_delegation_complete', 'internal_notification', 'system', 'hidden'].includes(row.display_kind)
// A helper the parent itself stopped (every task interrupted or cancelled) after the parent already
// gave its final done reply is not unfinished work: its late result must not raise Needs you (issue 467).
const STOPPED = new Set(['interrupted', 'cancelled'])
export const batchTaskStatuses = text => [...String(text || '').matchAll(/^--- \S+ TASK \d+\/\d+.*?\(status=([a-z_]+)/gmu)].map(match => match[1])
export const allStopped = statuses => Array.isArray(statuses) && statuses.length > 0 && statuses.every(state => STOPPED.has(String(state)))
const finalAssistant = row => row.role === 'assistant' && textOf(row).trim() && !['commentary', 'hidden'].includes(row.display_kind) && !row.tool_calls?.length
export function doneBefore(rows, at) {
  const latest = rows.map((row, n) => ({ ...row, n })).filter(row => Number(row.timestamp) <= Number(at))
    .sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0) || Number(b.id || b.n) - Number(a.id || a.n))
    .find(row => human(row) || finalAssistant(row))
  return Boolean(latest && latest.role === 'assistant' && parseStatus(textOf(latest))?.state === 'done')
}
const identity = (root, source) => `bg_${createHash('sha256').update(`${root}\0${source}`).digest('hex').slice(0, 32)}`
const error = (message, status = 409) => Object.assign(new Error(message), { status })
// Service-written queue identity of an owner-approved manual Continue. The run queue stores it in its
// continuation column, which no client path can set; the body marker alone carries no authority.
export const BACKGROUND_RECOVERY_KIND = 'background-recovery'
export const MARKER = '_wizard_background_recovery'
// Reason and Dismiss for this service-added Needs you (issue 469). On for everyone (switch removed).
export const SAVED_RESULT_REASON = 'A helper finished after this chat closed'
const DISMISSED_CAP = 2000

/** Saved results the owner dismissed (Dismiss, Done or Archive on any device), kept on the box so every device
 * reads the same answer. A small JSON file: result id -> { session_id, at } for Dismiss, and thread id -> at (ms)
 * for Done and Archive, which clear every saved result of the thread that finished by then, also one no scan has
 * seen yet or one of a thread that is already archived. A result that finishes later shows. Oldest fall off past the cap. */
export function createDismissals(path = '', now = Date.now) {
  let ids = null, threads = null
  const load = () => {
    if (ids) return
    ids = new Map(); threads = new Map()
    if (!path) return
    try {
      const value = JSON.parse(readFileSync(path, 'utf8'))
      for (const [id, row] of Object.entries(value?.dismissed || {})) {
        if (/^bg_[0-9a-f]{32}$/.test(id) && typeof row?.session_id === 'string') ids.set(id, { session_id: row.session_id, at: Number(row.at) || 0 })
      }
      for (const [id, at] of Object.entries(value?.threads || {})) if (WIZARD.test(id) && Number.isFinite(Number(at))) threads.set(id, Number(at))
    } catch {}
  }
  const save = () => {
    for (const map of [ids, threads]) while (map.size > DISMISSED_CAP) map.delete(map.keys().next().value)
    if (path) atomicStoreWrite(path, `${JSON.stringify({ schema: 1, dismissed: Object.fromEntries(ids), threads: Object.fromEntries(threads) })}\n`, { inventory: false })
  }
  return {
    hasId: id => { load(); return ids.has(id) },
    // row: a saved result ({ id, sessionId, at } with `at` in Hermes seconds).
    has: row => { load(); return ids.has(row.id) || (threads.has(row.sessionId) && Number(row.at) * 1000 <= threads.get(row.sessionId)) },
    add(entries) {
      load()
      let added = 0
      for (const { id, sessionId } of entries) if (!ids.has(id)) { ids.set(id, { session_id: sessionId, at: now() }); added++ }
      if (added) save()
      return added
    },
    thread(sessionId) { load(); threads.delete(sessionId); threads.set(sessionId, now()); save() },
  }
}

function snapshot(rows, at) {
  const ordered = rows.map((row, n) => ({ ...row, n })).sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0) || Number(b.id || b.n) - Number(a.id || a.n))
  const user = ordered.find(human)
  const assistant = ordered.find(row => row.role === 'assistant' && textOf(row).trim() && !['commentary', 'hidden'].includes(row.display_kind) && !row.tool_calls?.length)
  const gate = assistant && Number(assistant.timestamp) >= Number(user?.timestamp || 0) ? parseStatus(textOf(assistant))?.state : null
  return { boundary: String(user?.id || ''), moved: Number(user?.timestamp || 0) > at, gated: ['needs_you', 'check'].includes(gate) }
}

export function createBackgroundResults({ request, sessionDbPath = '',
  readReceipts = ({ ids, now }) => readUndeliveredHelperReceipts(sessionDbPath, { now, maxAgeSeconds: Number.MAX_SAFE_INTEGER, sessionIds: ids }),
  queue, held = async () => [], now = Date.now, refreshMs = 15_000, dismissedPath = '' }) {
  const dismissals = createDismissals(dismissedPath, now)
  const dismissed = row => dismissals.has(row)
  let cache = { at: 0, records: [], sessions: [], complete: true }
  let inflight = null
  let discovery = null
  // Marks the running scan step as waiting on a worker (speed-meter.mjs trackWork).
  let parked = promise => promise
  let completedUnreported = false
  let retryAt = 0
  // Catalog enrichment has a substantial fixed cost even for small pages. Give
  // measured slow reads headroom, not an unbounded wait. Keep history latency
  // separate so fast message reads cannot erase the catalog's observed budget.
  const deadlines = { catalog: READ_DEADLINE_MIN_MS, history: READ_DEADLINE_MIN_MS }
  const requestBounded = async path => {
    const kind = path.startsWith('/api/sessions?') ? 'catalog' : 'history'
    // Only idempotent reads retry, once, with a NEW signal. A second timeout
    // remains a visible failure even at the maximum individual read deadline.
    for (let attempt = 0; ; attempt++) {
      const started = now()
      try {
        const value = await request(path, { signal: AbortSignal.timeout(deadlines[kind]) })
        deadlines[kind] = Math.max(READ_DEADLINE_MIN_MS, Math.min(READ_DEADLINE_MAX_MS, Math.ceil((now() - started) * 2 + 1000)))
        return value
      } catch (failure) {
        if (!['AbortError', 'TimeoutError'].includes(failure?.name)) throw failure
        deadlines[kind] = Math.min(READ_DEADLINE_MAX_MS, deadlines[kind] * 2)
        if (attempt) throw failure
      }
    }
  }
  const reads = new Map()
  const clicks = new Map()
  const recent = async (id, fresh = false, revision = '') => {
    const previous = reads.get(id)
    if (!fresh && previous?.revision === revision) return previous.rows
    const rows = rowsOf(await requestBounded(`/api/sessions/${encodeURIComponent(id)}/messages?order=latest&limit=100`)).map(row => ({
      id: row.id, role: row.role, timestamp: row.timestamp, finish_reason: row.finish_reason, display_kind: row.display_kind,
      // Native photos/voice are real human turns too. Keep their boundary without retaining base64 media or
      // unrelated reasoning in the discovery cache. Completion text is retained for the explicit replay.
      content: row.role === 'tool' ? (typeof row.content === 'string' ? row.content : JSON.stringify(row.content ?? ''))
        : textOf(row) || (row.role === 'user' && Array.isArray(row.content) && row.content.length ? '[Human attachment]' : ''),
      tool_calls: row.tool_calls,
    }))
    reads.set(id, { revision, rows })
    return rows
  }
  const threadRows = async (root, readId, fresh = false, revision = '') => {
    const rows = await recent(readId, fresh, revision)
    if (root === readId) return rows
    const rootRows = await recent(root, fresh, revision)
    const unique = new Map()
    for (const row of [...rows, ...rootRows]) unique.set(String(row.id), row)
    return [...unique.values()]
  }
  const admitted = key => queue()?.byIdempotencyKey('direct', key)
  // Which of these threads a turn holds: Hermes' leases (`held`, read off the HTTP thread: issue 1041) or our own queue.
  // `sessionTruth` answers for the threads it knows, so only the others are asked for.
  const busyIn = async (ids, sessionTruth) => {
    const wanted = [...new Set(ids)], ask = wanted.filter(id => !sessionTruth?.has(id))
    const leased = new Set(ask.length ? await held(ask) : [])
    return new Set(wanted.filter(id => (sessionTruth?.has(id) ? sessionTruth.get(id)?.active === true : leased.has(id)) || ACTIVE.has(queue()?.latestStatus(id))))
  }
  const consumed = (rows, delegationId, at, messageId, sourceKind = 'transcript') => rows.some(row => {
    if (delegationId && row.role === 'user' && textOf(row).includes(`${RECEIPT_PREFIX}${delegationId}\n`)) return true
    if (delegationId && Number(row.timestamp) > at && (row.role === 'tool' || row.role === 'assistant' && row.tool_calls?.length)) {
      return JSON.stringify(row.role === 'tool' ? row.content : row.tool_calls).includes(delegationId)
    }
    // Legacy completion without a delegation identity: a later final assistant is its ordinary resolution.
    return sourceKind === 'transcript' && row.role === 'assistant' && !row.tool_calls?.length && !['commentary', 'hidden'].includes(row.display_kind)
      && (Number(row.timestamp) > at || Number(row.id) > Number(messageId)) && ['stop', 'end_turn'].includes(row.finish_reason)
  })
  const acceptable = async (candidate, rows) => {
    const snap = snapshot(rows, candidate.at)
    if (candidate.stopped && doneBefore(rows, candidate.at)) return null
    if (snap.moved || snap.gated || consumed(rows, candidate.delegationId, candidate.at, candidate.messageId, candidate.sourceKind)) return null
    if ((await busyIn([candidate.sessionId, candidate.readId])).size) return null
    return { ...candidate, boundary: snap.boundary }
  }
  // A large history is a finite scan, not a slow individual request. Advance it in
  // bounded slices across list polls instead of aborting at 40 s and restarting
  // at page zero forever. Publish only a fully reconciled generation.
  const scan = async function* () {
    const sessions = [], records = [], aliases = new Map(), roots = new Map(), failures = new Map()
    let complete = true
    // Walk the real HTTP pages, including session 101. This is independent of the UX's 30-day display policy.
    // Unchanged conversations reuse their message reads; one scan is shared/cached by all list consumers.
    for (let offset = 0; ;) {
      let p
      try { p = await requestBounded(`/api/sessions?limit=${CATALOG_PAGE_SIZE}&offset=${offset}&include_children=false`) }
      catch (failure) {
        // Yield the failure without closing the generator: retries must resume
        // THIS page rather than repeatedly re-enriching the catalog from zero.
        yield { failure }
        continue
      }
      const page = rowsOf(p)
      for (const row of page) {
        const root = String(row._lineage_root_id || row.id || '')
        if (!WIZARD.test(root) || row.hidden || row.archived || row.deferred || row.is_internal_child || row.parent_session_id) continue
        const id = String(row.id || '')
        if (!ID.test(id)) continue
        aliases.set(id, root)
        aliases.set(root, root)
        roots.set(root, { ...row, id: root })
        sessions.push({ row, id, root })
      }
      // Some stock versions report has_more=false on a full first page. The
      // actual page length is the termination fence; do not silently omit page 2.
      yield
      if (page.length < CATALOG_PAGE_SIZE) break
      offset += CATALOG_PAGE_SIZE
      if (offset >= CATALOG_ROW_LIMIT) { complete = false; break }
    }
    for (let offset = 0; offset < sessions.length; offset += HISTORY_CONCURRENCY) {
      const slice = sessions.slice(offset, offset + HISTORY_CONCURRENCY), busy = await busyIn(slice.flatMap(({ id, root }) => [root, id]))
      await Promise.all(slice.map(async ({ row, id, root }) => {
        if (busy.has(root) || busy.has(id)) return
        let rows
        try { rows = await threadRows(root, id, false, `${row.last_active || row.started_at}:${row.message_count}`) }
        catch (failure) {
          complete = false; failures.set(root, Number(failure?.status) || 503)
          return
        }
        for (const message of rows) {
          const text = textOf(message), at = Number(message.timestamp)
          if (message.role !== 'user' || !text.startsWith(PREFIX) || !Number.isFinite(at) || now() / 1000 - at <= 7200 || text.length > 60_000) continue
          const delegationId = completionDelegationId(text)
          const source = delegationId || `message-${root}-${message.id}`
          const key = delegationId ? receiptKey(delegationId) : `wizard-follow-through-${root}-${message.id}`
          if (admitted(key)) continue
          const candidate = await acceptable({ id: identity(root, source), sourceKind: 'transcript', source, sessionId: root, readId: id, at, messageId: message.id, delegationId, key, stopped: allStopped(batchTaskStatuses(text)),
            input: delegationId ? `${RECEIPT_PREFIX}${delegationId}\nThe owner pressed Continue for these saved helper findings. Finish the original request, including any other saved results above, under its latest instructions and release authority; verify helper claims yourself.\n\n${text}`
              : `[Wizard follow-through] The owner pressed Continue for the saved result below. Finish the original request, including any other saved results above, under its latest instructions and release authority; verify the findings yourself.\n\n${text}` }, rows)
          if (candidate && !records.some(row => row.id === candidate.id)) records.push(candidate)
        }
        const cacheEntry = reads.get(id)
        if (cacheEntry && !records.some(record => record.readId === id)) if (!rows.some(m => textOf(m).startsWith(PREFIX) && now() / 1000 - Number(m.timestamp) <= 7200)) cacheEntry.rows = []
      }))
      yield
    }
    // Optional read-only history opt-in: dropped/pending receipts that never produced a transcript row.
    // The existing receipt reader still enforces consumption, moved-on and owner-gate fences. Only its age
    // horizon is expanded here; automatic recovery keeps the original two-hour horizon unchanged.
    // Each receipt is checked against its thread's messages, so the read is asked for in batches of threads and, on a
    // box, done off the HTTP thread (issue 1039: it held every request for seconds). Oldest result first, as one read.
    const threads = [...aliases.keys()], receipts = []
    for (let at = 0; at < threads.length; at += RECEIPT_THREADS) receipts.push(...await parked(readReceipts({ ids: threads.slice(at, at + RECEIPT_THREADS), now: now() })))
    receipts.sort((a, b) => a.at - b.at)
    for (const receipt of receipts) {
      if (now() / 1000 - receipt.at <= 7200 || admitted(receipt.key)) continue
      if (!aliases.has(receipt.sessionId)) continue
      const root = aliases.get(receipt.sessionId)
      if (!WIZARD.test(root)) continue
      let rows
      try { rows = await threadRows(root, receipt.sessionId, true, '') }
      catch (failure) {
        complete = false; failures.set(root, Number(failure?.status) || 503)
        continue
      }
      const candidate = await acceptable({ ...receipt, stopped: allStopped(receipt.statuses), sourceKind: 'receipt', id: identity(root, receipt.delegationId), source: receipt.delegationId, sessionId: root, readId: receipt.sessionId,
        input: receipt.input.replace('These are saved helper findings,', 'The owner pressed Continue. These are saved helper findings,') }, rows)
      if (candidate && !records.some(row => row.id === candidate.id)) records.push(candidate)
      yield
    }
    for (const id of reads.keys()) if (!aliases.has(id)) reads.delete(id)
    cache = { at: now(), records, sessions: [...roots.values()], complete, failures, error: false }
    return cache
  }
  const unavailable = failure => {
    console.warn('[background-results] discovery temporarily unavailable:', String(failure?.message || 'read failed').slice(0, 120))
    cache = { ...cache, at: now(), error: true }
    retryAt = now() + refreshMs
    return cache
  }
  const refresh = async (fresh = false) => {
    if (now() < retryAt) return cache
    if (!fresh && !discovery && cache.at && now() - cache.at < refreshMs) return cache
    if (!inflight) {
      discovery ??= scan()
      inflight = trackWork('background-results scan', idle => { parked = idle; return discovery.next() }).then(({ done, value }) => {
        if (!done && value?.failure) return unavailable(value.failure)
        retryAt = 0
        if (done) { discovery = null; completedUnreported = true }
        return done ? value : cache
      }).catch(error => {
        discovery = null
        return unavailable(error)
      }).finally(() => { inflight = null })
    }
    const result = await inflight
    // Explicit Continue requires a reconciled snapshot, never a partially scanned generation.
    if (fresh && discovery && !retryAt) return refresh(true)
    if (fresh) completedUnreported = false
    return result
  }
  const askText = () => SAVED_RESULT_REASON
  const publicRecord = row => ({ id: row.id, agent_id: 'hermes', session_id: row.sessionId, completed_at: row.at, state: 'ready', label: 'Background result ready', action: 'Continue', reason: SAVED_RESULT_REASON, actions: ['continue', 'dismiss'] })
  return {
    // Thread id -> identity of its pending saved results. The Chats list cache fingerprints cached rows
    // with this: a result that appears or clears re-projects its thread instead of serving a stale row
    // (a stale wizard_background_result row tripped the cache self-check and turned the cache off).
    stamps() {
      const out = new Map()
      for (const row of cache.records) if (!admitted(row.key) && !dismissed(row)) out.set(row.sessionId, `${out.get(row.sessionId) ?? ''}${row.id};`)
      return out
    },
    async list() {
      // Deliver one settled generation even when the client's polling interval
      // exceeds refreshMs; otherwise every poll can restart 'scanning'.
      if (completedUnreported && !inflight && !discovery) completedUnreported = false
      else void refresh()
      const c = cache
      const open = c.records.filter(row => !admitted(row.key) && !dismissed(row))
      const busy = await busyIn(open.flatMap(row => [row.sessionId, row.readId]))
      const pending = open.filter(row => !busy.has(row.sessionId) && !busy.has(row.readId))
      const bySession = new Map(pending.map(row => [row.sessionId, row]))
      // Include the minimal public thread metadata for an unresolved result that the normal 30-day display
      // window omitted. Full helper findings and host paths never cross into this listing.
      const sessions = c.sessions.filter(row => bySession.has(row.id)).map(row => ({
        id: row.id, title: String(row.title || 'Background work'), source: row.source || 'api_server',
        last_active: row.last_active || row.started_at, started_at: row.started_at, message_count: row.message_count,
        status: 'completed', wizard_background_result: publicRecord(bySession.get(row.id)),
        wizard_attention: { state: 'needs_you', ask: askText() },
      }))
      return { results: pending.map(publicRecord), sessions, scan_complete: !inflight && !discovery && !c.error && c.complete, scanning: Boolean(inflight || discovery), available: !c.error }
    },
    async project(result, sessionTruth) {
      void refresh()
      const c = cache
      let payload
      try { payload = JSON.parse(result.toString('utf8')) } catch { return result }
      const ids = new Set([...rowsOf(payload), ...(payload.session ? [payload.session] : [])].map(row => String(row._lineage_root_id || row.id || '')))
      const open = c.records.filter(row => ids.has(row.sessionId) && !admitted(row.key) && !dismissed(row))
      const busy = await busyIn(open.flatMap(row => [row.sessionId, row.readId]), sessionTruth)
      const bySession = new Map(open.filter(row => !busy.has(row.sessionId) && !busy.has(row.readId)).map(row => [row.sessionId, row]))
      const decorate = row => {
        const id = String(row._lineage_root_id || row.id || '')
        const pending = bySession.get(id)
        // Archive clears it at once (the scan skips archived threads; this row is fresher than the scan).
        if (!pending || row.archived) return row
        // Ready/manual is separate from Working: never pretend a stopped parent or finished helper is running.
        return { ...row, status: 'completed', wizard_waiting_on: '', wizard_background_result: publicRecord(pending), wizard_attention: { state: 'needs_you', ask: askText(), subject: '', title: '' } }
      }
      for (const key of ['data', 'sessions']) {
        if (Array.isArray(payload[key])) payload[key] = payload[key].map(decorate)
      }
      if (payload.session && typeof payload.session === 'object') payload.session = decorate(payload.session)
      return Buffer.from(JSON.stringify(payload))
    },
    // Dismiss (issue 469): the owner's Dismiss, Done or Archive. Without an id, every saved result of the thread
    // (Done and Archive don't know result ids). Stored on the box, so every device's next list read drops it.
    async dismiss(sessionId, id = '') {
      if (!WIZARD.test(sessionId) || (id && !/^bg_[0-9a-f]{32}$/.test(id))) throw error('invalid dismissal', 400)
      if (!id) {
        // Done and Archive (no id): a thread mark, so every saved result that finished by now stays cleared, also
        // one no scan has seen yet and one of a thread that is already archived (the scan skips those).
        const matches = cache.records.filter(row => row.sessionId === sessionId && !admitted(row.key) && !dismissals.has(row))
        dismissals.thread(sessionId)
        return { dismissed: matches.length, ids: matches.map(row => row.id), thread: true }
      }
      if (dismissals.hasId(id)) return { dismissed: 0, ids: [id], replayed: true }
      const known = cache.records.some(row => row.id === id && row.sessionId === sessionId)
      const c = known ? cache : await refresh(true)
      const matches = c.records.filter(row => row.sessionId === sessionId && row.id === id && !admitted(row.key))
      if (!matches.length) throw error('recovery no longer matches this thread')
      const added = dismissals.add(matches.map(row => ({ id: row.id, sessionId })))
      return { dismissed: added, ids: matches.map(row => row.id) }
    },
    async continue(id, sessionId) {
      const key = `${sessionId}/${id}`
      const pending = clicks.get(key)
      if (pending) { const result = await pending; return { ...result, replayed: true } }
      const work = this.continueOnce(id, sessionId).finally(() => { cache.at = 0; clicks.delete(key) })
      clicks.set(key, work)
      return work
    },
    async continueOnce(id, sessionId) {
      if (!/^bg_[0-9a-f]{32}$/.test(id) || !WIZARD.test(sessionId)) throw error('invalid recovery', 400)
      const q = queue()
      if (!q) throw error('durable admission unavailable', 503)
      // A result stays replayable by its exact queue identity even after the canonical transcript consumes it.
      const existing = q.byBackgroundRecovery(id, sessionId)
      if (existing) return { record: existing, replayed: true }
      const c = await refresh(true)
      const pending = c.records.find(row => row.id === id && row.sessionId === sessionId)
      if (!pending) {
        const failure = c.failures?.get(sessionId)
        if (failure === 404) throw error('the thread no longer exists', 400)
        if (failure || c.error || !c.complete) throw error('history is temporarily unavailable', 503)
        throw error('recovery no longer matches this thread')
      }
      let rows
      try { rows = await threadRows(pending.sessionId, pending.readId, true) }
      catch (failure) { throw error(Number(failure?.status) === 404 ? 'the thread no longer exists' : 'history is temporarily unavailable', Number(failure?.status) === 404 ? 400 : 503) }
      let current
      try { current = await acceptable(pending, rows) }
      catch { throw error('lease information is temporarily unavailable', 503) }
      if (!current || current.boundary !== pending.boundary) throw error('the thread changed')
      const body = JSON.stringify({ session_id: pending.sessionId, input: pending.input,
        _wizard_background_recovery: { id, source_kind: pending.sourceKind, read_id: pending.readId, boundary: pending.boundary, at: pending.at, delegation_id: pending.delegationId || '', message_id: pending.messageId || '' } })
      const result = await q.admit({ runtime: 'direct', sessionId, idempotencyKey: pending.key, requestHash: createHash('sha256').update(`direct\0${body}`).digest('hex'), body, trustedPaths: [],
        continuation: { kind: BACKGROUND_RECOVERY_KIND, id, agent_id: 'hermes', session_id: sessionId } })
      cache.at = 0
      return result
    },
    async validateDispatch(body) {
      if (!body || typeof body !== 'object' || !Object.hasOwn(body, MARKER)) return body
      const marker = body[MARKER]
      // Never forward the reserved key, whatever its value; only the service writes a plain-object marker.
      if (!marker || typeof marker !== 'object' || Array.isArray(marker)) throw error('invalid recovery marker', 400)
      // A turn holds the thread right now: wait (retryable, no history read while it is held) and re-check
      // everything once it ends, rather than failing the owner's Continue for good. Nothing dispatches meanwhile.
      let leased
      try { leased = (await held([body.session_id, marker.read_id])).length > 0 }
      catch { throw error('lease information is temporarily unavailable', 503) }
      if (leased) throw error('the thread is busy', 503)
      let rows
      try { rows = await threadRows(body.session_id, marker.read_id, true) }
      catch (failure) { throw error(Number(failure?.status) === 404 ? 'the thread no longer exists' : 'history is temporarily unavailable', Number(failure?.status) === 404 ? 400 : 503) }
      const snap = snapshot(rows, marker.at)
      if (snap.moved || snap.gated || snap.boundary !== marker.boundary || consumed(rows, marker.delegation_id, marker.at, marker.message_id, marker.source_kind)) throw error('recovery became stale before dispatch', 400)
      const { [MARKER]: _internal, ...forward } = body
      return forward
    },
  }
}
