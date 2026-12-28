import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { Session as InspectorSession } from 'node:inspector'

// Only static route words survive: never retain thread/run ids, filenames or query strings.
const identities = new Set(['sessions', 'runs', 'agents', 'threads', 'agent-heavy', 'background-results', 'attachments', 'devices'])
const routeWords = new Set(('api wizard v1 v2 sessions messages runs events agents health list-cache check window search titles title status cancel stop retry saved-retry steer approve approvals files attachments audio voice transcribe recovery-receipt settings models options usage devices heavy agent-heavy submit background-results continue threads attention seen read archive unarchive preferences ui-preferences apps capabilities mcp inbox notifications schedules supervisor helpers').split(' '))
// Keep fixed single-word Wizard v1 endpoints separate instead of merging unrelated
// bootstrap/network probes and local workspace polls into /wizard/v1/:id.
const wizardV1Routes = new Set('bootstrap workspaces changes setup system-jobs pages skins my-skin provider-recovery agent-options agent-context app-bindings user-files uploads shares'.split(' '))
export function routeTemplate(url) {
  try {
    const parts = new URL(url, 'http://wizard.local').pathname.split('/')
    return parts.map((part, index) => !part ? part
      : index === 3 && parts[1] === 'wizard' && parts[2] === 'v1' && wizardV1Routes.has(part) ? part
      : identities.has(parts[index - 1]) || !routeWords.has(part) ? ':id' : part).join('/')
  }
  catch { return '/:invalid' }
}
const header = value => String(value ?? '').replace(/[\x00-\x20\x7f]/g, '').slice(0, 160)

// Background work (queue ticks, the scheduler, the list cache, the photo copier...) is not a request, so
// a stall it causes would otherwise blame whichever routes happened to be waiting (issue 499). Each
// piece registers under a fixed name; a stall then lists everything that ran during it.
const workRunning = new Map()
const workEnded = []
let workToken = 0
const WORK_ENDED_KEEP = 256
// Issue 761, round 21: background work per name since the last speed window (count and wall ms), so a window names the
// timers that ran in it, not only the requests. Names are fixed strings; the map is cleared every window.
const workTotals = new Map()
const WORK_NAMES_KEEP = 64
export function takeWorkTotals() {
  const out = [...workTotals].map(([name, row]) => ({ name, count: row.count, ms: Math.round(row.ms) }))
  workTotals.clear()
  return out
}
export function beginWork(name, { now = () => performance.now() } = {}) {
  const token = ++workToken
  name = String(name)
  workRunning.set(token, { name, at: now() })
  let finished = false, idle = false, ms = 0
  const endSegment = () => {
    const entry = workRunning.get(token), ended = now()
    workRunning.delete(token)
    ms += ended - entry.at
    workEnded.push({ name, at: entry.at, ended })
    if (workEnded.length > WORK_ENDED_KEEP) workEnded.splice(0, workEnded.length - WORK_ENDED_KEEP)
  }
  const done = () => {
    if (finished) return
    finished = true
    if (!idle) endSegment()
    const total = workTotals.get(name) ?? (workTotals.size < WORK_NAMES_KEEP ? { count: 0, ms: 0 } : null)
    if (total) { total.count++; total.ms += ms; workTotals.set(name, total) }
  }
  // Waiting on a worker's read holds no event-loop time: like a request's parked wait (`done.idle` below), it is left out
  // of the work's ms and of stall attribution, so a stall names what ran during it (issue 1041).
  done.idle = (promise) => {
    if (finished || idle) return promise
    endSegment(); idle = true
    const resume = () => { if (finished) return; idle = false; workRunning.set(token, { name, at: now() }) }
    Promise.resolve(promise).then(resume, resume)
    return promise
  }
  return done
}
/** Runs `run(idle)` as named background work; a returned promise keeps it registered until it settles. `idle(promise)`
 * marks a wait on a worker (see beginWork). */
export function trackWork(name, run, options) {
  const done = beginWork(name, options)
  let result
  try { result = run(done.idle) } catch (error) { done(); throw error }
  if (result && typeof result.then === 'function') return Promise.resolve(result).finally(done)
  done()
  return result
}
// Names (work and request routes) that were running at any moment in (from, to].
export function workDuring(from, to, requests = []) {
  const names = new Map()
  const add = (name, at, ended) => { if (at <= to && ended > from) names.set(name, (names.get(name) || 0) + 1) }
  for (const entry of workRunning.values()) add(entry.name, entry.at, Infinity)
  for (const entry of workEnded) add(entry.name, entry.at, entry.ended)
  for (const entry of requests) add(entry.name, entry.at, entry.ended ?? Infinity)
  return [...names].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([name]) => name)
}
export const STALL_CHECK_MS = 250
export const STALL_KEEP = 5
export const STALL_NAMES = 8

