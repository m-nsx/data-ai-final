// Test helpers: in-memory duplex pairs let us run real framed Links / Mesh / RoomSession logic
// between several simulated nodes inside one process.
import { Duplex } from 'node:stream'
import { Mesh } from '../src/core/net/mesh.js'
import { ChunkStore } from '../src/core/chunkstore.js'
import { Metrics } from '../src/core/metrics.js'
import { RoomSession } from '../src/core/room-session.js'
import { createEmptyIndex } from '../src/core/room-index.js'
import { ingest } from '../src/core/assets.js'
import { generateIdentity, roomIdFromPublicKey, randomBytes, createGate, toHex } from '../src/core/crypto.js'

export const FAST_KDF = { N: 2 ** 10, r: 8, p: 1 }

export function duplexPair() {
  let a, b
  a = new Duplex({
    read() {}, write(chunk, _e, cb) { b.push(Buffer.from(chunk)); cb() }, final(cb) { b.push(null); cb() },
    destroy(err, cb) { if (!b.destroyed) b.destroy(); cb(err) },
  })
  b = new Duplex({
    read() {}, write(chunk, _e, cb) { a.push(Buffer.from(chunk)); cb() }, final(cb) { a.push(null); cb() },
    destroy(err, cb) { if (!a.destroyed) a.destroy(); cb(err) },
  })
  return [a, b]
}

const ALL = []
export async function closeAll() { for (const n of ALL.splice(0)) { for (const s of n.sessions) await s.close().catch(() => {}); await n.mesh.close().catch(() => {}) } }

export function makeNode() {
  const id = generateIdentity()
  const selfId = toHex(id.publicKey)
  const metrics = new Metrics()
  const node = { selfId, metrics, mesh: new Mesh({ selfId, metrics }), store: new ChunkStore(), sessions: [] }
  ALL.push(node)
  return node
}

export function connect(a, b) {
  const [s1, s2] = duplexPair()
  a.mesh.addStream(s1, b.selfId)
  b.mesh.addStream(s2, a.selfId)
}

export async function waitFor(fn, { timeout = 8000, every = 20, what = 'condition' } = {}) {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > timeout) throw new Error('timeout waiting for ' + what)
    await new Promise((r) => setTimeout(r, every))
  }
}

export const FAST_CACHE = { bgBytesPerSec: 200 * 1024 * 1024, fetchTimeoutMs: 4000, requestTimeoutMs: 2000 }

export async function createOwnedRoom(node, { passcode = 'correct horse battery', assets = [randomBytes(700 * 1024)], cache = FAST_CACHE } = {}) {
  const owner = generateIdentity()
  const roomId = roomIdFromPublicKey(owner.publicKey)
  const contentKey = randomBytes(32)
  const gate = await createGate({ passcode, contentKey, roomId, epoch: 1, params: FAST_KDF })
  const session = new RoomSession({ roomId, mesh: node.mesh, store: node.store, owner, contentKey, cacheOptions: cache })
  const assetIds = []
  await session.ownerCommit({
    gate, init: createEmptyIndex({ title: 'Test room' }),
    mutate: async (ix, { keys }) => {
      for (const [i, bytes] of assets.entries()) {
        const { chunks, bytes: n } = await ingest(bytes, { key: keys.chunk, roomId, store: node.store })
        const id = 'asset-' + String(i).padStart(3, '0')
        ix.assets[id] = { name: `thing${i}.glb`, mime: 'model/gltf-binary', kind: 'model', variants: [{ tag: 'full', bytes: n, chunks }] }
        assetIds.push(id)
      }
    },
  })
  node.sessions.push(session)
  return { session, roomId, owner, contentKey, assets, assetIds, passcode }
}

export async function joinRoom(node, roomId, passcode, cache = FAST_CACHE) {
  const session = new RoomSession({ roomId, mesh: node.mesh, store: node.store, cacheOptions: cache })
  node.sessions.push(session)
  await session.waitForManifest(5000)
  await session.unlock(passcode)
  await waitFor(() => session.status === 'ready', { what: 'session ready' })
  return session
}

export async function shutdown(...nodes) {
  for (const n of nodes) { for (const s of n.sessions) await s.close(); await n.mesh.close() }
}
