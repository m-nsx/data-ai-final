// The Mesh owns every peer connection and multiplexes rooms over them.
//
// Per connection, per room:  both sides exchange a random nonce ("room" message), then each proves it
// knows the room's auth key (derived from the content key, i.e. from the passcode) by sending
//   HMAC(authKey, "rv-auth|" nonceOfVerifier | proverPub | verifierPub).
// Until a peer has proven itself it may only ask for the (public) manifest - it cannot fetch chunks,
// see presence, or push anything. There is no server to check a passcode, so *proof of key
// possession between peers* is how access control is enforced on the live network.
import { EventEmitter } from 'node:events'
import { Link } from './link.js'
import { authProof, safeEqual, randomHex, fromHex, b64u } from '../crypto.js'

class PeerConn {
  constructor(id, link) {
    this.id = id            // hex public key of the remote node (authenticated by the transport's handshake)
    this.link = link
    this.rooms = new Map()  // roomId -> { nonceMe, nonceThem, sentRoom, authSent, authed, pendingProof }
    this.rtt = null
    this.connectedAt = Date.now()
    this.msgCount = 0
    this.windowStart = Date.now()
  }
}

export class Mesh extends EventEmitter {
  constructor({ selfId, metrics = null, maxMsgPerSec = 600, requestTimeoutMs = 15000 }) {
    super()
    this.selfId = selfId
    this.selfPub = fromHex(selfId)
    this.metrics = metrics
    this.maxMsgPerSec = maxMsgPerSec
    this.requestTimeoutMs = requestTimeoutMs
    this.conns = new Map()
    this.rooms = new Map()
  }

  // -------------------------------------------------------------- connections
  addStream(stream, remoteId) {
    if (remoteId === this.selfId) { stream.destroy(); return null }
    const old = this.conns.get(remoteId)
    if (old && !old.link.closed) { stream.destroy(); return old }
    const link = new Link(stream, {
      requestTimeoutMs: this.requestTimeoutMs,
      onBytes: (d, n) => (d === 'in' ? this.metrics?.addIn(n) : this.metrics?.addOut(n)),
    })
    const peer = new PeerConn(remoteId, link)
    this.conns.set(remoteId, peer)
    link.handler = (op, p, bin) => this._onRequest(peer, op, p, bin)
    link.on('message', (m, bin) => this._onMessage(peer, m, bin))
    link.on('close', () => this._drop(peer))
    for (const roomId of this.rooms.keys()) this._sendRoom(peer, roomId)
    this._measureRtt(peer)
    this.emit('peer', peer)
    return peer
  }

  async _measureRtt(peer) {
    try { const t = Date.now(); await peer.link.request('ping', {}, { timeout: 5000 }); peer.rtt = Date.now() - t } catch { /* closed */ }
  }

  _drop(peer) {
    if (this.conns.get(peer.id) === peer) this.conns.delete(peer.id)
    for (const roomId of peer.rooms.keys()) this.rooms.get(roomId)?.onPeerGone?.(peer)
    this.emit('peer-gone', peer)
  }

  // -------------------------------------------------------------- rooms
  registerRoom(session) {
    this.rooms.set(session.roomId, session)
    for (const peer of this.conns.values()) this._sendRoom(peer, session.roomId)
  }
  unregisterRoom(roomId) {
    this.rooms.delete(roomId)
    for (const peer of this.conns.values()) peer.rooms.delete(roomId)
  }

  _state(peer, roomId) {
    let st = peer.rooms.get(roomId)
    if (!st) { st = { nonceMe: randomHex(16), nonceThem: null, sentRoom: false, authSent: false, authed: false, pendingProof: null }; peer.rooms.set(roomId, st) }
    return st
  }

  _sendRoom(peer, roomId, force = false) {
    const st = this._state(peer, roomId)
    if (!st.sentRoom || force) { st.sentRoom = true; peer.link.send({ k: 'room', room: roomId, nonce: st.nonceMe }) }
    this._sendAuth(peer, roomId)
  }