// A window this slow or this busy logs one `[event-loop]` line naming the routes that used it, so a
// freeze names its own cause in the journal (issue 497) instead of needing a live CPU profile.
export const LAG_LOG_DELAY_MS = 1000
export const LAG_LOG_UTILIZATION = 0.9
export const lagWorthy = window => window.delay_max_ms >= LAG_LOG_DELAY_MS || window.utilization >= LAG_LOG_UTILIZATION
// Issue 761, round 11: the box's quiet ~15% never reached the journal, because only a slow window was logged. A window
// that used this much of a core is logged too (at most once per CPU_LOG_EVERY_MS unless it was also slow), with its
// busiest routes and `hot` frames, and the last WINDOWS_KEEP windows are kept for `GET /wizard/list-cache` `speed.windows`.
export const CPU_LOG_PCT = 5
export const CPU_LOG_EVERY_MS = 300_000
export const WINDOWS_KEEP = 15
export const cpuWorthy = cpuPct => Number.isFinite(cpuPct) && cpuPct >= CPU_LOG_PCT
export function busiestRoutes(windowRoutes, top = 5) {
  return [...windowRoutes].sort((a, b) => b[1].total_ms - a[1].total_ms).slice(0, top)
    .map(([key, row]) => { const [method, route] = JSON.parse(key === '[overflow]' ? '["","[overflow]"]' : key); return { method, route, count: row.count, total_ms: Math.round(row.total_ms) } })
}
export function lagLine(window, windowRoutes, inFlight, { top = 5, stalls = [], waiting = 0, blocking = [], hot = null, cpuPct = null, busy = false, split = null } = {}) {
  if (!lagWorthy(window) && !busy) return ''
  const busiest = busiestRoutes(windowRoutes, top)
  const round = value => Math.round(value * 10) / 10
  return `[event-loop] ${JSON.stringify({ window_ms: window.window_ms, delay_p99_ms: round(window.delay_p99_ms),
    delay_max_ms: round(window.delay_max_ms), utilization: Math.round(window.utilization * 100) / 100, ...(Number.isFinite(cpuPct) ? { cpu_pct: round(cpuPct) } : {}),
    ...(split ?? {}), in_flight: inFlight, ...(waiting > 0 ? { waiting } : {}), busiest,
    ...(stalls.length ? { stalls: stalls.map(stall => ({ blocked_ms: Math.round(stall.blocked_ms), running: stall.running })) } : {}),
    ...(blocking.length ? { blocking } : {}), ...(hot && (hot.self?.length || hot.under?.length) ? { hot } : {}) })}`
}

// Issue 761, round 4: `blocking` names only stretches of 250 ms or more, but a box kept busy by many short requests
// (an open chat re-read 160 times a minute) has none, so its log said what was slow, never what used the core. `hot` is
// the whole window's profile: the functions that ran longest (`self`) and the Service frames they ran under (`under`),
// in ms of the window. Names, file basenames and line numbers only, as for `blocking`.
export function windowHot(profile, { top = 6 } = {}) {
  if (!profile?.nodes?.length || !profile.samples?.length) return null
  const nodes = new Map(profile.nodes.map(node => [node.id, node])), parent = new Map()
  for (const node of profile.nodes) for (const child of node.children || []) parent.set(child, node.id)
  const self = new Map(), service = new Map()
  profile.samples.forEach((id, index) => {
    const node = nodes.get(id), delta = Number(profile.timeDeltas?.[index]) || 0
    if (!node || IDLE_FRAMES.has(node.callFrame.functionName)) return
    const own = frameName(node.callFrame)
    self.set(own, (self.get(own) || 0) + delta)
    const seen = new Set()
    for (let at = id; at !== undefined; at = parent.get(at)) {
      const frame = nodes.get(at).callFrame
      if (!/\/server\/[^/]+\.mjs$/.test(String(frame.url || ''))) continue
      const name = frameName(frame)
      if (!seen.has(name)) { seen.add(name); service.set(name, (service.get(name) || 0) + delta) }
    }
  })
  const ranked = map => [...map].sort((a, b) => b[1] - a[1]).slice(0, top).filter(([, us]) => us >= 1000).map(([name, us]) => `${Math.round(us / 1000)}ms ${name}`)
  return { self: ranked(self), under: ranked(service) }
}

