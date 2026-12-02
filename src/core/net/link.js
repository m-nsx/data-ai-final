// A Link wraps one duplex byte stream (a Hyperswarm connection in production, a pair of
// in-memory streams in tests) and gives request/response RPC plus one-way messages.
import { EventEmitter } from 'node:events'
import { encodeFrame, FrameParser } from './framing.js'

export class LinkError extends Error {
  constructor(code, msg) { super(msg ?? code); this.name = 'LinkError'; this.code = code }
}

export class Link extends EventEmitter {
  /**
   * @param {import('node:stream').Duplex} stream
   * @param {{requestTimeoutMs?:number, onBytes?:(dir:'in'|'out', n:number)=>void}} opts
   */
  constructor(stream, { requestTimeoutMs = 15000, onBytes = null } = {}) {
    super()
    this.stream = stream
    this.parser = new FrameParser()
    this.pending = new Map()
    this.nextId = 1
    this.closed = false
    this.bytesIn = 0
    this.bytesOut = 0
    this.timeoutMs = requestTimeoutMs
    this.onBytes = onBytes
    /** @type {null | ((op:string, params:any, bin:Uint8Array|null)=>Promise<{r?:any, bin?:Uint8Array}>)} */
    this.handler = null
    stream.on('data', (d) => this._onData(d))
    stream.on('error', (e) => this._close(e))
    stream.on('close', () => this._close())
    stream.on('end', () => this._close())
  }

  _onData(d) {
    this.bytesIn += d.length
    this.onBytes?.('in', d.length)
    let frames
    try { frames = this.parser.push(d) } catch (e) { return this._close(e) }
    for (const f of frames) {
      const m = f.json
      if (m.t === 'req') this._onRequest(m, f.bin)
      else if (m.t === 'res') this._onResponse(m, f.bin)
      else if (m.t === 'msg') this.emit('message', m, f.bin)
    }
  }

  async _onRequest(m, bin) {
    if (!this.handler) return this._write({ t: 'res', id: m.id, ok: false, err: 'no-handler' })
    try {
      const out = (await this.handler(m.op, m.p ?? {}, bin)) ?? {}
      this._write({ t: 'res', id: m.id, ok: true, r: out.r ?? null }, out.bin)
    } catch (e) {
      this._write({ t: 'res', id: m.id, ok: false, err: String(e?.code ?? e?.message ?? 'error').slice(0, 80) })
    }
  }

  _onResponse(m, bin) {
    const p = this.pending.get(m.id)
    if (!p) return
    this.pending.delete(m.id)
    clearTimeout(p.timer)
    if (m.ok) p.resolve({ r: m.r, bin })
    else p.reject(new LinkError(m.err ?? 'error'))
  }

  _write(obj, bin) {
    if (this.closed) return false
    try {
      const frame = encodeFrame(obj, bin)
      this.bytesOut += frame.length
      this.onBytes?.('out', frame.length)
      return this.stream.write(frame)
    } catch (e) { this._close(e); return false }
  }

  /** Fire-and-forget message. */
  send(msg, bin) { return this._write({ t: 'msg', ...msg }, bin) }

  /** Request/response. Resolves `{r, bin}`; rejects with LinkError (timeout | closed | remote error code). */
  request(op, params = {}, { timeout = this.timeoutMs } = {}) {
    if (this.closed) return Promise.reject(new LinkError('closed'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new LinkError('timeout')) }, timeout)
      this.pending.set(id, { resolve, reject, timer })
      this._write({ t: 'req', id, op, p: params })
    })
  }

  close() { this._close() }

  _close(err) {
    if (this.closed) return
    this.closed = true
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new LinkError('closed')) }
    this.pending.clear()
    try { this.stream.destroy() } catch { /* already gone */ }
    this.emit('close', err)
  }
}
