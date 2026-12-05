import assert from 'node:assert/strict'
import test from 'node:test'
import { CPU_LOG_PCT, WINDOWS_KEEP, createSpeedMeter, cpuWorthy, lagLine } from '../server/speed-meter.mjs'

// Issue 761, round 11: a window that used a share of a core but never stalled was profiled and thrown away, so the
// live box's quiet ~15% never named its cause. Such a window now logs (rate-limited) and is kept for `speed.windows`.

const quiet = { window_ms: 60000, delay_p99_ms: 20, delay_max_ms: 40, utilization: 0.12 }

test('a quiet window logs nothing unless it used a share of a core', () => {
  assert.equal(lagLine(quiet, new Map(), 0, { cpuPct: 15 }), '')
  const line = lagLine(quiet, new Map([['["GET","/wizard/api/sessions"]', { count: 90, total_ms: 812.4 }]]), 0,
    { cpuPct: 15.04, busy: true, hot: { self: ['120ms parse (native):1'], under: ['300ms handle service.mjs:10'] } })
  const logged = JSON.parse(line.replace('[event-loop] ', ''))
  assert.equal(logged.cpu_pct, 15)
  assert.deepEqual(logged.busiest, [{ method: 'GET', route: '/wizard/api/sessions', count: 90, total_ms: 812 }])
  assert.deepEqual(logged.hot.under, ['300ms handle service.mjs:10'])
  assert.equal(cpuWorthy(CPU_LOG_PCT - 0.1), false)
  assert.equal(cpuWorthy(CPU_LOG_PCT), true)
  assert.equal(cpuWorthy(null), false)
})

const burn = ms => { const end = performance.now() + ms; let x = 0; while (performance.now() < end) x += Math.sqrt(x + 1); return x }
function hotLoopForTest(ms) { return burn(ms) }

test('a busy-but-not-slow window is profiled, logged once per period and kept in speed.windows', async () => {
  const lines = []
  const meter = createSpeedMeter({ windowMs: 400, stallCheckMs: 0, stallProfile: true, log: line => lines.push(line) })
  try {
    const done = meter.begin({ method: 'GET', url: '/wizard/api/sessions', headers: {} })
    // ~30% of a core in short slices: never a 1 s delay, never 90% busy.
    const until = performance.now() + 1500
    while (performance.now() < until) { hotLoopForTest(15); await new Promise(resolve => setTimeout(resolve, 30)) }
    done()
    await new Promise(resolve => setTimeout(resolve, 500))
    const windows = meter.stats().windows
    assert(windows.length >= 3 && windows.length <= WINDOWS_KEEP, `windows: ${windows.length}`)
    const busy = windows.filter(window => window.cpu_pct >= CPU_LOG_PCT)
    assert(busy.length >= 2, JSON.stringify(windows))
    for (const window of windows) assert(window.utilization < 0.9 && window.delay_max_ms < 1000, JSON.stringify(window))
    assert(busy.some(window => (window.hot?.self || []).join(' ').match(/burn|hotLoopForTest|now/)), JSON.stringify(busy.map(window => window.hot)))
    assert(typeof busy[0].ended_at === 'string' && Array.isArray(busy[0].busiest))
    // Several busy windows, one journal line: CPU-only windows log at most once per CPU_LOG_EVERY_MS.
    const logged = lines.filter(line => line.startsWith('[event-loop] '))
    assert.equal(logged.length, 1, lines.join('\n'))
    const entry = JSON.parse(logged[0].replace('[event-loop] ', ''))
    assert(entry.cpu_pct >= CPU_LOG_PCT)
    assert(entry.hot, logged[0])
  } finally { meter.close() }
})