// A stall's route names say what was waiting, not what held the thread: the list read is always in flight, so four
// rounds of issue 584 fixed what a harness showed while the live box kept stalling. With the stall profile on, each
// window is sampled every 10 ms by V8's own profiler (a blocking fsync or SQLite read is sampled in its JS caller), and
// a logged window carries its longest busy stretches (`blocking`: ms, the functions that ran longest in it, and the
// Service frames they ran under), so the journal names the blocker with no live CPU profile. Function names, file
// basenames and line numbers only: never arguments or data.
export const STALL_PROFILE_SAMPLING_US = 10_000
// Issue 761, round 13: one 60 s window in this many is profiled (and the one after any slow unprofiled window).
export const STALL_PROFILE_EVERY = 10
export const BLOCKING_MIN_MS = 250
const IDLE_FRAMES = new Set(['(idle)', '(program)'])
const frameName = frame => `${frame.functionName || '(anonymous)'} ${String(frame.url || '').split('/').pop() || '(native)'}:${frame.lineNumber + 1}`
export function blockingStretches(profile, { minMs = BLOCKING_MIN_MS, top = 3, frames = 4 } = {}) {
  if (!profile?.nodes?.length || !profile.samples?.length) return []
  const nodes = new Map(profile.nodes.map(node => [node.id, node])), parent = new Map()
  for (const node of profile.nodes) for (const child of node.children || []) parent.set(child, node.id)
  const runs = []
  let run = null
  profile.samples.forEach((id, index) => {
    const node = nodes.get(id), delta = Number(profile.timeDeltas?.[index]) || 0
    if (!node || IDLE_FRAMES.has(node.callFrame.functionName)) { if (run) runs.push(run); run = null; return }
    if (!run) run = { ms: 0, samples: [] }
    run.ms += delta / 1000; run.samples.push([id, delta])
  })
  if (run) runs.push(run)
  return runs.filter(stretch => stretch.ms >= minMs).sort((a, b) => b.ms - a.ms).slice(0, top).map(stretch => {
    const self = new Map(), service = new Map()
    for (const [id, delta] of stretch.samples) {
      const own = frameName(nodes.get(id).callFrame)
      self.set(own, (self.get(own) || 0) + delta)
      const seen = new Set()
      for (let at = id; at !== undefined; at = parent.get(at)) {
        const frame = nodes.get(at).callFrame
        if (!/\/server\/[^/]+\.mjs$/.test(String(frame.url || ''))) continue
        const name = frameName(frame)
        if (!seen.has(name)) { seen.add(name); service.set(name, (service.get(name) || 0) + delta) }
      }
    }
    const ranked = map => [...map].sort((a, b) => b[1] - a[1]).slice(0, frames).map(([name, us]) => `${Math.round(us / 1000)}ms ${name}`)
    return { ms: Math.round(stretch.ms), self: ranked(self), under: ranked(service) }
  })
}
let stallProfilerOwned = false
/** One per process: the first speed meter that asks gets it, later ones get none. Never throws. */
export function createStallProfiler({ samplingUs = STALL_PROFILE_SAMPLING_US, Session = null } = {}) {
  if (stallProfilerOwned) return null
  let session = null
  const post = (method, params) => {
    let result = null, failure = null
    session.post(method, params, (error, value) => { failure = error; result = value })
    if (failure) throw failure
    return result
  }
  try {
    session = new (Session ?? InspectorSession)()
    session.connect()
    post('Profiler.enable'); post('Profiler.setSamplingInterval', { interval: samplingUs }); post('Profiler.start')
  } catch { try { session?.disconnect() } catch { /* never connected */ } return null }
  stallProfilerOwned = true
  let closed = false, running = true
  return {
    get running() { return running && !closed },
    // Ends this window's profile and starts the next (`next` false: the next window runs unprofiled); a window worth a
    // log line gets its busy stretches. A window that ran unprofiled has none.
    rotate(summarise, next = true) {
      if (closed) return []
      let stretches = []
      this.hot = null
      if (running) {
        try { const profile = post('Profiler.stop')?.profile; if (summarise) { stretches = blockingStretches(profile); this.hot = windowHot(profile) } } catch { /* observational only */ }
        running = false
      }
      if (next) { try { post('Profiler.start'); running = true } catch { /* next window unprofiled */ } }
      return stretches
    },
    close() {
      if (closed) return
      closed = true; stallProfilerOwned = false
      try { post('Profiler.stop') } catch { /* already stopped */ }
      try { session.disconnect() } catch { /* gone */ }
    },
  }
}

