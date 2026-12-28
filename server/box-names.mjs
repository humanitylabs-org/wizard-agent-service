import { Resolver } from 'node:dns/promises'
import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'

const hostsFileNames = () => {
  try { return new Set(readFileSync('/etc/hosts', 'utf8').split('\n').flatMap(line => line.replace(/#.*/u, '').trim().split(/\s+/u).slice(1))) } catch { return new Set() }
}

/** Settles with `promise`, or rejects with the signal's reason as soon as it aborts. */
function untilAborted(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

/**
 * Issue 1047: fetch looks names up with getaddrinfo on libuv's thread pool, where only two slow jobs run at once and
 * an abort does not cancel them. A container that does not exist can hang there about 5 s, so two such agents starved
 * every other lookup. This asks the box's DNS over its own socket first: a name that does not answer fails alone,
 * with the error fetch would give, and never reaches the pool.
 */
export function createBoxNameCheck({ resolver = new Resolver({ timeout: 1500, tries: 2 }), hostsNames = hostsFileNames } = {}) {
  const inFlight = new Map()
  const ask = async (name) => {
    try { await resolver.resolve4(name) } catch (error) {
      if (error?.code === 'ENODATA') return // the name exists without an IPv4 address
      const code = error?.code === 'ENOTFOUND' ? 'ENOTFOUND' : 'EAI_AGAIN'
      throw new TypeError('fetch failed', { cause: Object.assign(new Error(`${code} ${name}`), { code, hostname: name }) })
    }
  }
  return function boxNameAnswers(name, signal) {
    if (isIP(name.replace(/^\[|\]$/gu, '')) || name === 'localhost') return Promise.resolve()
    let asked = inFlight.get(name)
    if (!asked) {
      if (hostsNames().has(name)) return Promise.resolve() // answered from the file, not from DNS
      asked = ask(name).finally(() => inFlight.delete(name))
      asked.catch(() => undefined) // every waiter may have aborted
      inFlight.set(name, asked)
    }
    return untilAborted(asked, signal)
  }
}
