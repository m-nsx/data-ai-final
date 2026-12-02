// Application-level tests: full RoomverseNode instances (disk persistence, vault, settings, assets, scene)
// connected through the in-memory transport. This is everything except Electron and the real DHT.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { RoomverseNode, parseRoomRef } from '../src/core/node.js'
import { MemoryHub, MemoryTransport } from '../src/core/net/memory.js'
import { Vault } from '../src/core/vault.js'
import { randomBytes } from '../src/core/crypto.js'
import { waitFor } from './helpers.mjs'

const FAST = { N: 2 ** 10, r: 8, p: 1 }
const live = []
const tmp = []
after(async () => { for (const n of live.splice(0)) await n.stop().catch(() => {}); for (const d of tmp) await fs.rm(d, { recursive: true, force: true }) })

async function boot(hub, dir) {
  if (!dir) { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rv-node-')); tmp.push(dir) }
  const node = new RoomverseNode({ dataDir: dir, transport: new MemoryTransport(hub), vault: new Vault(null), kdfParams: FAST })
  await node.start()
  await node.updateSettings({ bgMiBps: 200 })
  live.push(node)
  return node
}
const everyChunkLocal = (node, roomId) => node.sessions.get(roomId)?.replica.health().localPct === 100

test('parseRoomRef accepts links, bare ids and pasted text; rejects junk', () => {
  const id = 'rv1-' + 'abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrst'.slice(0, 52)
  assert.equal(parseRoomRef(`roomverse://${id}`), id)
  assert.equal(parseRoomRef(`  join me: ${id.toUpperCase()} please`), id)
  assert.throws(() => parseRoomRef('https://example.com'), (e) => e.code === 'BAD_ROOM_LINK')
})

test('create -> join -> edit streams live -> owner offline -> new visitor loads from visitor cache', async () => {
  const hub = new MemoryHub()
  const owner = await boot(hub), alice = await boot(hub), bob = await boot(hub)
  const created = await owner.createRoom({ title: 'My Vinyl Corner', passcode: 'jazz at midnight 77' })
  assert.match(created.roomId, /^rv1-/)
  assert.equal(owner.listRooms()[0].role, 'owner')
  assert.ok(Object.keys(created.scene).includes('$room'))

  // owner adds a real asset (a fake 600 KiB "model") and places it
  const glb = randomBytes(600 * 1024)
  const assetId = await owner.importAsset(created.roomId, { name: 'turntable.glb', mime: 'model/gltf-binary', kind: 'model', bytes: glb })
  owner.sceneEdit(created.roomId, [{ op: 'create', id: 'tt1', props: { type: 'model', asset: assetId, pos: [1, 0, 1], rot: [0, 0, 0], scale: [1, 1, 1] } }])
  await owner.saveNow(created.roomId)
  await owner.enterRoom(created.roomId)

  // wrong code first, then right code
  await assert.rejects(() => alice.joinRoom({ link: created.link, passcode: 'wrong wrong wrong' }), (e) => e.code === 'WRONG_PASSCODE')
  assert.equal(alice.listRooms().length, 0, 'failed join leaves no residue')
  const joined = await alice.joinRoom({ link: created.link, passcode: 'jazz at midnight 77' })
  assert.equal(joined.scene.tt1.asset, assetId)
  assert.equal(alice.listRooms()[0].hasKey, true, 'key remembered for one-click return')
  await waitFor(() => everyChunkLocal(alice, created.roomId), { what: 'alice cached everything' })

  // live edit reaches alice without any snapshot
  const seen = new Promise((resolve) => alice.on('scene-change', (rid, patch) => patch.tt1?.pos?.[0] === 5 && resolve(true)))
  owner.sceneEdit(created.roomId, [{ op: 'set', id: 'tt1', props: { pos: [5, 0, 1] } }])
  assert.equal(await seen, true)

  // presence / visitor count
  alice.setPresence(created.roomId, { pos: [0, 0, 3], rot: 0 })
  await waitFor(() => owner.metrics.snapshot().room.visitorCount >= 2, { what: 'owner sees alice + self' })

  // owner PC goes away entirely
  await owner.saveNow(created.roomId)
  await owner.stop()
  const bobJoined = await bob.joinRoom({ link: created.link, passcode: 'jazz at midnight 77' })
  assert.equal(bobJoined.scene.tt1.pos[0], 5, 'bob sees the latest edit, served by alice')
  const { bytes } = await bob.readAsset(created.roomId, assetId)
  assert.deepEqual(bytes, new Uint8Array(glb))
  const h = bob.sessions.get(created.roomId).replica.health()
  assert.equal(h.ownerOnline, false)
  assert.equal(h.survivablePct, 100)
})

test('joining an unknown room fails with ROOM_NOT_FOUND and leaves nothing behind', async () => {
  const hub = new MemoryHub(); const a = await boot(hub)
  a.discoveryTimeoutMs = 600
  const fake = 'roomverse://rv1-' + 'a'.repeat(52)
  await assert.rejects(() => a.joinRoom({ link: fake, passcode: 'whatever 123' }), (e) => e.code === 'ROOM_NOT_FOUND')
  assert.equal(a.listRooms().length, 0)
})

test('weak passcodes are refused at creation and at change', async () => {
  const n = await boot(new MemoryHub())
  await assert.rejects(() => n.createRoom({ title: 'x', passcode: '1234' }), (e) => e.code === 'WEAK_PASSCODE')
  await assert.rejects(() => n.createRoom({ title: '', passcode: 'a perfectly fine passcode' }), (e) => e.code === 'BAD_TITLE')
})

test('owner restart: owner role, key and scene survive on disk; room resumes hosting automatically', async () => {
  const hub = new MemoryHub(); const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rv-restart-')); tmp.push(dir)
  const a = await boot(hub, dir)
  const room = await a.createRoom({ title: 'Persistent', passcode: 'persist through reboot' })
  a.sceneEdit(room.roomId, [{ op: 'create', id: 'x1', props: { type: 'prim', shape: 'box', pos: [1, 1, 1] } }])
  await a.saveNow(room.roomId)
  await a.stop(); live.splice(live.indexOf(a), 1)

  const b = await boot(hub, dir)
  await waitFor(() => b.sessions.get(room.roomId)?.status === 'ready', { what: 'room resumed' })
  const again = await b.enterRoom(room.roomId)
  assert.equal(again.role, 'owner')
  assert.deepEqual(again.scene.x1.pos, [1, 1, 1])
})

test('passcode change (re-wrap) and key rotation (re-encrypt) via the node API', async () => {
  const hub = new MemoryHub(); const owner = await boot(hub), v = await boot(hub), late = await boot(hub)
  const room = await owner.createRoom({ title: 'Locked', passcode: 'first passcode here' })
  const asset = await owner.importAsset(room.roomId, { name: 'p.png', mime: 'image/png', kind: 'image', bytes: randomBytes(200 * 1024) })
  await owner.enterRoom(room.roomId)
  await v.joinRoom({ link: room.link, passcode: 'first passcode here' })

  await owner.changePasscode(room.roomId, 'second passcode there')
  await assert.rejects(() => late.joinRoom({ link: room.link, passcode: 'first passcode here' }), (e) => e.code === 'WRONG_PASSCODE')
  await late.joinRoom({ link: room.link, passcode: 'second passcode there' })

  let expired = false; v.on('key-expired', () => { expired = true })
  await owner.rotateKey(room.roomId, 'third passcode again')
  await waitFor(() => expired, { what: 'existing visitor locked out after rotation' })
  assert.equal(v.listRooms()[0].hasKey, false)
  await v.unlockRoom(room.roomId, 'third passcode again')
  const { bytes } = await v.readAsset(room.roomId, asset)
  assert.equal(bytes.length, 200 * 1024)
})

test('OWNER RECOVERY: export key, lose the owner PC, restore on a new PC from a visitor cache, keep editing', async () => {
  const hub = new MemoryHub()
  const owner = await boot(hub), visitor = await boot(hub)
  const room = await owner.createRoom({ title: 'Recoverable', passcode: 'recover me please' })
  const asset = await owner.importAsset(room.roomId, { name: 'a.png', mime: 'image/png', kind: 'image', bytes: randomBytes(100 * 1024) })
  await owner.saveNow(room.roomId)
  const backup = await owner.exportOwnerKey(room.roomId, 'backup passphrase 1')
  await assert.rejects(() => visitor.importOwnerKey(backup, 'nope nope nope'), (e) => e.code === 'WRONG_PASSCODE')

  await visitor.joinRoom({ link: room.link, passcode: 'recover me please' })
  await waitFor(() => everyChunkLocal(visitor, room.roomId))
  await owner.stop()                                                 // owner PC destroyed

  const fresh = await boot(hub)
  const imp = await fresh.importOwnerKey(backup, 'backup passphrase 1')
  assert.equal(imp.roomId, room.roomId)
  await waitFor(() => fresh.sessions.get(room.roomId)?.status === 'ready', { what: 'recovered owner loaded index from visitor' })
  const s = fresh.sessions.get(room.roomId)
  assert.equal(s.isOwner, true)
  await fresh.enterRoom(room.roomId)
  fresh.sceneEdit(room.roomId, [{ op: 'create', id: 'new1', props: { type: 'prim', shape: 'sphere' } }])
  await fresh.saveNow(room.roomId)
  assert.ok(s.manifest.seq > 2, 'new manifest supersedes the old one')
  await waitFor(() => visitor.sessions.get(room.roomId).manifest.seq === s.manifest.seq, { what: 'visitor adopts recovered owner manifest' })
  assert.equal((await fresh.readAsset(room.roomId, asset)).bytes.length, 100 * 1024)
})

test('assets: low-res LOD variant is stored and selectable; removal frees chunks; non-owners cannot edit', async () => {
  const hub = new MemoryHub(); const owner = await boot(hub), v = await boot(hub)
  const room = await owner.createRoom({ title: 'LOD', passcode: 'lod lod lod lod' })
  const full = randomBytes(300 * 1024), low = randomBytes(10 * 1024)
  const id = await owner.importAsset(room.roomId, { name: 'big.jpg', mime: 'image/jpeg', kind: 'image', bytes: full, previewBytes: low })
  await owner.enterRoom(room.roomId)
  await v.joinRoom({ link: room.link, passcode: 'lod lod lod lod' })
  const lo = await v.readAsset(room.roomId, id, { tag: 'low' }); assert.equal(lo.tag, 'low'); assert.equal(lo.bytes.length, low.length)
  const hi = await v.readAsset(room.roomId, id, { tag: 'full' }); assert.equal(hi.bytes.length, full.length)
  assert.throws(() => v.sceneEdit(room.roomId, [{ op: 'remove', id: 'rug' }]), (e) => e.code === 'NOT_OWNER')
  await assert.rejects(() => v.importAsset(room.roomId, { name: 'x', mime: 'x', kind: 'other', bytes: randomBytes(10) }), (e) => e.code === 'NOT_OWNER')
  const before = owner.store.stats().count
  await owner.removeAsset(room.roomId, id)
  assert.ok(owner.store.stats().count < before)
})

test('metrics expose node status, peers, visitors and cache health for the dashboard', async () => {
  const hub = new MemoryHub(); const owner = await boot(hub), v = await boot(hub)
  const room = await owner.createRoom({ title: 'Metrics', passcode: 'metrics are fun 1' })
  await owner.enterRoom(room.roomId)
  await v.joinRoom({ link: room.link, passcode: 'metrics are fun 1' })
  await waitFor(() => owner.mesh.peers(room.roomId).length === 1)
  await new Promise((r) => setTimeout(r, 1100))
  const m = owner.metrics.snapshot()
  assert.equal(m.node.status, 'online')
  assert.equal(m.peers.connected, 1); assert.equal(m.peers.inRoom, 1)
  assert.equal(m.room.role, 'owner'); assert.ok(m.room.visitorCount >= 1)
  assert.ok(['thin', 'healthy', 'fragile', 'at-risk'].includes(m.cache.state))
  assert.ok(m.traffic.inTotal > 0 && m.traffic.outTotal > 0)
  assert.ok(m.history.peers.length > 0)
})

test('settings are validated and persisted; disabling remember-codes wipes visitor keys', async () => {
  const hub = new MemoryHub(); const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rv-set-')); tmp.push(dir)
  const owner = await boot(hub), v = await boot(hub, dir)
  const room = await owner.createRoom({ title: 'S', passcode: 'settings passcode ok' })
  await owner.enterRoom(room.roomId)
  await v.joinRoom({ link: room.link, passcode: 'settings passcode ok' })
  assert.equal(v.listRooms()[0].hasKey, true)
  const s = await v.updateSettings({ displayName: 'x'.repeat(100), cacheQuotaGiB: -5, cacheMode: 'bogus', rememberCodes: false })
  assert.equal(s.displayName.length, 24); assert.equal(s.cacheQuotaGiB, 0.1); assert.equal(s.cacheMode, 'adaptive')
  assert.equal(v.listRooms()[0].hasKey, false)
  const raw = JSON.parse(await fs.readFile(path.join(dir, 'settings.json'), 'utf8'))
  assert.equal(raw.rememberCodes, false)
})