  _sendAuth(peer, roomId) {
    const session = this.rooms.get(roomId); const st = peer.rooms.get(roomId)
    const key = session?.authKey?.()
    if (!key || !st?.nonceThem || st.authSent) return
    st.authSent = true
    const proof = authProof(key, fromHex(st.nonceThem), this.selfPub, fromHex(peer.id))
    peer.link.send({ k: 'auth', room: roomId, proof: b64u.enc(proof) })
  }

  _verify(peer, roomId) {
    const session = this.rooms.get(roomId); const st = peer.rooms.get(roomId)
    const key = session?.authKey?.()
    if (!key || !st?.pendingProof || st.authed) return
    const expected = authProof(key, fromHex(st.nonceMe), fromHex(peer.id), this.selfPub)
    const got = b64u.dec(st.pendingProof)
    st.pendingProof = null
    if (safeEqual(expected, got)) { st.authed = true; session.onPeerAuthed?.(peer) }
    else session.onAuthFailed?.(peer)
  }

  /** The session just obtained (or rotated) its key: (re)run the auth exchange with everyone. */
  keyChanged(roomId) {
    for (const peer of this.conns.values()) {
      const st = peer.rooms.get(roomId)
      if (!st) continue
      if (st.authed) { st.authed = false; this.rooms.get(roomId)?.onPeerDeauthed?.(peer) }
      st.authSent = false
      this._sendAuth(peer, roomId)
      this._verify(peer, roomId)
    }
  }

  peers(roomId) { return [...this.conns.values()].filter((p) => p.rooms.get(roomId)?.authed && !p.link.closed) }
  allPeers() { return [...this.conns.values()].filter((p) => !p.link.closed) }
  isAuthed(peer, roomId) { return !!peer.rooms.get(roomId)?.authed }

  broadcast(roomId, msg, bin = null, exceptId = null) {
    for (const p of this.peers(roomId)) if (p.id !== exceptId) p.link.send({ ...msg, room: roomId }, bin)
  }

  // -------------------------------------------------------------- inbound
  _rateOk(peer) {
    const now = Date.now()
    if (now - peer.windowStart > 1000) { peer.windowStart = now; peer.msgCount = 0 }
    return ++peer.msgCount <= this.maxMsgPerSec
  }

  _onMessage(peer, m, bin) {
    if (!this._rateOk(peer)) { peer.link.close(); return }
    const roomId = m.room
    const session = typeof roomId === 'string' ? this.rooms.get(roomId) : null
    if (!session) return
    if (m.k === 'room') {
      if (typeof m.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(m.nonce)) return
      const st = this._state(peer, roomId)
      if (st.nonceThem !== m.nonce) {
        // First announcement, OR the peer re-registered the room (left and re-joined over the same connection):
        // forget the old proof state, answer with ours, and run the proof exchange again.
        const wasAuthed = st.authed
        st.nonceThem = m.nonce; st.authSent = false; st.authed = false; st.pendingProof = null
        if (wasAuthed) session.onPeerDeauthed?.(peer)
        this._sendRoom(peer, roomId, true)
        session.onPeerSeen?.(peer)
      }
    } else if (m.k === 'auth') {
      const st = this._state(peer, roomId)
      if (typeof m.proof !== 'string' || m.proof.length > 64) return
      st.pendingProof = m.proof
      this._verify(peer, roomId)
    } else if (m.k === 'owner' || m.k === 'manifest') {
      session.onMessage?.(peer, m, bin)   // both are verified by signature, so they are safe pre-auth
    } else if (this.isAuthed(peer, roomId)) {
      session.onMessage?.(peer, m, bin)
    }
  }

  async _onRequest(peer, op, p, bin) {
    if (op === 'ping') return { r: { t: Date.now() } }
    const session = this.rooms.get(p?.room)
    if (!session) throw Object.assign(new Error('no-room'), { code: 'no-room' })
    if (op !== 'manifest.get' && !this.isAuthed(peer, p.room)) throw Object.assign(new Error('unauthorized'), { code: 'unauthorized' })
    if (!this._rateOk(peer)) throw Object.assign(new Error('rate'), { code: 'rate' })
    return session.handleRequest(peer, op, p, bin)
  }

  async close() {
    for (const p of [...this.conns.values()]) p.link.close()
    this.conns.clear()
  }
}
