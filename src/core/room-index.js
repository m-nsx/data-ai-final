// The sealed room index: title, asset table, scene snapshot pointer.
// It is encrypted with the room's content key and stored as an ordinary content-addressed chunk.
import { sealJson, openJson } from './crypto.js'

export const MAX_INDEX_BYTES = 3 * 1024 * 1024
export const MAX_ASSETS = 2000
export const MAX_CHUNKS_PER_VARIANT = 20000
const HEX64 = /^[0-9a-f]{64}$/
export const ASSET_ID_RE = /^[A-Za-z0-9_-]{6,40}$/
export const ASSET_KINDS = ['model', 'image', 'video', 'audio', 'other']

export function createEmptyIndex({ title, description = '' }) {
  return { v: 1, title: String(title).slice(0, 80), description: String(description).slice(0, 400),
    createdAt: Date.now(), scene: { rev: 0, chunks: [], bytes: 0 }, assets: {} }
}

function checkChunks(list, what) {
  if (!Array.isArray(list) || list.length > MAX_CHUNKS_PER_VARIANT) throw new Error(`${what}: bad chunk list`)
  for (const c of list) if (!HEX64.test(c)) throw new Error(`${what}: bad chunk id`)
}

export function validateIndex(ix) {
  if (!ix || ix.v !== 1) throw new Error('unsupported index version')
  if (typeof ix.title !== 'string') throw new Error('bad title')
  if (!Number.isSafeInteger(ix.scene?.rev)) throw new Error('bad scene rev')
  checkChunks(ix.scene.chunks, 'scene')
  const ids = Object.keys(ix.assets ?? {})
  if (ids.length > MAX_ASSETS) throw new Error('too many assets')
  for (const id of ids) {
    const a = ix.assets[id]
    if (!ASSET_ID_RE.test(id)) throw new Error('bad asset id')
    if (typeof a.name !== 'string' || !ASSET_KINDS.includes(a.kind) || typeof a.mime !== 'string') throw new Error('bad asset')
    if (!Array.isArray(a.variants) || a.variants.length < 1 || a.variants.length > 4) throw new Error('bad variants')
    for (const v of a.variants) { checkChunks(v.chunks, `asset ${id}`); if (!Number.isSafeInteger(v.bytes)) throw new Error('bad variant size') }
  }
  return ix
}

/** Deterministic, ordered list of every chunk id that makes up a room (index first). */
export function layoutOf(ix, indexId) {
  const seen = new Set([indexId])
  const out = [indexId]
  const add = (id) => { if (!seen.has(id)) { seen.add(id); out.push(id) } }
  ix.scene.chunks.forEach(add)
  for (const id of Object.keys(ix.assets).sort()) for (const v of ix.assets[id].variants) v.chunks.forEach(add)
  return out
}

const aad = (roomId) => 'rv-index|' + roomId
export const sealIndex = (ix, key, roomId) => {
  const blob = sealJson(key, ix, aad(roomId))
  if (blob.length > MAX_INDEX_BYTES) throw new Error('Room is too large (index exceeds limit)')
  return blob
}
export const openIndex = (blob, key, roomId) => validateIndex(openJson(key, blob, aad(roomId)))
