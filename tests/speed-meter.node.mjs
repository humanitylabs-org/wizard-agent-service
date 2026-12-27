import test from 'node:test'
import assert from 'node:assert/strict'
import { createSpeedMeter, createSlowTickLogger, routeTemplate, lagLine, beginWork, trackWork, takeWorkTotals, workDuring, startupLine, blockingStretches, createStallProfiler } from '../server/speed-meter.mjs'
import { createHybridProjector } from '../server/session-list-cache.mjs'

test('voice transcribe and POST runs expose independent bounded rolling p95 rows', t => {
  let time = 0
  const meter = createSpeedMeter({ now: () => time })
  t.after(() => meter.close())
  for (let i = 0; i < 600; i++) {
    const done = meter.begin({ method: 'POST', url: '/wizard/voice/transcribe?discard=secret' })
    time += i < 344 ? 1000 : 7; done()
  }
  const done = meter.begin({ method: 'POST', url: '/wizard/hermes/v1/runs' })
  time += 13; done()
  const routes = Object.entries(meter.stats().routes)
  const voice = routes.find(([key]) => JSON.parse(key)[1] === '/wizard/voice/transcribe')[1]
  const runs = routes.find(([key]) => JSON.parse(key)[1] === '/wizard/:id/v1/runs')[1]
  assert.deepEqual(voice, { count: 600, total_ms: 345792, sample_count: 256, p95_ms: 7 })
  assert.equal(runs.p95_ms, 13)
  assert.doesNotMatch(JSON.stringify(routes), /secret|samples|next/)
})

