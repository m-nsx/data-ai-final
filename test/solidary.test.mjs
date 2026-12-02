// End-to-end tests of the peer protocol: real Mesh + Link + RoomSession + ReplicaSet objects
// connected by in-memory duplex streams (no sockets). These exercise the behaviours the product promises.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { randomBytes, WrongPasscodeError, sha256Hex, seal } from '../src/core/crypto.js'
import { SceneLog } from '../src/core/scenelog.js'
import { ReplicaSet } from '../src/core/replica.js'
import { ChunkStore } from '../src/core/chunkstore.js'
import { makeNode, connect, waitFor, createOwnedRoom, joinRoom, shutdown, closeAll, FAST_CACHE } from './helpers.mjs'

after(() => closeAll())

class FakeScene extends EventEmitter {
  constructor() { super(); this.updates = new Set() }
  snapshot() { return Buffer.from(JSON.stringify([...this.updates])) }
  loadSnapshot(b) { for (const u of JSON.parse(Buffer.from(b).toString())) this.updates.add(u) }
  applyRemote(u) { this.updates.add(Buffer.from(u).toString('hex')) }
  local(text) { const u = Buffer.from(text); this.updates.add(u.toString('hex')); this.emit('local-update', u) }
}

const allHave = (session) => session.replica.health().localPct === 100

test('SOLIDARY CACHE: a visitor can load the room after the owner has gone offline, served by another visitor', async () => {
  const [owner, a, b] = [makeNode(), makeNode(), makeNode()]
  const room = await createOwnedRoom(owner, { assets: [randomBytes(900 * 1024), randomBytes(300 * 1024)] })
  connect(owner, a)
  const sa = await joinRoom(a, room.roomId, room.passcode)
  await waitFor(() => allHave(sa), { what: 'visitor A replicated everything' })
  assert.equal(sa.replica.health().ownerOnline, true)

  await owner.mesh.close()                                   // owner PC goes offline
  await waitFor(() => a.mesh.peers(room.roomId).length === 0, { what: 'A sees owner leave' })

  connect(a, b)                                              // B only ever talks to A
  const sb = await joinRoom(b, room.roomId, room.passcode)
  await waitFor(() => allHave(sb), { what: 'visitor B replicated everything from A' })

  for (const [i, id] of room.assetIds.entries()) {
    const bytes = await sb.readChunks(sb.index.assets[id].variants[0].chunks)
    assert.deepEqual(new Uint8Array(bytes), room.assets[i], 'asset bytes identical to the owner original')
  }
  assert.equal(sb.index.title, 'Test room')
  assert.ok(sa.replica.stats.servedBytes > 0, 'A actually served chunks')
  assert.equal(sb.replica.stats.fetchedBytes > 0, true)
  await shutdown(a, b)
})

test('cache health reports thin -> healthy as more non-owner replicas appear, and ownerOnline flips', async () => {
  const nodes = [makeNode(), makeNode(), makeNode(), makeNode()]
  const [owner, ...vs] = nodes
  const room = await createOwnedRoom(owner, { assets: [randomBytes(300 * 1024)] })
  for (const v of vs) connect(owner, v)
  vs.forEach((v, i) => vs.slice(i + 1).forEach((w) => connect(v, w)))
  const sessions = []
  for (const v of vs) sessions.push(await joinRoom(v, room.roomId, room.passcode))
  await waitFor(() => sessions.every(allHave), { what: 'all visitors replicated' })
  await waitFor(() => sessions[0].replica.health().state === 'healthy', { what: 'healthy state' })
  const h = sessions[0].replica.health()
  assert.equal(h.survivablePct, 100); assert.ok(h.wellReplicatedPct >= 90); assert.ok(h.minReplicas >= 4)
  assert.equal(h.ownerOnline, true)

  await owner.mesh.close()
  await waitFor(() => sessions[0].replica.health().ownerOnline === false, { what: 'owner offline detected' })
  assert.equal(sessions[0].replica.health().survivablePct, 100, 'room still fully available without owner')
  await shutdown(...vs)
})

test('owner view: survivable% counts only non-owner peers (the "what if I vanish" number)', async () => {
  const [owner, a] = [makeNode(), makeNode()]
  const room = await createOwnedRoom(owner, { assets: [randomBytes(400 * 1024)] })
  const h0 = room.session.replica.health()
  assert.equal(h0.survivablePct, 0, 'nobody else holds the room yet')
  assert.equal(h0.state, 'fragile')
  connect(owner, a)
  const sa = await joinRoom(a, room.roomId, room.passcode)
  await waitFor(() => allHave(sa))
  await waitFor(() => room.session.replica.health().survivablePct === 100, { what: 'owner sees visitor replica' })
  assert.equal(room.session.replica.health().state, 'thin')
  await shutdown(owner, a)
})

