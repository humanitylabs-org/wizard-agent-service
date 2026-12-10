// Issue 913: a chat message with several full-size photos was taken by Hermes but never started. Every photo went
// inline at full size (a 4-photo message was a 3.5 MB request), and the not-started watchdog gave it the same 60 s as
// a text message, then cancelled and resent the same heavy request, so a slow start could never finish and the owner
// saw a generic "Not sent". Photos now travel smaller, a heavy request gets a longer not-started window, and the
// give-up for a many-picture message says what to change. Text and single-photo sends stay as they were.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as RQ from '../server/run-queue.mjs'
import { prepareRunBody } from '../server/service.mjs'
import { ffmpegMedia } from '../server/transcribe.mjs'

const { DurableRunQueue, queueRequestHash, NOT_STARTED_SAFE_ERROR, notStartedPicturesError } = RQ as any
const dirs: string[] = [], queues: any[] = []
afterEach(async () => { for (const q of queues.splice(0)) q.close(); for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }) })
const tempDir = async () => { const dir = await mkdtemp(join(tmpdir(), 'wizard-913-')); dirs.push(dir); return dir }

// A JPEG-looking picture of `size` bytes (the Service checks the magic bytes, the size and the sha256).
const jpeg = (size: number, fill = 7) => { const b = Buffer.alloc(size, fill); b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; return b }
const id = (n: number) => `up_${n.toString(16).padStart(32, '0')}`

