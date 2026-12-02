// All cryptography lives here. Only node:crypto is used (no third-party crypto).
//
//  Identity   : Ed25519. roomId = "rv1-" + base32(sha256(domain | ownerPublicKey))  (self-certifying DID-like id)
//  Gate       : passcode --scrypt--> KEK --AES-256-GCM--> wraps a random 32-byte content key.
//               Changing the passcode re-wraps (cheap). Rotating the content key re-encrypts (revokes).
//  Room keys  : HKDF(contentKey, label) -> chunk / index / presence / auth keys.
//  Chunks     : nonce(12) | ciphertext | tag(16). Content id = sha256(whole blob) so ANY peer can verify
//               a chunk without holding a key - cache peers never need to read what they replicate.
import crypto from 'node:crypto'

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

export const b64u = {
  enc: (buf) => Buffer.from(buf.buffer ? Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength) : buf).toString('base64url'),
  dec: (s) => new Uint8Array(Buffer.from(String(s), 'base64url')),
}
export const toHex = (buf) => Buffer.from(buf).toString('hex')
export const fromHex = (s) => new Uint8Array(Buffer.from(String(s), 'hex'))

export class WrongPasscodeError extends Error {
  constructor() { super('Wrong passcode'); this.name = 'WrongPasscodeError'; this.code = 'WRONG_PASSCODE' }
}
export class IntegrityError extends Error {
  constructor(msg = 'Integrity check failed') { super(msg); this.name = 'IntegrityError'; this.code = 'INTEGRITY' }
}

export const sha256 = (data) => crypto.createHash('sha256').update(data).digest()
export const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex')
export const randomBytes = (n) => new Uint8Array(crypto.randomBytes(n))
export const randomHex = (n) => crypto.randomBytes(n).toString('hex')

const B32 = 'abcdefghijklmnopqrstuvwxyz234567'
export function base32(buf) {
  let bits = 0, value = 0, out = ''
  for (const byte of buf) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5 }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31]
  return out
}

// ---------------------------------------------------------------- identity
export function identityFromSeed(seed) {
  const s = Buffer.from(seed)
  if (s.length !== 32) throw new Error('seed must be 32 bytes')
  const privateKey = crypto.createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, s]), format: 'der', type: 'pkcs8' })
  const der = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' })
  return { seed: new Uint8Array(s), publicKey: new Uint8Array(der.subarray(der.length - 32)), privateKey }
}
export const generateIdentity = () => identityFromSeed(crypto.randomBytes(32))

export const sign = (identity, data) => new Uint8Array(crypto.sign(null, Buffer.from(data), identity.privateKey))

export function verify(publicKey, data, signature) {
  try {
    const key = crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(publicKey)]), format: 'der', type: 'spki' })
    return crypto.verify(null, Buffer.from(data), key, Buffer.from(signature))
  } catch { return false }
}

export const roomIdFromPublicKey = (pub) =>
  'rv1-' + base32(sha256(Buffer.concat([Buffer.from('roomverse/room/v1'), Buffer.from(pub)])))

export const ROOM_ID_RE = /^rv1-[a-z2-7]{52}$/

// Swarm topic for a room (public, derived from the public room id only).
export const topicForRoom = (roomId) => new Uint8Array(sha256('roomverse/topic/v1|' + roomId))

// ---------------------------------------------------------------- AEAD
export function seal(key, plaintext, aad = '') {
  const nonce = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', key, nonce)
  if (aad) c.setAAD(Buffer.from(aad))
  const ct = Buffer.concat([c.update(plaintext), c.final()])
  return new Uint8Array(Buffer.concat([nonce, ct, c.getAuthTag()]))
}

export function open(key, blob, aad = '') {
  if (!blob || blob.length < 28) throw new IntegrityError('blob too short')
  const b = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength)
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12))
    if (aad) d.setAAD(Buffer.from(aad))
    d.setAuthTag(b.subarray(b.length - 16))
    return new Uint8Array(Buffer.concat([d.update(b.subarray(12, b.length - 16)), d.final()]))
  } catch { throw new IntegrityError('decryption failed') }
}