test('ACCESS CONTROL: wrong passcode is rejected; a peer without the key can fetch the manifest but nothing else', async () => {
  const [owner, w] = [makeNode(), makeNode()]
  const room = await createOwnedRoom(owner)
  connect(owner, w)
  const { RoomSession } = await import('../src/core/room-session.js')
  const sw = new RoomSession({ roomId: room.roomId, mesh: w.mesh, store: w.store, cacheOptions: FAST_CACHE })
  w.sessions.push(sw)
  await sw.waitForManifest(5000)                             // manifest is public by design
  await assert.rejects(() => sw.unlock('wrong passcode here'), WrongPasscodeError)
  assert.equal(sw.status, 'locked')

  const ownerPeer = [...w.mesh.conns.values()][0]
  await assert.rejects(() => ownerPeer.link.request('chunk.get', { room: room.roomId, id: room.session.manifest.indexRef.id }), (e) => e.code === 'unauthorized')

  sw._setKey(randomBytes(32))                                // attacker invents a key and tries to authenticate anyway
  await waitFor(() => room.session.authFailures > 0, { what: 'owner rejects bad proof' })
  assert.equal(owner.mesh.peers(room.roomId).length, 0)
  await assert.rejects(() => ownerPeer.link.request('chunk.get', { room: room.roomId, id: room.session.manifest.indexRef.id }), (e) => e.code === 'unauthorized')
  await shutdown(owner, w)
})

test('CHANGE PASSCODE (re-wrap): new visitors need the new code, old code stops working for new joins', async () => {
  const [owner, a] = [makeNode(), makeNode()]
  const room = await createOwnedRoom(owner)
  await room.session.ownerChangePasscode('a brand new passcode', { params: { N: 2 ** 10, r: 8, p: 1 } })
  connect(owner, a)
  const { RoomSession } = await import('../src/core/room-session.js')
  const s = new RoomSession({ roomId: room.roomId, mesh: a.mesh, store: a.store, cacheOptions: FAST_CACHE }); a.sessions.push(s)
  await s.waitForManifest(5000)
  await assert.rejects(() => s.unlock(room.passcode), WrongPasscodeError)
  await s.unlock('a brand new passcode')
  await waitFor(() => s.status === 'ready')
  await shutdown(owner, a)
})

test('ROTATE KEY: connected visitor is locked out until given the new code; content re-encrypted and readable', async () => {
  const [owner, a] = [makeNode(), makeNode()]
  const room = await createOwnedRoom(owner, { assets: [randomBytes(500 * 1024)] })
  connect(owner, a)
  const sa = await joinRoom(a, room.roomId, room.passcode)
  await waitFor(() => allHave(sa))
  const oldIndexId = sa.indexId
  let expired = false; sa.on('key-expired', () => { expired = true })

  await room.session.ownerRotateKey('rotated passcode 2', { params: { N: 2 ** 10, r: 8, p: 1 } })
  await waitFor(() => expired, { what: 'visitor notified code changed' })
  assert.equal(sa.status, 'locked')
  await assert.rejects(() => sa.unlock(room.passcode), WrongPasscodeError)
  await sa.unlock('rotated passcode 2')
  await waitFor(() => sa.status === 'ready' && sa.indexId !== oldIndexId, { what: 're-keyed index loaded' })
  const bytes = await sa.readChunks(sa.index.assets[room.assetIds[0]].variants[0].chunks)
  assert.deepEqual(new Uint8Array(bytes), room.assets[0])
  assert.equal(owner.store.has(oldIndexId), false, 'owner dropped old ciphertext')
  await shutdown(owner, a)
})

test('manifest updates propagate peer-to-peer, even through a visitor, after the owner leaves', async () => {
  const [owner, a, b] = [makeNode(), makeNode(), makeNode()]
  const room = await createOwnedRoom(owner)
  connect(owner, a); connect(a, b)
  const sa = await joinRoom(a, room.roomId, room.passcode)
  const sb = await joinRoom(b, room.roomId, room.passcode)
  await room.session.ownerCommit({ mutate: (ix) => { ix.title = 'Renamed' } })
  await waitFor(() => sb.index?.title === 'Renamed', { what: 'B sees rename via A' })
  assert.equal(sa.manifest.seq, room.session.manifest.seq)
  await shutdown(owner, a, b)
})

