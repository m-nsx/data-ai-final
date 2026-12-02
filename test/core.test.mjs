import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import * as C from '../src/core/crypto.js'
import { createManifest, verifyManifest, canonicalize } from '../src/core/manifest.js'
import { createEmptyIndex, validateIndex, layoutOf, sealIndex, openIndex } from '../src/core/room-index.js'
import { encodeFrame, FrameParser } from '../src/core/net/framing.js'
import { Link } from '../src/core/net/link.js'
import { ChunkStore } from '../src/core/chunkstore.js'
import { ingest, readAsset, CHUNK_SIZE } from '../src/core/assets.js'
import { SceneLog } from '../src/core/scenelog.js'
import { Metrics } from '../src/core/metrics.js'
import { estimateStrength } from '../src/shared/strength.js'
import { duplexPair, FAST_KDF } from './helpers.mjs'

// ------------------------------------------------------------------ crypto
test('identity: room id is deterministic, self-certifying, and signatures verify', () => {
  const id = C.generateIdentity()
  const again = C.identityFromSeed(id.seed)
  assert.deepEqual(again.publicKey, id.publicKey)
  const roomId = C.roomIdFromPublicKey(id.publicKey)
  assert.match(roomId, C.ROOM_ID_RE)
  const sig = C.sign(id, Buffer.from('hello'))
  assert.equal(C.verify(id.publicKey, Buffer.from('hello'), sig), true)
  assert.equal(C.verify(id.publicKey, Buffer.from('hellO'), sig), false)
  assert.equal(C.verify(C.generateIdentity().publicKey, Buffer.from('hello'), sig), false)
})

test('seal/open: round trip, tamper and AAD mismatch are rejected', () => {
  const key = C.randomBytes(32)
  const blob = C.seal(key, Buffer.from('secret'), 'a')
  assert.equal(Buffer.from(C.open(key, blob, 'a')).toString(), 'secret')
  assert.throws(() => C.open(key, blob, 'b'), /decryption failed/)
  const bad = new Uint8Array(blob); bad[20] ^= 1
  assert.throws(() => C.open(key, bad, 'a'), /decryption failed/)
  assert.throws(() => C.open(C.randomBytes(32), blob, 'a'))
})

test('gate: right passcode opens, wrong one throws WrongPasscodeError, epoch/room binding holds', async () => {
  const roomId = 'rv1-' + 'a'.repeat(52)
  const contentKey = C.randomBytes(32)
  const gate = await C.createGate({ passcode: 'open sesame 42', contentKey, roomId, epoch: 1, params: FAST_KDF })
  assert.deepEqual(await C.openGate({ gate, passcode: 'open sesame 42', roomId, epoch: 1 }), contentKey)
  await assert.rejects(() => C.openGate({ gate, passcode: 'open sesame 43', roomId, epoch: 1 }), C.WrongPasscodeError)
  await assert.rejects(() => C.openGate({ gate, passcode: 'open sesame 42', roomId, epoch: 2 }), C.WrongPasscodeError)
  await assert.rejects(() => C.openGate({ gate, passcode: 'open sesame 42', roomId: 'rv1-' + 'b'.repeat(52), epoch: 1 }), C.WrongPasscodeError)
})

test('gate: hostile KDF parameters in a manifest are refused', async () => {
  const roomId = 'rv1-' + 'a'.repeat(52)
  const gate = await C.createGate({ passcode: 'x'.repeat(10), contentKey: C.randomBytes(32), roomId, params: FAST_KDF })
  const evil = { ...gate, kdf: { ...gate.kdf, N: 2 ** 30 } }
  await assert.rejects(() => C.openGate({ gate: evil, passcode: 'x'.repeat(10), roomId }), /unsupported KDF/)
})

test('passphraseSeal: key export round trip (NFKC-normalised)', async () => {
  const id = C.generateIdentity()
  const box = await C.passphraseSeal(id.seed, 'Pässword①', { params: FAST_KDF })
  assert.deepEqual(await C.passphraseOpen(box, 'Pässword1'), id.seed)
  await assert.rejects(() => C.passphraseOpen(box, 'nope'), C.WrongPasscodeError)
})

test('auth proofs bind both nonce and both identities', () => {
  const key = C.randomBytes(32), n = C.randomBytes(16), a = C.randomBytes(32), b = C.randomBytes(32)
  const p = C.authProof(key, n, a, b)
  assert.ok(C.safeEqual(p, C.authProof(key, n, a, b)))
  assert.ok(!C.safeEqual(p, C.authProof(key, n, b, a)))
  assert.ok(!C.safeEqual(p, C.authProof(key, C.randomBytes(16), a, b)))
  assert.ok(!C.safeEqual(p, C.authProof(C.randomBytes(32), n, a, b)))
})

// ------------------------------------------------------------------ manifest + index
async function sampleManifest() {
  const identity = C.generateIdentity()
  const roomId = C.roomIdFromPublicKey(identity.publicKey)
  const gate = await C.createGate({ passcode: 'long enough pass', contentKey: C.randomBytes(32), roomId, params: FAST_KDF })
  const m = createManifest({ identity, seq: 1, gate, indexRef: { id: 'a'.repeat(64), size: 10 } })
  return { identity, roomId, m }
}