export const sealJson = (key, obj, aad) => seal(key, Buffer.from(JSON.stringify(obj)), aad)
export const openJson = (key, blob, aad) => JSON.parse(Buffer.from(open(key, blob, aad)).toString('utf8'))

export function hkdf(key, info, len = 32) {
  return new Uint8Array(crypto.hkdfSync('sha256', Buffer.from(key), Buffer.alloc(0), info, len))
}
export function deriveRoomKeys(contentKey) {
  return {
    chunk: hkdf(contentKey, 'roomverse/chunk/v1'),
    index: hkdf(contentKey, 'roomverse/index/v1'),
    presence: hkdf(contentKey, 'roomverse/presence/v1'),
    auth: hkdf(contentKey, 'roomverse/auth/v1'),
  }
}

// ---------------------------------------------------------------- passcode gate
export const DEFAULT_KDF = Object.freeze({ N: 2 ** 15, r: 8, p: 1 })
const KDF_LIMITS = { N: 2 ** 20, r: 16, p: 4 } // a hostile manifest must not make us burn GBs of RAM

function scryptAsync(secret, salt, p) {
  return new Promise((resolve, reject) =>
    crypto.scrypt(secret, salt, 32, { N: p.N, r: p.r, p: p.p, maxmem: 512 * 1024 * 1024 }, (e, k) => (e ? reject(e) : resolve(new Uint8Array(k)))))
}
function checkKdf(p) {
  const ok = Number.isInteger(p?.N) && p.N >= 2 ** 10 && p.N <= KDF_LIMITS.N && (p.N & (p.N - 1)) === 0 &&
    Number.isInteger(p.r) && p.r >= 1 && p.r <= KDF_LIMITS.r && Number.isInteger(p.p) && p.p >= 1 && p.p <= KDF_LIMITS.p
  if (!ok) throw new Error('unsupported KDF parameters')
}
const pass = (s) => Buffer.from(String(s).normalize('NFKC'), 'utf8')

/** Seal arbitrary bytes under a passphrase. Used for the room gate and for key export files. */
export async function passphraseSeal(plain, passphrase, { params = DEFAULT_KDF, aad = '' } = {}) {
  checkKdf(params)
  const salt = crypto.randomBytes(16)
  const kek = await scryptAsync(pass(passphrase), salt, params)
  return { kdf: { name: 'scrypt', N: params.N, r: params.r, p: params.p, salt: b64u.enc(salt) }, data: b64u.enc(seal(kek, plain, aad)) }
}
export async function passphraseOpen(box, passphrase, { aad = '' } = {}) {
  checkKdf(box?.kdf)
  const kek = await scryptAsync(pass(passphrase), Buffer.from(b64u.dec(box.kdf.salt)), box.kdf)
  try { return open(kek, b64u.dec(box.data), aad) } catch { throw new WrongPasscodeError() }
}

export const gateAad = (roomId, epoch) => `rv-gate|${roomId}|${epoch}`
export const createGate = ({ passcode, contentKey, roomId, epoch = 1, params }) =>
  passphraseSeal(contentKey, passcode, { params, aad: gateAad(roomId, epoch) })
export const openGate = ({ gate, passcode, roomId, epoch = 1 }) =>
  passphraseOpen(gate, passcode, { aad: gateAad(roomId, epoch) })

// ---------------------------------------------------------------- peer authentication (proof of passcode knowledge)
export function authProof(authKey, verifierNonce, proverPub, verifierPub) {
  return new Uint8Array(
    crypto.createHmac('sha256', authKey)
      .update('rv-auth|').update(verifierNonce).update(proverPub).update(verifierPub).digest(),
  )
}
export const safeEqual = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b))
