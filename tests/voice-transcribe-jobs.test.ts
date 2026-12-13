import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWizardServer, WIZARD_VOICE_UPLOAD_LIMIT } from '../server/service.mjs'
import { createVoiceJobs, postWithoutTransportDeadline, voiceJobCapMs } from '../server/voice-jobs.mjs'
import { createServer } from 'node:http'

// Issue 935: an 18-minute orb take took ~4 minutes to transcribe; /wizard/voice/transcribe aborted at 180 s, a client
// that hung up aborted the transcriber too, and each retry started the whole transcript again from zero.
const servers: ReturnType<typeof createWizardServer>[] = []
afterEach(async () => { await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve())))); servers.length = 0 })

function slowTranscriber() {
  let release: (text: string) => void = () => {}
  const calls: AbortSignal[] = []
  const upstream = vi.fn(async (url: string, init: RequestInit) => {
    if (String(url).endsWith('/v1/models')) return new Response(JSON.stringify({ data: [] }), { status: 200 })
    calls.push(init.signal as AbortSignal)
    const text = await new Promise<string>((resolve) => { release = resolve })
    return new Response(JSON.stringify({ text }), { status: 200 })
  })
  return { upstream, calls, finish: (text: string) => release(text) }
}

async function fixture(fetchImpl: any, voiceJobHoldMs: Record<string, number>) {
  const uxDir = mkdtempSync(join(tmpdir(), 'was-ux-935-'))
  writeFileSync(join(uxDir, 'index.html'), '<!doctype html>')
  const server = createWizardServer({ requireAccess: false, fetchImpl, archivedSessionReader: () => [], uxDir, voiceJobHoldMs })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture port')
  return `http://127.0.0.1:${address.port}`
}

const take = new Uint8Array(4096).fill(7)
const post = (base: string, headers: Record<string, string> = {}, body: Uint8Array = take) =>
  fetch(`${base}/wizard/voice/transcribe`, { method: 'POST', headers: { 'Content-Type': 'audio/aac', ...headers }, body })
const upstreamCalls = (fn: any) => fn.mock.calls.filter(([url]: [string]) => String(url).endsWith('/v1/audio/transcriptions')).length