test('manifest: valid signature passes; any tampering fails', async () => {
  const { m } = await sampleManifest()
  assert.deepEqual(verifyManifest(m), { ok: true })
  assert.equal(verifyManifest({ ...m, seq: 2 }).ok, false)
  assert.equal(verifyManifest({ ...m, indexRef: { id: 'b'.repeat(64), size: 10 } }).ok, false)
  assert.equal(verifyManifest({ ...m, gate: { ...m.gate, data: 'AAAA' } }).ok, false)
})

test('manifest: re-signing under a different key cannot claim the same room id', async () => {
  const { m } = await sampleManifest()
  const mallory = C.generateIdentity()
  const forged = createManifest({ identity: mallory, seq: 99, gate: m.gate, indexRef: m.indexRef })
  assert.equal(verifyManifest({ ...forged, roomId: m.roomId }).ok, false)
  assert.equal(verifyManifest({ ...forged, owner: m.owner, roomId: m.roomId }).ok, false)
})

test('canonicalize is key-order independent', () => {
  assert.equal(canonicalize({ b: 1, a: [2, { d: 1, c: 2 }] }), canonicalize({ a: [2, { c: 2, d: 1 }], b: 1 }))
})

test('index: seal/open, layout is deterministic and de-duplicated, validation rejects junk', () => {
  const key = C.randomBytes(32)
  const h = (c) => c.repeat(64)
  const ix = createEmptyIndex({ title: 'Hi' })
  ix.scene = { rev: 1, chunks: [h('1'), h('2')], bytes: 5 }
  ix.assets.zzz999 = { name: 'z', mime: 'image/png', kind: 'image', variants: [{ tag: 'full', bytes: 1, chunks: [h('3'), h('2')] }] }
  ix.assets.aaa111 = { name: 'a', mime: 'image/png', kind: 'image', variants: [{ tag: 'full', bytes: 1, chunks: [h('4')] }] }
  assert.deepEqual(layoutOf(ix, h('0')), [h('0'), h('1'), h('2'), h('4'), h('3')])
  const roomId = 'rv1-' + 'a'.repeat(52)
  assert.deepEqual(openIndex(sealIndex(ix, key, roomId), key, roomId), ix)
  assert.throws(() => openIndex(sealIndex(ix, key, roomId), key, 'rv1-' + 'b'.repeat(52)))
  assert.throws(() => validateIndex({ v: 1, title: 'x', scene: { rev: 0, chunks: ['nothex'] }, assets: {} }))
})

// ------------------------------------------------------------------ framing + link
test('framing: byte-by-byte delivery and mixed JSON/binary frames', () => {
  const bin = C.randomBytes(1000)
  const wire = Buffer.concat([encodeFrame({ a: 1 }), encodeFrame({ b: 'x' }, bin), encodeFrame({ c: [1, 2] })])
  const p = new FrameParser(); const out = []
  for (const byte of wire) out.push(...p.push(Buffer.from([byte])))
  assert.equal(out.length, 3)
  assert.deepEqual(out[0].json, { a: 1 })
  assert.deepEqual(out[1].bin, bin)
  assert.deepEqual(out[2].json, { c: [1, 2] })
})

test('framing: oversize / corrupt frames throw', () => {
  const p = new FrameParser(1024)
  assert.throws(() => p.push(Buffer.from([0, 0, 255, 255, 1])))
  assert.throws(() => new FrameParser().push(Buffer.from([0, 0, 0, 2, 9, 0])))
})

test('link: request/response with binary, remote errors, timeouts, and close rejection', async () => {
  const [sa, sb] = duplexPair()
  const a = new Link(sa, { requestTimeoutMs: 300 }), b = new Link(sb)
  b.handler = async (op, p) => {
    if (op === 'echo') return { r: p, bin: new Uint8Array([1, 2, 3]) }
    if (op === 'boom') throw Object.assign(new Error('x'), { code: 'not-found' })
    if (op === 'slow') return new Promise(() => {})
    return {}
  }
  const r = await a.request('echo', { hi: 1 })
  assert.deepEqual(r.r, { hi: 1 }); assert.deepEqual([...r.bin], [1, 2, 3])
  await assert.rejects(() => a.request('boom'), (e) => e.code === 'not-found')
  await assert.rejects(() => a.request('slow', {}, { timeout: 100 }), (e) => e.code === 'timeout')
  const pending = a.request('slow', {}, { timeout: 5000 })
  b.close()
  await assert.rejects(pending, (e) => e.code === 'closed')
})

test('link: garbage bytes close the link', async () => {
  const s = new PassThrough()
  const l = new Link(s)
  const closed = new Promise((r) => l.once('close', r))
  s.write(Buffer.from([255, 255, 255, 255, 1, 2, 3]))
  await closed
  assert.equal(l.closed, true)
})

