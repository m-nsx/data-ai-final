// In-process transport. Two uses: integration tests, and `npm run demo` style simulations.
import { Duplex } from 'node:stream'
import { EventEmitter } from 'node:events'
import { toHex } from '../crypto.js'

export function duplexPair() {
  let a, b
  const mk = (peer) => new Duplex({
    read() {},
    write(chunk, _e, cb) { peer().push(Buffer.from(chunk)); cb() },
    final(cb) { peer().push(null); cb() },
    destroy(err, cb) { const p = peer(); if (!p.destroyed) p.destroy(); cb(err) },
  })
  a = mk(() => b); b = mk(() => a)
  return [a, b]
}

export class MemoryHub {
  constructor() { this.topics = new Map(); this.linked = new Set() }
  members(topicHex) { if (!this.topics.has(topicHex)) this.topics.set(topicHex, new Set()); return this.topics.get(topicHex) }
}

export class MemoryTransport extends EventEmitter {
  constructor(hub) { super(); this.hub = hub; this.selfId = null; this.joined = new Set(); this.up = false }

  async start({ publicKey }) { this.selfId = toHex(publicKey); this.up = true; this.hub.byId ??= new Map(); this.hub.byId.set(this.selfId, this) }

  join(topic) {
    const t = toHex(topic)
    this.joined.add(t)
    const set = this.hub.members(t)
    set.add(this)
    for (const other of set) if (other !== this && other.up) this._link(other)
  }
  leave(topic) { const t = toHex(topic); this.joined.delete(t); this.hub.members(t).delete(this) }

  _link(other) {
    const key = [this.selfId, other.selfId].sort().join('|')
    if (this.hub.linked.has(key)) return
    this.hub.linked.add(key)
    const [s1, s2] = duplexPair()
    const drop = () => this.hub.linked.delete(key)
    s1.once('close', drop)
    this.emit('stream', s1, other.selfId)
    other.emit('stream', s2, this.selfId)
  }

  status() { return { status: this.up ? 'online' : 'offline', reachability: 'open', bootstrapped: this.up, detail: 'in-memory test transport' } }
  async destroy() {
    this.up = false
    for (const t of this.joined) this.hub.members(t).delete(this)
    this.hub.byId?.delete(this.selfId)
    this.removeAllListeners()
  }
}
