// A RoomSession is everything one node knows and does for one room:
// manifest tracking, passcode unlock, sealed-index loading, solidary-cache replication,
// owner-signed scene updates, presence, and the room's request/message protocol.
import { EventEmitter } from 'node:events'
import {
  b64u, deriveRoomKeys, openGate, createGate, seal, open, sign, verify, randomBytes, sha256Hex,
} from './crypto.js'
import { verifyManifest, createManifest, isNewer } from './manifest.js'
import { openIndex, sealIndex, layoutOf } from './room-index.js'
import { ReplicaSet } from './replica.js'
import { SceneLog } from './scenelog.js'
import { reencrypt, readAsset, ingest } from './assets.js'

const HEX64 = /^[0-9a-f]{64}$/
const notFound = () => Object.assign(new Error('not-found'), { code: 'not-found' })
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, Number.isFinite(n) ? n : 0))

export class RoomSession extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.roomId
   * @param {import('./net/mesh.js').Mesh} o.mesh
   * @param {import('./chunkstore.js').ChunkStore} o.store
   * @param {object|null} o.owner      room identity (with private key) if this node owns the room
   * @param {Uint8Array|null} o.contentKey  remembered key, if any
   * @param {object|null} o.manifest   last known manifest
   * @param {(m:object)=>Promise<void>} [o.persistManifest]
   */
  constructor({ roomId, mesh, store, owner = null, contentKey = null, manifest = null, persistManifest = null, cacheOptions = {} }) {
    super()
    Object.assign(this, { roomId, mesh, store, owner, manifest, persistManifest })
    this.contentKey = null
    this.keys = null
    this.index = null
    this.indexId = null
    this.scene = null
    this.sceneLog = null
    this.ownerPeers = new Set()
    this.visitors = new Map()
    this.inRoom = false
    this.authFailures = 0
    this.replica = new ReplicaSet({
      roomId, store,
      getPeers: () => mesh.peers(roomId),
      sendHave: (peer, msg) => peer.link.send({ ...msg, room: roomId }),
      isOwnerPeer: (id) => this.ownerPeers.has(id),
      isOwner: !!owner,
      ...cacheOptions,
    })
    this.replica.on('replicas-changed', () => this.emit('replicas'))
    if (manifest) this._initLog()
    this._expiry = setInterval(() => this._expireVisitors(), 1000)
    this._expiry.unref?.()
    mesh.registerRoom(this)
    if (contentKey) this._setKey(contentKey)
  }

  get isOwner() { return !!this.owner }
  get status() {
    if (!this.manifest) return 'searching'
    if (!this.keys) return 'locked'
    if (!this.index) return 'unlocked'
    return 'ready'
  }
  authKey() { return this.keys?.auth ?? null }
  _err(e) { if (this.listenerCount('error')) this.emit('error', e) }
  _initLog() { this.sceneLog = new SceneLog({ roomId: this.roomId, ownerPub: b64u.dec(this.manifest.owner) }) }

  // ------------------------------------------------------------------ manifest
  async offerManifest(m, fromId = null) {
    const v = verifyManifest(m)
    if (!v.ok || m.roomId !== this.roomId) return false
    if (!isNewer(m, this.manifest)) return false
    const prev = this.manifest
    this.manifest = m
    if (!this.sceneLog) this._initLog()
    await this.persistManifest?.(m)
    this.emit('manifest', m)
    const relay = () => this.mesh.broadcast(this.roomId, { k: 'manifest', m }, null, fromId)
    if (this.keys && !(prev && m.keyEpoch !== prev.keyEpoch)) {
      // Relay only once the new index chunk is in our cache, otherwise neighbours would ask us for a chunk we don't have yet.
      this.refreshIndex().then(relay, (e) => { this._err(e); relay() })
    } else {
      if (this.keys) this._keyExpired()
      relay()
    }
    return true
  }

  async _pullManifest(peer) {
    try {
      const { r } = await peer.link.request('manifest.get', { room: this.roomId }, { timeout: 8000 })
      if (r?.m) await this.offerManifest(r.m, peer.id)
    } catch { /* peer may not have it */ }
  }

  waitForManifest(timeoutMs = 25000) {
    if (this.manifest) return Promise.resolve(this.manifest)
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.off('manifest', on); reject(Object.assign(new Error('Room not found on the network'), { code: 'ROOM_NOT_FOUND' })) }, timeoutMs)
      const on = (m) => { clearTimeout(t); resolve(m) }
      this.once('manifest', on)
    })
  }

  // ------------------------------------------------------------------ keys / gate
  async unlock(passcode) {
    if (!this.manifest) throw Object.assign(new Error('Room manifest not available yet'), { code: 'NO_MANIFEST' })
    const key = await openGate({ gate: this.manifest.gate, passcode, roomId: this.roomId, epoch: this.manifest.keyEpoch })
    this._setKey(key)
    return key
  }

  _setKey(contentKey) {
    this.contentKey = contentKey
    this.keys = deriveRoomKeys(contentKey)
    this.mesh.keyChanged(this.roomId)
    this.emit('status', this.status)
  }

  _keyExpired() {
    this.contentKey = null; this.keys = null; this.index = null
    for (const p of this.mesh.allPeers()) p.rooms.get(this.roomId) && (p.rooms.get(this.roomId).authed = false)
    this.mesh.keyChanged(this.roomId)
    this.replica.stopBackground()
    this.emit('key-expired')
    this.emit('status', this.status)
  }

  // ------------------------------------------------------------------ index & layout
  async refreshIndex() {
    if (!this.keys || !this.manifest) return null
    const { id } = this.manifest.indexRef
    let sealed
    try { sealed = await this.replica.fetch(id, { priority: 2 }) }
    catch (e) { throw Object.assign(new Error('Nobody holding this room is reachable right now'), { code: 'ROOM_OFFLINE', cause: e }) }
    let ix
    try { ix = openIndex(sealed, this.keys.index, this.roomId) }
    catch { this._keyExpired(); throw Object.assign(new Error('Room code changed'), { code: 'KEY_EXPIRED' }) }
    const revChanged = !this.index || this.index.scene.rev !== ix.scene.rev
    this.index = ix; this.indexId = id
    this.replica.setLayout(layoutOf(ix, id))
    this.replica.startAnnouncing()
    this.replica.startBackground()
    if (this.sceneLog && this.sceneLog.base !== ix.scene.rev) this.sceneLog.reset(ix.scene.rev)
    this.emit('index', ix, { revChanged })
    this.emit('status', this.status)
    return ix
  }

  /** Make an asset/scene byte range available locally and decrypt it. */
  readChunks(chunks, opts = {}) {
    return readAsset(chunks, { key: this.keys.chunk, roomId: this.roomId, source: this.replica, ...opts })
  }

  // ------------------------------------------------------------------ scene
  /** `scene` must implement: snapshot(), loadSnapshot(bytes), applyRemote(bytes), on('local-update', fn) */
  attachScene(scene) {
    this.scene = scene
    scene.on('local-update', (update) => {
      if (!this.owner || !this.sceneLog) return
      const env = SceneLog.make(this.owner, this.roomId, this.sceneLog.base, update)
      this.sceneLog.add(env)
      this.mesh.broadcast(this.roomId, { k: 'scene', env })
      this.emit('scene-dirty', { logFull: this.sceneLog.full })
    })
  }

  async loadScene() {
    if (!this.index || !this.scene) return
    const { chunks } = this.index.scene
    if (chunks.length) this.scene.loadSnapshot(await this.readChunks(chunks, { priority: 2 }))
    await Promise.all(this.mesh.peers(this.roomId).map((p) => this._pullSceneLog(p)))
  }

  async _pullSceneLog(peer) {
    if (!this.sceneLog) return
    try {
      const { r } = await peer.link.request('scene.log', { room: this.roomId, base: this.sceneLog.base }, { timeout: 8000 })
      for (const env of r?.envs ?? []) this._applyEnv(env, null)
    } catch { /* ignore */ }
  }

  _applyEnv(env, fromId) {
    const res = this.sceneLog?.add(env)
    if (!res || !res.isNew) return
    this.scene?.applyRemote(res.update)
    this.emit('scene-remote')
    this.mesh.broadcast(this.roomId, { k: 'scene', env }, null, fromId)
  }

  // ------------------------------------------------------------------ owner operations
  /**
   * Publish a new manifest. `mutate(ix, ctx)` edits a clone of the sealed index (it may ingest new chunks).
   * @returns {Promise<object>} the new manifest
   */
  async ownerCommit({ mutate, gate = null, keyEpoch = null, keys = null, init = null }) {
    if (!this.owner) throw new Error('Only the room owner can publish')
    const useKeys = keys ?? this.keys
    const base = init ?? structuredClone(this.index)
    await mutate?.(base, { keys: useKeys })
    const sealed = sealIndex(base, useKeys.index, this.roomId)
    const id = await this.store.put(sealed, { room: this.roomId })
    const prev = this.manifest
    const m = createManifest({
      identity: this.owner,
      seq: (prev?.seq ?? 0) + 1,
      keyEpoch: keyEpoch ?? prev?.keyEpoch ?? 1,
      gate: gate ?? prev.gate,
      indexRef: { id, size: sealed.length },
      createdAt: prev?.createdAt,
    })
    const revChanged = !this.index || this.index.scene.rev !== base.scene.rev
    this.manifest = m
    if (!this.sceneLog) this._initLog()
    this.index = base; this.indexId = id
    if (revChanged) this.sceneLog.reset(base.scene.rev)
    await this.persistManifest?.(m)
    this.replica.setLayout(layoutOf(base, id))
    this.replica.startAnnouncing()
    this.replica.startBackground()
    this.mesh.broadcast(this.roomId, { k: 'manifest', m })
    this.emit('manifest', m)
    this.emit('index', base, { revChanged })
    this.emit('status', this.status)
    return m
  }

  async ownerChangePasscode(newPasscode, { params } = {}) {
    const gate = await createGate({ passcode: newPasscode, contentKey: this.contentKey, roomId: this.roomId, epoch: this.manifest.keyEpoch, params })
    return this.ownerCommit({ mutate: () => {}, gate })
  }

  /** New passcode AND new content key: re-encrypts every chunk, locking out anyone who only knew the old code. */
  async ownerRotateKey(newPasscode, { params, onProgress } = {}) {
    const oldKeys = this.keys
    const contentKey = randomBytes(32)
    const newKeys = deriveRoomKeys(contentKey)
    const epoch = this.manifest.keyEpoch + 1
    const gate = await createGate({ passcode: newPasscode, contentKey, roomId: this.roomId, epoch, params })
    const oldChunks = new Set(layoutOf(this.index, this.indexId))
    let doneUnits = 0
    const totalUnits = oldChunks.size
    const re = async (list) => {
      const out = await reencrypt(list, { oldKey: oldKeys.chunk, newKey: newKeys.chunk, roomId: this.roomId, store: this.store, source: this.replica })
      doneUnits += list.length; onProgress?.(doneUnits / totalUnits)
      return out
    }
    const m = await this.ownerCommit({
      keys: newKeys, gate, keyEpoch: epoch,
      mutate: async (ix) => {
        ix.scene.chunks = await re(ix.scene.chunks)
        for (const a of Object.values(ix.assets)) for (const v of a.variants) v.chunks = await re(v.chunks)
      },
    })
    this.contentKey = contentKey; this.keys = newKeys
    this.mesh.keyChanged(this.roomId)
    for (const id of oldChunks) await this.store.delete(id)
    return m
  }

  /** Persist the current scene as an encrypted snapshot (compacts the CRDT log). */
  async ownerPublishSnapshot() {
    if (!this.scene) return null
    const bytes = this.scene.snapshot()
    const old = this.index?.scene.chunks ?? []
    const m = await this.ownerCommit({
      mutate: async (ix, { keys }) => {
        const { chunks, bytes: n } = await ingest(bytes, { key: keys.chunk, roomId: this.roomId, store: this.store })
        ix.scene = { rev: ix.scene.rev + 1, chunks, bytes: n }
      },
    })
    const keep = new Set(this.index.scene.chunks)
    for (const id of old) if (!keep.has(id)) await this.store.delete(id)
    return m
  }

  // ------------------------------------------------------------------ presence
  enter() { this.inRoom = true; this.emit('presence') }
  leave() { this.inRoom = false; this.visitors.clear(); this.emit('presence') }

  broadcastPresence(p) {
    if (!this.keys || !this.inRoom) return
    const payload = { n: String(p.name ?? '').slice(0, 24), c: String(p.color ?? '#8ab4ff').slice(0, 9), p: p.pos, r: p.rot, a: p.anim ?? 'idle' }
    const d = b64u.enc(seal(this.keys.presence, Buffer.from(JSON.stringify(payload)), 'rv-pres|' + this.roomId))
    this.mesh.broadcast(this.roomId, { k: 'pres', d })
  }

  _onPresence(peer, m) {
    if (!this.keys || typeof m.d !== 'string' || m.d.length > 2048) return
    try {
      const j = JSON.parse(Buffer.from(open(this.keys.presence, b64u.dec(m.d), 'rv-pres|' + this.roomId)).toString('utf8'))
      if (!Array.isArray(j.p) || j.p.length !== 3) return
      if (!this.visitors.has(peer.id) && this.visitors.size >= 256) return
      this.visitors.set(peer.id, {
        id: peer.id, name: String(j.n ?? '').slice(0, 24) || 'Guest', color: /^#[0-9a-fA-F]{3,8}$/.test(j.c) ? j.c : '#8ab4ff',
        pos: j.p.map((n) => clamp(n, -500, 500)), rot: clamp(j.r, -1000, 1000), anim: String(j.a ?? 'idle').slice(0, 12),
        lastSeen: Date.now(), isOwner: this.ownerPeers.has(peer.id),
      })
      this.emit('presence')
    } catch { /* wrong key or garbage */ }
  }

  _expireVisitors() {
    let changed = false
    const cut = Date.now() - 6000
    for (const [id, v] of this.visitors) if (v.lastSeen < cut) { this.visitors.delete(id); changed = true }
    if (changed) this.emit('presence')
  }

  visitorList() { return [...this.visitors.values()] }

  // ------------------------------------------------------------------ mesh callbacks
  onPeerSeen(peer) { this._pullManifest(peer) }

  onPeerAuthed(peer) {
    this.replica.announceTo(peer)
    if (this.owner) {
      const st = peer.rooms.get(this.roomId)
      const sig = sign(this.owner, Buffer.from(`rv-owner|${this.roomId}|${this.mesh.selfId}|${st.nonceThem}`))
      peer.link.send({ k: 'owner', room: this.roomId, sig: b64u.enc(sig) })
    }
    if (this.index) this._pullSceneLog(peer)
    else if (this.keys && this.manifest) this.refreshIndex().catch((e) => this._err(e))
    this.emit('peers')
  }

  onPeerDeauthed(peer) { this.ownerPeers.delete(peer.id); this.visitors.delete(peer.id); this.replica.onPeerGone(peer.id); this.emit('peers') }
  onAuthFailed() { this.authFailures++; this.emit('auth-failed') }

  onPeerGone(peer) {
    this.replica.onPeerGone(peer.id)
    this.ownerPeers.delete(peer.id)
    if (this.visitors.delete(peer.id)) this.emit('presence')
    this.emit('peers')
  }

  _onOwnerProof(peer, m) {
    if (!this.manifest || typeof m.sig !== 'string') return
    const st = peer.rooms.get(this.roomId)
    const ok = verify(b64u.dec(this.manifest.owner), Buffer.from(`rv-owner|${this.roomId}|${peer.id}|${st.nonceMe}`), b64u.dec(m.sig))
    if (ok) { this.ownerPeers.add(peer.id); this.emit('peers') }
  }

  onMessage(peer, m) {
    switch (m.k) {
      case 'have': this.replica.onHave(peer.id, m); break
      case 'have?': this.replica.announceTo(peer); break
      case 'manifest': this.offerManifest(m.m, peer.id).catch(() => {}); break
      case 'pres': this._onPresence(peer, m); break
      case 'scene': this._applyEnv(m.env, peer.id); break
      case 'owner': this._onOwnerProof(peer, m); break
    }
  }

  async handleRequest(peer, op, p) {
    if (op === 'manifest.get') {
      if (!this.manifest) throw notFound()
      return { r: { m: this.manifest } }
    }
    if (op === 'chunk.get') {
      if (typeof p.id !== 'string' || !HEX64.test(p.id)) throw new Error('bad-request')
      if (!this.replica.pos.has(p.id)) throw notFound()          // only serve chunks that belong to this room
      const bytes = await this.store.get(p.id)
      if (!bytes) throw notFound()
      this.replica.noteServed(bytes.length)
      return { bin: bytes }
    }
    if (op === 'scene.log') {
      if (!this.sceneLog || p.base !== this.sceneLog.base) return { r: { envs: [] } }
      const envs = []; let size = 0
      for (const e of this.sceneLog.list().reverse()) { size += e.u.length + 200; if (size > 3 * 1024 * 1024) break; envs.unshift(e) }
      return { r: { envs } }
    }
    throw new Error('unknown-op')
  }

  // ------------------------------------------------------------------ stats for the dashboard
  summary() {
    const peers = this.mesh.peers(this.roomId)
    return {
      roomId: this.roomId, title: this.index?.title ?? null, status: this.status, role: this.isOwner ? 'owner' : 'visitor',
      keyEpoch: this.manifest?.keyEpoch ?? null, manifestSeq: this.manifest?.seq ?? null,
      peersAuthed: peers.length, ownerOnline: this.isOwner || peers.some((p) => this.ownerPeers.has(p.id)),
    }
  }

  async close() {
    clearInterval(this._expiry)
    await this.replica.stop()
    this.mesh.unregisterRoom(this.roomId)
  }
}

export { sha256Hex }
