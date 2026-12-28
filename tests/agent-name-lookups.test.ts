import { createSocket, type Socket } from 'node:dgram'
import { Resolver } from 'node:dns/promises'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgentRegistry } from '../server/agents.mjs'
import { createBoxNameCheck } from '../server/box-names.mjs'

const cleanups: (() => unknown)[] = []
afterEach(async () => { for (const done of cleanups.splice(0)) await done() })

// A box's DNS on a real UDP socket: a running container's name is answered, a refused one is NXDOMAIN, and any other
// name gets no answer at all (what a rootless box does with an agent that never got a container).
async function boxDns({ running = [] as string[], refused = [] as string[], noIpv4 = [] as string[] } = {}) {
  const asked: string[] = []
  const socket: Socket = createSocket('udp4')
  socket.on('message', (query, from) => {
    const labels: string[] = []
    let at = 12
    while (query[at]) { labels.push(query.toString('latin1', at + 1, at + 1 + query[at])); at += query[at] + 1 }
    const name = labels.join('.')
    asked.push(name)
    const found = running.includes(name)
    if (!found && !refused.includes(name) && !noIpv4.includes(name)) return
    const header = Buffer.from([query[0], query[1], 0x81, refused.includes(name) ? 0x83 : 0x80, 0, 1, 0, found ? 1 : 0, 0, 0, 0, 0])
    const answer = Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 0, 0, 4, 10, 250, 0, 2])
    socket.send(Buffer.concat([header, query.subarray(12, at + 5), ...(found ? [answer] : [])]), from.port, from.address)
  })
  await new Promise<void>(done => socket.bind(0, '127.0.0.1', done))
  const resolver = new Resolver({ timeout: 300, tries: 1 })
  resolver.setServers([`127.0.0.1:${socket.address().port}`])
  cleanups.push(() => { resolver.cancel(); return new Promise<void>(done => socket.close(() => done())) })
  return { asked, resolver }
}

describe('agents without a container (issue 1047)', () => {
  it('never hold a lookup place that a healthy agent needs', async () => {
    const dns = await boxDns({ running: ['agent-healthy'] })
    const agentsDir = mkdtempSync(join(tmpdir(), 'agent-names-'))
    cleanups.push(() => rmSync(agentsDir, { recursive: true, force: true }))
    // fetch as Node does it: two lookup places, held by a missing name long after its request was aborted.
    let places = 2
    const looked: string[] = []
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      const name = new URL(url).hostname
      looked.push(name)
      if (places === 0) return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))
      if (name !== 'agent-healthy') {
        places -= 1
        return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))
      }
      return new Response('{}')
    }) as typeof fetch
    let helperUp = false
    const runtime = { apply: async () => { if (!helperUp) throw Object.assign(new Error('x'), { code: 'runtime_unreachable' }); return { ok: true } } }
    const registry = createAgentRegistry({ agentsDir, upstreamMode: 'network', runtime, fetchImpl, boxNameAnswers: createBoxNameCheck({ resolver: dns.resolver }) })
    const model = { provider: 'tinfoil', model: (await registry.agentOptions()).providers[0].models[0].id }
    const make = async (label: string) => (await registry.create({ label, model, permissions: { preset: 'private' } })).agent
    const broken = [await make('Broken one'), await make('Broken two')]
    helperUp = true
    const healthy = await make('Healthy')

    for (let read = 0; read < 2; read += 1) {
      const [one, two, good] = await Promise.all([...broken, healthy].map(agent => registry.status(agent, { fresh: true })))
      expect(good).toEqual({ status: 'running', status_detail: '' })
      expect(one).toEqual({ status: 'error', status_detail: 'runtime_unreachable' })
      expect(two).toEqual({ status: 'error', status_detail: 'runtime_unreachable' })
    }
    expect(new Set(looked)).toEqual(new Set(['agent-healthy']))
  })
})

describe('box name check', () => {
  it('fails a missing name with the error fetch gives', async () => {
    const dns = await boxDns({ refused: ['agent-gone'] })
    const answers = createBoxNameCheck({ resolver: dns.resolver, hostsNames: () => new Set() })
    await expect(answers('agent-gone')).rejects.toMatchObject({ name: 'TypeError', message: 'fetch failed', cause: { code: 'ENOTFOUND' } })
    await expect(answers('agent-silent')).rejects.toMatchObject({ message: 'fetch failed', cause: { code: 'EAI_AGAIN' } })
  })

  it('stops waiting when the request is aborted, and asks once for requests at the same time', async () => {
    const dns = await boxDns()
    const answers = createBoxNameCheck({ resolver: dns.resolver, hostsNames: () => new Set() })
    const other = answers('agent-silent')
    await expect(answers('agent-silent', AbortSignal.timeout(20))).rejects.toMatchObject({ name: 'TimeoutError' })
    await expect(other).rejects.toMatchObject({ cause: { code: 'EAI_AGAIN' } })
    expect(dns.asked).toEqual(['agent-silent'])
  })

  it('lets through addresses, hosts file names and names without an IPv4 address', async () => {
    const dns = await boxDns({ refused: ['agent-hosts'], noIpv4: ['agent-six'] })
    const answers = createBoxNameCheck({ resolver: dns.resolver, hostsNames: () => new Set(['agent-hosts']) })
    for (const name of ['127.0.0.1', '[::1]', 'localhost', 'agent-hosts', 'agent-six']) await answers(name)
    expect(dns.asked).toEqual(['agent-hosts', 'agent-six'])
  })
})