test('Wizard v1 fixed endpoints do not collapse bootstrap and workspace latency into one id bucket', () => {
  for (const endpoint of ['bootstrap', 'workspaces', 'changes', 'system-jobs', 'setup', 'skins', 'pages'])
    assert.equal(routeTemplate(`/wizard/v1/${endpoint}`), `/wizard/v1/${endpoint}`)
  assert.equal(routeTemplate('/wizard/v1/owner-secret?token=discarded'), '/wizard/v1/:id')
  assert.equal(routeTemplate('/wizard/v1/pages/owner-secret'), '/wizard/v1/pages/:id')
  assert.equal(routeTemplate('/wizard/v1/sessions/bootstrap'), '/wizard/v1/sessions/:id')
  assert.equal(routeTemplate('/elsewhere/bootstrap'), '/:id/:id')
})
test('speed meter groups ids and queries, separates headless clients and hosts, and bounds route counters', t => {
  let time = 0
  const meter = createSpeedMeter({ now: () => time, maxRoutes: 4 })
  t.after(() => meter.close())
  const request = (url, headers = {}) => ({ method: 'GET', url, headers: { host: 'box.local', ...headers } })
  const a = meter.begin(request('/api/sessions/first/messages?secret=discarded'))
  time = 12; a(); a()
  const b = meter.begin(request('/api/sessions/second/messages')); time = 20; b()
  const c = meter.begin(request('/api/sessions/third/messages', { 'user-agent': 'Synthetic HeadlessChrome/123' })); c()
  const d = meter.begin(request('/api/sessions/fourth/messages', { 'x-forwarded-host': 'phone.local', forwarded: 'for=192.0.2.1;host="phone.local"' })); d()
  for (let n = 0; n < 10; n++) meter.begin(request('/unknown/' + n, { host: 'arbitrary-' + n }))()
  const { routes, event_loop } = meter.stats()
  assert.equal(Object.keys(routes).length, 4)
  const normal = Object.entries(routes).find(([key]) => key.includes('/api/sessions/:id/messages') && key.includes('other') && !key.includes('phone.local'))[1]
  assert.deepEqual(normal, { count: 2, total_ms: 20, sample_count: 2, p95_ms: 12 })
  assert.equal(routes['[overflow]'].count, 10)
  assert.doesNotMatch(JSON.stringify(routes), /first|second|third|fourth|secret|192\.0\.2\.1/)
  assert.match(JSON.stringify(routes), /HeadlessChrome/)
  assert.equal(routeTemplate('/api/sessions/health/messages'), '/api/sessions/:id/messages')
  for (const field of ['delay_p50_ms', 'delay_p99_ms', 'utilization', 'window_ms']) assert(Number.isFinite(event_loop[field]))
  assert(event_loop.utilization >= 0 && event_loop.utilization <= 1)
  normal.count = 99
  assert.equal(meter.stats().routes[Object.keys(routes).find(key => routes[key] === normal)].count, 2)
})
test('speed meter stays bounded when many distinct routes enter before any completes', t => {
  const meter = createSpeedMeter({ maxRoutes: 4 })
  t.after(() => meter.close())
  const pending = Array.from({ length: 100 }, (_, n) => meter.begin({ url: '/wizard/health', headers: { host: `synthetic-${n}` } }))
  for (const done of pending) done()
  const routes = meter.stats().routes
  assert.equal(Object.keys(routes).length, 4)
  assert.equal(Object.values(routes).reduce((sum, row) => sum + row.count, 0), 100)
})
test('speed meter samples and resets a bounded event-loop window and closes its timer', async t => {
  const meter = createSpeedMeter({ windowMs: 40 })
  t.after(() => meter.close())
  await new Promise(resolve => setTimeout(resolve, 90))
  const sample = meter.stats().event_loop
  assert(sample.window_ms >= 35)
  assert(sample.delay_p50_ms >= 0 && sample.delay_p99_ms >= sample.delay_p50_ms)
  meter.close()
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.deepEqual(meter.stats().event_loop, sample)
})
test('slow queue ticks log the queue id and duration only above 50 ms once per minute', () => {
  let time = 0
  const logs = []
  const done = createSlowTickLogger('run-queue:synthetic', { now: () => time, log: line => logs.push(line) })
  time = 50; done(0); assert.equal(logs.length, 0)
  time = 51; done(0); assert.equal(logs.length, 1)
  time = 100; done(0); assert.equal(logs.length, 1)
  time = 60_051; done(time - 75); assert.equal(logs.length, 2)
  assert.match(logs[1], /"queue":"run-queue:synthetic","duration_ms":75/)
})
test('session list speed meter reports separate head and hot projection timings without changing rows', async () => {
  const p = createHybridProjector({ batchSize: 1 })
  const sessions = [{ id: 'head' }, { id: 'hot' }]
  const result = await p.project({ sessions, projectBatch: async rows => rows })
  assert.deepEqual(result.rows, sessions)
  assert(Number.isFinite(result.head_ms) && result.head_ms >= 0)
  assert(Number.isFinite(result.hot_ms) && result.hot_ms >= 0)
})
test('a calm event-loop window logs nothing; a slow or busy one names its busiest routes without ids (issue 497)', () => {
  const routes = new Map([
    [JSON.stringify(['GET', '/api/sessions', 'other', 'box', '', '']), { count: 40, total_ms: 9000.4 }],
    [JSON.stringify(['GET', '/wizard/health', 'other', 'box', '', '']), { count: 4, total_ms: 60000 }],
    ['[overflow]', { count: 2, total_ms: 10 }],
  ])
  assert.equal(lagLine({ window_ms: 60000, delay_p99_ms: 30, delay_max_ms: 120, utilization: 0.6 }, routes, 1), '')
  const slow = lagLine({ window_ms: 60000, delay_p99_ms: 900, delay_max_ms: 4200, utilization: 0.5 }, routes, 7)
  assert.match(slow, /^\[event-loop\] /)
  const value = JSON.parse(slow.slice('[event-loop] '.length))
  assert.equal(value.in_flight, 7)
  assert.equal(value.delay_max_ms, 4200)
  assert.deepEqual(value.busiest.map(row => row.route), ['/wizard/health', '/api/sessions', '[overflow]'])
  assert.deepEqual(value.busiest[1], { method: 'GET', route: '/api/sessions', count: 40, total_ms: 9000 })
  assert(lagLine({ window_ms: 60000, delay_p99_ms: 20, delay_max_ms: 40, utilization: 0.95 }, new Map(), 0))
})
test('a blocked event loop produces one [event-loop] line from the live meter (issue 497)', async t => {
  const logs = []
  const meter = createSpeedMeter({ windowMs: 200, log: line => logs.push(line) })
  t.after(() => meter.close())
  const done = meter.begin({ method: 'GET', url: '/api/sessions/secret-thread/messages', headers: {} })
  await new Promise(resolve => setTimeout(resolve, 50))
  const until = Date.now() + 1300
  while (Date.now() < until) { /* hold the loop */ }
  done()
  await new Promise(resolve => setTimeout(resolve, 450))
  const line = logs.find(entry => entry.startsWith('[event-loop] '))
  assert(line, `expected an event-loop line, got ${JSON.stringify(logs)}`)
  const value = JSON.parse(line.slice('[event-loop] '.length))
  assert(value.delay_max_ms >= 1000)
  assert.doesNotMatch(line, /secret-thread/)
})
test('a stall names the background work that ran during it, not only the waiting routes (issue 499)', async t => {
  const logs = []
  const meter = createSpeedMeter({ windowMs: 400, stallCheckMs: 50, log: line => logs.push(line) })
  t.after(() => meter.close())
  await new Promise(resolve => setTimeout(resolve, 80))
  const waiting = meter.begin({ method: 'GET', url: '/wizard/health', headers: {} })
  // Synchronous work that starts and ends inside the stall must still be named.
  trackWork('scheduler tick', () => { const until = Date.now() + 1200; while (Date.now() < until) { /* hold the loop */ } })
  await new Promise(resolve => setTimeout(resolve, 600))
  waiting()
  const line = logs.find(entry => entry.includes('"stalls"'))
  assert(line, `expected a stall in an event-loop line, got ${JSON.stringify(logs)}`)
  const value = JSON.parse(line.slice('[event-loop] '.length))
  assert(value.stalls[0].blocked_ms >= 1000)
  assert(value.stalls[0].running.includes('scheduler tick'), JSON.stringify(value.stalls))
  assert(value.stalls[0].running.includes('GET /wizard/health'), JSON.stringify(value.stalls))
})
test('work that ended before a stall is not blamed for it, and async work stays named until it settles (issue 499)', async () => {
  let time = 0
  const now = () => time
  const before = beginWork('chat-photos step', { now })
  time = 100; before()
  let settle
  const pending = trackWork('list-cache check', () => new Promise(resolve => { settle = resolve }), { now })
  time = 5000
  const running = workDuring(3000, 5000)
  assert(running.includes('list-cache check'))
  assert(!running.includes('chat-photos step'))
  settle()
  await pending
  assert.deepEqual(workDuring(6000, 7000).filter(name => name === 'list-cache check'), [])
  assert.throws(() => trackWork('broken', () => { throw new Error('boom') }), /boom/)
  assert(!workDuring(time, time + 1).includes('broken'))
})
test('the startup line gives each startup step its own duration (issue 499)', () => {
  const line = startupLine([['boot', 300.4], ['create', 2300], ['agent_sockets', 2310], ['listen', 2320]], { run_queue: 8500.2 })
  assert.equal(line, '[startup] {"boot_ms":300,"create_ms":2000,"agent_sockets_ms":10,"listen_ms":10,"total_ms":2320,"run_queue_ms":8500}')
  assert.equal(startupLine([['boot', 10]], { run_queue: undefined }), '[startup] {"boot_ms":10,"total_ms":10}')
})
test('a block that starts just after a stall check and lasts about a second is still recorded (issue 499)', () => {
  let time = 0
  const meter = createSpeedMeter({ windowMs: 60_000, stallCheckMs: 0, now: () => time, log: () => {} })
  try {
    meter.checkStall()
    const done = beginWork('scheduler tick', { now: () => time })
    time = 1100; done()
    const stall = meter.checkStall()
    assert(stall, 'a 1.1 s gap since the last check is a stall')
    assert(stall.running.includes('scheduler tick'))
    time = 1500
    assert.equal(meter.checkStall(), null)
  } finally { meter.close() }
})

