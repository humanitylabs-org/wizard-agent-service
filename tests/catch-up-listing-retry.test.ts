// Issue 891: the catch-up's chat listing is retried on a transient Hermes error, never on a 4xx, and both reads share it.
import { describe, expect, it } from 'vitest'
import { createCatchUp, readListingWithRetry, transientListingError } from '../server/catch-up.mjs'

const fail = (status: number, extra: Record<string, unknown> = {}) => Object.assign(new Error(`status ${status}`), { status, ...extra })

describe('readListingWithRetry', () => {
  it('asks again after 500 ms then 1 s, and returns the first good answer', async () => {
    const waits: number[] = []
    let calls = 0
    const rows = await readListingWithRetry(async () => { calls += 1; if (calls < 3) throw fail(503); return ['ok'] }, { sleep: async ms => { waits.push(ms) } })
    expect(rows).toEqual(['ok'])
    expect(waits).toEqual([500, 1000])
  })
  it('throws after three tries', async () => {
    let calls = 0
    await expect(readListingWithRetry(async () => { calls += 1; throw fail(503) }, { sleep: async () => {} })).rejects.toThrow('status 503')
    expect(calls).toBe(3)
  })
  it('never retries a 4xx', async () => {
    let calls = 0
    await expect(readListingWithRetry(async () => { calls += 1; throw fail(404) }, { sleep: async () => {} })).rejects.toThrow('status 404')
    expect(calls).toBe(1)
  })
  it('waits what Retry-After asks, at most 3 s', async () => {
    const waits: number[] = []
    let calls = 0
    const read = async () => { calls += 1; if (calls === 1) throw fail(503, { retryAfter: '2' }); if (calls === 2) throw fail(502, { retryAfter: '60' }); return [] }
    await readListingWithRetry(read, { sleep: async ms => { waits.push(ms) } })
    expect(waits).toEqual([2000, 3000])
  })
  it('counts 5xx, session_db_unavailable and no answer as transient', () => {
    expect(transientListingError(fail(503))).toBe(true)
    expect(transientListingError(fail(409, { code: 'session_db_unavailable' }))).toBe(true)
    expect(transientListingError(new TypeError('fetch failed'))).toBe(true)
    expect(transientListingError(fail(401))).toBe(false)
  })
})

describe('createCatchUp with readListing', () => {
  it('reads the listing once for the chat and Sent reads, after one transient failure', async () => {
    let listings = 0
    const now = Date.parse('2026-11-26T10:00:00Z')
    const row = { id: 'wizard_891_a', title: 'Synthetic', last_active: now / 1000 - 60 }
    const catchUp = createCatchUp({
      now: () => now, sleep: async () => {}, log: () => {}, sentOn: () => true,
      readListing: async () => { listings += 1; if (listings === 1) throw fail(503, { code: 'session_db_unavailable' }); return [row] },
      readChats: async listing => listing(),
      readSent: async listing => (await listing()).map(r => ({ id: r.id, title: r.title, at: now - 60_000, listed: true })),
      readTurns: async () => ({ data: [{ role: 'user', content: 'Synthetic task', timestamp: now / 1000 - 120 }, { role: 'assistant', content: 'Synthetic answer', timestamp: now / 1000 - 60 }] }),
      archiveChat: async () => {},
    })
    const built = await catchUp.compose({ threadId: 'wizard_891_thread' })
    expect(listings).toBe(2)
    expect(built.note).not.toContain('could not be read')
  })
})