describe('long voice takes run as a job (issue 935)', () => {
  it('a shell that follows jobs gets 202 + a job, and the poll returns the transcript once it is done', async () => {
    const stt = slowTranscriber()
    const base = await fixture(stt.upstream, { async: 50, poll: 50 })
    const accepted = await post(base, { Prefer: 'respond-async' })
    expect(accepted.status).toBe(202)
    const job = await accepted.json()
    expect(job).toMatchObject({ status: 'transcribing', job: expect.stringMatching(/^[0-9a-f]{32}$/), poll: `/wizard/voice/transcribe/jobs/${job.job}` })
    const still = await fetch(`${base}${job.poll}`)
    expect(still.status).toBe(202)
    stt.finish('a long take, read in full')
    const done = await fetch(`${base}${job.poll}`)
    expect(done.status).toBe(200)
    expect(await done.json()).toMatchObject({ text: 'a long take, read in full' })
    expect(upstreamCalls(stt.upstream)).toBe(1)
  })

  it('a client hanging up never aborts the transcriber, and a retry of the same bytes joins the job', async () => {
    const stt = slowTranscriber()
    const base = await fixture(stt.upstream, { sync: 60_000 })
    const dropped = new AbortController()
    const first = post(base, {}, take)
    const firstDropped = fetch(`${base}/wizard/voice/transcribe`, { method: 'POST', headers: { 'Content-Type': 'audio/aac' }, body: take, signal: dropped.signal }).catch((e) => e)
    await vi.waitFor(() => expect(stt.calls.length).toBe(1))
    dropped.abort()
    await firstDropped
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(stt.calls[0].aborted).toBe(false)
    const retry = post(base, {}, take)
    stt.finish('joined, not started over')
    for (const response of [await first, await retry]) {
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ text: 'joined, not started over' })
    }
    // Finished answers are kept: a later retry gets it at once, with no new transcription.
    const later = await post(base, {}, take)
    expect(await later.json()).toMatchObject({ text: 'joined, not started over' })
    expect(upstreamCalls(stt.upstream)).toBe(1)
  })

  it('an older shell (no Prefer) gets a 503 it retries after its wait, never a cut-off job', async () => {
    const stt = slowTranscriber()
    const base = await fixture(stt.upstream, { sync: 50 })
    const waiting = await post(base)
    expect(waiting.status).toBe(503)
    expect(waiting.headers.get('retry-after')).toBe('2')
    expect(await waiting.json()).toMatchObject({ error: 'transcription_running' })
    stt.finish('second try picks it up')
    const retry = await post(base)
    expect(retry.status).toBe(200)
    expect(await retry.json()).toMatchObject({ text: 'second try picks it up' })
    expect(upstreamCalls(stt.upstream)).toBe(1)
  })

  it('a failed job is not kept: the retry is a fresh attempt', async () => {
    let n = 0
    const upstream = vi.fn(async (url: string) => {
      if (String(url).endsWith('/v1/models')) return new Response(JSON.stringify({ data: [] }), { status: 200 })
      n += 1
      return n === 1 ? new Response('down', { status: 500 }) : new Response(JSON.stringify({ text: 'back' }), { status: 200 })
    })
    const base = await fixture(upstream, {})
    expect((await post(base)).status).toBe(502)
    const retry = await post(base)
    expect(retry.status).toBe(200)
    expect(await retry.json()).toMatchObject({ text: 'back' })
  })

  it('an unknown job is a 404; a 60-minute take fits the upload limit and gets time for its length', async () => {
    const base = await fixture(slowTranscriber().upstream, {})
    expect((await fetch(`${base}/wizard/voice/transcribe/jobs/${'0'.repeat(32)}`)).status).toBe(404)
    expect(WIZARD_VOICE_UPLOAD_LIMIT).toBeGreaterThanOrEqual(45 * 1024 * 1024)
    expect(voiceJobCapMs(4096)).toBe(225_000)
    expect(voiceJobCapMs(13_529_988)).toBeGreaterThan(10 * 60_000) // the issue's 18-minute take
    expect(voiceJobCapMs(45 * 1024 * 1024)).toBeGreaterThan(30 * 60_000)
  })

  it('the job cap aborts a transcriber that never answers', async () => {
    vi.useFakeTimers()
    try {
      const jobs = createVoiceJobs()
      let seen: AbortSignal | null = null
      const { job } = jobs.start('k', 1000, (signal: AbortSignal) => new Promise((_, reject) => { seen = signal; signal.addEventListener('abort', () => reject(new Error('aborted'))) }))
      await vi.advanceTimersByTimeAsync(1001)
      expect(seen!.aborted).toBe(true)
      expect(await job.promise).toMatchObject({ status: 502 })
    } finally { vi.useRealTimers() }
  })

  it('the box transport posts the multipart take with no deadline of its own and stops on the job signal', async () => {
    let seen = { type: '', body: '' }
    let hold = false
    const stt = createServer(async (req, res) => {
      const parts: Buffer[] = []
      for await (const part of req) parts.push(part as Buffer)
      seen = { type: String(req.headers['content-type']), body: Buffer.concat(parts).toString('latin1') }
      if (hold) return // never answers: only the caller's signal ends it
      setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ text: 'over plain http' })) }, 300)
    })
    await new Promise<void>((resolve) => stt.listen(0, '127.0.0.1', resolve))
    const { port } = stt.address() as { port: number }
    try {
      const form = new FormData()
      form.append('file', new Blob([new Uint8Array(16).fill(65)], { type: 'audio/aac' }), 'voice.aac')
      form.append('language', 'en')
      const answer = await postWithoutTransportDeadline(`http://127.0.0.1:${port}/v1/audio/transcriptions`, form, new AbortController().signal)
      expect(answer.ok).toBe(true)
      expect(JSON.parse(Buffer.from(await answer.arrayBuffer()).toString('utf8'))).toEqual({ text: 'over plain http' })
      expect(seen.type).toMatch(/^multipart\/form-data; boundary=/)
      expect(seen.body).toContain('filename="voice.aac"')
      expect(seen.body).toContain('AAAAAAAAAAAAAAAA')
      hold = true
      const stop = new AbortController()
      const pending = postWithoutTransportDeadline(`http://127.0.0.1:${port}/v1/audio/transcriptions`, form, stop.signal)
      setTimeout(() => stop.abort(), 100)
      await expect(pending).rejects.toThrow()
    } finally { stt.closeAllConnections(); stt.close() }
  })
})
