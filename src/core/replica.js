// SOLIDARY CACHE
// --------------
// Every member of a room (anyone who entered the passcode) holds a *replica set*: the ordered list of
// all chunk ids that make up the room, a bitfield of which ones this node stores, and the bitfields
// last announced by connected peers.
//
//  * Serving   : any member serves chunks it holds to any authenticated member. Chunks are ciphertext
//                addressed by their hash, so a bad peer can never feed you wrong data (we verify).
//  * Fetching  : on-demand fetches (what the viewer needs *now*) race ahead of everything else and try
//                known holders first, ordered by in-flight load then RTT. Unknown holders are probed last.
//  * Replicating: while the app is open, a background loop pulls the RAREST missing chunks first
//                (fewest known replicas), throttled and quota-bound, until each chunk has `targetReplicas`
//                copies among non-owner peers - this is what keeps a room alive when its creator is offline.
//  * Health    : computed from announced bitfields. "survivable" = share of chunks that exist on at least
//                one non-owner peer, i.e. what visitors could still load if the owner vanished right now.
import { EventEmitter } from 'node:events'
import { sha256Hex, sha256, b64u, toHex } from './crypto.js'
import { CHUNK_SIZE } from './assets.js'

export class ChunkUnavailableError extends Error {
  constructor(id) { super('Chunk unavailable: ' + id.slice(0, 12)); this.name = 'ChunkUnavailableError'; this.code = 'CHUNK_UNAVAILABLE' }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const bitGet = (b, i) => (b[i >> 3] >> (i & 7)) & 1
const bitSet = (b, i) => { b[i >> 3] |= 1 << (i & 7) }

class TokenBucket {
  constructor(rate) { this.rate = rate; this.cap = Math.max(rate, CHUNK_SIZE * 2); this.tokens = this.cap; this.t = Date.now() }
  async take(n) {
    for (;;) {
      const now = Date.now()
      this.tokens = Math.min(this.cap, this.tokens + ((now - this.t) / 1000) * this.rate)
      this.t = now
      if (this.tokens >= n) { this.tokens -= n; return }
      await sleep(Math.ceil(((n - this.tokens) / this.rate) * 1000))
    }
  }
}

export class ReplicaSet extends EventEmitter {
  constructor({
    roomId, store, getPeers, sendHave, isOwnerPeer = () => false, isOwner = false,
    targetReplicas = 3, bgBytesPerSec = 2 * 1024 * 1024, bgConcurrency = 2, perPeerConcurrency = 4,
    fetchTimeoutMs = 20000, requestTimeoutMs = 8000, cacheMode = 'adaptive',
  }) {
    super()
    Object.assign(this, { roomId, store, getPeers, sendHave, isOwnerPeer, isOwner, targetReplicas, bgBytesPerSec, bgConcurrency, perPeerConcurrency, fetchTimeoutMs, requestTimeoutMs, cacheMode })
    this.ids = []; this.pos = new Map(); this.lh = ''; this.bits = new Uint8Array(0)
    this.remote = new Map()      // peerId -> { bits, at }
    this.pendingHave = new Map() // announcements that arrived before we knew the room layout
    this.lacks = new Map()       // peerId -> Map(chunkId -> expiry)
    this.scores = new Map()      // peerId -> { score, until }
    this.sem = new Map()         // peerId -> { n, q[] }
    this.inflight = new Map()    // chunkId -> Promise
    this.demand = 0
    this.stats = { fetched: 0, fetchedBytes: 0, served: 0, servedBytes: 0, rejected: 0 }
    this._bg = null; this._bgStop = true; this._bgState = 'idle'
    this._announceTimer = null; this._periodic = null
  }

  // ------------------------------------------------------------ layout & bitfields
  setLayout(ids) {
    this.ids = [...new Set(ids)]
    this.pos = new Map(this.ids.map((id, i) => [id, i]))
    this.lh = toHex(sha256(this.ids.join(','))).slice(0, 16)
    this.bits = new Uint8Array(Math.ceil(this.ids.length / 8))
    this.ids.forEach((id, i) => { if (this.store.has(id)) { bitSet(this.bits, i); this.store.addRef(id, this.roomId) } })
    for (const [pid, r] of this.remote) if (r.lh !== this.lh) this.remote.delete(pid)
    // Announcements that raced ahead of our index download are applied now instead of being lost.
    const early = [...this.pendingHave.entries()]; this.pendingHave.clear()
    for (const [pid, msg] of early) this.onHave(pid, msg)
    // Ask neighbours to re-announce against the layout we now have, then tell them what we hold.
    for (const p of this.getPeers()) this.sendHave(p, { k: 'have?' })
    this.scheduleAnnounce()
  }

