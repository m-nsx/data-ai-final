// RoomverseNode: the whole application backend, with zero Electron dependencies.
// Electron's main process is a thin IPC shell around this class; tests drive it directly.
import path from 'node:path'
import fs from 'node:fs'
import { EventEmitter } from 'node:events'
import {
  generateIdentity, identityFromSeed, toHex, fromHex, roomIdFromPublicKey, topicForRoom, ROOM_ID_RE,
  randomBytes, randomHex, createGate, passphraseSeal, passphraseOpen, b64u,
} from './crypto.js'
import { Mesh } from './net/mesh.js'
import { ChunkStore } from './chunkstore.js'
import { Metrics } from './metrics.js'
import { RoomSession } from './room-session.js'
import { createEmptyIndex, layoutOf } from './room-index.js'
import { ingest, readAsset, MAX_ASSET_BYTES } from './assets.js'
import { JsonFile } from './jsonfile.js'
import { SceneDoc } from '../shared/scene-crdt.js'
import { estimateStrength } from '../shared/strength.js'

const GiB = 1024 ** 3
export const DEFAULT_SETTINGS = {
  displayName: '', avatarColor: '#7aa2ff',
  cacheQuotaGiB: 2,            // disk budget for rooms you cache for others
  bgMiBps: 2,                  // background replication bandwidth cap
  cacheMode: 'adaptive',       // 'adaptive' (rooms opened this session) | 'always' (all remembered rooms at startup) | 'off'
  rememberCodes: true,         // keep room keys in the OS keychain so returning is one click
  targetReplicas: 3,
}

const err = (code, message) => Object.assign(new Error(message ?? code), { code })

export function parseRoomRef(input) {
  const s = String(input ?? '').trim()
  const m = s.match(/rv1-[a-z2-7]{52}/i)
  const id = m?.[0]?.toLowerCase()
  if (!id || !ROOM_ID_RE.test(id)) throw err('BAD_ROOM_LINK', 'That does not look like a Roomverse link')
  return id
}
export const roomLink = (roomId) => `roomverse://${roomId}`

export class RoomverseNode extends EventEmitter {
  /**
   * @param {{dataDir:string, transport:any, vault:import('./vault.js').Vault, fastKdf?:boolean}} o
   */
  constructor({ dataDir, transport, vault, kdfParams = null, discoveryTimeoutMs = 30000 }) {
    super()
    this.discoveryTimeoutMs = discoveryTimeoutMs
    this.dataDir = dataDir
    this.transport = transport
    this.vault = vault
    this.kdfParams = kdfParams
    this.sessions = new Map()
    this.docs = new Map()
    this.sceneState = new Map()   // roomId -> { dirty, version, timer, saving }
    this.activeRoom = null
    this.started = false
    this.metrics = new Metrics()
  }

  // ================================================================= lifecycle
  async start() {
    fs.mkdirSync(this.dataDir, { recursive: true })
    this.nodeFile = new JsonFile(path.join(this.dataDir, 'node.json'), { seed: null })
    this.roomsFile = new JsonFile(path.join(this.dataDir, 'rooms.json'), { rooms: {} })
    this.settingsFile = new JsonFile(path.join(this.dataDir, 'settings.json'), { ...DEFAULT_SETTINGS })
    await Promise.all([this.nodeFile.load(), this.roomsFile.load(), this.settingsFile.load()])
    this.settings = { ...DEFAULT_SETTINGS, ...this.settingsFile.data }

    let seed = this.vault.open(this.nodeFile.data.seed)
    if (!seed) { seed = randomBytes(32); this.nodeFile.data.seed = this.vault.seal(seed); await this.nodeFile.save() }
    this.identity = identityFromSeed(seed)
    this.selfId = toHex(this.identity.publicKey)

    this.store = await new ChunkStore({ dir: path.join(this.dataDir, 'chunks'), quotaBytes: this.settings.cacheQuotaGiB * GiB }).init()
    this.mesh = new Mesh({ selfId: this.selfId, metrics: this.metrics })
    this.transport.on('stream', (stream, remoteId) => this.mesh.addStream(stream, remoteId))
    this.transport.on('network-change', () => this._pushMetrics())
    this._registerMetrics()
    await this.transport.start({ seed, publicKey: this.identity.publicKey })

    this._tick = setInterval(() => { this.metrics.sample(); this._pushMetrics() }, 1000)
    this.started = true

    // Hosting: your own rooms are always served while the app runs; remembered visitor rooms too in 'always' mode.
    for (const [roomId, rec] of Object.entries(this.roomsFile.data.rooms)) {
      if (rec.role === 'owner' || (this.settings.cacheMode === 'always' && rec.contentKey)) {
        this._openSession(roomId).catch((e) => this.emit('log', `could not resume ${roomId}: ${e.message}`))
      }
    }
    this.emit('ready')
  }

