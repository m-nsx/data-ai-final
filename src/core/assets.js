// Chunking + encryption of asset bytes. Each 256 KiB plaintext block is sealed independently,
// so assets can be streamed, resumed, fetched from many peers in parallel and verified per chunk.
import { seal, open, sha256Hex } from './crypto.js'

export const CHUNK_SIZE = 256 * 1024
export const MAX_ASSET_BYTES = 768 * 1024 * 1024
const aad = (roomId) => 'rv-chunk|' + roomId

/** Re-buffer an async iterable of arbitrary byte pieces into exactly CHUNK_SIZE pieces. */
async function* rebuffer(source, size = CHUNK_SIZE) {
  let buf = Buffer.alloc(0)
  for await (const piece of source) {
    buf = buf.length ? Buffer.concat([buf, piece]) : Buffer.from(piece)
    while (buf.length >= size) { yield buf.subarray(0, size); buf = buf.subarray(size) }
  }
  if (buf.length) yield buf
}

/**
 * Encrypt + store an asset. `source` is a Uint8Array or an async iterable of byte pieces (e.g. fs stream).
 * @returns {{chunks:string[], bytes:number}}
 */
export async function ingest(source, { key, roomId, store, maxBytes = MAX_ASSET_BYTES, onProgress }) {
  const iterable = source instanceof Uint8Array ? [source] : source
  const chunks = []
  let bytes = 0
  for await (const plain of rebuffer(iterable)) {
    bytes += plain.length
    if (bytes > maxBytes) throw new Error(`Asset exceeds ${Math.round(maxBytes / 1048576)} MiB limit`)
    const id = await store.put(seal(key, plain, aad(roomId)), { room: roomId })
    chunks.push(id)
    onProgress?.(bytes)
  }
  return { chunks, bytes }
}

/** Read an asset back. `source.fetch(id, {priority})` returns the sealed chunk (local store or network). */
export async function readAsset(chunks, { key, roomId, source, priority = 1, concurrency = 4, onProgress }) {
  const parts = new Array(chunks.length)
  let done = 0, next = 0, got = 0
  const worker = async () => {
    while (next < chunks.length) {
      const i = next++
      const sealed = await source.fetch(chunks[i], { priority })
      parts[i] = open(key, sealed, aad(roomId))
      got += parts[i].length
      onProgress?.(++done, chunks.length, got)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, worker))
  return Buffer.concat(parts)
}

/** Re-encrypt every chunk of a list under a new key (used by key rotation). */
export async function reencrypt(chunks, { oldKey, newKey, roomId, store, source }) {
  const out = []
  for (const id of chunks) {
    const plain = open(oldKey, await source.fetch(id, { priority: 2 }), aad(roomId))
    out.push(await store.put(seal(newKey, plain, aad(roomId)), { room: roomId }))
  }
  return out
}

export { sha256Hex }
