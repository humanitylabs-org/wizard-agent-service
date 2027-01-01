// A stand-in for the Secret Drop app's HTTP API (humanitylabs-org/secret-drop server.py), plus the agent's side of HPKE, for
// the chat card's tests (secret-drop issue 3). Synthetic values only.
import { createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

const PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex'), SPKI = Buffer.from('302a300506032b656e032100', 'hex')
const sha = (v) => createHash('sha256').update(v).digest('hex')
export const keyPair = (raw = null) => {
  const privateKey = raw ? createPrivateKey({ key: Buffer.concat([PKCS8, raw]), type: 'pkcs8', format: 'der' }) : generateKeyPairSync('x25519').privateKey
  return { privateKey, publicRaw: createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).subarray(12) }
}
/** RFC 9180 base-mode open: what the agent's client does with `cryptography`. */
export function hpkeOpen({ privateKey, publicRaw }, info, sealed) {
  const num = (n, size) => { const b = Buffer.alloc(size); b.writeUIntBE(n, 0, size); return b }, none = Buffer.alloc(0), v1 = Buffer.from('HPKE-v1')
  const mac = (k, d) => createHmac('sha256', k).update(d).digest()
  const kem = Buffer.from('4b454d0020', 'hex'), suite = Buffer.from('48504b45002000010002', 'hex')
  const extract = (s, salt, label, ikm) => mac(salt.length ? salt : Buffer.alloc(32), Buffer.concat([v1, s, Buffer.from(label), ikm]))
  const expand = (s, prk, label, data, size) => mac(prk, Buffer.concat([num(size, 2), v1, s, Buffer.from(label), data, num(1, 1)])).subarray(0, size)
  const blob = Buffer.from(sealed, 'base64url'), enc = blob.subarray(0, 32)
  const dh = diffieHellman({ privateKey, publicKey: createPublicKey({ key: Buffer.concat([SPKI, enc]), type: 'spki', format: 'der' }) })
  const shared = expand(kem, extract(kem, none, 'eae_prk', dh), 'shared_secret', Buffer.concat([enc, publicRaw]), 32)
  const context = Buffer.concat([num(0, 1), extract(suite, none, 'psk_id_hash', none), extract(suite, none, 'info_hash', Buffer.from(info))])
  const secret = extract(suite, shared, 'secret', none)
  const open = createDecipheriv('aes-256-gcm', expand(suite, secret, 'key', context, 32), expand(suite, secret, 'base_nonce', context, 12))
  open.setAuthTag(blob.subarray(-16))
  return Buffer.concat([open.update(blob.subarray(32, -16)), open.final()]).toString()
}
export async function fakeSecretDrop({ token = '' } = {}) {
  const requests = new Map(), secrets = []
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const part of request) raw += part
    const say = (status, data) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(data)) }
    const path = request.url, body = raw ? JSON.parse(raw) : {}
    if (token && path !== '/api/submit' && request.headers.authorization !== `Bearer ${token}`) return say(401, { error: 'unauthorized' })
    if (request.method === 'POST' && path === '/api/v1/requests') {
      if (!/_(?:API_KEY|TOKEN|PASSWORD)$/u.test(body.key)) return say(400, { error: 'bad_key', message: 'The key must end in _API_KEY.' })
      for (const row of requests.values()) if (row.status === 'pending' && row.public_key === body.public_key && row.key === body.key) row.status = 'superseded'
      const capability = randomBytes(32).toString('base64url'), pickup = randomBytes(32).toString('base64url'), id = sha(capability)
      secrets.push(capability, pickup)
      requests.set(id, { ...body, capability, pickup, status: 'pending', expires_at: Math.floor(Date.now() / 1000) + (body.ttl_minutes ?? 120) * 60 })
      return say(201, { request_id: id, request_url: `http://${request.headers.host}/#c=${capability}`, pickup_secret: pickup, key: body.key, label: body.label, requester: body.requester, expires_at: requests.get(id).expires_at, status: 'pending' })
    }
    const row = requests.get(path.split('/')[4])
    if (request.method === 'GET' && path.startsWith('/api/v1/requests/')) return row && row.pickup === request.headers['x-secret-drop-pickup'] ? say(200, { status: row.status, key: row.key }) : say(404, { error: 'not_found' })
    if (request.method === 'POST' && path === '/api/submit') {
      if (request.headers.origin !== `http://${request.headers.host}`) return say(403, { error: 'foreign_origin' })
      const found = [...requests.values()].find((item) => item.capability === request.headers['x-secret-drop-capability'])
      if (!found) return say(404, { error: 'not_found' })
      if (found.status !== 'pending') return say(409, { error: 'used' })
      Object.assign(found, { status: 'submitted', envelope: body })
      return say(200, { status: 'submitted' })
    }
    return say(404, { error: 'not_found' })
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const origin = `http://127.0.0.1:${server.address().port}`
  return { origin, requests, secrets, app: { id: 'secret-drop', name: 'Secret Drop', status: 'running', provides: ['secrets'], health: `${origin}/health`, mcp: { url: 'http://127.0.0.1:9/mcp', internal: 'http://secret-drop:8792/mcp' } },
    close: () => new Promise((done) => { server.closeAllConnections(); server.close(done) }) }
}