  async stop() {
    clearInterval(this._tick)
    for (const [roomId] of this.sessions) await this._saveSceneNow(roomId).catch(() => {})
    for (const s of this.sessions.values()) await s.close()
    this.sessions.clear()
    await this.mesh?.close()
    await this.store?.flush()
    await this.transport.destroy()
    this.started = false
  }

  // ================================================================= settings
  getSettings() { return { ...this.settings, vaultEncrypted: this.vault.encrypted } }

  async updateSettings(patch) {
    const s = { ...this.settings }
    if (typeof patch.displayName === 'string') s.displayName = patch.displayName.slice(0, 24)
    if (/^#[0-9a-fA-F]{6}$/.test(patch.avatarColor ?? '')) s.avatarColor = patch.avatarColor
    if (Number.isFinite(patch.cacheQuotaGiB)) s.cacheQuotaGiB = Math.min(500, Math.max(0.1, patch.cacheQuotaGiB))
    if (Number.isFinite(patch.bgMiBps)) s.bgMiBps = Math.min(100, Math.max(0.1, patch.bgMiBps))
    if (['adaptive', 'always', 'off'].includes(patch.cacheMode)) s.cacheMode = patch.cacheMode
    if (typeof patch.rememberCodes === 'boolean') s.rememberCodes = patch.rememberCodes
    this.settings = s
    Object.assign(this.settingsFile.data, s)
    await this.settingsFile.save()
    this.store.quotaBytes = s.cacheQuotaGiB * GiB
    for (const session of this.sessions.values()) {
      session.replica.bgBytesPerSec = s.bgMiBps * 1024 * 1024
      session.replica.cacheMode = s.cacheMode === 'off' ? 'off' : 'adaptive'
    }
    if (!s.rememberCodes) { for (const r of Object.values(this.roomsFile.data.rooms)) if (r.role !== 'owner') r.contentKey = null; await this.roomsFile.save() }
    return this.getSettings()
  }

  // ================================================================= room list
  listRooms() {
    return Object.entries(this.roomsFile.data.rooms)
      .map(([roomId, r]) => ({
        roomId, role: r.role, title: r.title ?? 'Untitled room', lastVisited: r.lastVisited ?? r.createdAt ?? 0,
        link: roomLink(roomId), cachedBytes: this.store.roomBytes(roomId), hasKey: !!r.contentKey,
        status: this.sessions.get(roomId)?.status ?? 'closed', favorite: !!r.favorite,
        peers: this.sessions.get(roomId)?.mesh.peers(roomId).length ?? 0,
      }))
      .sort((a, b) => b.lastVisited - a.lastVisited)
  }

  _rec(roomId) { return this.roomsFile.data.rooms[roomId] }
  _touch(roomId, patch = {}) {
    const r = this._rec(roomId) ?? (this.roomsFile.data.rooms[roomId] = { role: 'visitor', createdAt: Date.now() })
    Object.assign(r, patch)
    this.roomsFile.save()
    return r
  }

  async forgetRoom(roomId) {
    const s = this.sessions.get(roomId)
    if (s) { this.transport.leave(topicForRoom(roomId)); await s.close(); this.sessions.delete(roomId); this.docs.delete(roomId) }
    this.store.unpinRoom(roomId)
    for (const id of [...this.store.meta.keys()]) {
      const m = this.store.meta.get(id)
      if (m.rooms.has(roomId) && m.rooms.size === 1) await this.store.delete(id)
    }
    delete this.roomsFile.data.rooms[roomId]
    await this.roomsFile.save()
    if (this.activeRoom === roomId) this.activeRoom = null
  }

  async toggleFavorite(roomId) {
    const r = this._rec(roomId); if (!r) return false
    r.favorite = !r.favorite
    r.favorite || r.role === 'owner' ? this.store.pinRoom(roomId) : this.store.unpinRoom(roomId)
    await this.roomsFile.save()
    return r.favorite
  }

  // ================================================================= create / join
  /** Create a brand-new room you own. The passcode must be reasonably strong (it gates an offline-attackable key). */
  async createRoom({ title, passcode, description = '' }) {
    title = String(title ?? '').trim().slice(0, 80)
    if (!title) throw err('BAD_TITLE', 'Give your room a name')
    const st = estimateStrength(passcode)
    if (!st.ok) throw err('WEAK_PASSCODE', 'Choose a longer passcode (8+ characters, or a few random words)')

    const owner = generateIdentity()
    const roomId = roomIdFromPublicKey(owner.publicKey)
    const contentKey = randomBytes(32)
    const gate = await createGate({ passcode, contentKey, roomId, epoch: 1, params: this.kdfParams ?? undefined })

    this._touch(roomId, { role: 'owner', title, ownerSeed: this.vault.seal(owner.seed), contentKey: this.vault.seal(contentKey) })
    const session = this._newSession(roomId, { owner, contentKey })
    const doc = this._docFor(roomId, session, title)
    doc.loaded = true   // brand-new room: nothing to load
    this._starterScene(doc, title)
    await session.ownerCommit({ gate, init: createEmptyIndex({ title, description }), mutate: async (ix, { keys }) => {
      const { chunks, bytes } = await ingest(doc.snapshot(), { key: keys.chunk, roomId, store: this.store })
      ix.scene = { rev: 1, chunks, bytes }
    } })
    this.sessions.set(roomId, session)
    this._joinTopic(roomId)
    this.store.pinRoom(roomId)
    this._wireSession(roomId, session)
    this.emit('rooms-changed')
    return this.summary(roomId)
  }

  _starterScene(doc, title) {
    doc.batch((t) => {
      t.create('$room', { name: title, floor: '#2b3040', wall: '#3b4358', sky: '#0e1220', w: 14, d: 14, h: 4, ambient: 0.85, spawn: [0, 0, 5] })
      t.create('rug', { type: 'prim', shape: 'box', color: '#6c4f8f', pos: [0, 0.02, 0], rot: [0, 0, 0], scale: [5, 0.04, 3.4] })
      t.create('table', { type: 'prim', shape: 'box', color: '#8a6a45', pos: [0, 0.4, 0], rot: [0, 0, 0], scale: [1.6, 0.8, 0.9] })
      t.create('lamp', { type: 'light', color: '#ffd9a0', intensity: 14, dist: 12, pos: [0, 2.6, 0], rot: [0, 0, 0], scale: [1, 1, 1] })
      t.create('welcome', { type: 'text', text: `Welcome to ${title}`, color: '#ffffff', pos: [0, 2.1, -6.9], rot: [0, 0, 0], scale: [4, 1, 1] })
      t.create('frame1', { type: 'frame', title: 'Drop an image here', pos: [-3, 1.8, -6.9], rot: [0, 0, 0], scale: [2.4, 1.5, 1] })
    })
  }

  /**
   * Join someone else's room from a link + passcode. Phases are emitted as 'phase' events so the UI can narrate them.
   * @param {{link:string, passcode?:string}} o
   */
  async joinRoom({ link, passcode }) {
    const roomId = parseRoomRef(link)
    const rec = this._rec(roomId)
    if (rec?.role === 'owner') return this.enterRoom(roomId)
    this.emit('phase', { roomId, phase: 'searching' })
    const session = await this._openSession(roomId)
    try { await session.waitForManifest(this.discoveryTimeoutMs) }
    catch (e) { if (!rec) await this._discard(roomId); throw e }
    this.emit('phase', { roomId, phase: 'found' })
    if (!session.keys) {
      if (!passcode) throw err('NEEDS_PASSCODE', 'This room needs a passcode')
      this.emit('phase', { roomId, phase: 'unlocking' })
      try { await session.unlock(passcode) }
      catch (e) { if (!rec) await this._discard(roomId); throw e }
    }
    return this._finishEnter(roomId, session)
  }

  async _discard(roomId) {
    if (this._rec(roomId)?.role === 'owner') return
    await this.forgetRoom(roomId)
  }

  /** Re-enter a remembered room (no passcode needed if the key is in the keychain). */
  async enterRoom(roomId) {
    const session = await this._openSession(roomId)
    if (!session.manifest) await session.waitForManifest(this.discoveryTimeoutMs)
    if (!session.keys) throw err('NEEDS_PASSCODE', 'Enter the room passcode')
    return this._finishEnter(roomId, session)
  }

  async unlockRoom(roomId, passcode) {
    const session = await this._openSession(roomId)
    if (!session.manifest) await session.waitForManifest(this.discoveryTimeoutMs)
    await session.unlock(passcode)
    return this._finishEnter(roomId, session)
  }

  async _finishEnter(roomId, session) {
    this.emit('phase', { roomId, phase: 'downloading' })
    if (session.status !== 'ready') {
      await session.refreshIndex().catch((e) => {
        throw e.code === 'ROOM_OFFLINE' ? err('ROOM_OFFLINE', 'The owner and every cached copy are offline right now. Try again later.') : e
      })
    }
    const doc = this._docFor(roomId, session)
    if (!doc.loaded) { await session.loadScene(); doc.loaded = true }
    if (this.settings.rememberCodes && session.contentKey && !this._rec(roomId)?.contentKey) {
      this._touch(roomId, { contentKey: this.vault.seal(session.contentKey) })
    }
    this._touch(roomId, { title: session.index.title, lastVisited: Date.now(), role: this._rec(roomId)?.role ?? 'visitor' })
    this.setActiveRoom(roomId)
    session.enter()
    this.emit('rooms-changed')
    this.emit('phase', { roomId, phase: 'ready' })
    return this.summary(roomId)
  }

  async leaveRoom(roomId) {
    const s = this.sessions.get(roomId)
    s?.leave()
    await this._saveSceneNow(roomId).catch(() => {})
    if (this.activeRoom === roomId) this.activeRoom = null
  }

  setActiveRoom(roomId) { this.activeRoom = roomId; this._pushMetrics() }

  // ================================================================= sessions
  _newSession(roomId, { owner = null, contentKey = null, manifest = null } = {}) {
    const s = this.settings
    const session = new RoomSession({
      roomId, mesh: this.mesh, store: this.store, owner, contentKey, manifest,
      persistManifest: async (m) => { this._touch(roomId, { manifest: m }) },
      cacheOptions: { targetReplicas: s.targetReplicas, bgBytesPerSec: s.bgMiBps * 1024 * 1024, cacheMode: s.cacheMode === 'off' ? 'off' : 'adaptive' },
    })
    return session
  }

  async _openSession(roomId) {
    let session = this.sessions.get(roomId)
    if (session) return session
    const rec = this._rec(roomId)
    let owner = null, contentKey = null
    if (rec?.ownerSeed) { const seed = this.vault.open(rec.ownerSeed); if (seed) owner = identityFromSeed(seed) }
    if (rec?.contentKey) contentKey = this.vault.open(rec.contentKey)
    session = this._newSession(roomId, { owner, contentKey, manifest: rec?.manifest ?? null })
    this.sessions.set(roomId, session)
    this._wireSession(roomId, session)
    if (!rec) this._touch(roomId, { role: 'visitor' })
    if (rec?.role === 'owner' || rec?.favorite) this.store.pinRoom(roomId)
    this._joinTopic(roomId)
    if (contentKey && rec?.manifest) session.refreshIndex().then(() => this._afterIndex(roomId, session)).catch(() => {})
    return session
  }

  _joinTopic(roomId) { this.transport.join(topicForRoom(roomId)) }

  _docFor(roomId, session, title) {
    let doc = this.docs.get(roomId)
    if (!doc) {
      doc = new SceneDoc(session.owner ? 'owner' : this.selfId.slice(0, 12))
      doc.on('change', (ids, local) => this._onSceneChange(roomId, doc, ids, local))
      this.docs.set(roomId, doc)
      if (!session.scene) session.attachScene(doc)
    }
    return doc
  }

  async _afterIndex(roomId, session) {
    const doc = this._docFor(roomId, session)
    if (!doc.loaded && session.index) { await session.loadScene().catch(() => {}); doc.loaded = true }
  }

  _wireSession(roomId, session) {
    session.on('index', async (ix, { revChanged }) => {
      this._touch(roomId, { title: ix.title })
      if (revChanged && this.docs.get(roomId)?.loaded && !session.owner) await session.loadScene().catch(() => {})
      this.emit('index', roomId, this._publicIndex(session))
      this.emit('rooms-changed')
    })
    session.on('presence', () => this._emitPresence(roomId))
    session.on('peers', () => this._pushMetrics())
    session.on('replicas', () => this._pushMetrics())
    session.on('key-expired', () => {
      const r = this._rec(roomId); if (r && r.role !== 'owner') r.contentKey = null
      this.roomsFile.save()
      this.emit('key-expired', roomId)
    })
    session.on('error', (e) => this.emit('log', `room ${roomId.slice(0, 10)}: ${e.message}`))
  }

  _publicIndex(session) {
    const ix = session.index
    if (!ix) return null
    return {
      title: ix.title, description: ix.description, sceneRev: ix.scene.rev,
      assets: Object.fromEntries(Object.entries(ix.assets).map(([id, a]) => [id, {
        id, name: a.name, kind: a.kind, mime: a.mime, meta: a.meta ?? null,
        variants: a.variants.map((v) => ({ tag: v.tag, bytes: v.bytes, chunks: v.chunks.length })),
      }])),
    }
  }

  summary(roomId) {
    const s = this.sessions.get(roomId)
    return {
      ...s.summary(), link: roomLink(roomId), index: this._publicIndex(s),
      scene: this.docs.get(roomId)?.toJSON() ?? {}, settings: this.getSettings(), selfId: this.selfId,
    }
  }

  // ================================================================= scene
  _onSceneChange(roomId, doc, ids, local) {
    const patch = {}
    for (const id of ids) patch[id] = doc.get(id)   // null = deleted
    this.emit('scene-change', roomId, patch, local)
    if (local) this._markDirty(roomId)
  }

  /** Owner-only batch edit. ops: [{op:'create'|'set'|'remove', id, props}] */
  sceneEdit(roomId, ops) {
    const session = this.sessions.get(roomId)
    if (!session?.owner) throw err('NOT_OWNER', 'Only the room owner can edit')
    const doc = this.docs.get(roomId)
    if (!doc?.loaded) throw err('LOADING', 'The room is still loading; try again in a moment')
    doc.batch((t) => {
      for (const o of ops.slice(0, 500)) {
        if (o.op === 'create') t.create(o.id, o.props ?? {})
        else if (o.op === 'set') t.set(o.id, o.props ?? {})
        else if (o.op === 'remove') t.remove(o.id)
      }
    })
  }

  _markDirty(roomId) {
    let st = this.sceneState.get(roomId)
    if (!st) { st = { dirty: false, version: 0, timer: null, saving: false }; this.sceneState.set(roomId, st) }
    st.dirty = true; st.version++
    this.emit('save-state', roomId, 'unsaved')
    clearTimeout(st.timer)
    st.timer = setTimeout(() => this._saveSceneNow(roomId).catch((e) => this.emit('log', 'autosave failed: ' + e.message)), 4000)
  }

  async _saveSceneNow(roomId) {
    const st = this.sceneState.get(roomId)
    const session = this.sessions.get(roomId)
    if (!st?.dirty || !session?.owner || st.saving || !this.docs.get(roomId)?.loaded) return   // never publish a half-loaded scene
    clearTimeout(st.timer)
    st.saving = true
    const versionAtStart = st.version
    this.emit('save-state', roomId, 'saving')
    try {
      this.docs.get(roomId).compact()
      await session.ownerPublishSnapshot()
      if (st.version === versionAtStart) { st.dirty = false; this.emit('save-state', roomId, 'saved') }
      else this._markDirty(roomId)
    } finally { st.saving = false }
  }
  saveNow(roomId) { return this._saveSceneNow(roomId) }

  // ================================================================= assets
  /** Import an asset (bytes or file path). `previewBytes` is an optional small LOD for images. */
  async importAsset(roomId, { name, mime, kind, bytes = null, filePath = null, previewBytes = null, meta = null, onProgress }) {
    const session = this.sessions.get(roomId)
    if (!session?.owner) throw err('NOT_OWNER', 'Only the room owner can add assets')
    const total = (this.roomAssetBytes(session) ?? 0)
    if (total > 1.5 * GiB) throw err('ROOM_FULL', 'This room already holds 1.5 GiB of assets')
    const source = bytes ?? fs.createReadStream(filePath)
    const id = b64u.enc(randomBytes(8))
    await session.ownerCommit({
      mutate: async (ix, { keys }) => {
        const variants = []
        const full = await ingest(source, { key: keys.chunk, roomId, store: this.store, maxBytes: MAX_ASSET_BYTES, onProgress })
        variants.push({ tag: 'full', bytes: full.bytes, chunks: full.chunks })
        if (previewBytes?.length) {
          const low = await ingest(previewBytes, { key: keys.chunk, roomId, store: this.store })
          variants.unshift({ tag: 'low', bytes: low.bytes, chunks: low.chunks })
        }
        ix.assets[id] = { name: String(name).slice(0, 120), mime: String(mime).slice(0, 80), kind, variants, meta }
      },
    })
    this.emit('index', roomId, this._publicIndex(session))
    return id
  }

  roomAssetBytes(session) {
    if (!session.index) return 0
    return Object.values(session.index.assets).reduce((n, a) => n + a.variants.reduce((m, v) => m + v.bytes, 0), 0)
  }

  async removeAsset(roomId, assetId) {
    const session = this.sessions.get(roomId)
    if (!session?.owner) throw err('NOT_OWNER')
    const before = new Set(layoutOf(session.index, session.indexId))
    await session.ownerCommit({ mutate: (ix) => { delete ix.assets[assetId] } })
    const after = new Set(layoutOf(session.index, session.indexId))
    for (const id of before) if (!after.has(id)) await this.store.delete(id)
    this.emit('index', roomId, this._publicIndex(session))
  }

  /** Read an asset (choose variant tag; falls back to what exists). */
  async readAsset(roomId, assetId, { tag = 'full', priority = 1, onProgress } = {}) {
    const session = this.sessions.get(roomId)
    const a = session?.index?.assets[assetId]
    if (!a) throw err('NO_SUCH_ASSET')
    const v = a.variants.find((x) => x.tag === tag) ?? a.variants[a.variants.length - 1]
    const bytes = await session.readChunks(v.chunks, { priority, onProgress })
    return { bytes: new Uint8Array(bytes), mime: a.mime, tag: v.tag }
  }

  // ================================================================= owner security
  async changePasscode(roomId, newPasscode) {
    const session = this._ownerSession(roomId)
    if (!estimateStrength(newPasscode).ok) throw err('WEAK_PASSCODE', 'Choose a longer passcode')
    await session.ownerChangePasscode(newPasscode, { params: this.kdfParams ?? undefined })
  }

  /** Change passcode AND re-encrypt everything: previous passcode holders (even with cached copies) lose access to new content. */
  async rotateKey(roomId, newPasscode, onProgress) {
    const session = this._ownerSession(roomId)
    if (!estimateStrength(newPasscode).ok) throw err('WEAK_PASSCODE', 'Choose a longer passcode')
    await session.ownerRotateKey(newPasscode, { params: this.kdfParams ?? undefined, onProgress })
    this._touch(roomId, { contentKey: this.vault.seal(session.contentKey) })
    this.docs.get(roomId)?.compact()
    this.emit('index', roomId, this._publicIndex(session))
  }

  _ownerSession(roomId) {
    const s = this.sessions.get(roomId)
    if (!s?.owner) throw err('NOT_OWNER', 'Only the room owner can do that')
    if (!s.keys) throw err('LOCKED')
    return s
  }

  /** Passphrase-protected backup of the room's owner key (+ content key) so you can recover/move to another PC. */
  async exportOwnerKey(roomId, passphrase) {
    const rec = this._rec(roomId)
    if (rec?.role !== 'owner') throw err('NOT_OWNER')
    if (String(passphrase ?? '').length < 8) throw err('WEAK_PASSCODE', 'Use at least 8 characters for the backup passphrase')
    const seed = this.vault.open(rec.ownerSeed), key = this.vault.open(rec.contentKey)
    const payload = new Uint8Array([...seed, ...key])
    const box = await passphraseSeal(payload, passphrase, { aad: 'rv-owner-export|' + roomId, params: this.kdfParams ?? undefined })
    return JSON.stringify({ format: 'roomverse-owner-key', v: 1, roomId, title: rec.title, box }, null, 2)
  }

  async importOwnerKey(json, passphrase) {
    let doc; try { doc = JSON.parse(json) } catch { throw err('BAD_FILE', 'Not a Roomverse key file') }
    if (doc?.format !== 'roomverse-owner-key' || !ROOM_ID_RE.test(doc.roomId)) throw err('BAD_FILE', 'Not a Roomverse key file')
    const payload = await passphraseOpen(doc.box, passphrase, { aad: 'rv-owner-export|' + doc.roomId })
    const seed = payload.slice(0, 32), key = payload.slice(32, 64)
    const id = identityFromSeed(seed)
    if (roomIdFromPublicKey(id.publicKey) !== doc.roomId) throw err('BAD_FILE', 'Key file does not match its room')
    this._touch(doc.roomId, { role: 'owner', title: doc.title ?? 'Recovered room', ownerSeed: this.vault.seal(seed), contentKey: this.vault.seal(key), lastVisited: Date.now() })
    await this.forgetSessionOnly(doc.roomId)
    const session = await this._openSession(doc.roomId)
    this.emit('rooms-changed')
    return { roomId: doc.roomId, recovering: !session.manifest }
  }

  async forgetSessionOnly(roomId) {
    const s = this.sessions.get(roomId)
    if (s) { await s.close(); this.sessions.delete(roomId); this.docs.delete(roomId) }
  }

  // ================================================================= presence
  setPresence(roomId, p) {
    const s = this.sessions.get(roomId)
    if (!s) return
    s.broadcastPresence({ name: this.settings.displayName || (s.owner ? 'Host' : 'Guest'), color: this.settings.avatarColor, ...p })
  }
  _emitPresence(roomId) {
    if (this._pt) return
    this._pt = setTimeout(() => {
      this._pt = null
      const s = this.sessions.get(roomId)
      if (s) this.emit('presence', roomId, s.visitorList())
      this._pushMetrics()
    }, 80)
  }

  // ================================================================= metrics
  _registerMetrics() {
    const m = this.metrics
    m.register('peers', () => {
      const all = this.mesh.allPeers()
      const active = this.activeRoom ? this.mesh.peers(this.activeRoom) : []
      const rtts = all.map((p) => p.rtt).filter((x) => x != null)
      return {
        connected: all.length, inRoom: active.length,
        avgRttMs: rtts.length ? Math.round(rtts.reduce((a, b) => a + b, 0) / rtts.length) : null,
        list: all.slice(0, 40).map((p) => ({ id: p.id.slice(0, 10), rttMs: p.rtt, sinceS: Math.round((Date.now() - p.connectedAt) / 1000), inRoom: !!(this.activeRoom && this.mesh.isAuthed(p, this.activeRoom)), owner: !!(this.activeRoom && this.sessions.get(this.activeRoom)?.ownerPeers.has(p.id)) })),
      }
    })
    m.register('room', () => {
      const s = this.activeRoom && this.sessions.get(this.activeRoom)
      if (!s) return { active: false, visitorCount: 0 }
      const visitors = s.visitorList()
      const selfIn = s.inRoom ? 1 : 0
      return { active: true, roomId: s.roomId, title: s.index?.title ?? null, role: s.isOwner ? 'owner' : 'visitor', visitorCount: visitors.length + selfIn, visitors: visitors.map((v) => ({ name: v.name, color: v.color, owner: v.isOwner })), ownerOnline: s.summary().ownerOnline, keyEpoch: s.manifest?.keyEpoch ?? null, manifestSeq: s.manifest?.seq ?? null }
    })
    m.register('cache', () => {
      const s = this.activeRoom && this.sessions.get(this.activeRoom)
      const st = this.store.stats()
      return { ...(s ? s.replica.health() : { state: 'none', survivablePct: 0 }), store: st, roomBytes: this.activeRoom ? this.store.roomBytes(this.activeRoom) : 0 }
    })
    m.register('rooms', () => ({ open: this.sessions.size, hosted: [...this.sessions.values()].filter((s) => s.owner).length }))
  }

  _pushMetrics() {
    if (!this.started) return
    const t = this.transport.status()
    const peers = this.mesh.allPeers().length
    let status = t.status
    let detail = t.detail ?? ''
    if (status === 'online' && peers === 0 && this.sessions.size) detail = detail || 'Online, waiting for peers to find you'
    this.metrics.setNode({ status, reachability: t.reachability, peerId: this.selfId.slice(0, 16), detail, vaultEncrypted: this.vault.encrypted })
    this.emit('metrics', this.metrics.snapshot())
  }
}