  markHave(id) {
    const i = this.pos.get(id)
    if (i === undefined || bitGet(this.bits, i)) return
    bitSet(this.bits, i)
    this.scheduleAnnounce()
  }

  /** Peer announced which chunks it holds. Ignored (returns false) if it is on a different layout. */
  onHave(peerId, msg) {
    const { lh, bits } = msg
    if (!this.ids.length) { this.pendingHave.set(peerId, msg); return false }
    if (lh !== this.lh) { this.remote.delete(peerId); return false }
    const b = b64u.dec(bits)
    if (b.length !== this.bits.length) return false
    this.remote.set(peerId, { bits: b, lh, at: Date.now() })
    this.emit('replicas-changed')
    return true
  }
  onPeerGone(peerId) { this.remote.delete(peerId); this.pendingHave.delete(peerId); this.lacks.delete(peerId); this.emit('replicas-changed') }

  announceTo(peer) { if (this.ids.length) this.sendHave(peer, { k: 'have', lh: this.lh, bits: b64u.enc(this.bits), n: this.ids.length }) }
  announce() { for (const p of this.getPeers()) this.announceTo(p) }
  scheduleAnnounce() {
    if (this._announceTimer) return
    this._announceTimer = setTimeout(() => { this._announceTimer = null; this.announce() }, 1200)
    this._announceTimer.unref?.()
  }
  startAnnouncing() { this._periodic ??= setInterval(() => this.announce(), 30000); this._periodic.unref?.() }

  _peerHas(peerId, id) {
    const r = this.remote.get(peerId); const i = this.pos.get(id)
    return !!r && i !== undefined && bitGet(r.bits, i) === 1
  }

  // ------------------------------------------------------------ fetching
  async fetch(id, { priority = 1 } = {}) {
    const local = await this.store.get(id)
    if (local) return local
    if (this.inflight.has(id)) return this.inflight.get(id)
    const p = this._fetchRemote(id, priority).finally(() => this.inflight.delete(id))
    this.inflight.set(id, p)
    return p
  }

  async _fetchRemote(id, priority) {
    if (priority > 0) this.demand++
    try {
      const deadline = Date.now() + (priority > 0 ? this.fetchTimeoutMs : 5000)
      for (let attempt = 0; Date.now() < deadline; attempt++) {
        for (const peer of this._candidates(id)) {
          let bytes
          try { bytes = await this._ask(peer, id) } catch (e) { this._penalize(peer, id, e); continue }
          // Background replication only fills spare quota; it must never push other cached data out.
          await this.store.putVerified(id, bytes, { room: this.roomId, noEvict: priority === 0 })
          this.markHave(id)
          this.stats.fetched++; this.stats.fetchedBytes += bytes.length
          return bytes
        }
        await sleep(Math.min(200 * 2 ** attempt, 1500))
      }
      throw new ChunkUnavailableError(id)
    } finally { if (priority > 0) this.demand-- }
  }

  _candidates(id) {
    const now = Date.now()
    const usable = this.getPeers().filter((p) => {
      const s = this.scores.get(p.id)
      if (s && s.until > now) return false
      return !(this.lacks.get(p.id)?.get(id) > now)
    })
    const load = (p) => this.sem.get(p.id)?.n ?? 0
    const byQuality = (a, b) => load(a) - load(b) || (a.rtt ?? 999) - (b.rtt ?? 999)
    const known = usable.filter((p) => this._peerHas(p.id, id)).sort(byQuality)
    const unknown = usable.filter((p) => !this._peerHas(p.id, id)).sort(byQuality).slice(0, 3)
    return [...known, ...unknown]
  }

  async _ask(peer, id) {
    await this._acquire(peer.id)
    try {
      const res = await peer.link.request('chunk.get', { room: this.roomId, id }, { timeout: this.requestTimeoutMs })
      if (!res.bin || sha256Hex(res.bin) !== id) { const e = new Error('bad-chunk'); e.code = 'BAD_CHUNK'; throw e }
      return res.bin
    } finally { this._release(peer.id) }
  }

  _penalize(peer, id, e) {
    if (e?.code === 'not-found' || e?.code === 'NOT_FOUND') {
      if (!this.lacks.has(peer.id)) this.lacks.set(peer.id, new Map())
      this.lacks.get(peer.id).set(id, Date.now() + 60000)
      return
    }
    const s = this.scores.get(peer.id) ?? { score: 0, until: 0 }
    if (e?.code === 'BAD_CHUNK') { s.score -= 2; this.stats.rejected++ } else s.score -= 0.5
    if (s.score <= -3) { s.until = Date.now() + 10 * 60000; s.score = 0 }
    this.scores.set(peer.id, s)
  }

