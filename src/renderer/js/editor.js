// In-world 3D editor: orbit camera, transform gizmos with snapping, selection, undo/redo, palette, inspector, asset import.
// Every change is an op sent to the main process; the CRDT there is the source of truth and patches come back through the world.
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { TransformControls } from 'three/addons/controls/TransformControls.js'
import { h, toast, fmtBytes } from './ui.js'
import { SHAPES } from './world.js'

const rid = () => Math.random().toString(36).slice(2, 7)
const DEG = 180 / Math.PI
const round = (n, p = 3) => Math.round(n * 10 ** p) / 10 ** p
const MAX_OBJECTS = 1500

const PALETTE = [
  ['Furniture & shapes', [
    ['▣', 'Box', { type: 'prim', shape: 'box', color: '#9aa7c7', scale: [1, 1, 1], y: 0.5 }],
    ['●', 'Sphere', { type: 'prim', shape: 'sphere', color: '#d99aff', scale: [1, 1, 1], y: 0.5 }],
    ['⬭', 'Cylinder', { type: 'prim', shape: 'cylinder', color: '#8fd1a8', scale: [0.8, 1, 0.8], y: 0.5 }],
    ['▲', 'Cone', { type: 'prim', shape: 'cone', color: '#ffc27a', scale: [0.8, 1, 0.8], y: 0.5 }],
    ['◎', 'Torus', { type: 'prim', shape: 'torus', color: '#7aa2ff', scale: [1, 1, 1], y: 0.5 }],
  ]],
  ['Interests & media', [
    ['🖼', 'Picture / video frame', { type: 'frame', title: 'New frame', scale: [2, 2, 1], y: 1.6, face: true }],
    ['🔗', 'Link portal', { type: 'link', label: 'My favourite site', url: 'https://', color: '#7aa2ff', scale: [1, 1, 1], y: 1.3 }],
    ['📝', 'Sticky note', { type: 'note', text: 'Write something…', scale: [1, 1, 1], y: 1.4, face: true }],
    ['𝐓', 'Text sign', { type: 'text', text: 'Hello!', color: '#ffffff', scale: [3, 1, 1], y: 2, face: true }],
    ['🔊', 'Speaker', { type: 'speaker', scale: [1, 1, 1], y: 0.3 }],
    ['💡', 'Lamp', { type: 'light', color: '#ffd9a0', intensity: 12, dist: 12, scale: [1, 1, 1], y: 2.4 }],
  ]],
]

export class Editor {
  /**
   * @param {{world:import('./world.js').World, api:any, roomId:string, getIndex:()=>any, onExit?:Function}} o
   */
  constructor({ world, api, roomId, getIndex, refreshIndex }) {
    Object.assign(this, { world, api, roomId, getIndex, refreshIndex })
    this.active = false
    this.selected = null
    this.snap = true
    this.undoStack = []; this.redoStack = []
    this.dragStart = null; this.dragging = false; this.lastLive = 0
    this.saveState = 'saved'

    const dom = world.renderer.domElement
    this.orbit = new OrbitControls(world.camera, dom)
    Object.assign(this.orbit, { enableDamping: true, dampingFactor: 0.09, screenSpacePanning: true, minDistance: 1.5, maxDistance: 70, maxPolarAngle: Math.PI * 0.495, rotateSpeed: 0.8, zoomSpeed: 0.9, enabled: false })
    this.orbit.mouseButtons = { LEFT: null, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.ROTATE }
    this.tc = new TransformControls(world.camera, dom)
    this.tc.setSize(0.85)
    this.helper = this.tc.getHelper(); this.helper.visible = false
    world.scene.add(this.helper)
    this.box = new THREE.Box3Helper(new THREE.Box3(), 0xffd24a); this.box.visible = false; world.scene.add(this.box)

    this.tc.addEventListener('dragging-changed', (e) => {
      this.orbit.enabled = this.active && !e.value
      this.dragging = e.value
      if (e.value) this.dragStart = this._snapshot(this.selected)
      else this._commitTransform(true)
    })
    this.tc.addEventListener('objectChange', () => {
      const now = performance.now()
      if (now - this.lastLive > 140) { this.lastLive = now; this._commitTransform(false) }
    })

    this._down = null
    this._pd = (e) => {
      if (!this.active) return
      this.orbit.mouseButtons.LEFT = e.altKey ? THREE.MOUSE.ROTATE : null          // Alt + left drag = orbit (trackpads)
      this._down = { x: e.clientX, y: e.clientY, t: performance.now(), button: e.button, onGizmo: this.tc.axis !== null }
    }
    this._pu = (e) => {
      const d = this._down; this._down = null
      if (!this.active || !d || d.button !== 0 || d.onGizmo || this.dragging || e.altKey) return
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 5) return
      this.select(this._pickAt(e)?.id ?? null)
    }
    this._kd = (e) => this._key(e)
    dom.addEventListener('pointerdown', this._pd, true); dom.addEventListener('pointerup', this._pu)
    addEventListener('keydown', this._kd)