test('a long-poll parked with done.idle() is left out of route time, stall attribution and in_flight blame (issue 503)', async t => {
  let time = 0
  const meter = createSpeedMeter({ now: () => time, stallCheckMs: 0 })
  t.after(() => meter.close())
  let release
  const done = meter.begin({ method: 'GET', url: '/wizard/v1/workspaces?since=3&wait=25', headers: {} })
  time += 2
  const parked = done.idle(new Promise(resolve => { release = resolve }))
  time += 10; assert.equal(meter.checkStall(), null)
  time += 1500
  // While parked, a stall is not blamed on it.
  const stall = meter.checkStall()
  assert.ok(stall)
  assert.doesNotMatch(JSON.stringify(stall.running), /workspaces/)
  time += 23_000 - 10
  release({ rev: 4 }); await parked; await Promise.resolve()
  time += 3
  done()
  const row = Object.entries(meter.stats().routes).find(([key]) => JSON.parse(key)[1] === '/wizard/v1/workspaces')[1]
  assert.equal(row.count, 1)
  assert.equal(row.total_ms, 5)
  // A request that ends while still parked (client went away) also counts only its active time.
  const gone = meter.begin({ method: 'GET', url: '/wizard/v1/workspaces', headers: {} })
  time += 1; gone.idle(new Promise(() => {})); time += 25_000; gone()
  assert.equal(Object.entries(meter.stats().routes).find(([key]) => JSON.parse(key)[1] === '/wizard/v1/workspaces')[1].total_ms, 6)
  assert.match(lagLine({ window_ms: 60000, delay_p99_ms: 1, delay_max_ms: 1200, utilization: 0.1 }, new Map(), 3, { waiting: 2 }), /"waiting":2/)
})

