// Real-time network metrics aggregation for the dashboard.
export class RateMeter {
  constructor(windowMs = 5000) { this.windowMs = windowMs; this.events = []; this.total = 0 }
  add(n) { const t = Date.now(); this.events.push([t, n]); this.total += n; this._trim(t) }
  _trim(t) { const cut = t - this.windowMs; while (this.events.length && this.events[0][0] < cut) this.events.shift() }
  rate() {
    const t = Date.now(); this._trim(t)
    if (!this.events.length) return 0
    const sum = this.events.reduce((a, [, n]) => a + n, 0)
    return sum / (this.windowMs / 1000)
  }
}

export class Metrics {
  constructor({ historyLen = 90 } = {}) {
    this.startedAt = Date.now()
    this.node = { status: 'starting', reachability: 'unknown', peerId: null, detail: '' }
    this.inMeter = new RateMeter()
    this.outMeter = new RateMeter()
    this.providers = new Map()
    this.history = { peers: [], visitors: [], inBps: [], outBps: [], survivable: [] }
    this.historyLen = historyLen
  }

  setNode(patch) { Object.assign(this.node, patch) }
  addIn(n) { this.inMeter.add(n) }
  addOut(n) { this.outMeter.add(n) }
  register(name, fn) { this.providers.set(name, fn) }
  unregister(name) { this.providers.delete(name) }

  snapshot() {
    const out = {
      t: Date.now(),
      node: { ...this.node, uptimeS: Math.round((Date.now() - this.startedAt) / 1000) },
      traffic: { inBps: Math.round(this.inMeter.rate()), outBps: Math.round(this.outMeter.rate()), inTotal: this.inMeter.total, outTotal: this.outMeter.total },
    }
    for (const [name, fn] of this.providers) { try { out[name] = fn() } catch { out[name] = null } }
    out.history = this.history
    return out
  }

  /** Call once per second to feed the sparklines. */
  sample() {
    const s = this.snapshot()
    const push = (k, v) => { const a = this.history[k]; a.push(v); if (a.length > this.historyLen) a.shift() }
    push('peers', s.peers?.connected ?? 0)
    push('visitors', s.room?.visitorCount ?? 0)
    push('inBps', s.traffic.inBps)
    push('outBps', s.traffic.outBps)
    push('survivable', s.cache?.survivablePct ?? 0)
  }
}