// ------------------------------------------------------------------ chunk store
test('chunkstore: verified put rejects wrong hash; get/has/delete work', async () => {
  const s = new ChunkStore()
  const id = await s.put(Buffer.from('abc'))
  assert.ok(s.has(id)); assert.equal(Buffer.from(await s.get(id)).toString(), 'abc')
  await assert.rejects(() => s.putVerified('0'.repeat(64), Buffer.from('abc')), /hash mismatch/)
  await s.delete(id); assert.equal(await s.get(id), null)
})

test('chunkstore: LRU eviction respects quota and pinned rooms', async () => {
  const s = new ChunkStore({ quotaBytes: 3000 })
  const mk = (n) => Buffer.alloc(1000, n)
  const a = await s.put(mk(1), { room: 'pinned' }); s.pinRoom('pinned')
  const b = await s.put(mk(2), { room: 'other' })
  await new Promise((r) => setTimeout(r, 5))
  const c = await s.put(mk(3), { room: 'other' })
  await new Promise((r) => setTimeout(r, 5))
  await s.get(b)                               // b is now more recently used than c
  const d = await s.put(mk(4), { room: 'other' })
  assert.ok(s.has(a), 'pinned chunk survives')
  assert.ok(!s.has(c), 'least-recently-used unpinned chunk evicted')
  assert.ok(s.has(b) && s.has(d))
  assert.ok(s.bytes <= 3000)
})

test('chunkstore: on-disk persistence survives restart, index rebuilt if lost', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rv-store-'))
  const s1 = await new ChunkStore({ dir }).init()
  const id = await s1.put(Buffer.from('persist me'), { room: 'r1' })
  await s1.flush()
  const s2 = await new ChunkStore({ dir }).init()
  assert.equal(Buffer.from(await s2.get(id)).toString(), 'persist me')
  await fs.rm(path.join(dir, 'index.json'))
  const s3 = await new ChunkStore({ dir }).init()
  assert.ok(s3.has(id))
  await fs.rm(dir, { recursive: true, force: true })
})

// ------------------------------------------------------------------ assets
test('assets: stream ingest re-buffers to chunk size, round-trips, and is encrypted at rest', async () => {
  const store = new ChunkStore(); const key = C.randomBytes(32); const roomId = 'rv1-' + 'c'.repeat(52)
  const data = C.randomBytes(CHUNK_SIZE * 2 + 12345)
  async function* pieces() { for (let i = 0; i < data.length; i += 70000) yield data.subarray(i, i + 70000) }
  const { chunks, bytes } = await ingest(pieces(), { key, roomId, store })
  assert.equal(bytes, data.length); assert.equal(chunks.length, 3)
  const source = { fetch: async (id) => store.get(id) }
  assert.deepEqual(new Uint8Array(await readAsset(chunks, { key, roomId, source })), data)
  const raw = await store.get(chunks[0])
  assert.equal(Buffer.from(raw).includes(Buffer.from(data.subarray(0, 64))), false)
  await assert.rejects(() => readAsset(chunks, { key: C.randomBytes(32), roomId, source }), /decryption failed/)
})

test('assets: size limit is enforced', async () => {
  await assert.rejects(() => ingest(C.randomBytes(5000), { key: C.randomBytes(32), roomId: 'r', store: new ChunkStore(), maxBytes: 1000 }), /exceeds/)
})

// ------------------------------------------------------------------ scene log
test('scenelog: only owner-signed envelopes for the current base are accepted', () => {
  const owner = C.generateIdentity(), mallory = C.generateIdentity()
  const roomId = C.roomIdFromPublicKey(owner.publicKey)
  const log = new SceneLog({ roomId, ownerPub: owner.publicKey }); log.reset(4)
  const good = SceneLog.make(owner, roomId, 4, Buffer.from('update-1'))
  assert.deepEqual(Buffer.from(log.add(good).update).toString(), 'update-1')
  assert.equal(log.add(good).isNew, false, 'duplicates are idempotent')
  assert.equal(log.add(SceneLog.make(mallory, roomId, 4, Buffer.from('evil'))), null)
  assert.equal(log.add(SceneLog.make(owner, roomId, 3, Buffer.from('stale'))), null)
  assert.equal(log.add({ ...good, u: Buffer.from('tampered').toString('base64url') }), null)
  assert.equal(log.size, 1)
})

// ------------------------------------------------------------------ misc
test('metrics: snapshot merges providers and history stays bounded', () => {
  const m = new Metrics({ historyLen: 3 })
  m.register('peers', () => ({ connected: 4 })); m.register('room', () => ({ visitorCount: 2 }))
  m.register('cache', () => { throw new Error('provider failure must not break the dashboard') })
  m.addIn(1000)
  for (let i = 0; i < 6; i++) m.sample()
  const s = m.snapshot()
  assert.equal(s.peers.connected, 4); assert.equal(s.cache, null)
  assert.equal(s.history.peers.length, 3); assert.ok(s.traffic.inBps > 0)
})

test('strength estimator ranks obvious cases sensibly', () => {
  assert.equal(estimateStrength('').score, 0)
  assert.ok(estimateStrength('password1').score <= 2)
  assert.ok(estimateStrength('aaaaaaaa').score <= 1)
  assert.ok(estimateStrength('purple elephants quietly juggle lanterns').score >= 3)
  assert.equal(estimateStrength('short').ok, false)
})
