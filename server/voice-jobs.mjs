// Voice transcription as a job (issue 935). A long take (18 minutes of phone audio: about 4 minutes of transcription)
// never finished as one HTTP request: the Service aborted the transcriber at 180 s, a client or gateway that hung up
// aborted it too, and every retry re-uploaded the take and started the whole transcript again from zero.
//
// A job is keyed by the audio's sha256 plus everything else that shapes the reading (type, language, prompt, model),
// runs detached from the request that started it, and keeps its answer for a while after it finishes, so a retry of
// the same bytes joins the running job or picks up the finished answer at once. Callers wait on a job for a bounded
// time; a client that can follow a job (Prefer: respond-async) gets its id and polls.
import { createHash, randomBytes } from 'node:crypto'

const MB = 1024 * 1024

// Time the transcriber gets: the old flat 180 s, plus room per megabyte of audio for long takes (the phone records
// AAC at about 0.75 MB a minute; the voice service measured ~13 s of work per minute of audio), capped at 90 minutes.
export function voiceJobCapMs(bytes) {
  return Math.min(90 * 60_000, 180_000 + Math.ceil(Math.max(0, bytes) / MB) * 45_000)
}

export function voiceJobKey(data, parts = []) {
  const hash = createHash('sha256').update(data)
  for (const part of parts) hash.update('\0').update(String(part ?? ''))
  return hash.digest('hex')
}

/**
 * run(signal) does the transcription and resolves to { status, body } (the HTTP answer to give every waiter).
 * It must not throw for an expected failure; a throw becomes `failure` (default 502 transcription_failed).
 */
export function createVoiceJobs({ keep = (result) => result.status < 500, keepMs = 15 * 60_000, maxJobs = 32, now = () => Date.now(), failure = { status: 502, body: { error: 'transcription_failed' } } } = {}) {
  const byKey = new Map()
  const byId = new Map()

  function prune() {
    const t = now()
    for (const [key, job] of byKey) {
      if (job.done && t - job.doneAt > keepMs) { byKey.delete(key); byId.delete(job.id) }
    }
    // Bounded memory: drop the oldest finished answers first; running jobs are never dropped.
    for (const [key, job] of byKey) {
      if (byKey.size <= maxJobs) break
      if (job.done) { byKey.delete(key); byId.delete(job.id) }
    }
  }

  function start(key, capMs, run) {
    prune()
    const existing = byKey.get(key)
    // Only answers worth keeping (keep(result)) are handed to a retry; a finished failure is not: the retry is a fresh
    // attempt (the transcriber may be back).
    if (existing && (!existing.done || keep(existing.result))) return { job: existing, joined: true }
    if (existing) { byKey.delete(key); byId.delete(existing.id) }
    const controller = new AbortController()
    const job = { id: randomBytes(16).toString('hex'), key, startedAt: now(), done: false, doneAt: 0, result: null, promise: null }
    const timer = setTimeout(() => controller.abort(), capMs)
    timer.unref?.()
    job.promise = Promise.resolve()
      .then(() => run(controller.signal))
      .catch(() => failure)
      .then((result) => {
        clearTimeout(timer)
        job.result = result && Number.isInteger(result.status) ? result : failure
        job.done = true
        job.doneAt = now()
        return job.result
      })
    byKey.set(key, job)
    byId.set(job.id, job)
    return { job, joined: false }
  }

  // Resolves to the job's answer, or null when it is still running after waitMs (or the waiter went away).
  async function wait(job, waitMs, signal) {
    if (job.done) return job.result
    let timer, onAbort
    try {
      return await Promise.race([
        job.promise,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), Math.max(0, waitMs))
          if (signal) { onAbort = () => resolve(null); signal.addEventListener('abort', onAbort, { once: true }) }
        }),
      ])
    } finally {
      clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  return {
    start,
    wait,
    get: (id) => { prune(); return byId.get(String(id || '')) || null },
    size: () => byKey.size,
  }
}
