// Issue 761, round 10 (live box: one Schedules read 1.07 s, 580 ms of it in a `latest` lookup per job): the Schedules
// answer was tied to the whole file's change mark, so on a busy box every read re-projected every job. Each job now
// has a revision (triggers), and a read projects only the jobs that changed. These pin that the answers stay the same.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Scheduler, handleSchedulesApi } from '../server/scheduler.mjs'

const temp = () => mkdtempSync(join(tmpdir(), 'idle-cpu-round10-'))
const occurrence = (s, job, at, extra = {}) => s.db.prepare(`INSERT INTO schedule_occurrences(key, job_id, instant, data, admitted, receipt, started_at, finished_at, outcome)
  VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`).run(`schedule:${job.id}:${at}`, job.id, at, JSON.stringify({ kind: job.kind, agent: job.agent }), JSON.stringify({ run_id: `run_${at}` }),
  new Date(at).toISOString(), extra.finished ?? new Date(at + 1000).toISOString(), extra.outcome ?? 'posted')

// What a read with nothing kept returns: every job parsed and projected afresh.
const fresh = (s, kind = null) => s.list().filter(job => kind === null || (job.kind ?? 'run') === kind).map(job => s.project(job))
const freshFollowUps = (s, agent) => {
  const out = new Map()
  for (const job of fresh(s)) {
    if (job.kind !== 'watch' || !job.enabled || !job.thread || job.agent !== agent) continue
    const held = out.get(job.thread) || []
    held.push(job); out.set(job.thread, held)
  }
  return new Map([...out].map(([thread, jobs]) => {
    const next = jobs.map(job => job.nextRun).filter(Boolean).sort()[0] || null
    return [thread, { active: true, count: jobs.length, names: jobs.map(job => job.name).slice(0, 3), ...(next ? { nextRun: next } : {}) }]
  }))
}

function setUp(dir) {
  const s = new Scheduler({ statePath: join(dir, 'schedules.sqlite3'), deliver: async () => ({}) })
  const jobs = []
  for (let i = 0; i < 12; i++) {
    const kind = ['run', 'remind', 'watch', 'return'][i % 4]
    const input = { name: `Synthetic ${i}`, kind, prompt: `Synthetic prompt ${i}`, when: kind === 'remind' || kind === 'return' ? { once: new Date(Date.now() + 3_600_000 + i).toISOString() } : { every: 15 } }
    if (kind === 'watch' || kind === 'return') input.thread = `wizard_synthetic_${i % 3}`
    jobs.push(s.create(input))
  }
  const at = Date.now() - 600_000
  jobs.forEach((job, i) => { for (let k = 0; k < 3; k++) occurrence(s, job, at + i * 1000 + k * 60_000) })
  return { s, jobs, at }
}

