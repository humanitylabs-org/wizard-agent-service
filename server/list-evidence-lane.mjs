import { Worker } from 'node:worker_threads'
import { createListEvidenceReader } from './list-evidence.mjs'

// One worker per service, bounded request batches supplied by projectListSlices, plus the Chats list's other reads of
// Hermes' state.db (issue 584: revision, first posts, archive, and a routed agent's own state.db). No controllers, write
// handles or credentials cross here; a routed agent's path is only the state.db file the Service already reads.
// `restartMs` (issue 1039) is for reads too slow for the HTTP thread: when the worker fails they are refused, never read
// in-thread, and the worker starts again on the first read after that long.
export function createListEvidenceLane({ hermesStatePath, enabled = true, log = console.log, label = 'evidence',
  workerUrl = new URL('./list-evidence-worker.mjs', import.meta.url), timeoutMs = 120_000, restartMs = 0, now = Date.now } = {}) {
  let worker, failed = false, failedAt = 0, closed = false, sequence = 0, fallback
  // The worker thread's own CPU so far (ms), as of its last reply (issue 761, round 21): the speed windows' split.
  let workerCpuMs = 0
  const pending = new Map()
  const stats = { reads: 0, worker_reads: 0, fallbacks: 0, last_ms: 0, last_main_ms: 0, max_main_ms: 0 }
  // Reads per kind ('truth' is the list evidence itself), for /wizard/list-cache.
  const kinds = {}
  const fail = () => {
    if (failed || closed) return
    failed = true; failedAt = now()
    log(`[list-cache] ${label} worker unavailable; ${restartMs ? 'its reads wait for a new worker' : 'using the in-thread reader'}`)
    const old = worker; worker = null; void old?.terminate().catch(() => undefined)
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('list evidence worker unavailable')) }
    pending.clear()
  }
  const start = () => {
    if (failed && restartMs && now() - failedAt >= restartMs) failed = false
    if (worker || failed || closed || !enabled) return
    try {
      const started = worker = new Worker(workerUrl, { workerData: { hermesStatePath } })
      // A terminated worker's late exit says nothing about the one that replaced it.
      worker.on('error', () => { if (worker === started) fail() })
      worker.on('exit', () => { if (!closed && worker === started) fail() })
      worker.on('message', ({ id, value, error, cpu_ms: cpuMs }) => {
        if (Number.isFinite(cpuMs)) workerCpuMs = cpuMs
        const entry = pending.get(id)
        if (!entry) return
        if (error) { fail(); return }
        pending.delete(id); clearTimeout(entry.timer); entry.resolve(value)
        if (!pending.size) worker.unref()
      })
      worker.unref()
    } catch { fail() }
  }
  return {
    stats: () => ({ ...stats, kinds: { ...kinds }, pending: pending.size, failed, worker_cpu_ms: Math.round(workerCpuMs) }),
    cpuMs: () => workerCpuMs,
    async read(input) {
      if (closed) throw new Error('list evidence lane closed')
      const started = performance.now()
      stats.reads++
      const kind = typeof input?.kind === 'string' ? input.kind : 'truth'
      kinds[kind] = (kinds[kind] ?? 0) + 1
      start()
      if (worker && !failed) {
        try {
          const value = await new Promise((resolve, reject) => {
            const id = ++sequence
            const timer = setTimeout(fail, timeoutMs); timer.unref?.()
            pending.set(id, { resolve, reject, timer })
            try { worker.ref(); worker.postMessage({ id, input }) } catch { fail() }
          })
          stats.worker_reads++; stats.last_ms = performance.now() - started
          return value
        } catch { if (closed) throw new Error('list evidence lane closed') }
      }
      if (enabled && restartMs) throw new Error(`${label} worker unavailable`)
      stats.fallbacks++
      fallback ??= createListEvidenceReader(hermesStatePath)
      const at = performance.now(), value = fallback.read(input)
      stats.last_main_ms = performance.now() - at
      stats.max_main_ms = Math.max(stats.max_main_ms, stats.last_main_ms)
      stats.last_ms = performance.now() - started
      return value
    },
    async close() {
      if (closed) return
      closed = true
      for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('list evidence lane closed')) }
      pending.clear(); fallback?.close()
      const old = worker; worker = null
      await old?.terminate()
    },
  }
}