async function photos(count: number, size: number) {
  const dir = await tempDir()
  const files = []
  for (let i = 0; i < count; i++) {
    const bytes = jpeg(size, i + 1)
    const path = join(dir, `shot-${i}.jpg`)
    await writeFile(path, bytes)
    files.push({ id: id(i + 1), filename: `shot-${i}.jpg`, mime: 'image/jpeg', bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'), trusted_path: path })
  }
  return files
}

async function send(files: any[], shrinkPhoto: any) {
  const prepared = await prepareRunBody(Buffer.from(JSON.stringify({ session_id: 'wizard_photos', input: 'These?',
    wizard_file_ids: files.map((f) => f.id) })), async () => files, true, async (f: any) => f, { shrinkPhoto })
  const body = JSON.parse(prepared.body.toString('utf8'))
  const images = body.input[0]?.content?.filter?.((part: any) => part.type === 'image_url') ?? []
  return { raw: prepared.body.length, images: images.map((part: any) => part.image_url.url) }
}

describe('photos travel smaller (issue 913)', () => {
  it('shrinks each big photo of a 4-photo message before it goes inline', async () => {
    const files = await photos(4, 800 * 1024)
    const shrinkPhoto = vi.fn(async () => jpeg(150 * 1024, 9))
    const sent = await send(files, shrinkPhoto)
    expect(shrinkPhoto).toHaveBeenCalledTimes(4)
    expect(sent.images).toHaveLength(4)
    for (const url of sent.images) expect(url.startsWith('data:image/jpeg;base64,')).toBe(true)
    expect(sent.raw).toBeLessThan(1024 * 1024) // was ~4.3 MB with the originals
  })

  it('fits all 10 phone screenshots inline once they are smaller (6 fit at full size)', async () => {
    const files = await photos(10, 800 * 1024)
    const full = await send(files, async () => { throw new Error('no ffmpeg') })
    expect(full.images).toHaveLength(6)
    const smaller = await send(files, async () => jpeg(200 * 1024, 3))
    expect(smaller.images).toHaveLength(10)
  })

  it('sends a single photo exactly as before, also a 2 MB one', async () => {
    for (const size of [800 * 1024, 2 * 1024 * 1024]) {
      const files = await photos(1, size)
      const shrinkPhoto = vi.fn(async () => jpeg(100, 9))
      const sent = await send(files, shrinkPhoto)
      expect(shrinkPhoto).not.toHaveBeenCalled()
      expect(sent.images).toEqual([`data:image/jpeg;base64,${jpeg(size, 1).toString('base64')}`])
    }
  })

  it('keeps the original when the smaller copy is not a smaller JPEG', async () => {
    const files = await photos(2, 700 * 1024)
    const sent = await send(files, async (bytes: Buffer) => Buffer.concat([bytes, Buffer.from('x')]))
    expect(sent.images[0]).toBe(`data:image/jpeg;base64,${jpeg(700 * 1024, 1).toString('base64')}`)
    const notJpeg = await send(files, async () => Buffer.from('not a picture'))
    expect(notJpeg.images[1]).toBe(`data:image/jpeg;base64,${jpeg(700 * 1024, 2).toString('base64')}`)
  })

  it('never turns see-through PNGs or WebPs into JPEGs', async () => {
    const dir = await tempDir()
    const png = (colourType: number, chunk = '') => {
      const b = Buffer.alloc(600 * 1024, 5)
      Buffer.from('\x89PNG\r\n\x1a\n', 'binary').copy(b, 0)
      b.write('IHDR', 12, 'latin1'); b[25] = colourType
      if (chunk) b.write(chunk, 40, 'latin1')
      b.write('IDAT', 60, 'latin1')
      return b
    }
    const webp = Buffer.alloc(600 * 1024, 6); webp.write('RIFF', 0, 'latin1'); webp.write('WEBP', 8, 'latin1')
    const pictures = [['alpha.png', 'image/png', png(6)], ['trns.png', 'image/png', png(2, 'tRNS')], ['photo.webp', 'image/webp', webp]] as const
    const files = []
    for (const [name, mime, bytes] of pictures) {
      const path = join(dir, name); await writeFile(path, bytes)
      files.push({ id: id(files.length + 1), filename: name, mime, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), trusted_path: path })
    }
    const shrinkPhoto = vi.fn(async () => jpeg(100, 9))
    const sent = await send(files, shrinkPhoto)
    expect(shrinkPhoto).not.toHaveBeenCalled()
    expect(sent.images.map((url: string) => url.slice(0, 16))).toEqual(['data:image/png;b', 'data:image/png;b', 'data:image/webp;'])
    // An opaque PNG beside them is made smaller.
    const opaque = png(2), path = join(dir, 'opaque.png'); await writeFile(path, opaque)
    files.push({ id: id(9), filename: 'opaque.png', mime: 'image/png', bytes: opaque.length, sha256: createHash('sha256').update(opaque).digest('hex'), trusted_path: path })
    await send(files, shrinkPhoto)
    expect(shrinkPhoto).toHaveBeenCalledTimes(1)
  })

  const ffmpeg = process.env.WIZARD_FFMPEG || 'ffmpeg'
  const hasFfmpeg = spawnSync(ffmpeg, ['-version']).status === 0
  it.skipIf(!hasFfmpeg)('ffmpeg makes a real phone-size picture smaller, never bigger than 1568 px', async () => {
    const dir = await tempDir()
    const source = join(dir, 'phone.png')
    const made = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1170x2532', '-frames:v', '1', source])
    expect(made.status).toBe(0)
    const { readFileSync } = await import('node:fs')
    const original = readFileSync(source)
    const out = await ffmpegMedia({ ffmpeg }).shrinkPicture(original, 1568)
    expect(out.subarray(0, 3).toString('hex')).toBe('ffd8ff')
    expect(out.length).toBeLessThan(original.length)
    const probe = spawnSync(ffmpeg, ['-hide_banner', '-i', 'pipe:0', '-f', 'null', '-'], { input: out })
    expect(String(probe.stderr)).toMatch(/\b725x1568\b/)
    await expect(ffmpegMedia({ ffmpeg }).shrinkPicture(Buffer.from('not a picture'), 1568)).rejects.toThrow()
  })
})

describe('not-started window and give-up for picture messages (issue 913)', () => {
  const picture = 'x'.repeat(900 * 1024)
  const request = (sessionId: string, pictures: number) => {
    const input = pictures ? [{ role: 'user', content: [{ type: 'text', text: 'These?' },
      ...Array.from({ length: pictures }, () => ({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${picture}` } }))] }] : 'Please carry on'
    const body = JSON.stringify({ session_id: sessionId, input })
    return { runtime: 'direct', sessionId, idempotencyKey: sessionId, body, requestHash: queueRequestHash('direct', body) }
  }
  async function setup() {
    const dir = await tempDir()
    const launches: string[] = []
    const hermesStatus = new Map<string, string>()
    let n = 0
    const q: any = new (DurableRunQueue as any)({ statePath: join(dir, 'q.sqlite3'), maxActive: 4, reservedInteractive: 1, pollIntervalMs: 0,
      canDispatch: () => true, notStartedSeconds: 5,
      launch: async (r: any) => { const runId = `run_${++n}_${r.sessionId}`; launches.push(runId); hermesStatus.set(runId, 'queued'); return { upstreamRunId: runId, status: 'running', payload: { status: 'queued', run_id: runId } } },
      lookup: async (r: any) => ({ payload: { status: hermesStatus.get(r.upstreamRunId) || 'queued', run_id: r.upstreamRunId } }),
      leaseHeld: async () => false,
      cancelUpstream: async (r: any) => { q.markOwnerStop(r.upstreamRunId); hermesStatus.set(r.upstreamRunId, 'cancelled'); return true } })
    queues.push(q); await q.initialize()
    const age = async (seconds: number) => {
      for (const [k, v] of q.notStartedSince) q.notStartedSince.set(k, v - seconds)
      for (const [k, v] of q.stalledSince) q.stalledSince.set(k, v - seconds)
      await q.tick(true); await q.tick(true)
    }
    return { q, launches, age }
  }
  const resends = (launches: string[], sessionId: string) => launches.filter((runId) => runId.endsWith(`_${sessionId}`)).length - 1

  it('gives a heavy picture message longer before it is cancelled and resent; a text message keeps its window', async () => {
    const s = await setup()
    await s.q.admit(request('text', 0))
    await s.q.admit(request('photos', 4))
    await s.q.tick(true)
    await s.age(6)
    expect(resends(s.launches, 'text')).toBe(1)
    expect(resends(s.launches, 'photos')).toBe(0)
    // 4 x 900 KB of base64 = ~3.5 MB: 5 s + 30 s per MB = 110 s.
    await s.age(140)
    expect(resends(s.launches, 'photos')).toBe(1)
  })

  it('names the pictures when it gives up on a many-picture message; one photo keeps the usual words', async () => {
    const s = await setup()
    await s.q.admit(request('photos', 4))
    await s.q.admit(request('photo', 1))
    await s.q.tick(true)
    for (let i = 0; i < 4; i++) await s.age(300)
    const last = (sessionId: string) => s.q.queuedForSession('direct', sessionId).at(-1)
    expect(last('photos').status).toBe('failed')
    expect(last('photos').payload.safe_error).toBe(notStartedPicturesError(4))
    expect(last('photos').payload.safe_error).toMatch(/4 pictures at once.*message is saved.*Send fewer pictures/)
    expect(last('photo').status).toBe('failed')
    expect(last('photo').payload.safe_error).toBe(NOT_STARTED_SAFE_ERROR)
    // Retry still resends the saved message with its pictures.
    expect(s.q.savedRetry('photos')?.publicRunId).toBe(last('photos').publicRunId)
  })
})