test('Schedules, follow-ups and created chats answer exactly like a fresh read after every kind of write', () => {
  const dir = temp()
  try {
    const { s, jobs, at } = setUp(dir)
    const other = new DatabaseSync(join(dir, 'schedules.sqlite3'))
    let lastEtag = null, lastBody = null
    const check = (why) => {
      for (const kind of [null, 'run', 'remind', 'watch', 'return']) assert.deepEqual(s.scheduleList(kind).value, { schedules: fresh(s, kind) }, `${why}: kind ${kind}`)
      assert.deepEqual(s.followUpIndex(jobs[2].agent), freshFollowUps(s, jobs[2].agent), `${why}: follow-ups`)
      const { etag, value } = s.scheduleList()
      const body = JSON.stringify(value)
      if (lastBody !== null) assert.equal(etag === lastEtag, body === lastBody, `${why}: the ETag moves exactly when the answer does`)
      lastEtag = etag; lastBody = body
    }
    check('first read')
    check('nothing changed')
    s.update(jobs[0].id, { name: 'Synthetic renamed' }); check('a job edited')
    occurrence(s, jobs[1], at + 3_600_000); check('a new occurrence')
    s.db.prepare("UPDATE schedule_occurrences SET outcome='failed', error='Run failed' WHERE key=?").run(`schedule:${jobs[2].id}:${at + 2 * 1000 + 2 * 60_000}`); check('an occurrence finished')
    s.db.prepare('DELETE FROM schedule_occurrences WHERE job_id=?').run(jobs[3].id); check('a job\'s occurrences gone')
    s.update(jobs[6].id, { enabled: false }); check('a watcher stopped')
    s.delete(jobs[4].id); check('a job deleted')
    const added = s.create({ name: 'Synthetic added', kind: 'watch', thread: 'wizard_synthetic_new', prompt: 'Synthetic', when: { every: 15 } }); check('a job added')
    other.prepare("UPDATE schedule_occurrences SET outcome='silent' WHERE job_id=?").run(jobs[5].id); check('another connection\'s write')
    // An INSERT OR IGNORE (reserve()'s, or another process's) must still move the job: a trigger's own conflict
    // clause would take the outer statement's policy.
    other.prepare("INSERT OR IGNORE INTO schedule_occurrences(key, job_id, instant, data, admitted, outcome) VALUES (?, ?, ?, '{}', 1, 'silent')")
      .run(`schedule:${jobs[9].id}:${at + 9_000_000}`, jobs[9].id, at + 9_000_000); check('another connection\'s INSERT OR IGNORE')
    s.runNow(jobs[1].id); check('Run now reserves an occurrence (INSERT OR IGNORE)')
    other.prepare('UPDATE schedules SET data=? WHERE id=?').run(JSON.stringify({ ...s.get(added.id), name: 'Synthetic by another' }), added.id); check('another connection edits a job')
    assert.throws(() => s.transaction(() => { s.update(jobs[7].id, { name: 'Synthetic rolled back' }); s.scheduleList(); throw new Error('synthetic') }))
    check('a rolled-back write')
    assert.equal(s.scheduleList().value.schedules.find(job => job.id === jobs[7].id).name, 'Synthetic 7')
    s.update(jobs[8].id, { name: 'Synthetic after rollback' }); check('a write after a rollback')
    other.close(); s.db.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a read after one job\'s write projects that job only; an unchanged read projects nothing', () => {
  const dir = temp()
  try {
    const { s, jobs, at } = setUp(dir)
    let projected = 0
    const project = s.project.bind(s)
    s.project = job => { projected++; return project(job) }
    s.scheduleList(); s.followUpIndex('hermes')
    assert.equal(projected, jobs.length, 'the first read projects every job once (shared by Schedules and follow-ups)')
    projected = 0
    for (let i = 0; i < 3; i++) { s.scheduleList(); s.scheduleList('return'); s.followUpIndex('hermes') }
    assert.equal(projected, 0, 'nothing changed: nothing projected')
    // Writes elsewhere in the file (not schedules or occurrences) no longer throw the answer away.
    s.db.prepare("INSERT INTO schedule_imports VALUES ('synthetic', 'none')").run()
    s.scheduleList()
    assert.equal(projected, 0, 'an unrelated write: nothing projected')
    occurrence(s, jobs[5], at + 7_200_000)
    s.scheduleList(); s.followUpIndex('hermes')
    assert.equal(projected, 1, 'one job\'s new occurrence: that job alone')
    s.db.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a schedules file from before the revisions opens, backfills and answers the same; the HTTP read keeps its 304', async () => {
  const dir = temp()
  try {
    const { s } = setUp(dir)
    const before = fresh(s)
    // As the previous version left it: no revision table, counter or triggers.
    const names = s.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE '%_rev_%'").all().map(row => row.name)
    assert.equal(names.length, 6)
    for (const name of names) s.db.exec(`DROP TRIGGER ${name}`)
    s.db.exec('DROP TABLE schedule_rev; DROP TABLE schedule_rev_seq')
    s.db.close()
    const reopened = new Scheduler({ statePath: join(dir, 'schedules.sqlite3'), deliver: async () => ({}) })
    assert.equal(reopened.db.prepare('SELECT count(*) AS n FROM schedule_rev').get().n, before.length)
    assert.deepEqual(reopened.scheduleList().value, { schedules: before })
    const call = async (etag) => {
      const res = { status: 0, headers: {}, writeHead(status, headers) { this.status = status; this.headers = headers }, end() {} }
      await handleSchedulesApi({ method: 'GET', headers: etag ? { 'if-none-match': etag } : {} }, res, new URL('http://x/wizard/v1/schedules'),
        { scheduler: reopened, readBody: async () => ({}), sendJson: (r, status, value, headers) => { r.status = status; r.headers = headers; r.value = value } })
      return res
    }
    const first = await call()
    assert.equal(first.status, 200)
    assert.deepEqual(first.value, { schedules: before })
    assert.equal((await call(first.headers.ETag)).status, 304)
    reopened.update(before[0].id, { name: 'Synthetic changed' })
    const changed = await call(first.headers.ETag)
    assert.equal(changed.status, 200)
    assert.equal(changed.value.schedules[0].name, 'Synthetic changed')
    reopened.db.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the tick still moves each due job on and claims its occurrence, from the kept jobs', async () => {
  const dir = temp()
  try {
    let clock = Date.now()
    const s = new Scheduler({ statePath: join(dir, 'schedules.sqlite3'), deliver: async () => ({ run_id: 'run_synthetic' }), now: () => clock, trickleMs: 0 })
    const due = s.create({ name: 'Synthetic due', prompt: 'Synthetic', when: { every: 15 } })
    const later = s.create({ name: 'Synthetic later', prompt: 'Synthetic', when: { every: 60 } })
    s.scheduleList()
    clock = s.get(due.id).nextAt + 1
    const laterAt = s.get(later.id).nextAt
    await s.tick()
    assert.ok(s.get(due.id).nextAt > clock, 'the due job moved on')
    assert.equal(s.get(later.id).nextAt, laterAt, 'the other job is untouched')
    assert.equal(s.db.prepare('SELECT count(*) AS n FROM schedule_occurrences WHERE job_id=?').get(due.id).n, 1)
    assert.deepEqual(s.scheduleList().value, { schedules: fresh(s) }, 'and the kept answer saw it')
    await s.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