    world.hooks.setTarget = (v) => { this.orbit.target.copy(v); this.orbit.update() }
    world.hooks.getTarget = () => this.orbit.target.clone()
    world.hooks.onEditFrame = () => { this.orbit.update(); this._updateBox() }
    this._setupDrop(dom)
    this.setSnap(true)
  }

  // ================================================================= mode
  enter() {
    const w = this.world
    this.savedPose = { pos: w.camera.position.clone(), look: w.camera.position.clone().add(w.camera.getWorldDirection(new THREE.Vector3())) }
    w.setMode('edit'); this.active = true; this.helper.visible = true
    this.orbit.enabled = true
    const r = w.room
    this.orbit.target.set(0, 0.8, 0); this.orbit.update()
    w.flyTo([r.w * 0.05, Math.max(6, r.h * 1.7), r.d * 0.62], [0, 0.8, 0], 750)
    this.onChange?.()
  }

  exit() {
    const w = this.world
    this.select(null); this.active = false; this.helper.visible = false; this.orbit.enabled = false
    w.setMode('walk')
    w.flyTo(this.savedPose.pos.toArray(), this.savedPose.look.toArray(), 650, () => { w.camera.lookAt(this.savedPose.look) })
    this.onChange?.()
  }

  setSnap(on) {
    this.snap = on
    this.tc.setTranslationSnap(on ? 0.25 : null); this.tc.setRotationSnap(on ? THREE.MathUtils.degToRad(15) : null); this.tc.setScaleSnap(on ? 0.1 : null)
    this.onChange?.()
  }
  setGizmo(mode) { this.tc.setMode(mode); this.gizmo = mode; this.onChange?.() }

  // ================================================================= picking & selection
  _pickAt(e) {
    const r = this.world.renderer.domElement.getBoundingClientRect()
    return this.world.pick(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1))
  }

  select(id) {
    if (id && !this.world.objects.has(id)) id = null
    this.selected = id
    if (id) { this.tc.attach(this.world.objects.get(id).root); this.box.visible = true } else { this.tc.detach(); this.box.visible = false }
    this.onSelect?.(id)
  }

  _updateBox() {
    if (!this.selected) return
    const e = this.world.objects.get(this.selected); if (!e) return
    this.box.box.setFromObject(e.root)
  }

  /** The world applies patches from the CRDT; we guard the object being dragged and keep gizmo/inspector in sync. */
  filterPatch(patch) {
    if (!this.dragging || !this.selected || !(this.selected in patch)) return patch
    const { [this.selected]: _skip, ...rest } = patch
    return rest
  }
  afterPatch(patch) {
    if (this.selected && this.selected in patch) {
      if (!patch[this.selected]) this.select(null)
      else if (!this.dragging) { const e = this.world.objects.get(this.selected); if (e && this.tc.object !== e.root) this.tc.attach(e.root); this.onSelect?.(this.selected, true) }
    }
    this.onChange?.()
  }

  // ================================================================= ops, history
  _snapshot(id) { const p = this.world.state[id]; return p ? JSON.parse(JSON.stringify(p)) : null }

  async _send(ops) {
    try { await this.api.edit(ops) } catch (e) { toast(e.message, 'error') }
  }

  /** Run an edit and remember how to undo it. `before`: props map of the touched objects BEFORE the edit (null = didn't exist). */
  async _do(redoOps, undoOps) {
    this.undoStack.push({ redo: redoOps, undo: undoOps }); if (this.undoStack.length > 200) this.undoStack.shift()
    this.redoStack.length = 0
    await this._send(redoOps)
    this.onChange?.()
  }
  async undo() { const s = this.undoStack.pop(); if (!s) return; this.redoStack.push(s); await this._send(s.undo); this.onChange?.() }
  async redo() { const s = this.redoStack.pop(); if (!s) return; this.undoStack.push(s); await this._send(s.redo); this.onChange?.() }

  _transformOf(root) {
    return { pos: root.position.toArray().map((x) => round(x)), rot: [root.rotation.x, root.rotation.y, root.rotation.z].map((x) => round(x, 4)), scale: root.scale.toArray().map((x) => round(x)) }
  }

  _commitTransform(final) {
    const id = this.selected; const e = id && this.world.objects.get(id); if (!e) return
    const t = this._transformOf(e.root)
    if (!final) { this._send([{ op: 'set', id, props: t }]); return }        // live: visitors see the drag, no history entry
    const before = this.dragStart; this.dragStart = null
    if (!before) return
    const same = ['pos', 'rot', 'scale'].every((k) => JSON.stringify(before[k]) === JSON.stringify(t[k]))
    if (same) return
    this._do([{ op: 'set', id, props: t }], [{ op: 'set', id, props: { pos: before.pos, rot: before.rot, scale: before.scale } }])
  }

  async setProps(id, patch) {
    const before = this._snapshot(id); if (!before) return
    const undo = {}; for (const k of Object.keys(patch)) undo[k] = before[k] ?? null
    await this._do([{ op: 'set', id, props: patch }], [{ op: 'set', id, props: undo }])
  }

  // ================================================================= create / delete / duplicate
  _spawnPoint() {
    const w = this.world, ndc = new THREE.Vector2(0, -0.1)
    const p = w.pickFloor(ndc) ?? new THREE.Vector3(0, 0, 0)
    const r = w.room
    const q = this.snap ? (v) => Math.round(v / 0.25) * 0.25 : (v) => v
    return [q(Math.max(-r.w / 2 + 0.6, Math.min(r.w / 2 - 0.6, p.x))), q(Math.max(-r.d / 2 + 0.6, Math.min(r.d / 2 - 0.6, p.z)))]
  }

  async add(def, extra = {}) {
    if (Object.keys(this.world.state).length >= MAX_OBJECTS) { toast('This room has reached the object limit', 'error'); return null }
    const [x, z] = this._spawnPoint()
    const { y = 0, face, ...rest } = def
    const yaw = face ? Math.round(Math.atan2(this.world.camera.position.x - x, this.world.camera.position.z - z) / (Math.PI / 2)) * (Math.PI / 2) : 0
    const props = { ...rest, ...extra, pos: [x, y, z], rot: [0, yaw, 0], scale: def.scale ?? [1, 1, 1] }
    const id = `${props.type}-${rid()}`
    await this._do([{ op: 'create', id, props }], [{ op: 'remove', id }])
    setTimeout(() => this.select(id), 120)
    return id
  }

  async remove(id = this.selected) {
    const before = this._snapshot(id); if (!before) return
    this.select(null)
    await this._do([{ op: 'remove', id }], [{ op: 'create', id, props: before }])
  }

  async duplicate(id = this.selected) {
    const p = this._snapshot(id); if (!p) return
    const nid = `${p.type}-${rid()}`
    const props = { ...p, pos: [p.pos[0] + 0.5, p.pos[1], p.pos[2] + 0.5] }
    await this._do([{ op: 'create', id: nid, props }], [{ op: 'remove', id: nid }])
    setTimeout(() => this.select(nid), 120)
  }

  focus(id = this.selected) {
    const e = id && this.world.objects.get(id); if (!e) return
    const box = new THREE.Box3().setFromObject(e.root), c = box.getCenter(new THREE.Vector3()), s = box.getSize(new THREE.Vector3())
    const dist = Math.max(2.2, Math.max(s.x, s.y, s.z) * 2.4)
    const dir = this.world.camera.position.clone().sub(this.orbit.target).normalize()
    this.world.flyTo(c.clone().add(dir.multiplyScalar(dist)).toArray(), c.toArray(), 520)
  }

  setSpawnHere() {
    const t = this.orbit.target
    return this._send([{ op: 'set', id: '$room', props: { spawn: [round(t.x, 2), 0, round(t.z, 2)] } }])
  }

  setRoom(patch) { return this._send([{ op: 'set', id: '$room', props: patch }]) }

  // ================================================================= keyboard
  _key(e) {
    if (!this.active) return
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return
    const ctrl = e.ctrlKey || e.metaKey
    if (ctrl && e.code === 'KeyZ') { e.preventDefault(); e.shiftKey ? this.redo() : this.undo() }
    else if (ctrl && e.code === 'KeyY') { e.preventDefault(); this.redo() }
    else if (ctrl && e.code === 'KeyD') { e.preventDefault(); this.duplicate() }
    else if (e.code === 'KeyW') this.setGizmo('translate')
    else if (e.code === 'KeyE') this.setGizmo('rotate')
    else if (e.code === 'KeyR') this.setGizmo('scale')
    else if (e.code === 'KeyG') this.setSnap(!this.snap)
    else if (e.code === 'KeyF') this.focus()
    else if (e.code === 'Delete' || e.code === 'Backspace') this.remove()
    else if (e.code === 'Escape') this.select(null)
    else if (this.selected && e.code.startsWith('Arrow')) {
      e.preventDefault()
      const p = this.world.state[this.selected]; if (!p?.pos) return
      const s = e.shiftKey ? 1 : 0.25
      const dx = e.code === 'ArrowLeft' ? -s : e.code === 'ArrowRight' ? s : 0, dz = e.code === 'ArrowUp' ? -s : e.code === 'ArrowDown' ? s : 0
      this.setProps(this.selected, { pos: [round(p.pos[0] + dx), p.pos[1], round(p.pos[2] + dz)] })
    }
  }

  // ================================================================= importing assets (button, drag & drop)
  _setupDrop(dom) {
    const zone = h('div', { class: 'dropzone hidden' }, 'Drop files to add them to your room')
    this.dropzone = zone
    this.world.container.append(zone)
    let depth = 0
    const has = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files')
    this._dragenter = (e) => { if (this.active && has(e)) { depth++; zone.classList.remove('hidden'); e.preventDefault() } }
    this._dragover = (e) => { if (this.active && has(e)) e.preventDefault() }
    this._dragleave = () => { depth = Math.max(0, depth - 1); if (!depth) zone.classList.add('hidden') }
    this._drop = (e) => { depth = 0; zone.classList.add('hidden'); if (!this.active || !has(e)) return; e.preventDefault(); this.importFiles([...e.dataTransfer.files]) }
    addEventListener('dragenter', this._dragenter); addEventListener('dragover', this._dragover); addEventListener('dragleave', this._dragleave); addEventListener('drop', this._drop)
  }

  async importFiles(items) {
    for (const it of items) {
      try { await this._importOne(it) } catch (e) { toast(`${it.name ?? it.path}: ${e.message}`, 'error', 6000) }
    }
  }

  async _importOne(it) {
    const isFile = typeof File !== 'undefined' && it instanceof File
    const name = it.name, ext = name.split('.').pop().toLowerCase()
    const kind = { glb: 'model', png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image', mp4: 'video', webm: 'video', mp3: 'audio', ogg: 'audio', wav: 'audio', m4a: 'audio' }[ext]
    if (!kind) throw new Error('unsupported file type (.' + ext + ')')
    toast(`Adding ${name}…`)
    let res, meta = null
    if (kind === 'image') {
      const bytes = isFile ? new Uint8Array(await it.arrayBuffer()) : (it.bytes ? new Uint8Array(it.bytes) : null)
      if (!bytes) { res = await this.api.importPath({ path: it.path }); }
      else {
        const { preview, w, h: hh } = await makePreview(bytes, it.type || mimeOf(ext))
        meta = { w, h: hh }
        res = await this.api.importBytes({ name, mime: it.type || mimeOf(ext), kind, bytes, previewBytes: preview, meta })
      }
    } else {
      const path = isFile ? window.rv?.pathFor?.(it) : it.path
      if (path) res = await this.api.importPath({ path })
      else if (isFile && it.size < 60 * 1024 * 1024) res = await this.api.importBytes({ name, mime: it.type || mimeOf(ext), kind, bytes: new Uint8Array(await it.arrayBuffer()) })
      else throw new Error('use the "Add file…" button for large files')
    }
    await this.refreshIndex?.()
    const label = name.replace(/\.[^.]+$/, '').slice(0, 60)
    if (kind === 'image' || kind === 'video') {
      const a = meta?.w ? meta.w / meta.h : 16 / 9
      await this.add({ type: 'frame', title: label, scale: [2.2, 2.2, 1], y: 1.6, face: true }, { asset: res.assetId })
    } else if (kind === 'model') await this.add({ type: 'model', scale: [1.2, 1.2, 1.2], y: 0 }, { asset: res.assetId, label })
    else await this.add({ type: 'speaker', scale: [1, 1, 1], y: 0.3 }, { asset: res.assetId, label })
    toast(`${label} added`, 'good')
  }

  // ================================================================= UI builders
  buildPalette(onAddFile) {
    const sections = PALETTE.map(([title, items]) => [
      h('h4', {}, title),
      ...items.map(([ico, label, def]) => h('button', { class: 'item', onclick: () => this.add(def) }, h('span', { class: 'ico' }, ico), label)),
    ])
    return h('aside', { class: 'panel palette', 'aria-label': 'Add objects' }, ...sections.flat(),
      h('h4', {}, 'Your files'),
      h('button', { class: 'item', onclick: onAddFile }, h('span', { class: 'ico' }, '⤒'), 'Add file…'),
      h('div', { class: 'small muted', style: { padding: '4px 8px', lineHeight: 1.4 } }, 'GLB models, images, MP4/WebM video, MP3/OGG audio. You can also drag & drop files anywhere.'))
  }

  buildToolbar() {
    this.tbButtons = {}
    const mk = (key, label, title, fn) => (this.tbButtons[key] = h('button', { class: 'btn small', title, onclick: fn }, label))
    const bar = h('div', { class: 'panel toolbar', role: 'toolbar', 'aria-label': 'Editor tools' },
      mk('translate', 'Move', 'Move (W)', () => this.setGizmo('translate')), mk('rotate', 'Rotate', 'Rotate (E)', () => this.setGizmo('rotate')), mk('scale', 'Scale', 'Scale (R)', () => this.setGizmo('scale')),
      h('span', { class: 'sep' }), mk('snap', 'Snap', 'Snap to grid (G)', () => this.setSnap(!this.snap)),
      h('span', { class: 'sep' }), mk('undo', '↶', 'Undo (Ctrl+Z)', () => this.undo()), mk('redo', '↷', 'Redo (Ctrl+Shift+Z)', () => this.redo()),
      h('span', { class: 'sep' }), mk('focus', 'Focus', 'Frame selection (F)', () => this.focus()), mk('dup', 'Duplicate', 'Duplicate (Ctrl+D)', () => this.duplicate()), mk('del', 'Delete', 'Delete (Del)', () => this.remove()))
    this.refreshToolbar = () => {
      const g = this.gizmo ?? 'translate'
      for (const k of ['translate', 'rotate', 'scale']) this.tbButtons[k].classList.toggle('active', g === k)
      this.tbButtons.snap.classList.toggle('active', this.snap)
      this.tbButtons.undo.disabled = !this.undoStack.length; this.tbButtons.redo.disabled = !this.redoStack.length
      for (const k of ['focus', 'dup', 'del']) this.tbButtons[k].disabled = !this.selected
    }
    this.refreshToolbar()
    return bar
  }

  buildInspector() {
    const root = h('aside', { class: 'panel inspector', 'aria-label': 'Properties' })
    this.inspectorRoot = root
    this.refreshInspector = () => this._renderInspector(root)
    this.refreshInspector()
    return root
  }

  _renderInspector(root) {
    const id = this.selected, p = id ? this.world.state[id] : null
    root.replaceChildren()
    if (!p) return root.append(...this._roomInspector())
    const num3 = (label, key, scale = 1, step = 0.05) => {
      const vals = (p[key] ?? [0, 0, 0]).map((v) => round(v * scale, 3))
      const inputs = vals.map((v, i) => h('input', { class: 'input', type: 'number', step, value: v, 'aria-label': `${label} ${'XYZ'[i]}`,
        onchange: (e) => { const a = inputs.map((x) => Number(x.value) / scale); if (a.every(Number.isFinite)) this.setProps(id, { [key]: a.map((x) => round(x, 4)) }) } }))
      return h('div', {}, h('div', { class: 'small muted', style: { margin: '8px 2px 3px' } }, label), h('div', { class: 'grid3' }, inputs))
    }
    const text = (label, key, max = 200, multiline = false) => h('label', { class: 'field', style: { margin: '8px 0' } }, h('span', {}, label),
      h(multiline ? 'textarea' : 'input', { class: 'input', value: p[key] ?? '', maxLength: max, rows: 3, onchange: (e) => this.setProps(id, { [key]: e.target.value.slice(0, max) }) }))
    const color = (label, key, def) => h('label', { class: 'field', style: { margin: '8px 0' } }, h('span', {}, label), h('input', { type: 'color', value: p[key] ?? def, class: 'input', style: { padding: '2px', height: '34px' }, onchange: (e) => this.setProps(id, { [key]: e.target.value }) }))
    const numField = (label, key, def, min, max, step) => h('label', { class: 'field', style: { margin: '8px 0' } }, h('span', {}, label), h('input', { class: 'input', type: 'number', min, max, step, value: p[key] ?? def, onchange: (e) => this.setProps(id, { [key]: Math.min(max, Math.max(min, Number(e.target.value))) }) }))
    const assets = Object.values(this.getIndex()?.assets ?? {})
    const assetSel = (kinds) => {
      const opts = assets.filter((a) => kinds.includes(a.kind))
      return h('label', { class: 'field', style: { margin: '8px 0' } }, h('span', {}, 'Media file'),
        h('select', { class: 'input', onchange: (e) => this.setProps(id, { asset: e.target.value || null }) }, h('option', { value: '' }, '— none —'), ...opts.map((a) => h('option', { value: a.id, selected: p.asset === a.id }, a.name))))
    }
    const t = p.type
    const fields = [h('h4', {}, ({ prim: 'Shape', light: 'Lamp', text: 'Text sign', frame: 'Frame', model: '3D model', link: 'Link portal', speaker: 'Speaker', note: 'Sticky note' })[t] ?? t)]
    if (t === 'prim') fields.push(h('label', { class: 'field', style: { margin: '8px 0' } }, h('span', {}, 'Shape'), h('select', { class: 'input', onchange: (e) => this.setProps(id, { shape: e.target.value }) }, ...SHAPES.map((s) => h('option', { value: s, selected: p.shape === s }, s)))), color('Colour', 'color', '#9aa7c7'), numField('Metalness (0–1)', 'metal', 0.05, 0, 1, 0.05), numField('Roughness (0–1)', 'rough', 0.6, 0, 1, 0.05))
    if (t === 'light') fields.push(color('Colour', 'color', '#ffd9a0'), numField('Brightness', 'intensity', 12, 0, 200, 1), numField('Reach (m)', 'dist', 12, 1, 60, 1))
    if (t === 'text') fields.push(text('Text', 'text', 160, true), color('Colour', 'color', '#ffffff'))
    if (t === 'note') fields.push(text('Note (shown when clicked)', 'text', 600, true))
    if (t === 'frame') fields.push(text('Title', 'title', 80), assetSel(['image', 'video']), text('Link when clicked (optional)', 'url', 500))
    if (t === 'model') fields.push(assetSel(['model']), text('Label', 'label', 60))
    if (t === 'link') fields.push(text('Label', 'label', 60), text('Address (https://… or roomverse://…)', 'url', 500), color('Colour', 'color', '#7aa2ff'))
    if (t === 'speaker') fields.push(assetSel(['audio']), numField('Volume (0–1)', 'volume', 0.8, 0, 1, 0.05))
    fields.push(h('h4', {}, 'Transform'), num3('Position (m)', 'pos'), num3('Rotation (°)', 'rot', DEG, 5), num3('Scale', 'scale', 1, 0.1),
      h('div', { class: 'row', style: { marginTop: '14px' } }, h('button', { class: 'btn small', onclick: () => this.duplicate() }, 'Duplicate'), h('button', { class: 'btn small danger', onclick: () => this.remove() }, 'Delete')))
    root.append(...fields)
    return root
  }

  _roomInspector() {
    const r = this.world.state.$room ?? this.world.room
    const c = (label, key) => h('label', { class: 'field', style: { margin: '8px 0' } }, h('span', {}, label), h('input', { type: 'color', class: 'input', value: r[key], style: { padding: '2px', height: '34px' }, onchange: (e) => this.setRoom({ [key]: e.target.value }) }))
    const n = (label, key, min, max, step = 1) => h('label', { class: 'field', style: { margin: '8px 0' } }, h('span', {}, label), h('input', { class: 'input', type: 'number', min, max, step, value: r[key], onchange: (e) => this.setRoom({ [key]: Math.min(max, Math.max(min, Number(e.target.value))) }) }))
    const assets = Object.values(this.getIndex()?.assets ?? {})
    const total = assets.reduce((s, a) => s + a.variants.reduce((m, v) => m + v.bytes, 0), 0)
    return [
      h('h4', {}, 'Room'), h('div', { class: 'small muted', style: { lineHeight: 1.45 } }, 'Nothing selected. Click an object to edit it, or change the room itself:'),
      c('Floor', 'floor'), c('Walls', 'wall'), c('Sky', 'sky'), n('Width (m)', 'w', 4, 60), n('Depth (m)', 'd', 4, 60), n('Wall height (m)', 'h', 2.4, 12, 0.2), n('Light level', 'ambient', 0, 3, 0.1),
      h('button', { class: 'btn small', onclick: () => this.setSpawnHere() }, 'Set visitor spawn to view centre'),
      h('h4', {}, `Files · ${fmtBytes(total)}`),
      h('div', { class: 'assetlist' }, ...(assets.length ? assets.map((a) => h('div', { class: 'a' }, h('span', { class: 'grow' }, `${a.name}`), h('span', { class: 'muted' }, fmtBytes(a.variants.reduce((m, v) => m + v.bytes, 0))),
        h('button', { class: 'btn small danger', title: 'Remove file from room', onclick: () => this._removeAsset(a) }, '✕'))) : [h('div', { class: 'small muted' }, 'No files yet.')])),
    ]
  }

  async _removeAsset(a) {
    const used = Object.entries(this.world.state).filter(([, p]) => p?.asset === a.id)
    if (used.length && !confirm(`${a.name} is used by ${used.length} object(s). Remove the file and those objects' media?`)) return
    try { await this.api.removeAsset(a.id); await this.refreshIndex?.(); this.refreshInspector?.() } catch (e) { toast(e.message, 'error') }
  }

  dispose() {
    const dom = this.world.renderer.domElement
    dom.removeEventListener('pointerdown', this._pd, true); dom.removeEventListener('pointerup', this._pu)
    removeEventListener('keydown', this._kd)
    removeEventListener('dragenter', this._dragenter); removeEventListener('dragover', this._dragover); removeEventListener('dragleave', this._dragleave); removeEventListener('drop', this._drop)
    this.tc.dispose(); this.orbit.dispose(); this.world.scene.remove(this.helper, this.box); this.dropzone?.remove()
  }
}

// ---------------------------------------------------------------- helpers
const mimeOf = (ext) => ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4', glb: 'model/gltf-binary' })[ext]

/** 384px-wide JPEG used as the low-LOD tier of an image (loads in a blink, replaced by the full image when you get close). */
async function makePreview(bytes, mime) {
  const bmp = await createImageBitmap(new Blob([bytes], { type: mime }))
  const k = Math.min(1, 384 / bmp.width), w = Math.max(1, Math.round(bmp.width * k)), hh = Math.max(1, Math.round(bmp.height * k))
  const c = document.createElement('canvas'); c.width = w; c.height = hh
  c.getContext('2d').drawImage(bmp, 0, 0, w, hh)
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.78))
  const out = { preview: new Uint8Array(await blob.arrayBuffer()), w: bmp.width, h: bmp.height }
  bmp.close?.()
  return out
}
