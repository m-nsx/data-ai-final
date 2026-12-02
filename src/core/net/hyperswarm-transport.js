// Production transport: Hyperswarm (HyperDHT).
//
//  * Peer discovery  : each room maps to a 32-byte topic; peers announce/lookup it on the public Kademlia-style DHT.
//                      No server of ours is involved. The default bootstrap nodes only seed the routing table.
//  * NAT traversal   : HyperDHT coordinates UDP hole-punching through DHT nodes, so two peers that are both behind
//                      ordinary home routers can connect directly without port forwarding. Connections are UDX
//                      (reliable UDP) streams. Rare pairs that cannot be punched (e.g. both behind symmetric/CGNAT
//                      NAT) may fail to connect directly; the swarm then simply uses other peers, and the Solidary
//                      Cache means any one reachable peer holding the room is enough.
//  * Authentication  : every connection runs a Noise XX handshake; `remotePublicKey` is the peer's *node* key,
//                      so the id we hand to the Mesh is cryptographically authenticated by the transport.
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

export class HyperswarmTransport extends EventEmitter {
  /** @param {{bootstrap?: string[]|null, maxPeers?: number}} opts */
  constructor({ bootstrap = null, maxPeers = 64 } = {}) {
    super()
    this.bootstrap = bootstrap
    this.maxPeers = maxPeers
    this.swarm = null
    this.topics = new Map()
    this.lastError = ''
  }

  async start({ seed }) {
    const Hyperswarm = require('hyperswarm')
    const DHT = require('hyperdht')
    const keyPair = DHT.keyPair(Buffer.from(seed))
    const opts = { keyPair, maxPeers: this.maxPeers }
    if (this.bootstrap) opts.dht = new DHT({ keyPair, bootstrap: this.bootstrap })
    this.swarm = new Hyperswarm(opts)
    this.swarm.on('connection', (conn, info) => {
      conn.on('error', () => {})                       // per-connection errors are handled by the Link layer
      this.emit('stream', conn, Buffer.from(info.publicKey).toString('hex'))
    })
    this.swarm.on('error', (e) => { this.lastError = String(e?.message ?? e); this.emit('transport-error', e) })
    this.swarm.dht?.on?.('network-change', () => this.emit('network-change'))
    this.swarm.dht?.on?.('nat-update', () => this.emit('network-change'))
    // Don't block startup on the DHT: callers watch status() instead.
    this.swarm.dht?.ready?.().then(() => this.emit('network-change'), (e) => { this.lastError = String(e?.message ?? e) })
  }

  join(topic) {
    if (!this.swarm) return
    const key = Buffer.from(topic).toString('hex')
    if (this.topics.has(key)) return
    const discovery = this.swarm.join(Buffer.from(topic), { client: true, server: true })
    this.topics.set(key, discovery)
  }

  async leave(topic) {
    const key = Buffer.from(topic).toString('hex')
    this.topics.delete(key)
    await this.swarm?.leave(Buffer.from(topic)).catch?.(() => {})
  }

  status() {
    const dht = this.swarm?.dht
    if (!this.swarm) return { status: 'offline', reachability: 'unknown', bootstrapped: false, detail: this.lastError || 'not started' }
    const bootstrapped = !!dht?.bootstrapped
    const firewalled = dht?.firewalled
    return {
      status: bootstrapped ? 'online' : 'connecting',
      // "open": other peers can dial us directly. "holepunch": behind NAT, relying on hole-punching (works for most routers).
      reachability: firewalled === false ? 'open' : firewalled === true ? 'holepunch' : 'unknown',
      bootstrapped,
      detail: this.lastError,
      connections: this.swarm.connections?.size ?? 0,
    }
  }

  async destroy() {
    try { await this.swarm?.destroy() } catch { /* shutting down */ }
    this.swarm = null
    this.removeAllListeners()
  }
}
