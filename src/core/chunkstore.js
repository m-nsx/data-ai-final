// Content-addressed chunk store with LRU eviction and per-room pinning.
// dir === null -> in-memory (tests). Chunks are immutable and named by sha256 hex of their bytes.
import fs from 'node:fs/promises'
import path from 'node:path'
import { sha256Hex, IntegrityError } from './crypto.js'

const GiB = 1024 ** 3

export class ChunkStore {
  constructor({ dir = null, quotaBytes = 2 * GiB } = {}) {
    this.dir = dir
    this.quotaBytes = quotaBytes
    this.mem = dir ? null : new Map()
    /** @type {Map<string, {size:number, atime:number, rooms:Set<string>}>} */
    this.meta = new Map()
    this.pinned = new Set()
    this.bytes = 0
    this._timer = null
  }

  async init() {
    if (!this.dir) return this
    await fs.mkdir(this.dir, { recursive: true })
    try {
      const raw = JSON.parse(await fs.readFile(path.join(this.dir, 'index.json'), 'utf8'))
      for (const [id, size, atime, rooms] of raw.entries) { this.meta.set(id, { size, atime, rooms: new Set(rooms) }); this.bytes += size }
      for (const r of raw.pinned ?? []) this.pinned.add(r)
    } catch { await this._rebuild() }
    return this
  }

  async _rebuild() {
    this.meta.clear(); this.bytes = 0
    for (const shard of await fs.readdir(this.dir).catch(() => [])) {
      if (shard.length !== 2) continue
      for (const id of await fs.readdir(path.join(this.dir, shard)).catch(() => [])) {
        if (!/^[0-9a-f]{64}$/.test(id)) continue
        const st = await fs.stat(path.join(this.dir, shard, id)).catch(() => null)
        if (st) { this.meta.set(id, { size: st.size, atime: st.mtimeMs, rooms: new Set() }); this.bytes += st.size }
      }
    }
  }

  _file(id) { return path.join(this.dir, id.slice(0, 2), id) }
  has(id) { return this.meta.has(id) }
  canFit(n) { return this.bytes + n <= this.quotaBytes }

  async get(id) {
    const m = this.meta.get(id)
    if (!m) return null
    try {
      const bytes = this.mem ? this.mem.get(id) : new Uint8Array(await fs.readFile(this._file(id)))
      if (!bytes) throw new Error('missing')
      m.atime = Date.now()
      return bytes
    } catch { this._drop(id); return null }
  }

  async put(bytes, opts) { return this.putVerified(sha256Hex(bytes), bytes, opts) }

  /** Store bytes under `id`, refusing anything whose hash does not match. */
  async putVerified(id, bytes, { room = null, noEvict = false } = {}) {
    if (sha256Hex(bytes) !== id) throw new IntegrityError('chunk hash mismatch')
    const existing = this.meta.get(id)
    if (existing) { existing.atime = Date.now(); if (room) existing.rooms.add(room); return id }
    if (noEvict && !this.canFit(bytes.length)) throw Object.assign(new Error('Cache quota full'), { code: 'QUOTA_FULL' })
    if (this.mem) this.mem.set(id, new Uint8Array(bytes))
    else {
      const file = this._file(id)
      await fs.mkdir(path.dirname(file), { recursive: true })
      const tmp = file + '.tmp' + process.pid
      await fs.writeFile(tmp, bytes, { mode: 0o600 })
      await fs.rename(tmp, file)
    }
    this.meta.set(id, { size: bytes.length, atime: Date.now(), rooms: new Set(room ? [room] : []) })
    this.bytes += bytes.length
    await this.evict(0, id)
    this._scheduleSave()
    return id
  }

  addRef(id, room) { this.meta.get(id)?.rooms.add(room) }
  pinRoom(room) { this.pinned.add(room); this._scheduleSave() }
  unpinRoom(room) { this.pinned.delete(room); this._scheduleSave() }
  roomBytes(room) { let n = 0; for (const m of this.meta.values()) if (m.rooms.has(room)) n += m.size; return n }

  _isPinned(m) { for (const r of m.rooms) if (this.pinned.has(r)) return true; return false }

  /** Evict least-recently-used, unpinned chunks until `need` extra bytes fit. Never evicts `keep`. */
  async evict(need = 0, keep = null) {
    if (this.bytes + need <= this.quotaBytes) return 0
    const victims = [...this.meta.entries()].filter(([id, m]) => id !== keep && !this._isPinned(m)).sort((a, b) => a[1].atime - b[1].atime)
    let freed = 0
    for (const [id, m] of victims) {
      if (this.bytes + need <= this.quotaBytes) break
      await this.delete(id); freed += m.size
    }
    return freed
  }

  async delete(id) {
    if (!this.meta.has(id)) return
    if (this.mem) this.mem.delete(id); else await fs.rm(this._file(id), { force: true })
    this._drop(id)
  }

  _drop(id) { const m = this.meta.get(id); if (m) { this.bytes -= m.size; this.meta.delete(id); this._scheduleSave() } }

  stats() { return { count: this.meta.size, bytes: this.bytes, quotaBytes: this.quotaBytes, pinnedRooms: this.pinned.size } }

  _scheduleSave() {
    if (!this.dir || this._timer) return
    this._timer = setTimeout(() => { this._timer = null; this.flush().catch(() => {}) }, 2000)
    this._timer.unref?.()
  }

  async flush() {
    if (!this.dir) return
    if (this._timer) { clearTimeout(this._timer); this._timer = null }
    const entries = [...this.meta.entries()].map(([id, m]) => [id, m.size, m.atime, [...m.rooms]])
    const file = path.join(this.dir, 'index.json')
    await fs.writeFile(file + '.tmp', JSON.stringify({ entries, pinned: [...this.pinned] }))
    await fs.rename(file + '.tmp', file)
  }
}
