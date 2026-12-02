// The signed room manifest: the only mutable, public object of a room.
// It is tiny on purpose: gate (passcode-wrapped key), pointer to the sealed index chunk, owner signature.
// Everything else (title, assets, scene) lives inside the sealed index and is therefore invisible to non-members.
import { b64u, sign, verify, roomIdFromPublicKey, DEFAULT_KDF } from './crypto.js'

export const MANIFEST_VERSION = 1
export const MAX_MANIFEST_BYTES = 8 * 1024

export function canonicalize(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return '[' + v.map(canonicalize).join(',') + ']'
  return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined)
    .map((k) => JSON.stringify(k) + ':' + canonicalize(v[k])).join(',') + '}'
}

const signingBytes = (body) => Buffer.from('rv-manifest|' + canonicalize(body))

export function createManifest({ identity, seq, keyEpoch = 1, gate, indexRef, createdAt, updatedAt = Date.now() }) {
  const body = {
    v: MANIFEST_VERSION,
    roomId: roomIdFromPublicKey(identity.publicKey),
    owner: b64u.enc(identity.publicKey),
    seq, keyEpoch,
    createdAt: createdAt ?? updatedAt,
    updatedAt,
    gate,
    indexRef: { id: indexRef.id, size: indexRef.size },
  }
  return { ...body, sig: b64u.enc(sign(identity, signingBytes(body))) }
}

/** @returns {{ok:true}|{ok:false, reason:string}} */
export function verifyManifest(m) {
  try {
    if (!m || typeof m !== 'object') return { ok: false, reason: 'not-an-object' }
    if (Buffer.byteLength(JSON.stringify(m)) > MAX_MANIFEST_BYTES) return { ok: false, reason: 'too-large' }
    if (m.v !== MANIFEST_VERSION) return { ok: false, reason: 'unsupported-version' }
    if (!Number.isSafeInteger(m.seq) || m.seq < 1) return { ok: false, reason: 'bad-seq' }
    if (!Number.isSafeInteger(m.keyEpoch) || m.keyEpoch < 1) return { ok: false, reason: 'bad-epoch' }
    if (!/^[0-9a-f]{64}$/.test(m.indexRef?.id ?? '') || !Number.isSafeInteger(m.indexRef?.size)) return { ok: false, reason: 'bad-index-ref' }
    if (!m.gate?.kdf || typeof m.gate.data !== 'string') return { ok: false, reason: 'bad-gate' }
    const owner = b64u.dec(m.owner)
    if (owner.length !== 32) return { ok: false, reason: 'bad-owner' }
    if (roomIdFromPublicKey(owner) !== m.roomId) return { ok: false, reason: 'room-id-mismatch' }
    const { sig, ...body } = m
    if (!verify(owner, signingBytes(body), b64u.dec(sig))) return { ok: false, reason: 'bad-signature' }
    return { ok: true }
  } catch (e) { return { ok: false, reason: 'malformed' } }
}

/** Is `a` strictly newer than `b`? (b may be null) */
export const isNewer = (a, b) => !b || a.seq > b.seq

export { DEFAULT_KDF }