/** This thread's own CPU in ms (Node 22.19+), or null where the runtime has no per-thread reading. */
export function threadCpuMs() {
  try { const usage = process.threadCpuUsage?.(); return usage ? (usage.user + usage.system) / 1000 : null } catch { return null }
}
// One window's split (issue 761, round 21): `cpu_ms` {main, <part>..., other}, `counts` {name: n} (only what moved) and
// `work` (the five background jobs with the most wall ms). Parts and counters are cumulative readings, so a window
// gets their deltas; a part that went down (a restarted worker) counts its new reading.
export function windowSplit({ totalMs, mainMs = null, parts = {}, partsBefore = {}, counters = {}, countersBefore = {}, work = [], top = 5 }) {
  const delta = (now, before) => { const n = Number(now) || 0, b = Number(before) || 0; return n >= b ? n - b : n }
  const cpu = {}
  let accounted = 0
  if (Number.isFinite(mainMs)) { cpu.main = Math.max(0, Math.round(mainMs)); accounted += Math.max(0, mainMs) }
  for (const [name, value] of Object.entries(parts ?? {})) { const ms = delta(value, partsBefore?.[name]); cpu[name] = Math.round(ms); accounted += ms }
  cpu.other = Math.max(0, Math.round((Number(totalMs) || 0) - accounted))
  const counts = {}
  for (const [name, value] of Object.entries(counters ?? {})) { const moved = delta(value, countersBefore?.[name]); if (moved > 0) counts[name] = Math.round(moved) }
  const busiestWork = [...(work ?? [])].sort((a, b) => b.ms - a.ms).slice(0, top)
  return { cpu_ms: cpu, ...(Object.keys(counts).length ? { counts } : {}), ...(busiestWork.length ? { work: busiestWork } : {}) }
}

