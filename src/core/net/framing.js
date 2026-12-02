// Length-prefixed framing used on every peer connection (works on any duplex byte stream).
//   frame := u32be(len) | kind(1) | body        len counts kind+body
//   kind 1: JSON            body = utf8 JSON
//   kind 2: JSON + binary   body = u32be(jsonLen) | JSON | raw bytes
export const MAX_FRAME = 4 * 1024 * 1024
const KIND_JSON = 1
const KIND_BIN = 2

export function encodeFrame(obj, bin) {
  const json = Buffer.from(JSON.stringify(obj))
  if (!bin) {
    const out = Buffer.allocUnsafe(5 + json.length)
    out.writeUInt32BE(1 + json.length, 0)
    out[4] = KIND_JSON
    json.copy(out, 5)
    return out
  }
  const b = Buffer.from(bin.buffer, bin.byteOffset, bin.byteLength)
  const out = Buffer.allocUnsafe(9 + json.length + b.length)
  out.writeUInt32BE(5 + json.length + b.length, 0)
  out[4] = KIND_BIN
  out.writeUInt32BE(json.length, 5)
  json.copy(out, 9)
  b.copy(out, 9 + json.length)
  return out
}

export class FrameParser {
  constructor(max = MAX_FRAME) { this.buf = Buffer.alloc(0); this.max = max }

  /** Feed bytes, get back zero or more complete `{json, bin}` frames. Throws on protocol violations. */
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk)
    const frames = []
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0)
      if (len < 1 || len > this.max) throw new Error('bad frame length')
      if (this.buf.length < 4 + len) break
      const kind = this.buf[4]
      const body = this.buf.subarray(5, 4 + len)
      if (kind === KIND_JSON) {
        frames.push({ json: JSON.parse(body.toString('utf8')), bin: null })
      } else if (kind === KIND_BIN) {
        if (body.length < 4) throw new Error('bad frame')
        const jl = body.readUInt32BE(0)
        if (jl > body.length - 4) throw new Error('bad frame')
        frames.push({ json: JSON.parse(body.subarray(4, 4 + jl).toString('utf8')), bin: new Uint8Array(body.subarray(4 + jl)) })
      } else throw new Error('bad frame kind')
      this.buf = this.buf.subarray(4 + len)
    }
    return frames
  }
}
