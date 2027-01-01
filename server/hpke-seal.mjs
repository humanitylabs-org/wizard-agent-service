// HPKE base mode, single shot, empty AAD (RFC 9180): DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-256-GCM. The same
// suite Secret Drop's client opens (`cryptography`'s hpke.Suite). Only Node's own crypto.
import { createCipheriv, createHmac, createPublicKey, diffieHellman, generateKeyPairSync } from 'node:crypto'

const SPKI = Buffer.from('302a300506032b656e032100', 'hex') // the fixed DER head of a raw X25519 public key
const i2osp = (n, length) => { const out = Buffer.alloc(length); out.writeUIntBE(n, 0, length); return out }
const KEM = Buffer.concat([Buffer.from('KEM'), i2osp(0x20, 2)])
const HPKE = Buffer.concat([Buffer.from('HPKE'), i2osp(0x20, 2), i2osp(1, 2), i2osp(2, 2)])
const V1 = Buffer.from('HPKE-v1'), NONE = Buffer.alloc(0)
const hmac = (key, data) => createHmac('sha256', key).update(data).digest()
const extract = (suite, salt, label, ikm) => hmac(salt.length ? salt : Buffer.alloc(32), Buffer.concat([V1, suite, Buffer.from(label), ikm]))
function expand(suite, prk, label, info, length) {
  const full = Buffer.concat([i2osp(length, 2), V1, suite, Buffer.from(label), info])
  let block = NONE, out = NONE
  for (let i = 1; out.length < length; i += 1) { block = hmac(prk, Buffer.concat([block, full, i2osp(i, 1)])); out = Buffer.concat([out, block]) }
  return out.subarray(0, length)
}

/** Seals `plaintext` to a raw 32-byte X25519 public key; returns enc (32 bytes) followed by the ciphertext. */
export function hpkeSeal(publicKey, info, plaintext) {
  if (publicKey.length !== 32) throw new Error('bad public key')
  const ephemeral = generateKeyPairSync('x25519')
  const enc = ephemeral.publicKey.export({ type: 'spki', format: 'der' }).subarray(SPKI.length)
  const dh = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: createPublicKey({ key: Buffer.concat([SPKI, publicKey]), type: 'spki', format: 'der' }) })
  const shared = expand(KEM, extract(KEM, NONE, 'eae_prk', dh), 'shared_secret', Buffer.concat([enc, publicKey]), 32)
  const context = Buffer.concat([i2osp(0, 1), extract(HPKE, NONE, 'psk_id_hash', NONE), extract(HPKE, NONE, 'info_hash', Buffer.from(info))])
  const secret = extract(HPKE, shared, 'secret', NONE)
  const cipher = createCipheriv('aes-256-gcm', expand(HPKE, secret, 'key', context, 32), expand(HPKE, secret, 'base_nonce', context, 12))
  return Buffer.concat([enc, cipher.update(Buffer.from(plaintext)), cipher.final(), cipher.getAuthTag()])
}
