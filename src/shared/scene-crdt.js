// SceneDoc: a state-based/op-based hybrid LWW-Map CRDT.
//
//   doc    := Map<objectId, Map<field, {v, c:[lamport, actorId]}>>
//   op     := { id, k, v, c }            one field write, stamped with a Lamport clock
//   update := op[]                       (JSON bytes on the wire, signed by the owner in SceneLog)
//
// Merge rule per (id, field): the write with the greater clock wins (lamport, then actorId as tiebreak).
// Because the rule is a pure max over a total order, apply() is commutative, associative and idempotent:
// updates can arrive in any order, duplicated, or via any relay peer and every replica converges.
// Deleting an object is just writing field "$del" = true; a later write of "$del" = false resurrects it.
// Pure JS, no Node APIs: the identical file runs in the main process and in the renderer.

export const MAX_OBJECTS = 5000
export const MAX_FIELDS_PER_OBJECT = 40
const DEL = '$del'
const ID_RE = /^[A-Za-z0-9_$-]{1,40}$/
const KEY_RE = /^[A-Za-z0-9_$]{1,24}$/

const cmp = (a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)
const enc = new TextEncoder()
const dec = new TextDecoder()

export class SceneDoc {
  constructor(actor = Math.random().toString(36).slice(2, 10)) {
    this.actor = String(actor)
    this.lamport = 0
    this.objs = new Map()
    this.handlers = {}
  }

  on(evt, fn) { (this.handlers[evt] ??= []).push(fn); return this }
  emit(evt, ...a) { for (const fn of this.handlers[evt] ?? []) fn(...a) }

  // ---------------------------------------------------------------- local edits
  /** Set (merge) fields on an object, creating it if needed. Returns the update bytes (also emitted as 'local-update'). */
  set(id, patch) {
    const ops = []
    for (const [k, v] of Object.entries(patch)) ops.push({ id, k, v, c: [++this.lamport, this.actor] })
    return this._commit(ops)
  }
  /** Create or resurrect an object with a full property set. */
  create(id, props) {
    const ops = Object.entries(props).map(([k, v]) => ({ id, k, v, c: [++this.lamport, this.actor] }))
    ops.push({ id, k: DEL, v: false, c: [++this.lamport, this.actor] })
    return this._commit(ops)
  }
  remove(id) { return this._commit([{ id, k: DEL, v: true, c: [++this.lamport, this.actor] }]) }

  /** Apply several local edits as ONE update (one network message, one undo step). */
  batch(fn) {
    const ops = []
    const api = {
      set: (id, patch) => { for (const [k, v] of Object.entries(patch)) ops.push({ id, k, v, c: [++this.lamport, this.actor] }) },
      create: (id, props) => { for (const [k, v] of Object.entries(props)) ops.push({ id, k, v, c: [++this.lamport, this.actor] }); ops.push({ id, k: DEL, v: false, c: [++this.lamport, this.actor] }) },
      remove: (id) => ops.push({ id, k: DEL, v: true, c: [++this.lamport, this.actor] }),
    }
    fn(api)
    return ops.length ? this._commit(ops) : null
  }

  _commit(ops) {
    const changed = this._apply(ops)
    const bytes = enc.encode(JSON.stringify(ops))
    this.emit('change', changed, true)
    this.emit('local-update', bytes)
    return bytes
  }

  // ---------------------------------------------------------------- remote / merge
  _valid(op) {
    return op && typeof op.id === 'string' && ID_RE.test(op.id) && typeof op.k === 'string' && KEY_RE.test(op.k) &&
      Array.isArray(op.c) && Number.isSafeInteger(op.c[0]) && op.c[0] >= 0 && typeof op.c[1] === 'string' && op.c[1].length <= 24 && 'v' in op
  }

  /** @returns {Set<string>} ids whose visible state may have changed */
  _apply(ops) {
    const changed = new Set()
    for (const op of ops) {
      if (!this._valid(op)) continue
      this.lamport = Math.max(this.lamport, op.c[0])
      let o = this.objs.get(op.id)
      if (!o) {
        if (this.objs.size >= MAX_OBJECTS) continue
        o = new Map(); this.objs.set(op.id, o)
      }
      const cur = o.get(op.k)
      if (cur && cmp(cur.c, op.c) >= 0) continue
      if (!cur && o.size >= MAX_FIELDS_PER_OBJECT) continue
      o.set(op.k, { v: op.v, c: op.c })
      changed.add(op.id)
    }
    return changed
  }

  /** Apply bytes from another replica (a signed-log envelope payload or a snapshot). */
  applyRemote(bytes) {
    let ops
    try { ops = JSON.parse(dec.decode(bytes)) } catch { return new Set() }
    if (!Array.isArray(ops) || ops.length > 20000) return new Set()
    const changed = this._apply(ops)
    if (changed.size) this.emit('change', changed, false)
    return changed
  }

  // ---------------------------------------------------------------- persistence
  snapshot() {
    const ops = []
    for (const [id, o] of this.objs) for (const [k, f] of o) ops.push({ id, k, v: f.v, c: f.c })
    return enc.encode(JSON.stringify(ops))
  }
  loadSnapshot(bytes) { return this.applyRemote(bytes) }

  // ---------------------------------------------------------------- reads
  isLive(id) { const o = this.objs.get(id); return !!o && !o.get(DEL)?.v }

  /** Plain visible state: { id: {field: value} } (deleted objects omitted, "$del" stripped). */
  toJSON() {
    const out = {}
    for (const id of this.objs.keys()) { const v = this.get(id); if (v) out[id] = v }
    return out
  }
  get(id) {
    const o = this.objs.get(id)
    if (!o || o.get(DEL)?.v) return null
    const r = {}
    for (const [k, f] of o) if (k !== DEL) r[k] = f.v
    return r
  }
  get liveCount() { let n = 0; for (const id of this.objs.keys()) if (this.isLive(id)) n++; return n }

  /** Drop tombstoned objects (call before publishing a snapshot). Safe because snapshots reset the log. */
  compact() { for (const [id, o] of this.objs) if (o.get(DEL)?.v) this.objs.delete(id) }
}