  async _acquire(pid) {
    const s = this.sem.get(pid) ?? { n: 0, q: [] }
    this.sem.set(pid, s)
    if (s.n < this.perPeerConcurrency) { s.n++; return }
    await new Promise((r) => s.q.push(r))
  }
  _release(pid) {
    const s = this.sem.get(pid)
    if (!s) return
    const next = s.q.shift()
    if (next) next(); else s.n--
  }

  noteServed(bytes) { this.stats.served++; this.stats.servedBytes += bytes }

  // ------------------------------------------------------------ background replication
  startBackground() {
    if (this._bg) return
    this._bgStop = false
    this._bg = this._bgLoop().finally(() => { this._bg = null })
  }
  async stopBackground() { this._bgStop = true; await Promise.race([this._bg, sleep(100)]) }

  _replicaCount(i, id) {
    let n = 0
    for (const p of this.getPeers()) { const r = this.remote.get(p.id); if (r && bitGet(r.bits, i)) n++ }
    return n
  }

  _missingRarestFirst() {
    const out = []
    for (let i = 0; i < this.ids.length; i++) {
      if (bitGet(this.bits, i)) continue
      const c = this._replicaCount(i, this.ids[i])
      if (c > 0) out.push([c, i])      // count 0 = nobody known to hold it: nothing to fetch yet
    }
    return out.sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(([, i]) => this.ids[i])
  }

  async _bgLoop() {
    const bucket = new TokenBucket(this.bgBytesPerSec)
    while (!this._bgStop) {
      if (this.cacheMode === 'off') { this._bgState = 'off'; await sleep(1000); continue }
      if (this.demand > 0) { await sleep(150); continue }
      if (!this.ids.length) { await sleep(500); continue }
      const missing = this._missingRarestFirst()
      if (!missing.length) { this._bgState = this.bits.every((b, k) => k < this.bits.length - 1 ? b === 255 : true) ? 'complete' : 'waiting'; await sleep(1500); continue }
      if (!this.store.canFit(CHUNK_SIZE + 64)) { this._bgState = 'quota-full'; await sleep(5000); continue }
      this._bgState = 'syncing'
      let ok = 0
      await Promise.allSettled(missing.slice(0, this.bgConcurrency).map(async (id) => {
        await bucket.take(CHUNK_SIZE)
        try { await this.fetch(id, { priority: 0 }); ok++ } catch { /* try again next round */ }
      }))
      if (!ok) await sleep(2000)
    }
  }

  // ------------------------------------------------------------ health
  health() {
    const n = this.ids.length
    const peers = this.getPeers()
    const base = { total: n, target: this.targetReplicas, peersReporting: 0, ownerOnline: this.isOwner || peers.some((p) => this.isOwnerPeer(p.id)), isOwner: this.isOwner, background: this._bgState, stats: { ...this.stats } }
    if (!n) return { ...base, haveLocal: 0, localPct: 0, survivablePct: 0, wellReplicatedPct: 0, minReplicas: 0, avgReplicas: 0, state: 'unknown' }
    const reporting = peers.map((p) => ({ id: p.id, r: this.remote.get(p.id) })).filter((x) => x.r)
    base.peersReporting = reporting.length
    let have = 0, minRep = Infinity, sumRep = 0, survivable = 0, well = 0
    for (let i = 0; i < n; i++) {
      const mine = bitGet(this.bits, i)
      let all = mine, others = mine && !this.isOwner ? 1 : 0
      for (const { id, r } of reporting) if (bitGet(r.bits, i)) { all++; if (!this.isOwnerPeer(id)) others++ }
      have += mine; sumRep += all; minRep = Math.min(minRep, all)
      if (others >= 1) survivable++
      if (others >= this.targetReplicas) well++
    }
    const pct = (x) => Math.round((x / n) * 1000) / 10
    const survivablePct = pct(survivable), wellReplicatedPct = pct(well)
    const state = survivablePct === 100 ? (wellReplicatedPct >= 90 ? 'healthy' : 'thin') : survivablePct >= 50 ? 'at-risk' : 'fragile'
    return { ...base, haveLocal: have, localPct: pct(have), survivablePct, wellReplicatedPct, minReplicas: minRep, avgReplicas: Math.round((sumRep / n) * 10) / 10, state }
  }

  async stop() {
    clearTimeout(this._announceTimer); clearInterval(this._periodic)
    this._announceTimer = null; this._periodic = null
    await this.stopBackground()
  }
}
