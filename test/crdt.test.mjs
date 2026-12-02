import test from 'node:test'
import assert from 'node:assert/strict'
import { SceneDoc } from '../src/shared/scene-crdt.js'

function collect(doc) { const out = []; doc.on('local-update', (b) => out.push(b)); return out }
const shuffle = (a, seed = 1) => { const r = [...a]; let s = seed; for (let i = r.length - 1; i > 0; i--) { s = (s * 1103515245 + 12345) & 0x7fffffff; const j = s % (i + 1);[r[i], r[j]] = [r[j], r[i]] } return r }

test('crdt: local create/set/remove and visible state', () => {
  const d = new SceneDoc('a')
  d.create('lamp1', { type: 'model', pos: [1, 0, 2] })
  d.set('lamp1', { pos: [3, 0, 3] })
  assert.deepEqual(d.get('lamp1'), { type: 'model', pos: [3, 0, 3] })
  d.remove('lamp1')
  assert.equal(d.get('lamp1'), null)
  assert.equal(d.liveCount, 0)
  d.create('lamp1', { type: 'model', pos: [0, 0, 0] })      // resurrect
  assert.deepEqual(d.get('lamp1'), { type: 'model', pos: [0, 0, 0] })
})

test('crdt: replicas converge regardless of delivery order and duplication', () => {
  const owner = new SceneDoc('owner'); const ups = collect(owner)
  owner.create('a', { color: '#fff', pos: [0, 0, 0] })
  owner.create('b', { color: '#000' })
  owner.set('a', { color: '#f00' }); owner.set('a', { pos: [1, 1, 1] }); owner.remove('b'); owner.create('c', { x: 1 })
  const replicas = [1, 2, 3, 4].map((i) => {
    const r = new SceneDoc('r' + i)
    for (const u of shuffle([...ups, ...ups.slice(0, 3)], i)) r.applyRemote(u)   // shuffled + duplicates
    return r
  })
  for (const r of replicas) assert.deepEqual(r.toJSON(), owner.toJSON())
  assert.deepEqual(owner.toJSON(), { a: { color: '#f00', pos: [1, 1, 1] }, c: { x: 1 } })
})

test('crdt: concurrent edits to different fields both survive; same field resolves identically everywhere', () => {
  const base = new SceneDoc('base'); base.create('o', { color: '#000', pos: [0, 0, 0] })
  const snap = base.snapshot()
  const x = new SceneDoc('x'), y = new SceneDoc('y'); x.loadSnapshot(snap); y.loadSnapshot(snap)
  const ux = collect(x), uy = collect(y)
  x.set('o', { color: '#111' }); y.set('o', { color: '#222' }); y.set('o', { pos: [9, 9, 9] })
  for (const u of uy) x.applyRemote(u)
  for (const u of ux) y.applyRemote(u)
  assert.deepEqual(x.toJSON(), y.toJSON())
  assert.deepEqual(x.get('o').pos, [9, 9, 9])
  assert.ok(['#111', '#222'].includes(x.get('o').color))
})

test('crdt: snapshot round trip and late joiner = snapshot + tail', () => {
  const o = new SceneDoc('o'); const ups = collect(o)
  o.create('a', { n: 1 }); const snap = o.snapshot(); o.set('a', { n: 2 }); o.create('b', { n: 3 })
  const late = new SceneDoc('late'); late.loadSnapshot(snap); late.applyRemote(ups[ups.length - 2]); late.applyRemote(ups[ups.length - 1])
  assert.deepEqual(late.toJSON(), o.toJSON())
})

test('crdt: lamport clock advances past remote writes so later local edits win', () => {
  const a = new SceneDoc('a'), b = new SceneDoc('b')
  for (let i = 0; i < 10; i++) a.set('o', { v: i })
  b.loadSnapshot(a.snapshot())
  b.set('o', { v: 'b-wins' })
  a.applyRemote(b.snapshot())
  assert.equal(a.get('o').v, 'b-wins')
})

test('crdt: malformed / hostile input is ignored, limits enforced, batch is a single update', () => {
  const d = new SceneDoc('d')
  for (const bad of ['not json', '{"a":1}', '[{"id":"../x","k":"a","v":1,"c":[1,"x"]}]', '[{"id":"ok","k":"a","v":1,"c":["1","x"]}]', '[null,5]']) {
    assert.equal(d.applyRemote(new TextEncoder().encode(bad)).size, 0)
  }
  assert.equal(d.objs.size, 0)
  const ups = collect(d)
  d.batch((t) => { t.create('a', { p: 1 }); t.create('b', { p: 2 }); t.set('a', { p: 3 }) })
  assert.equal(ups.length, 1)
  assert.deepEqual(d.toJSON(), { a: { p: 3 }, b: { p: 2 } })
})

test('crdt: compact drops tombstones', () => {
  const d = new SceneDoc('d'); d.create('a', { n: 1 }); d.remove('a'); d.compact()
  assert.equal(d.objs.size, 0)
})
