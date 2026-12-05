// Issue 761, round 13: the speed meter's own sampling profile cost the box CPU in every window (V8 stops the thread every
// 10 ms and builds the window's profile): on a replica polled like the live box, the Service used 2-4% more of a core
// with it on than off. One window in `profileEvery` is profiled now, plus the window right after any slow one that ran
// unprofiled, so a box still names its hot frames and a stall that comes back is still caught.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createSpeedMeter, createStallProfiler, STALL_PROFILE_EVERY } from '../server/speed-meter.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const burn = ms => { const end = performance.now() + ms; let x = 0; while (performance.now() < end) x += Math.sqrt(x + 1); return x }
function round13BusyWork(ms) { return burn(ms) }
const busyFor = async ms => { const until = performance.now() + ms; while (performance.now() < until) { round13BusyWork(12); await sleep(20) } }

test('the stall profiler can sit out a window and start again', () => {
  const profiler = createStallProfiler()
  assert(profiler)
  try {
    assert.equal(profiler.running, true)
    round13BusyWork(300)
    // End this window without starting the next: nothing samples the thread meanwhile.
    assert(profiler.rotate(true, false)[0]?.ms >= 250)
    assert.equal(profiler.running, false)
    round13BusyWork(300)
    assert.deepEqual(profiler.rotate(true, true), [], 'an unprofiled window has no stretches')
    assert.equal(profiler.hot, null)
    assert.equal(profiler.running, true)
    round13BusyWork(300)
    assert(profiler.rotate(true)[0]?.ms >= 250)
  } finally { profiler.close() }
})

test('one window in profileEvery is profiled, and a busy box still names its hot frames', async () => {
  assert.equal(STALL_PROFILE_EVERY, 10)
  const lines = []
  const meter = createSpeedMeter({ windowMs: 250, stallCheckMs: 0, stallProfile: true, profileEvery: 3, log: line => lines.push(line) })
  try {
    await busyFor(2400)
    await sleep(100)
    const windows = meter.stats().windows
    assert(windows.length >= 7, `windows: ${windows.length}`)
    const profiled = windows.map(window => Boolean(window.hot))
    // Profiled, then two windows without, then profiled again (a slow window on a loaded machine can add one).
    assert.equal(profiled[0], true, JSON.stringify(profiled))
    const count = profiled.filter(Boolean).length
    assert(count >= Math.floor(windows.length / 3) && count <= Math.ceil(windows.length / 3) + 1, JSON.stringify(profiled))
    assert(profiled.some((on, i) => !on && windows[i].cpu_pct >= 5), JSON.stringify(windows))
    assert(windows[0].hot.self.join(' ').match(/burn|round13BusyWork|now/), JSON.stringify(windows[0].hot))
    // The busy journal line (once per period) came from the first window, which was profiled: it names its hot frames.
    const logged = lines.filter(line => line.startsWith('[event-loop] '))
    assert(logged.length >= 1, lines.join('\n'))
    assert(JSON.parse(logged[0].replace('[event-loop] ', '')).hot, logged[0])
  } finally { meter.close() }
})

test('a busy window that ran unprofiled is still logged, without hot frames', async () => {
  const lines = []
  const meter = createSpeedMeter({ windowMs: 250, stallCheckMs: 0, stallProfile: true, profileEvery: 1000, cpuLogEveryMs: 0, log: line => lines.push(line) })
  try {
    await sleep(320) // the first (profiled) window ends; the next ones run unprofiled
    await busyFor(600)
    await sleep(150)
    const unsampled = lines.filter(line => line.startsWith('[event-loop] ')).map(line => JSON.parse(line.replace('[event-loop] ', ''))).slice(1)
    assert(unsampled.length >= 1, lines.join('\n'))
    assert(unsampled.every(entry => entry.cpu_pct >= 5 && !entry.hot), lines.join('\n'))
  } finally { meter.close() }
})

function round13HoldTheLoop(ms) { const until = Date.now() + ms; while (Date.now() < until) { /* hold the loop */ } }
test('a slow window that ran unprofiled has the next window profiled, so a stall that comes back is named', async () => {
  const lines = []
  const meter = createSpeedMeter({ windowMs: 300, stallCheckMs: 50, stallProfile: true, profileEvery: 1000, log: line => lines.push(line) })
  try {
    await sleep(450) // the first (profiled) window ends; with profileEvery 1000 the next ones run unprofiled
    // A stall that keeps coming back: the first ones run unprofiled, a later one is profiled because of them.
    for (let i = 0; i < 5; i++) { round13HoldTheLoop(1100); await sleep(80) }
    await sleep(400)
    const blocking = lines.filter(line => line.includes('"blocking"'))
    assert(blocking.length >= 1, lines.join('\n'))
    const { blocking: stretches } = JSON.parse(blocking.at(-1).slice('[event-loop] '.length))
    assert(stretches[0].ms >= 900 && stretches[0].self.some(frame => /round13HoldTheLoop|now|idle-cpu-round13\.node\.mjs/.test(frame)), JSON.stringify(stretches))
  } finally { meter.close() }
})

test('with profileEvery 1 every window is profiled, as before', async () => {
  const meter = createSpeedMeter({ windowMs: 200, stallCheckMs: 0, stallProfile: true, profileEvery: 1, log: () => {} })
  try {
    await busyFor(1000)
    await sleep(50)
    const windows = meter.stats().windows
    assert(windows.length >= 4 && windows.every(window => window.hot), JSON.stringify(windows.map(window => Boolean(window.hot))))
  } finally { meter.close() }
})
