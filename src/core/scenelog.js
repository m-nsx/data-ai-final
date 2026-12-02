// Owner-signed log of scene (CRDT) updates since the last snapshot.
// Visitors may relay and serve these envelopes, but only the owner key can mint them - so a
// malicious cache peer cannot inject objects into someone else's room. Yjs updates are
// idempotent and commutative, so envelopes may be applied in any order and any number of times.
import { b64u, sign, verify, sha256Hex } from './crypto.js'

export const MAX_UPDATE_BYTES = 256 * 1024
const msg = (roomId, base, ts, update) => Buffer.from(`rv-scene|${roomId}|${base}|${ts}|${sha256Hex(update)}`)

export class SceneLog {
  constructor({ roomId, ownerPub, maxEntries = 1500 }) {
    this.roomId = roomId
    this.ownerPub = ownerPub
    this.maxEntries = maxEntries
    this.base = 0
    this.entries = new Map() // sig -> env
  }

  /** Start a fresh log on top of snapshot revision `base`. */
  reset(base) { this.base = base; this.entries.clear() }
  get size() { return this.entries.size }
  get full() { return this.entries.size >= this.maxEntries }

  static make(identity, roomId, base, update) {
    const ts = Date.now()
    return { base, ts, u: b64u.enc(update), sig: b64u.enc(sign(identity, msg(roomId, base, ts, update))) }
  }

  /** @returns {Uint8Array|null} the decoded update if the envelope is authentic and for this base, else null */
  check(env) {
    try {
      if (!env || env.base !== this.base || !Number.isSafeInteger(env.ts) || typeof env.u !== 'string' || typeof env.sig !== 'string') return null
      const update = b64u.dec(env.u)
      if (update.length > MAX_UPDATE_BYTES) return null
      return verify(this.ownerPub, msg(this.roomId, env.base, env.ts, update), b64u.dec(env.sig)) ? update : null
    } catch { return null }
  }

  /** @returns {{update:Uint8Array, isNew:boolean}|null} */
  add(env) {
    const update = this.check(env)
    if (!update) return null
    if (this.entries.has(env.sig)) return { update, isNew: false }
    if (this.full) return { update, isNew: true, overflow: true }
    this.entries.set(env.sig, env)
    return { update, isNew: true }
  }

  list() { return [...this.entries.values()].sort((a, b) => a.ts - b.ts) }
}