// Issue 584: the running routes say what waited, not what held the thread. With the stall profile on, a logged window
// names the functions that ran longest in each long busy stretch.
function holdTheLoopForIssue584(ms) { const until = Date.now() + ms; while (Date.now() < until) { /* hold the loop */ } }
test('background work waiting on a worker (idle) is left out of its ms and of stall attribution (issue 1041)', async () => {
  let time = 0
  const now = () => time
  let answer, settle
  takeWorkTotals()
  const work = trackWork('follow-through tick', async (idle) => {
    time = 100
    await idle(new Promise(resolve => { answer = resolve }))
    await new Promise(resolve => { settle = resolve })
  }, { now })
  time = 9000
  assert(!workDuring(1000, 9000).includes('follow-through tick'), 'something else held the thread while the worker read')
  answer(); await new Promise(resolve => setImmediate(resolve))
  time = 9500
  assert(workDuring(9000, 9500).includes('follow-through tick'), 'and it is named again once it runs on')
  settle(); await work
  assert.deepEqual(takeWorkTotals().find(row => row.name === 'follow-through tick'), { name: 'follow-through tick', count: 1, ms: 600 })
  assert(!workDuring(9600, 9700).includes('follow-through tick'))
})

test('a logged window names what held the thread, from the stall profile (issue 584)', async t => {
  const logs = []
  const meter = createSpeedMeter({ windowMs: 700, stallCheckMs: 50, stallProfile: true, log: line => logs.push(line) })
  t.after(() => meter.close())
  await new Promise(resolve => setTimeout(resolve, 60))
  trackWork('label repair', () => holdTheLoopForIssue584(1200))
  await new Promise(resolve => setTimeout(resolve, 900))
  const line = logs.find(entry => entry.includes('"blocking"'))
  assert(line, `expected blocking stretches in an event-loop line, got ${JSON.stringify(logs)}`)
  const { blocking } = JSON.parse(line.slice('[event-loop] '.length))
  assert(blocking[0].ms >= 900, JSON.stringify(blocking))
  assert(blocking[0].self.some(frame => /holdTheLoopForIssue584|now/.test(frame)), JSON.stringify(blocking))
  assert(blocking[0].under.some(frame => / speed-meter\.mjs:\d+$/.test(frame) && frame.includes('trackWork')), JSON.stringify(blocking))
})
test('one stall profiler per process; quiet windows are never summarised (issue 584)', t => {
  const first = createStallProfiler()
  t.after(() => first?.close())
  assert(first)
  assert.equal(createStallProfiler(), null)
  holdTheLoopForIssue584(300)
  assert.deepEqual(first.rotate(false), [])
  holdTheLoopForIssue584(300)
  assert(first.rotate(true)[0]?.ms >= 250)
  first.close()
  const again = createStallProfiler(); assert(again); again.close()
})
test('blocking stretches skip idle samples and keep only long busy runs (issue 584)', () => {
  const frame = (id, functionName, url, children = []) => ({ id, callFrame: { functionName, url, lineNumber: 9 }, children })
  const profile = { nodes: [frame(1, '(root)', '', [2, 3, 4]), frame(2, '(idle)', ''), frame(3, 'build', 'file:///app/server/service.mjs', [5]), frame(4, '(program)', ''), frame(5, 'fsync', '')],
    samples: [2, 5, 5, 5, 3, 2, 3, 2], timeDeltas: [0, 100_000, 100_000, 100_000, 50_000, 10_000, 10_000, 10_000] }
  assert.deepEqual(blockingStretches(profile, { minMs: 100 }), [{ ms: 350, self: ['300ms fsync (native):10', '50ms build service.mjs:10'], under: ['350ms build service.mjs:10'] }])
  assert.deepEqual(blockingStretches(profile, { minMs: 400 }), [])
  assert.deepEqual(blockingStretches(null), [])
})