test('SCENE (CRDT log): owner edits stream live; late joiners catch up from a visitor; forged updates are ignored', async () => {
  const [owner, a, b] = [makeNode(), makeNode(), makeNode()]
  const room = await createOwnedRoom(owner)
  const ownerScene = new FakeScene(); room.session.attachScene(ownerScene)
  connect(owner, a)
  const sa = await joinRoom(a, room.roomId, room.passcode)
  const sceneA = new FakeScene(); sa.attachScene(sceneA); await sa.loadScene()

  ownerScene.local('add lamp'); ownerScene.local('move lamp')
  await waitFor(() => sceneA.updates.size === 2, { what: 'live updates reach A' })

  await owner.mesh.close()
  connect(a, b)
  const sb = await joinRoom(b, room.roomId, room.passcode)
  const sceneB = new FakeScene(); sb.attachScene(sceneB); await sb.loadScene()
  assert.equal(sceneB.updates.size, 2, 'B caught up from A, owner offline')

  // A (not the owner) tries to forge an update
  const { generateIdentity } = await import('../src/core/crypto.js')
  const forged = SceneLog.make(generateIdentity(), room.roomId, sa.sceneLog.base, Buffer.from('evil'))
  a.mesh.broadcast(room.roomId, { k: 'scene', env: forged })
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(sceneB.updates.has(Buffer.from('evil').toString('hex')), false)
  await shutdown(a, b)
})

test('SCENE snapshot: published snapshot compacts the log and new visitors load it from chunks', async () => {
  const [owner, a] = [makeNode(), makeNode()]
  const room = await createOwnedRoom(owner)
  const sc = new FakeScene(); room.session.attachScene(sc)
  sc.local('one'); sc.local('two')
  await room.session.ownerPublishSnapshot()
  assert.equal(room.session.sceneLog.size, 0, 'log reset after snapshot')
  assert.equal(room.session.index.scene.rev, 1)
  connect(owner, a)
  const sa = await joinRoom(a, room.roomId, room.passcode)
  const scA = new FakeScene(); sa.attachScene(scA); await sa.loadScene()
  assert.equal(scA.updates.size, 2)
  await shutdown(owner, a)
})

test('PRESENCE: authenticated visitors see each other; non-members cannot read it', async () => {
  const [owner, a, b] = [makeNode(), makeNode(), makeNode()]
  const room = await createOwnedRoom(owner)
  connect(owner, a); connect(a, b); connect(owner, b)
  const sa = await joinRoom(a, room.roomId, room.passcode)
  const sb = await joinRoom(b, room.roomId, room.passcode)
  sa.enter(); sb.enter(); room.session.enter()
  sa.broadcastPresence({ name: 'Ada', pos: [1, 0, 2], rot: 0.5, color: '#ff8800' })
  await waitFor(() => sb.visitorList().some((v) => v.name === 'Ada'), { what: 'B sees Ada' })
  const ada = sb.visitorList().find((v) => v.name === 'Ada')
  assert.deepEqual(ada.pos, [1, 0, 2])
  assert.equal(room.session.visitorList().length >= 1, true)
  sa.leave(); await a.mesh.close()
  await waitFor(() => !sb.visitorList().some((v) => v.name === 'Ada'), { what: 'Ada disappears on disconnect' })
  await shutdown(owner, b)
})

test('OWNER DETECTION: visitors learn which peer is the owner via a signature, not a claim', async () => {
  const [owner, a] = [makeNode(), makeNode()]
  const room = await createOwnedRoom(owner)
  connect(owner, a)
  const sa = await joinRoom(a, room.roomId, room.passcode)
  await waitFor(() => sa.ownerPeers.has(owner.selfId), { what: 'owner proof verified' })
  assert.equal(sa.summary().ownerOnline, true)
  await shutdown(owner, a)
})

// ------------------------------------------------------------------ replica unit tests with scripted peers
function fakePeer(id, { rtt, chunk, mode = 'ok' }) {
  return {
    id, rtt, calls: 0,
    link: {
      async request(op, p) {
        this.owner.calls++
        if (mode === 'garbage') return { bin: randomBytes(64) }
        if (mode === 'missing') throw Object.assign(new Error('nf'), { code: 'not-found' })
        return { bin: chunk }
      },
    },
  }
}

test('fetch verifies hashes: a lying low-latency peer is rejected and the next peer serves the chunk', async () => {
  const chunk = seal(randomBytes(32), randomBytes(1000)); const id = sha256Hex(chunk)
  const liar = fakePeer('liar', { rtt: 1, chunk, mode: 'garbage' }); liar.link.owner = liar
  const honest = fakePeer('honest', { rtt: 50, chunk }); honest.link.owner = honest
  const peers = [liar, honest]
  const rs = new ReplicaSet({ roomId: 'r', store: new ChunkStore(), getPeers: () => peers, sendHave: () => {}, ...FAST_CACHE })
  rs.setLayout([id])
  const bits = Buffer.from([1]).toString('base64url')
  rs.onHave('liar', { lh: rs.lh, bits }); rs.onHave('honest', { lh: rs.lh, bits })
  const got = await rs.fetch(id)
  assert.equal(sha256Hex(got), id)
  assert.equal(rs.stats.rejected, 1); assert.equal(liar.calls, 1); assert.equal(honest.calls, 1)
  assert.ok(rs.store.has(id))
  await rs.stop()
})

