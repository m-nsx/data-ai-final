// The 3D world: renders the room from the shared scene state (id -> props) and streams assets by proximity.
//
// State is a plain map  { [id]: props }  produced by the CRDT in the main process. The world never mutates state itself:
// the editor sends edits to the main process, and patches come back through applyPatch(). One source of truth.
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { PointerLockControls } from 'three/addons/controls/PointerLockControls.js'

// ---------------------------------------------------------------- sanitizers (scene data is untrusted input)
const num = (v, d, lo = -1e4, hi = 1e4) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d)
const vec = (v, d, lo, hi) => (Array.isArray(v) && v.length === 3 ? v.map((x, i) => num(x, d[i], lo, hi)) : d)
const hex = (v, d) => (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v : d)
const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '')
const assetId = (v) => (typeof v === 'string' && /^[A-Za-z0-9_-]{6,40}$/.test(v) ? v : null)

export const SHAPES = ['box', 'sphere', 'cylinder', 'cone', 'torus']
const MAX_LIGHTS = 8
const EYE = 1.65
const RADIUS = 0.35

function disposeTree(root) {
  root.traverse((o) => {
    o.geometry?.dispose?.()
    const mats = Array.isArray(o.material) ? o.material : o.material ? [o.material] : []
    for (const m of mats) { for (const k of Object.keys(m)) if (m[k]?.isTexture) { m[k].image?.close?.(); m[k].dispose() } m.dispose() }
  })
}

function textTexture(text, { color = '#ffffff', bg = null, w = 1024, h = 256, pad = 24, weight = 700, align = 'center' } = {}) {
  const c = document.createElement('canvas'); c.width = w; c.height = h
  const g = c.getContext('2d')
  if (bg) { g.fillStyle = bg; g.fillRect(0, 0, w, h) }
  g.fillStyle = color; g.textBaseline = 'middle'; g.textAlign = align
  // shrink to fit, wrapping onto up to 4 lines
  let size = h * 0.5, lines = []
  for (; size > 18; size -= 4) {
    g.font = `${weight} ${size}px system-ui, "Segoe UI", sans-serif`
    lines = wrap(g, text, w - pad * 2)
    if (lines.length * size * 1.15 <= h - pad && lines.length <= 4) break
  }
  const lh = size * 1.15, y0 = h / 2 - ((lines.length - 1) * lh) / 2
  lines.forEach((ln, i) => g.fillText(ln, align === 'center' ? w / 2 : pad, y0 + i * lh))
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4
  return t
}
function wrap(g, text, maxW) {
  const words = String(text).split(/\s+/); const lines = []; let cur = ''
  for (const w of words) { const t = cur ? cur + ' ' + w : w; if (g.measureText(t).width > maxW && cur) { lines.push(cur); cur = w } else cur = t }
  if (cur) lines.push(cur)
  return lines.length ? lines : ['']
}

