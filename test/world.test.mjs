import test from 'node:test'
import assert from 'node:assert/strict'
import * as THREE from 'three'
import { World } from '../src/renderer/js/world.js'

function makeWorld(assets) {
  const world = Object.create(World.prototype)
  Object.assign(world, {
    state: {},
    objects: new Map(),
    objGroup: new THREE.Group(),
    hooks: { getIndex: () => ({ assets }) },
  })
  return world
}

test('frames are built and images load at the appropriate resolution', async () => {
  const originalDocument = globalThis.document
  globalThis.document = {
    createElement: () => ({
      getContext: () => ({ fillRect() {}, fillText() {}, measureText: () => ({ width: 0 }) }),
    }),
  }
  try {
    const assets = {
      image01: { kind: 'image', variants: [{ tag: 'low' }, { tag: 'full' }] },
      video01: { kind: 'video', variants: [{ tag: 'full' }] },
    }
    const world = makeWorld(assets)
    const reads = []
    world.hooks.readAsset = async (id, tag, priority) => {
      reads.push({ id, tag, priority })
      return { bytes: new Uint8Array([1]), mime: 'image/jpeg', tag }
    }
    world.textures = {
      load: (url, resolve) => resolve(new THREE.Texture({ width: 800, height: 400 })),
    }
    let loading
    world._enqueue = (job) => { loading = job.run() }

    world.applyPatch({
      empty: { type: 'frame', title: 'Empty' },
      image: { type: 'frame', asset: 'image01' },
      video: { type: 'frame', asset: 'video01' },
    })
    assert.ok(world.objects.get('empty').frame)
    assert.equal(world.objects.get('video').media.kind, 'video')
    const entry = world.objects.get('image')
    assert.equal(entry.media.hasLow, true)
    world._lodFrame(entry, entry.media, 10)
    await loading
    assert.equal(entry.media.tag, 'low')
    assert.equal(entry.frame.plane.scale.y, 0.5)
    world._lodFrame(entry, entry.media, 2)
    await loading
    assert.equal(entry.media.tag, 'full')
    assert.deepEqual(reads, [
      { id: 'image01', tag: 'low', priority: 2 },
      { id: 'image01', tag: 'full', priority: 1 },
    ])
  } finally {
    if (originalDocument === undefined) delete globalThis.document
    else globalThis.document = originalDocument
  }
})