/** Observational only; one bounded route map and one 60-second event-loop window per server. */
export function createSpeedMeter({ windowMs = 60_000, maxRoutes = 256, stallCheckMs = STALL_CHECK_MS, now = () => performance.now(), log = line => console.log(line), stallProfile = false, profileEvery = STALL_PROFILE_EVERY, cpuLogEveryMs = CPU_LOG_EVERY_MS, cpuParts = null, counters = null } = {}) {
  const delay = monitorEventLoopDelay({ resolution: 20 })
  delay.enable()
  // What held the thread (issue 584): a light sampling profile per window, summarised only for a logged window.
  const profiler = stallProfile ? createStallProfiler() : null
  let quiet = 0
  const routes = new Map()
  let windowRoutes = new Map(), inFlight = 0, waiting = 0, stalls = []
  // Requests running now plus those that ended recently, kept by route name only, for stall attribution.
  const requestsRunning = new Map(), requestsEnded = []
  let requestToken = 0, lastCheck = now()
  // A timer that fires late by a second or more means something held the event loop for that long:
  // remember what was running in that gap, so the window's `[event-loop]` line names it.
  const checkStall = () => {
    // The block may have begun just after the previous check, so the gap since that check (not the
    // lateness alone) is what decides; `blocked_ms` reports the lateness, the part known to be blocked.
    const at = now(), gap = at - lastCheck, blocked = Math.max(0, gap - stallCheckMs)
    const lastCheckBefore = lastCheck
    lastCheck = at
    if (!(gap >= LAG_LOG_DELAY_MS)) return null
    const stall = { blocked_ms: blocked, running: workDuring(lastCheckBefore, at, [...requestsRunning.values(), ...requestsEnded]).slice(0, STALL_NAMES) }
    stalls.push(stall)
    stalls.sort((a, b) => b.blocked_ms - a.blocked_ms)
    if (stalls.length > STALL_KEEP) stalls.length = STALL_KEEP
    return stall
  }
  const stallTimer = stallCheckMs > 0 ? setInterval(checkStall, stallCheckMs) : null
  stallTimer?.unref?.()
  let started = now(), previous = performance.eventLoopUtilization(), completed = null, cpuBefore = process.cpuUsage()
  const sample = () => {
    const current = performance.eventLoopUtilization()
    const elapsed = now() - started
    return { window_ms: Math.round(elapsed), delay_p50_ms: delay.count ? delay.percentile(50) / 1e6 : 0,
      delay_p99_ms: delay.count ? delay.percentile(99) / 1e6 : 0,
      delay_max_ms: delay.count ? delay.max / 1e6 : 0,
      utilization: performance.eventLoopUtilization(current, previous).utilization }
  }
  const windows = []
  let lastCpuLog = -Infinity
  // Issue 761, round 21: cpu_pct counted every thread, but `hot` and the routes only see the main thread, so a box at
  // ~9% with ~2 s of routes a minute could not say where the rest went. Each window now splits its CPU (ms) into the
  // main thread, each reporting worker (`cpuParts`: cumulative ms) and `other` (GC helpers, I/O threads), counts
  // what `counters` report (cumulative), and names the background work that ran in it.
  const readParts = () => { try { return cpuParts?.() ?? {} } catch { return {} } }
  const readCounters = () => { try { return counters?.() ?? {} } catch { return {} } }
  let threadBefore = threadCpuMs(), partsBefore = readParts(), countersBefore = readCounters()
  takeWorkTotals()
  const timer = setInterval(() => {
    completed = sample()
    try {
      // The whole process's CPU in the window (every thread: GC and workers too), next to the main thread's utilization,
      // which also counts time blocked on disk or a throttled host (issue 761).
      const cpu = process.cpuUsage(cpuBefore), cpuPct = completed.window_ms > 0 ? (cpu.user + cpu.system) / 10 / completed.window_ms : null
      const threadNow = threadCpuMs(), partsNow = readParts(), countersNow = readCounters()
      const split = windowSplit({ totalMs: (cpu.user + cpu.system) / 1000, mainMs: threadNow === null || threadBefore === null ? null : threadNow - threadBefore,
        parts: partsNow, partsBefore, counters: countersNow, countersBefore, work: takeWorkTotals() })
      threadBefore = threadNow; partsBefore = partsNow; countersBefore = countersNow
      const slow = lagWorthy(completed), busy = cpuWorthy(cpuPct)
      // Issue 761, round 13: the profile itself costs the box CPU (V8 interrupts the thread every 10 ms and builds the
      // profile; 2-4% of a core on a box polled like James's, measured with it on and off). One window in
      // `profileEvery` is profiled, plus the window right after any slow one that ran unprofiled, so a stall that comes
      // back is still named and a busy box still names its hot frames in its journal and speed.windows.
      const profiled = profiler?.running === true
      quiet = profiled ? 0 : quiet + 1
      const next = profileEvery <= 1 || (slow && !profiled) || quiet >= profileEvery - 1
      const blocking = profiler?.rotate(slow || busy, next) ?? []
      const hot = profiled ? profiler?.hot ?? null : null
      const round = value => Math.round(value * 10) / 10
      windows.push({ ended_at: new Date().toISOString(), window_ms: completed.window_ms, ...(Number.isFinite(cpuPct) ? { cpu_pct: round(cpuPct) } : {}), ...split,
        utilization: Math.round(completed.utilization * 100) / 100, delay_max_ms: round(completed.delay_max_ms), busiest: busiestRoutes(windowRoutes),
        ...(hot && (hot.self?.length || hot.under?.length) ? { hot } : {}) })
      if (windows.length > WINDOWS_KEEP) windows.splice(0, windows.length - WINDOWS_KEEP)
      // A busy window is logged at most once per CPU_LOG_EVERY_MS, sampled or not (an unsampled one has no `hot`).
      const at = now(), logBusy = busy && at - lastCpuLog >= cpuLogEveryMs
      const line = lagLine(completed, windowRoutes, inFlight, { stalls, waiting, blocking, hot, cpuPct, busy: logBusy, split })
      if (line) { log(line); if (busy) lastCpuLog = at }
    } catch { /* observational only */ }
    previous = performance.eventLoopUtilization(); started = now(); delay.reset(); windowRoutes = new Map(); stalls = []; cpuBefore = process.cpuUsage()
  }, windowMs)
  timer.unref?.()
  return {
    begin(request) {
      const at = now()
      const key = JSON.stringify([request.method || 'GET', routeTemplate(request.url || '/'),
        /HeadlessChrome/i.test(String(request.headers?.['user-agent'] || '')) ? 'HeadlessChrome' : 'other',
        header(request.headers?.host), header(request.headers?.['x-forwarded-host']),
        header(String(request.headers?.forwarded || '').match(/(?:^|[;,])\s*host="?([^";,\s]+)/i)?.[1])])
      let finished = false
      inFlight++
      const token = ++requestToken
      const [method, route] = JSON.parse(key)
      const name = `${method} ${route}`
      let running = { name, at }, idleMs = 0, idleSince = null
      requestsRunning.set(token, running)
      const endSegment = () => {
        requestsRunning.delete(token)
        requestsEnded.push({ ...running, ended: now() })
        if (requestsEnded.length > WORK_ENDED_KEEP) requestsEnded.splice(0, requestsEnded.length - WORK_ENDED_KEEP)
      }
      const idleEnd = () => {
        if (idleSince === null || finished) return
        idleMs += now() - idleSince; idleSince = null; waiting--
        running = { name, at: now() }; requestsRunning.set(token, running)
      }
      const done = () => {
        if (finished) return
        if (idleSince !== null) { idleMs += now() - idleSince; idleSince = null; waiting-- }
        else endSegment()
        finished = true
        inFlight--
        // Choose at completion, not entry: concurrent requests must share the same bound.
        const bucket = routes.has(key) || routes.size < maxRoutes - 1 ? key : '[overflow]'
        const row = routes.get(bucket) || { count: 0, total_ms: 0, samples: [], next: 0 }
        const elapsed = Math.max(0, now() - at - idleMs)
        row.samples[row.next] = elapsed; row.next = (row.next + 1) % 256
        row.count++; row.total_ms += elapsed; routes.set(bucket, row)
        const windowRow = windowRoutes.get(bucket) || { count: 0, total_ms: 0 }
        windowRow.count++; windowRow.total_ms += elapsed; windowRoutes.set(bucket, windowRow)
      }
      // A long-poll parked on a promise (workspace sync waits up to 25 s for another device) holds no event-loop
      // time: that wait is left out of the route's total_ms and of stall attribution (issue 503), so the
      // `[event-loop]` line names the routes that really used the loop.
      done.idle = (promise) => {
        if (finished || idleSince !== null) return promise
        endSegment(); idleSince = now(); waiting++
        Promise.resolve(promise).then(idleEnd, idleEnd)
        return promise
      }
      return done
    },
    stats: () => ({ event_loop: completed || sample(), windows: windows.map(window => ({ ...window })), routes: Object.fromEntries([...routes].map(([key, row]) => {
      const sorted = [...row.samples].sort((a, b) => a - b)
      return [key, { count: row.count, total_ms: row.total_ms, sample_count: sorted.length, p95_ms: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0 }]
    })) }),
    checkStall,
    close() { clearInterval(timer); if (stallTimer) clearInterval(stallTimer); delay.disable(); profiler?.close() },
  }
}

// Per-queue rate limit, so a stuck poll cannot become its own source of load.
export function createSlowTickLogger(queue, { now = () => performance.now(), log = line => console.log(line) } = {}) {
  let last = -Infinity
  return started => {
    const at = now(), duration = at - started
    if (duration > 50 && at - last >= 60_000) {
      last = at
      log(`[queue-speed] ${JSON.stringify({ queue, duration_ms: Math.round(duration) })}`)
    }
  }
}

// One `[startup]` line per process: how long each startup step took, in ms since the process began, so a
// slow restart (one the health check reads as failed) says which step was slow (issue 499).
// `overlapping` holds steps that run alongside the others (the run queue's recovery starts inside
// create), each with its own duration, so they never steal time from the sequential steps.
export function startupLine(marks, overlapping = {}) {
  const out = {}
  let previous = 0
  for (const [step, at] of marks) {
    if (!Number.isFinite(at)) continue
    out[`${step}_ms`] = Math.round(at - previous)
    previous = at
  }
  out.total_ms = Math.round(previous)
  for (const [step, ms] of Object.entries(overlapping)) if (Number.isFinite(ms)) out[`${step}_ms`] = Math.round(ms)
  return `[startup] ${JSON.stringify(out)}`
}