export class World {
  /**
   * @param {HTMLElement} container
   * @param {{ readAsset:(assetId:string, tag:string, priority:number)=>Promise<{bytes:Uint8Array,mime:string,tag:string}>,
   *           getIndex:()=>any, onHover?:Function, onActivate?:Function, onStream?:Function, onPresence?:Function, onWarn?:Function, onError?:Function }} hooks
   */
  constructor(container, hooks) {
    this.hooks = hooks
    this.container = container
    this.state = {}                 // id -> props (sanitized view is derived when building)
    this.objects = new Map()        // id -> {id, props, root, interact, disposeFn, media, colliders}
    this.avatars = new Map()
    this.colliders = new Map()      // id -> Box3
    this.mode = 'walk'
    this.keys = new Set()
    this.vel = new THREE.Vector3()
    this.hover = null
    this.editorHelpers = []
    this.lightCount = 0
    this.disposed = false
    this.room = { w: 14, d: 14, h: 4, floor: '#2b3040', wall: '#3b4358', sky: '#0e1220', ambient: 0.85, spawn: [0, 0, 5] }
    this.stream = { queue: [], active: 0, max: 3 }
    this.textures = new THREE.TextureLoader()
    this.gltf = new GLTFLoader()
    this.listener = new THREE.AudioListener()

    const r = (this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' }))
    this.pixelRatio = Math.min(window.devicePixelRatio || 1, 2)
    r.setPixelRatio(this.pixelRatio)
    r.shadowMap.enabled = true; r.shadowMap.type = THREE.PCFSoftShadowMap
    r.outputColorSpace = THREE.SRGBColorSpace
    r.toneMapping = THREE.ACESFilmicToneMapping
    container.append(r.domElement)
    r.domElement.tabIndex = 0

    this.scene = new THREE.Scene()
    this.camera = new THREE.PerspectiveCamera(70, 1, 0.05, 200)
    this.camera.add(this.listener)
    this.scene.add(this.camera)
    this.roomGroup = new THREE.Group(); this.scene.add(this.roomGroup)
    this.objGroup = new THREE.Group(); this.scene.add(this.objGroup)
    this.avatarGroup = new THREE.Group(); this.scene.add(this.avatarGroup)
    this.hemi = new THREE.HemisphereLight(0xffffff, 0x445066, 0.8); this.scene.add(this.hemi)
    this.sun = new THREE.DirectionalLight(0xffffff, 1.0)
    this.sun.position.set(6, 12, 8); this.sun.castShadow = true
    this.sun.shadow.mapSize.set(2048, 2048); Object.assign(this.sun.shadow.camera, { left: -14, right: 14, top: 14, bottom: -14, near: 1, far: 40 }); this.sun.shadow.bias = -0.0004
    this.scene.add(this.sun)

    this.look = new PointerLockControls(this.camera, r.domElement)
    this.look.addEventListener('lock', () => this.hooks.onLock?.(true))
    this.look.addEventListener('unlock', () => this.hooks.onLock?.(false))
    this.camera.position.set(0, EYE, 5)

    this.ray = new THREE.Raycaster(); this.ray.far = 14
    this._bind()
    this._resize()
    this.ro = new ResizeObserver(() => this._resize()); this.ro.observe(container)
    this.clock = new THREE.Clock()
    this.fpsEma = 60; this.lowFpsFor = 0; this.lastLod = 0; this.lastPresence = 0; this.lastSent = { x: 1e9, z: 1e9, r: 1e9 }
    r.setAnimationLoop(() => this._frame())
    this.buildRoom()
  }

  // ================================================================= input
  _bind() {
    const el = this.renderer.domElement
    this._kd = (e) => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return
      this.keys.add(e.code)
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code) && this.mode === 'walk') e.preventDefault()
    }
    this._ku = (e) => this.keys.delete(e.code)
    this._blur = () => this.keys.clear()
    addEventListener('keydown', this._kd); addEventListener('keyup', this._ku); addEventListener('blur', this._blur)
    el.addEventListener('click', () => {
      if (this.mode !== 'walk') return
      if (!this.look.isLocked) { this.look.lock(); return }
      if (this.hover) this._activate(this.hover)
    })
    el.addEventListener('pointermove', (e) => { this._pointer = { x: e.clientX, y: e.clientY } })
  }

  setMode(mode) {
    this.mode = mode
    if (mode !== 'walk' && this.look.isLocked) this.look.unlock()
    this.setEditorHelpersVisible(mode === 'edit')
    this.keys.clear(); this.vel.set(0, 0, 0)
    this.setHover(null)
  }

  setEditorHelpersVisible(v) { for (const o of this.editorHelpers) o.visible = v }

  // ================================================================= room shell
  buildRoom(p = {}) {
    const r = this.room = {
      w: num(p.w, this.room.w, 4, 60), d: num(p.d, this.room.d, 4, 60), h: num(p.h, this.room.h, 2.4, 12),
      floor: hex(p.floor, this.room.floor), wall: hex(p.wall, this.room.wall), sky: hex(p.sky, this.room.sky),
      ambient: num(p.ambient, this.room.ambient, 0, 3), spawn: vec(p.spawn, this.room.spawn, -60, 60),
    }
    for (const c of [...this.roomGroup.children]) { this.roomGroup.remove(c); disposeTree(c) }
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(r.w, r.d), new THREE.MeshStandardMaterial({ color: r.floor, roughness: 0.85 }))
    floor.rotation.x = -Math.PI / 2; floor.receiveShadow = true; floor.userData.floor = true
    const grid = new THREE.GridHelper(Math.max(r.w, r.d), Math.max(r.w, r.d), 0xffffff, 0xffffff); grid.material.opacity = 0.05; grid.material.transparent = true; grid.position.y = 0.003
    const wallMat = new THREE.MeshStandardMaterial({ color: r.wall, roughness: 0.95 })
    const t = 0.2, mk = (w, h, d, x, y, z) => { const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), wallMat); m.position.set(x, y, z); m.receiveShadow = true; m.castShadow = true; return m }
    this.roomGroup.add(floor, grid,
      mk(r.w + t * 2, r.h, t, 0, r.h / 2, -r.d / 2 - t / 2), mk(r.w + t * 2, r.h, t, 0, r.h / 2, r.d / 2 + t / 2),
      mk(t, r.h, r.d, -r.w / 2 - t / 2, r.h / 2, 0), mk(t, r.h, r.d, r.w / 2 + t / 2, r.h / 2, 0))
    // spawn marker (editor only)
    const spawn = new THREE.Mesh(new THREE.RingGeometry(0.3, 0.38, 32), new THREE.MeshBasicMaterial({ color: 0x7aa2ff, side: THREE.DoubleSide }))
    spawn.rotation.x = -Math.PI / 2; spawn.position.set(r.spawn[0], 0.02, r.spawn[2]); spawn.visible = this.mode === 'edit'
    this.roomGroup.add(spawn); this.editorHelpers = this.editorHelpers.filter((o) => o.parent).concat(spawn)
    this.scene.background = new THREE.Color(r.sky)
    this.scene.fog = new THREE.Fog(r.sky, Math.max(r.w, r.d) * 1.2, Math.max(r.w, r.d) * 4)
    this.hemi.intensity = 0.55 * r.ambient; this.sun.intensity = 0.7 * r.ambient
    Object.assign(this.sun.shadow.camera, { left: -r.w, right: r.w, top: r.d, bottom: -r.d }); this.sun.shadow.camera.updateProjectionMatrix()
  }

  resetToSpawn() {
    const s = this.room.spawn
    this.camera.position.set(s[0], EYE, s[2]); this.camera.rotation.set(0, 0, 0, 'YXZ')
    this.camera.lookAt(s[0], EYE, s[2] - 5)
  }

  // ================================================================= state -> objects
  setState(all) {
    for (const id of [...this.objects.keys()]) this._remove(id)
    this.state = {}
    this.applyPatch(all)
  }

  applyPatch(patch) {
    for (const [id, props] of Object.entries(patch)) {
      if (id === '$room') { if (props) { this.state[id] = props; this.buildRoom(props); this._rebuildColliders() } continue }
      if (!props) { delete this.state[id]; this._remove(id); continue }
      const prev = this.state[id]
      this.state[id] = props
      const ex = this.objects.get(id)
      if (!ex) { this._build(id, props); continue }
      if (prev && this._onlyTransform(prev, props)) this._applyTransform(ex, props)
      else { this._remove(id); this._build(id, props) }
    }
  }

  _onlyTransform(a, b) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    for (const k of keys) if (!['pos', 'rot', 'scale'].includes(k) && JSON.stringify(a[k]) !== JSON.stringify(b[k])) return false
    return true
  }

  _applyTransform(entry, p) {
    const pos = vec(p.pos, [0, 0, 0], -500, 500), rot = vec(p.rot, [0, 0, 0], -100, 100), sc = vec(p.scale, [1, 1, 1], 0.01, 100)
    entry.root.position.set(...pos); entry.root.rotation.set(...rot); entry.root.scale.set(...sc)
    entry.props = p
    this._updateCollider(entry)
  }

  /** Editor drags call this for instant feedback before the edit round-trips through the CRDT. */
  previewTransform(id, patch) { const e = this.objects.get(id); if (e) this._applyTransform(e, { ...e.props, ...patch }) }

  _remove(id) {
    const e = this.objects.get(id); if (!e) return
    e.cancelled = true
    e.dispose?.()
    this.objGroup.remove(e.root); disposeTree(e.root)
    if (e.isLight) this.lightCount--
    this.editorHelpers = this.editorHelpers.filter((o) => !e.root.getObjectById(o.id))
    this.colliders.delete(id); this.objects.delete(id)
    if (this.hover?.id === id) this.setHover(null)
  }

  _build(id, p) {
    const root = new THREE.Group(); root.userData.id = id
    const entry = { id, props: p, root, interact: null, dispose: null, cancelled: false }
    const type = str(p.type, 12)
    const builders = { prim: this._prim, light: this._light, text: this._text, frame: this._buildFrame, model: this._model, link: this._link, speaker: this._speaker, note: this._note }
    const b = builders[type]
    if (!b) return
    b.call(this, entry, p)
    this.objGroup.add(root)
    this.objects.set(id, entry)
    this._applyTransform(entry, p)
  }

  // ---------------------------------------------------------------- builders
  _prim(e, p) {
    const color = hex(p.color, '#9aa7c7')
    const geos = { box: () => new THREE.BoxGeometry(1, 1, 1), sphere: () => new THREE.SphereGeometry(0.5, 32, 20), cylinder: () => new THREE.CylinderGeometry(0.5, 0.5, 1, 32), cone: () => new THREE.ConeGeometry(0.5, 1, 32), torus: () => new THREE.TorusGeometry(0.35, 0.15, 16, 40) }
    const shape = SHAPES.includes(p.shape) ? p.shape : 'box'
    const m = new THREE.Mesh(geos[shape](), new THREE.MeshStandardMaterial({ color, roughness: num(p.rough, 0.6, 0, 1), metalness: num(p.metal, 0.05, 0, 1) }))
    m.castShadow = true; m.receiveShadow = true
    e.root.add(m); e.solid = true
  }

  _light(e, p) {
    e.isLight = true
    const color = hex(p.color, '#ffe2b0')
    const marker = new THREE.Mesh(new THREE.SphereGeometry(0.12, 16, 12), new THREE.MeshBasicMaterial({ color }))
    marker.userData.editorOnly = true; marker.visible = this.mode === 'edit'; this.editorHelpers.push(marker)
    const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.06, 12, 8), new THREE.MeshBasicMaterial({ color }))
    e.root.add(marker, bulb)
    if (this.lightCount < MAX_LIGHTS) {
      this.lightCount++
      e.root.add(new THREE.PointLight(color, num(p.intensity, 12, 0, 200), num(p.dist, 12, 1, 60), 2))
    } else { e.inactiveLight = true; this.hooks.onWarn?.(`Only ${MAX_LIGHTS} lights are rendered at once; extra lights are ignored.`); this.lightCount++ }
  }

  _text(e, p) {
    const t = textTexture(str(p.text, 160) || 'Text', { color: hex(p.color, '#ffffff') })
    const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 0.25), new THREE.MeshBasicMaterial({ map: t, transparent: true, side: THREE.DoubleSide, depthWrite: false }))
    e.root.add(m)
  }

  _note(e, p) {
    const text = str(p.text, 600) || 'Note'
    const m = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.5), new THREE.MeshBasicMaterial({ map: textTexture(text.slice(0, 120), { color: '#3a2f10', bg: '#ffe98a', w: 512, h: 512, weight: 600, pad: 36 }), side: THREE.DoubleSide }))
    e.root.add(m); e.interact = { kind: 'note', label: 'Read note', text }
  }

  _link(e, p) {
    const color = hex(p.color, '#7aa2ff'), label = str(p.label, 60) || 'Link'
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.35, 0.04, 12, 40), new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 1.4 }))
    const core = new THREE.Mesh(new THREE.IcosahedronGeometry(0.16, 1), new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.9, roughness: 0.3 }))
    const tag = new THREE.Mesh(new THREE.PlaneGeometry(1, 0.25), new THREE.MeshBasicMaterial({ map: textTexture(label, { color: '#ffffff' }), transparent: true, depthWrite: false }))
    tag.position.y = 0.62
    e.root.add(ring, core, tag)
    e.spin = [ring, core]; e.billboard = [tag]
    e.interact = { kind: 'link', label: label, url: str(p.url, 500) }
  }

  _speaker(e, p) {
    const body = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.6, 0.35), new THREE.MeshStandardMaterial({ color: '#1b1f2b', roughness: 0.5 }))
    const cone = new THREE.Mesh(new THREE.CircleGeometry(0.13, 24), new THREE.MeshStandardMaterial({ color: '#555d73' })); cone.position.set(0, 0.05, 0.176)
    body.castShadow = true; e.root.add(body, cone)
    e.interact = { kind: 'speaker', label: 'Play / pause audio' }
    const id = assetId(p.asset); if (!id) return
    e.media = { assetId: id, state: 'idle', playing: false, audio: null }
  }

  _buildFrame(e, p) {
    const sx = 1, sy = 1
    const border = new THREE.Mesh(new THREE.BoxGeometry(1.06, 1.06, 0.05), new THREE.MeshStandardMaterial({ color: hex(p.border, '#15171f'), roughness: 0.4 }))
    border.position.z = -0.03; border.castShadow = true
    const mat = new THREE.MeshBasicMaterial({ map: textTexture(str(p.title, 80) || 'Empty frame', { color: '#9fb0d8', bg: '#10141f', w: 512, h: 512 }), toneMapped: false })
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(sx, sy), mat)
    e.root.add(border, plane)
    e.frame = { plane, border, mat }
    const url = str(p.url, 500)
    if (url) e.interact = { kind: 'link', label: str(p.title, 60) || 'Open link', url }
    const id = assetId(p.asset); if (!id) return
    const a = this.hooks.getIndex?.()?.assets?.[id]
    e.media = { assetId: id, kind: a?.kind ?? 'image', state: 'idle', tag: null, hasLow: !!a?.variants?.some((v) => v.tag === 'low'), video: null }
    if (a?.kind === 'video') e.interact = { kind: 'video', label: 'Toggle sound', url }
  }

  _model(e, p) {
    const id = assetId(p.asset)
    const ph = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0x7aa2ff, wireframe: true, transparent: true, opacity: 0.55 }))
    ph.position.y = 0.5; e.root.add(ph); e.placeholder = ph; e.solid = true
    e.media = id ? { assetId: id, kind: 'model', state: 'idle', content: null } : null
    if (!id) ph.material.color.set(0xff6b6b)
  }

  /** The asset table changed (import, removal, key rotation): rebuild objects whose media was missing or failed. */
  refreshAssets() {
    const idx = this.hooks.getIndex?.()?.assets ?? {}
    for (const [id, e] of [...this.objects.entries()]) {
      const a = e.props.asset; if (!a) continue
      const missing = !e.media || e.media.state === 'error' || (e.props.type === 'frame' && e.media.kind !== idx[a]?.kind)
      if (missing && idx[a]) { const p = e.props; this._remove(id); this._build(id, p) }
    }
  }

  // ================================================================= asset streaming (proximity + priority + LOD)
  _enqueue(job) { this.stream.queue.push(job); this.stream.queue.sort((a, b) => a.prio - b.prio); this._pump() }
  _pump() {
    while (this.stream.active < this.stream.max && this.stream.queue.length) {
      const job = this.stream.queue.shift()
      if (job.entry.cancelled) continue
      this.stream.active++
      this._emitStream()
      job.run().catch(() => {}).finally(() => { this.stream.active--; this._emitStream(); this._pump() })
    }
  }
  _emitStream() { this.hooks.onStream?.({ active: this.stream.active, queued: this.stream.queue.length }) }

  _dist(entry) { return this.camera.position.distanceTo(entry.root.position) }

  _lodTick() {
    for (const e of this.objects.values()) {
      const m = e.media; if (!m) continue
      const d = this._dist(e)
      if (e.props.type === 'model') this._lodModel(e, m, d)
      else if (e.props.type === 'frame') this._lodFrame(e, m, d)
      else if (e.props.type === 'speaker') this._lodSpeaker(e, m, d)
    }
  }

  _lodModel(e, m, d) {
    if (m.state === 'idle' && d < 18) { m.state = 'loading'; this._enqueue({ entry: e, prio: d, run: () => this._loadModel(e, m) }) }
    else if (m.state === 'ready' && d > 34) { this._unloadModel(e, m) }
  }

  async _loadModel(e, m) {
    try {
      const { bytes } = await this.hooks.readAsset(m.assetId, 'full', 1)
      if (e.cancelled) return
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
      const gltf = await new Promise((res, rej) => this.gltf.parse(ab, '', res, rej))
      if (e.cancelled) { disposeTree(gltf.scene); return }
      const obj = gltf.scene
      const box = new THREE.Box3().setFromObject(obj), size = box.getSize(new THREE.Vector3()), ctr = box.getCenter(new THREE.Vector3())
      const k = 1 / Math.max(size.x, size.y, size.z, 1e-4)             // normalise: longest side = 1m, then user `scale` multiplies
      const holder = new THREE.Group(); obj.position.sub(ctr); obj.position.y += size.y / 2; holder.add(obj); holder.scale.setScalar(k)
      obj.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true } })
      e.root.remove(e.placeholder); disposeTree(e.placeholder); e.placeholder = null
      e.root.add(holder); m.content = holder; m.state = 'ready'
      this._updateCollider(e)
    } catch (err) {
      m.state = 'error'; e.placeholder?.material.color.set(0xff6b6b)
    }
  }

  _unloadModel(e, m) {
    if (!m.content) return
    e.root.remove(m.content); disposeTree(m.content); m.content = null; m.state = 'idle'
    const ph = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0x7aa2ff, wireframe: true, transparent: true, opacity: 0.55 }))
    ph.position.y = 0.5; e.root.add(ph); e.placeholder = ph
  }

  _lodFrame(e, m, d) {
    if (m.kind === 'video') {
      if (m.state === 'idle' && d < 12) { m.state = 'loading'; this._enqueue({ entry: e, prio: d, run: () => this._loadVideo(e, m) }) }
      else if (m.state === 'ready' && m.video) { if (d > 22 && !m.video.paused) m.video.pause(); else if (d <= 22 && m.video.paused && !m.userPaused) m.video.play().catch(() => {}) }
      return
    }
    const want = d < 9 || !m.hasLow ? 'full' : 'low'
    if (m.state === 'loading' || m.state === 'error') return
    if (m.tag === 'full' || m.tag === want) return
    m.state = 'loading'
    this._enqueue({ entry: e, prio: d, run: () => this._loadImage(e, m, want) })
  }

  async _loadImage(e, m, tag) {
    try {
      const { bytes, mime, tag: got } = await this.hooks.readAsset(m.assetId, tag, tag === 'low' ? 2 : 1)
      if (e.cancelled) return
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }))
      const tex = await new Promise((res, rej) => this.textures.load(url, res, undefined, rej)).finally(() => URL.revokeObjectURL(url))
      if (e.cancelled) { tex.dispose(); return }
      tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 8
      this._setFrameTexture(e, tex, tex.image.width / tex.image.height)
      m.tag = got; m.state = 'idle'
    } catch (err) {
      console.warn('Failed to load image asset', { assetId: m.assetId, tag, error: err })
      m.state = 'error'
      if (!e.cancelled) {
        const name = this.hooks.getIndex?.()?.assets?.[m.assetId]?.name
        const label = typeof name === 'string' && name.trim() ? `"${name}"` : 'this image'
        this.hooks.onError?.(`Could not load ${label}. Check that the file is a supported image and try importing it again.`)
      }
    }
  }

  async _loadVideo(e, m) {
    try {
      const { bytes, mime } = await this.hooks.readAsset(m.assetId, 'full', 1)
      if (e.cancelled) return
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }))
      const v = document.createElement('video'); v.src = url; v.loop = true; v.muted = true; v.playsInline = true; v.crossOrigin = 'anonymous'
      await new Promise((res, rej) => { v.onloadedmetadata = res; v.onerror = rej })
      if (e.cancelled) { URL.revokeObjectURL(url); return }
      const tex = new THREE.VideoTexture(v); tex.colorSpace = THREE.SRGBColorSpace
      this._setFrameTexture(e, tex, v.videoWidth / v.videoHeight)
      m.video = v; m.state = 'ready'; m.url = url
      e.dispose = () => { v.pause(); v.removeAttribute('src'); v.load(); URL.revokeObjectURL(url) }
      v.play().catch(() => {})
    } catch { m.state = 'error' }
  }

  _setFrameTexture(e, tex, aspect) {
    const f = e.frame; if (!f) return
    f.mat.map?.dispose(); f.mat.map = tex; f.mat.needsUpdate = true
    // "contain" inside a 1x1 cell: the object's scale is the frame's outer box
    const w = aspect >= 1 ? 1 : aspect, h = aspect >= 1 ? 1 / aspect : 1
    f.plane.scale.set(w, h, 1); f.border.scale.set(w + 0.06, h + 0.06, 1)
  }

  _lodSpeaker(e, m, d) {
    if (m.state === 'idle' && d < 14) { m.state = 'loading'; this._enqueue({ entry: e, prio: d, run: () => this._loadAudio(e, m) }) }
  }

  async _loadAudio(e, m) {
    try {
      const { bytes } = await this.hooks.readAsset(m.assetId, 'full', 1)
      if (e.cancelled) return
      const buf = await this.listener.context.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
      const a = new THREE.PositionalAudio(this.listener); a.setBuffer(buf); a.setLoop(true); a.setRefDistance(1.5); a.setRolloffFactor(1.6); a.setVolume(num(e.props.volume, 0.8, 0, 1))
      e.root.add(a); m.audio = a; m.state = 'ready'
      e.dispose = () => { try { a.stop() } catch { /* not playing */ } }
    } catch { m.state = 'error' }
  }

  // ================================================================= interaction
  _pickables() { const out = []; for (const e of this.objects.values()) out.push(e.root); return out }

  /** Raycast. `ndc` null = screen centre (walk mode). Returns entry id or null. */
  pick(ndc = null) {
    this.ray.setFromCamera(ndc ?? new THREE.Vector2(0, 0), this.camera)
    const hits = this.ray.intersectObjects(this._pickables(), true)
    for (const h of hits) {
      if (h.object.userData.editorOnly && this.mode !== 'edit') continue
      let o = h.object; while (o && !o.userData.id) o = o.parent
      if (o) return { id: o.userData.id, point: h.point, distance: h.distance }
    }
    return null
  }

  pickFloor(ndc) {
    this.ray.far = 200
    this.ray.setFromCamera(ndc, this.camera)
    const hit = this.ray.intersectObjects(this.roomGroup.children, false).find((h) => h.object.userData.floor)
    this.ray.far = 14
    return hit?.point ?? null
  }

  setHover(h) {
    const key = h ? h.id : null
    if ((this.hover?.id ?? null) === key) return
    this.hover = h
    this.hooks.onHover?.(h && this.objects.get(h.id)?.interact ? { ...this.objects.get(h.id).interact, id: h.id } : null)
  }

  _activate(h) {
    const e = this.objects.get(h.id); if (!e?.interact) return
    const it = e.interact
    if (it.kind === 'speaker' && e.media?.audio) {
      const a = e.media.audio
      if (a.isPlaying) { a.pause() } else { this.listener.context.resume(); a.play() }
    } else if (it.kind === 'video' && e.media?.video) {
      const v = e.media.video; v.muted = !v.muted; if (v.paused) { v.play().catch(() => {}); e.media.userPaused = false }
    } else this.hooks.onActivate?.(it)
  }

  // ================================================================= colliders
  _updateCollider(e) {
    if (!e.solid) return
    e.root.updateMatrixWorld(true)
    const box = new THREE.Box3().setFromObject(e.root)
    if (box.isEmpty() || box.max.y - box.min.y < 0.25 || box.min.y > 1.8) this.colliders.delete(e.id)   // rugs & ceiling pieces don't block
    else this.colliders.set(e.id, box)
  }
  _rebuildColliders() { for (const e of this.objects.values()) this._updateCollider(e) }

  _collide(pos) {
    const r = this.room
    pos.x = Math.min(r.w / 2 - RADIUS, Math.max(-r.w / 2 + RADIUS, pos.x)); pos.z = Math.min(r.d / 2 - RADIUS, Math.max(-r.d / 2 + RADIUS, pos.z))
    for (const b of this.colliders.values()) {
      if (pos.x > b.min.x - RADIUS && pos.x < b.max.x + RADIUS && pos.z > b.min.z - RADIUS && pos.z < b.max.z + RADIUS) {
        const dx = Math.min(pos.x - (b.min.x - RADIUS), b.max.x + RADIUS - pos.x), dz = Math.min(pos.z - (b.min.z - RADIUS), b.max.z + RADIUS - pos.z)
        if (dx < dz) pos.x += pos.x - (b.min.x + b.max.x) / 2 > 0 ? dx : -dx
        else pos.z += pos.z - (b.min.z + b.max.z) / 2 > 0 ? dz : -dz
      }
    }
  }

  // ================================================================= avatars
  setVisitors(list) {
    const seen = new Set()
    for (const v of list) {
      seen.add(v.id)
      let a = this.avatars.get(v.id)
      if (!a) { a = this._makeAvatar(v); this.avatars.set(v.id, a); this.avatarGroup.add(a.group); a.group.position.set(v.pos[0], 0, v.pos[2]) }
      a.target.set(v.pos[0], 0, v.pos[2]); a.targetRot = v.rot
      if (a.name !== v.name || a.color !== v.color) { this._disposeAvatar(a); const n = this._makeAvatar(v); n.group.position.copy(a.group.position); this.avatars.set(v.id, n); this.avatarGroup.add(n.group) }
    }
    for (const [id, a] of this.avatars) if (!seen.has(id)) { this._disposeAvatar(a); this.avatars.delete(id) }
  }

  _makeAvatar(v) {
    const g = new THREE.Group()
    const mat = new THREE.MeshStandardMaterial({ color: hex(v.color, '#7aa2ff'), roughness: 0.5 })
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.22, 0.75, 6, 14), mat); body.position.y = 0.62; body.castShadow = true
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.2, 20, 14), mat); head.position.y = 1.38; head.castShadow = true
    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.08, 0.1), new THREE.MeshStandardMaterial({ color: '#10131c' })); visor.position.set(0, 1.4, -0.16)
    const tag = new THREE.Sprite(new THREE.SpriteMaterial({ map: textTexture(v.name + (v.isOwner ? ' ★' : ''), { color: '#ffffff', bg: 'rgba(10,13,20,.72)', w: 512, h: 128, weight: 600 }), depthTest: false, transparent: true }))
    tag.scale.set(1.2, 0.3, 1); tag.position.y = 1.85; tag.renderOrder = 10
    g.add(body, head, visor, tag)
    return { group: g, target: new THREE.Vector3(), targetRot: v.rot, name: v.name, color: v.color }
  }
  _disposeAvatar(a) { this.avatarGroup.remove(a.group); disposeTree(a.group) }

  // ================================================================= frame loop
  _resize() {
    const w = this.container.clientWidth || 800, h = this.container.clientHeight || 600
    this.renderer.setSize(w, h, false); this.camera.aspect = w / h; this.camera.updateProjectionMatrix()
    this.renderer.domElement.style.width = w + 'px'; this.renderer.domElement.style.height = h + 'px'
  }

  _walk(dt) {
    if (!this.look.isLocked) return
    const k = this.keys
    const f = (k.has('KeyW') || k.has('ArrowUp') ? 1 : 0) - (k.has('KeyS') || k.has('ArrowDown') ? 1 : 0)
    const s = (k.has('KeyD') || k.has('ArrowRight') ? 1 : 0) - (k.has('KeyA') || k.has('ArrowLeft') ? 1 : 0)
    const speed = (k.has('ShiftLeft') || k.has('ShiftRight') ? 5.2 : 2.9)
    const dir = new THREE.Vector3(s, 0, -f)
    if (dir.lengthSq()) dir.normalize().multiplyScalar(speed)
    dir.applyAxisAngle(new THREE.Vector3(0, 1, 0), this.camera.rotation.y)
    this.vel.lerp(dir, 1 - Math.exp(-dt * 12))                       // acceleration smoothing
    const p = this.camera.position
    p.x += this.vel.x * dt; p.z += this.vel.z * dt
    this._collide(p); p.y = EYE
  }

  _frame() {
    if (this.disposed) return
    const dt = Math.min(this.clock.getDelta(), 0.1), t = this.clock.elapsedTime
    if (this.mode === 'walk') this._walk(dt)
    else this.hooks.onEditFrame?.(dt)
    for (const e of this.objects.values()) {
      if (e.spin) { e.spin[0].rotation.y += dt * 0.8; e.spin[1].rotation.y -= dt * 1.2; e.spin[1].position.y = Math.sin(t * 2) * 0.03 }
      if (e.billboard) for (const b of e.billboard) b.quaternion.copy(this.camera.quaternion).premultiply(e.root.quaternion.clone().invert())
    }
    for (const a of this.avatars.values()) {
      a.group.position.lerp(a.target, 1 - Math.exp(-dt * 10))
      let dr = a.targetRot - a.group.rotation.y; dr = Math.atan2(Math.sin(dr), Math.cos(dr)); a.group.rotation.y += dr * (1 - Math.exp(-dt * 10))
    }
    if (this.tween) this._stepTween()
    // hover (walk: crosshair; edit: handled by the editor)
    if (this.mode === 'walk' && this.look.isLocked) this.setHover(this.pick())
    else if (this.mode === 'walk') this.setHover(null)

    const now = performance.now()
    if (now - this.lastLod > 400) { this.lastLod = now; this._lodTick() }
    if (this.mode === 'walk' && now - this.lastPresence > 100) this._sendPresence(now)

    this.renderer.render(this.scene, this.camera)
    this._adaptQuality(dt)
  }

  _sendPresence(now) {
    this.lastPresence = now
    const p = this.camera.position, yaw = this.camera.rotation.y
    const moved = Math.hypot(p.x - this.lastSent.x, p.z - this.lastSent.z) > 0.02 || Math.abs(yaw - this.lastSent.r) > 0.02
    if (!moved && now - (this.lastKeepalive ?? 0) < 2000) return
    this.lastKeepalive = now; this.lastSent = { x: p.x, z: p.z, r: yaw }
    this.hooks.onPresence?.({ pos: [+p.x.toFixed(2), 0, +p.z.toFixed(2)], rot: +(yaw + Math.PI).toFixed(3) })
  }

  /** Automatic quality scaling: if the GPU can't keep up for ~3 s, drop resolution, then shadows. */
  _adaptQuality(dt) {
    this.fpsEma = this.fpsEma * 0.95 + (1 / Math.max(dt, 1e-3)) * 0.05
    this.lowFpsFor = this.fpsEma < 38 ? this.lowFpsFor + dt : 0
    if (this.lowFpsFor > 3) {
      this.lowFpsFor = 0
      if (this.pixelRatio > 1) { this.pixelRatio = 1; this.renderer.setPixelRatio(1); this._resize(); this.hooks.onQuality?.('Reduced resolution to keep the room smooth') }
      else if (this.renderer.shadowMap.enabled) { this.renderer.shadowMap.enabled = false; this.sun.castShadow = false; this.scene.traverse((o) => { if (o.material) o.material.needsUpdate = true }); this.hooks.onQuality?.('Shadows turned off to keep the room smooth') }
    }
  }

  // ---------------------------------------------------------------- camera tween (smooth mode switches / focus)
  flyTo(pos, lookAt, ms = 700, done) {
    this.tween = { p0: this.camera.position.clone(), p1: new THREE.Vector3(...pos), l0: this.hooks.getTarget?.() ?? new THREE.Vector3(0, 1, 0), l1: new THREE.Vector3(...lookAt), t0: performance.now(), ms, done }
  }
  _stepTween() {
    const tw = this.tween
    const k = Math.min(1, (performance.now() - tw.t0) / tw.ms), e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2
    this.camera.position.lerpVectors(tw.p0, tw.p1, e)
    const l = new THREE.Vector3().lerpVectors(tw.l0, tw.l1, e)
    this.hooks.setTarget?.(l)
    if (!this.hooks.setTarget) this.camera.lookAt(l)
    if (k >= 1) { this.tween = null; tw.done?.() }
  }

  dispose() {
    this.disposed = true
    this.renderer.setAnimationLoop(null)
    removeEventListener('keydown', this._kd); removeEventListener('keyup', this._ku); removeEventListener('blur', this._blur)
    this.ro.disconnect()
    for (const id of [...this.objects.keys()]) this._remove(id)
    for (const a of this.avatars.values()) this._disposeAvatar(a)
    disposeTree(this.roomGroup)
    this.renderer.dispose(); this.renderer.domElement.remove()
  }
}
