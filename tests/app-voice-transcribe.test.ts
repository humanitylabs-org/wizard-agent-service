// wizard-messenger issue 977: an installed app's box side has its own voice notes transcribed through the same route as
// the owner's Transcribe button, with its own app token, and only when nobody else can read the audio (DECISIONS 118).
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWizardServer } from '../server/service.mjs'

const TOKEN = `messenger-${'t'.repeat(40)}`
const servers: ReturnType<typeof createWizardServer>[] = []
const dirs: string[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => { s.closeAllConnections?.(); s.close(() => resolve()) })))
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }))
})

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status })
const transcriber = (health: unknown, listing: unknown = { data: [] }) => vi.fn(async (url: string) => {
  if (String(url).endsWith('/health')) return health ? json(health) : json({}, 404)
  if (String(url).endsWith('/v1/models')) return json(listing)
  return json({ text: 'see you at five' })
})
const ATTESTED = { status: 'ok', provider: 'tinfoil', model: 'voxtral-small-24b', attested: true, privacy: 'attested-cloud' }

async function box(upstream: any, extra: Record<string, unknown> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'app-voice-')); dirs.push(home)
  mkdirSync(join(home, 'app-tokens'), { recursive: true })
  writeFileSync(join(home, 'app-tokens', 'messenger'), `${TOKEN}\n`)
  // The owner's door is closed to everyone here, so an answer can only come from the app token.
  const server = createWizardServer({ wizardOsHome: home, requireAccess: true, accessVerifier: async () => false, agentBridge: false, followThrough: false,
    archivedSessionReader: () => [], fetchImpl: upstream, runQueueStatePath: join(home, 'q.db'), runQueuePollIntervalMs: 0, ...extra } as any)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as any).port}`
}
const post = (base: string, headers: Record<string, string> = {}) => fetch(`${base}/wizard/voice/transcribe`, {
  method: 'POST', headers: { 'Content-Type': 'audio/ogg', ...headers }, body: new Uint8Array(2048).fill(3) })
const bearer = (token = TOKEN) => ({ Authorization: `Bearer ${token}` })
const sent = (upstream: any) => upstream.mock.calls.filter(([url]: [string]) => String(url).endsWith('/v1/audio/transcriptions')).length

describe('an app transcribes its own audio (wizard-messenger issue 977)', () => {
  it('its own token is enough; no token or a wrong one is refused as before', async () => {
    const stt = transcriber(ATTESTED), base = await box(stt)
    expect((await post(base)).status).toBe(403)
    expect((await post(base, bearer('messenger-wrong'))).status).toBe(403)
    expect(sent(stt)).toBe(0)
    const answer = await post(base, bearer())
    expect(answer.status).toBe(200)
    expect(await answer.json()).toMatchObject({ text: 'see you at five' })
  })

  it('works behind the browser boundary, where only the shell and machine routes get in', async () => {
    const base = await box(transcriber(ATTESTED), { browserBoundary: { enabled: true, token: 'a'.repeat(64) } })
    expect((await post(base)).status).toBe(401)
    expect((await post(base, bearer())).status).toBe(200)
  })

  it('a long note is followed as a job with the same token', async () => {
    let finish: (text: string) => void = () => {}
    const quick = transcriber(ATTESTED)
    const slow = vi.fn(async (url: string) => String(url).endsWith('/v1/audio/transcriptions')
      ? json({ text: await new Promise<string>((resolve) => { finish = resolve }) }) : quick(url))
    const base = await box(slow, { voiceJobHoldMs: { async: 30, poll: 30 } })
    const started = await post(base, { ...bearer(), Prefer: 'respond-async' })
    expect(started.status).toBe(202)
    const { poll } = await started.json()
    expect((await fetch(base + poll)).status).toBe(403)
    expect((await fetch(base + poll, { headers: bearer() })).status).toBe(202)
    finish('nine minutes of words')
    const done = await fetch(base + poll, { headers: bearer() })
    expect(done.status).toBe(200)
    expect(await done.json()).toMatchObject({ text: 'nine minutes of words' })
  })

  it('audio never goes to a transcriber somebody else can read', async () => {
    const cloud = transcriber({ status: 'ok', provider: 'openai-compatible', model: 'whisper-1', attested: false, privacy: 'provider' })
    const refused = await post(await box(cloud), bearer())
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ error: 'transcriber_not_private', check: 'voice.private_only' })
    expect(sent(cloud)).toBe(0)
  })

  it('asks who can read the audio each time, so a transcriber changed a moment ago is refused at once', async () => {
    let health: any = ATTESTED
    const stt = vi.fn(async (url: string) => {
      if (String(url).endsWith('/health')) { if (health instanceof Error) throw health; return json(health, health.code || 200) }
      return String(url).endsWith('/v1/models') ? json({ data: [{ id: 'whisper-1' }] }) : json({ text: 'see you at five' })
    })
    const base = await box(stt)
    expect((await post(base, bearer())).status).toBe(200)
    health = { status: 'ok', provider: 'openai-compatible', model: 'whisper-1', attested: false, privacy: 'provider' }
    expect((await post(base, bearer())).status).toBe(409)
    health = { code: 502 } // failing, while its models list still answers
    expect((await post(base, bearer())).status).toBe(503)
    health = Object.assign(new Error('slow'), { name: 'TimeoutError' }) // no answer: the last good one doesn't count
    expect((await post(base, bearer())).status).toBe(503)
    expect(sent(stt)).toBe(1)
  })

  it('a model on the owner\'s own machine is private too', async () => {
    const own = transcriber({ status: 'ok', provider: 'parakeet', model: 'p', attested: false, privacy: 'local-host' })
    expect((await post(await box(own), bearer())).status).toBe(200)
    const app = transcriber(null, { data: [{ id: 'whisper-small', task: 'automatic-speech-recognition' }] })
    expect((await post(await box(app), bearer())).status).toBe(200)
  })

  it('a transcriber that is down says so', async () => {
    const down = vi.fn(async () => { throw new Error('connect ECONNREFUSED') })
    const answer = await post(await box(down), bearer())
    expect(answer.status).toBe(503)
    expect(await answer.json()).toMatchObject({ error: 'transcriber_unavailable' })
  })
})