test('background replication pulls the RAREST chunk first', async () => {
  const chunks = [0, 1, 2].map((i) => seal(randomBytes(32), Buffer.alloc(100, i))); const ids = chunks.map(sha256Hex)
  const order = []
  const mk = (pid) => ({ id: pid, rtt: 5, link: { async request(_op, p) { order.push(p.id); return { bin: chunks[ids.indexOf(p.id)] } } } })
  const peers = [mk('p1'), mk('p2'), mk('p3')]
  const rs = new ReplicaSet({ roomId: 'r', store: new ChunkStore(), getPeers: () => peers, sendHave: () => {}, ...FAST_CACHE, bgConcurrency: 1 })
  rs.setLayout(ids)
  const bit = (...i) => { const b = Buffer.alloc(1); i.forEach((x) => { b[0] |= 1 << x }); return b.toString('base64url') }
  // chunk0 held by 3 peers, chunk1 by 2, chunk2 by 1 -> expected fetch order: 2, 1, 0
  rs.onHave('p1', { lh: rs.lh, bits: bit(0, 1, 2) }); rs.onHave('p2', { lh: rs.lh, bits: bit(0, 1) }); rs.onHave('p3', { lh: rs.lh, bits: bit(0) })
  rs.startBackground()
  await waitFor(() => rs.health().localPct === 100, { what: 'background sync' })
  await rs.stop()
  assert.deepEqual(order, [ids[2], ids[1], ids[0]])
})

test('fetch surfaces ChunkUnavailable when nobody has it', async () => {
  const rs = new ReplicaSet({ roomId: 'r', store: new ChunkStore(), getPeers: () => [], sendHave: () => {}, ...FAST_CACHE, fetchTimeoutMs: 300 })
  await assert.rejects(() => rs.fetch('a'.repeat(64)), (e) => e.code === 'CHUNK_UNAVAILABLE')
  await rs.stop()
})

test('cache respects quota in background mode (does not evict, reports quota-full)', async () => {
  const chunks = [0, 1].map((i) => seal(randomBytes(32), Buffer.alloc(300 * 1024, i))); const ids = chunks.map(sha256Hex)
  const peer = { id: 'p', rtt: 1, link: { async request(_o, p) { return { bin: chunks[ids.indexOf(p.id)] } } } }
  const store = new ChunkStore({ quotaBytes: 350 * 1024 })
  const rs = new ReplicaSet({ roomId: 'r', store, getPeers: () => [peer], sendHave: () => {}, ...FAST_CACHE })
  rs.setLayout(ids); rs.onHave('p', { lh: rs.lh, bits: Buffer.from([3]).toString('base64url') })
  rs.startBackground()
  await waitFor(() => rs.health().background === 'quota-full', { what: 'quota-full state', timeout: 6000 })
  assert.equal(rs.health().haveLocal, 1)
  await rs.stop()
})

test('REGRESSION: have-announcements that arrive before the room layout is known are kept, not dropped', async () => {
  const chunks = [0, 1].map((i) => seal(randomBytes(32), Buffer.alloc(100, i))); const ids = chunks.map(sha256Hex)
  const asked = []
  const peer = { id: 'p', rtt: 1, link: { async request(_o, p) { return { bin: chunks[ids.indexOf(p.id)] } } } }
  const rs = new ReplicaSet({ roomId: 'r', store: new ChunkStore(), getPeers: () => [peer], sendHave: (p, m) => asked.push(m.k), ...FAST_CACHE })
  const probe = new ReplicaSet({ roomId: 'r', store: new ChunkStore(), getPeers: () => [], sendHave: () => {} }); probe.setLayout(ids)
  rs.onHave('p', { lh: probe.lh, bits: Buffer.from([3]).toString('base64url') })      // arrives BEFORE setLayout
  assert.equal(rs.remote.size, 0)
  rs.setLayout(ids)
  assert.equal(rs.remote.size, 1, 'early announcement applied once layout is known')
  assert.ok(asked.includes('have?'), 'asked neighbours to re-announce')
  rs.startBackground()
  await waitFor(() => rs.health().localPct === 100, { what: 'background sync from early announcement' })
  await rs.stop()
})
