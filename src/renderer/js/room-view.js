// The in-room experience: 3D canvas + HUD + editor (owner) + network dashboard. Loaded lazily because it pulls in Three.js.
import { World } from './world.js'
import { Editor } from './editor.js'
import { Dashboard } from './dashboard.js'
import { api, friendly } from './api.js'
import { h, toast, modal, confirmDialog, passcodeField, generatePassphrase, clear } from './ui.js'
import { estimateStrength } from '../../shared/strength.js'

export class RoomView {
  constructor({ root, summary, settings, onLeave, shareDialog, askPasscode, openJoin, getMetrics }) {
    Object.assign(this, { root, summary, settings, onLeave, shareDialog, askPasscode, openJoin, getMetrics })
    this.roomId = summary.roomId
    this.isOwner = summary.role === 'owner'
    this.index = summary.index
    this.roomApi = api.forRoom(this.roomId)
    this.saveState = 'saved'
    this.cacheState = null
    this.closed = false
  }

  // ================================================================= build
  async start() {
    const r = this.root; clear(r)
    this.canvasWrap = h('div', { id: 'canvas-wrap' })
    this.loading = h('div', { class: 'overlay-load' }, h('div', { class: 'box' }, h('div', { class: 'spinner' }), h('div', {}, 'Entering ' + (this.summary.title ?? 'room') + '…')))
    this.crosshair = h('div', { class: 'crosshair' })
    this.tooltip = h('div', { class: 'tooltip3d hidden' })
    this.hint = h('div', { class: 'hint' })
    this.streamPill = h('div', { class: 'pill stream-pill hidden' })
    this.banner = h('div', { class: 'banner hidden' })
    this.dash = new Dashboard({ onClose: () => this.dash.hide() })

    this.chips = {
      peers: h('span', { class: 'pill', title: 'Connected peers' }), visitors: h('span', { class: 'pill', title: 'Visitors in this room' }),
      cache: h('span', { class: 'pill', style: { cursor: 'pointer' }, onclick: () => this.dash.toggle() }), save: h('span', { class: 'pill hidden' }),
      owner: h('span', { class: 'pill hidden' }),
    }
    this.btnBuild = this.isOwner ? h('button', { class: 'btn small', id: 'btn-build', title: 'Build mode (B)', onclick: () => this.toggleEdit() }, 'Build') : null
    this.hud = h('div', { class: 'hud' },
      h('div', { class: 'hud-top' },
        h('button', { class: 'btn small', id: 'btn-leave', onclick: () => this.close(true), title: 'Back to your rooms' }, '← Leave'),
        h('div', { class: 'title', id: 'room-title' }, this.summary.title ?? 'Room'), h('span', { class: 'badge ' + (this.isOwner ? 'owner' : '') }, this.isOwner ? 'Host' : 'Visitor'),
        h('span', { class: 'spacer' }), this.chips.save, this.chips.owner, this.chips.visitors, this.chips.peers, this.chips.cache,
        this.btnBuild,
        h('button', { class: 'btn small', id: 'btn-share', onclick: () => this.shareDialog(this.summary.link) }, 'Share'),
        this.isOwner ? h('button', { class: 'btn small', id: 'btn-security', onclick: () => this.securityDialog() }, 'Security') : null,
        h('button', { class: 'btn small', id: 'btn-dash', title: 'Network dashboard (Tab)', onclick: () => this.dash.toggle() }, 'Network')),
      this.crosshair, this.tooltip, this.hint, this.streamPill, this.banner, this.dash.el)
    r.append(this.canvasWrap, this.hud, this.loading)

    this.world = new World(this.canvasWrap, {
      readAsset: (assetId, tag, prio) => this.roomApi.readAsset(assetId, tag, prio),
      getIndex: () => this.index,
      onHover: (it) => this._hover(it),
      onActivate: (it) => this._activate(it),
      onStream: (s) => this._stream(s),
      onPresence: (state) => this.roomApi.presence(state).catch(() => {}),
      onWarn: (m) => toast(m, 'info', 5000),
      onError: (m) => toast(m, 'error', 7000),
      onQuality: (m) => toast(m, 'info', 5000),
      onLock: () => this._updateHint(),
    })
    this.world.setState(this.summary.scene ?? {})
    this.world.resetToSpawn()
    if (this.isOwner) this._setupEditor()

    this._keys = (e) => this._onKey(e)
    addEventListener('keydown', this._keys)
    this._updateHint()
    requestAnimationFrame(() => this.loading.classList.add('hidden'))
    this.onMetrics(this.getMetrics?.())
  }

  _setupEditor() {
    this.editor = new Editor({
      world: this.world, api: this.roomApi, roomId: this.roomId, getIndex: () => this.index,
      refreshIndex: async () => { const s = await api.summary(this.roomId); this.index = s.index; this.world.refreshAssets(); this.editor.refreshInspector?.() },
    })
    this.palette = this.editor.buildPalette(() => this._pickFiles())
    this.toolbar = this.editor.buildToolbar()
    this.inspector = this.editor.buildInspector()
    this.editor.onSelect = () => { this.editor.refreshInspector(); this.editor.refreshToolbar() }
    this.editor.onChange = () => { this.editor.refreshToolbar(); if (!this.editor.dragging) this.editor.refreshInspector?.() }
    this.editor.setGizmo('translate')
  }

  async _pickFiles() {
    try {
      const files = await api.pickFiles()
      if (files.length) await this.editor.importFiles(files)
    } catch (e) { toast(friendly(e), 'error', 6000) }
  }

  // ================================================================= edit mode
  toggleEdit() {
    if (!this.editor) return
    if (!this.editor.active) {
      this.editor.enter()
      this.hud.append(this.palette, this.toolbar, this.inspector)
      this.btnBuild.classList.add('active'); this.btnBuild.textContent = 'Done'
      this.crosshair.classList.add('hidden'); this.tooltip.classList.add('hidden')
    } else {
      this.editor.exit()
      this.palette.remove(); this.toolbar.remove(); this.inspector.remove()
      this.btnBuild.classList.remove('active'); this.btnBuild.textContent = 'Build'
      this.crosshair.classList.remove('hidden')
      this.roomApi.save().catch(() => {})
    }
    this._updateHint()
  }

  _updateHint() {
    const edit = this.editor?.active
    const locked = this.world?.look.isLocked
    this.hint.textContent = edit
      ? 'Right-drag: orbit · Middle-drag: pan · Scroll: zoom · Click: select · W/E/R: move/rotate/scale · G: snap · F: focus · Ctrl+Z: undo'
      : locked ? 'WASD move · Shift run · Click objects to interact · Esc free the mouse' + (this.isOwner ? ' · B build' : '') + ' · Tab network'
        : 'Click the room to look around' + (this.isOwner ? ' · or press B to build' : '') + ' · Tab network'
  }

  _onKey(e) {
    if (this.closed) return
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)
    if (typing) return
    if (e.key === 'Tab') { e.preventDefault(); this.dash.toggle() }
    else if (e.code === 'KeyB' && this.isOwner && !e.ctrlKey) this.toggleEdit()
    else if (e.code === 'KeyS' && (e.ctrlKey || e.metaKey) && this.isOwner) { e.preventDefault(); this.roomApi.save().then(() => toast('Saved', 'good', 1500)) }
  }

  // ================================================================= hover / interaction
  _hover(it) {
    this.crosshair.classList.toggle('hot', !!it)
    if (!it) return this.tooltip.classList.add('hidden')
    this.tooltip.textContent = it.kind === 'link' ? `Open: ${it.label}` : it.label
    this.tooltip.classList.remove('hidden')
  }

  async _activate(it) {
    if (this.world.look.isLocked) this.world.look.unlock()
    if (it.kind === 'note') return modal((close) => ({ title: 'Note', body: h('p', { style: { whiteSpace: 'pre-wrap', lineHeight: 1.55, margin: 0 } }, it.text), actions: [{ label: 'Close', primary: true, onClick: () => close() }] }))
    if (it.kind !== 'link' || !it.url) return
    let u
    try { u = new URL(it.url) } catch { return toast('This link is not valid', 'error') }
    if (u.protocol === 'roomverse:') {
      const ok = await confirmDialog('Visit another room?', `This portal leads to ${it.url}. You will need its passcode.`, { yes: 'Continue' })
      if (ok) { await this.close(true); this.openJoin(it.url) }
    } else if (['http:', 'https:'].includes(u.protocol)) {
      const ok = await confirmDialog('Open this link in your browser?', `${it.label ? it.label + ' — ' : ''}${u.toString()}\nLinks are chosen by the room owner. Only continue if you trust them.`, { yes: 'Open link' })
      if (ok) api.openExternal(u.toString()).catch((e) => toast(friendly(e), 'error'))
    } else toast('Only http(s) and roomverse:// links can be opened', 'error')
  }

  _stream(s) {
    const n = s.active + s.queued
    this.streamPill.classList.toggle('hidden', n === 0)
    if (n) { clear(this.streamPill).append(h('span', { class: 'dot warn pulse' }), `Streaming ${n} asset${n > 1 ? 's' : ''} from peers…`) }
  }

  // ================================================================= events from the node
  onEvent(name, ...a) {
    if (this.closed) return
    switch (name) {
      case 'scene-change': {
        const [roomId, patch] = a
        if (roomId !== this.roomId) return
        const p = this.editor ? this.editor.filterPatch(patch) : patch
        this.world.applyPatch(p)
        this.editor?.afterPatch(patch)
        break
      }
      case 'presence': {
        const [roomId, list] = a
        if (roomId === this.roomId) this.world.setVisitors(list)
        break
      }
      case 'index': {
        const [roomId, idx] = a
        if (roomId !== this.roomId || !idx) return
        this.index = idx
        const t = this.root.querySelector('#room-title'); if (t) t.textContent = idx.title
        this.world.refreshAssets()
        this.editor?.refreshInspector?.()
        break
      }
      case 'save-state': {
        if (a[0] !== this.roomId || !this.isOwner) return
        this.saveState = a[1]
        const t = { unsaved: ['warn', 'Unsaved changes'], saving: ['warn', 'Saving…'], saved: ['good', 'Saved & shared'] }[a[1]]
        if (t) { clear(this.chips.save).append(h('span', { class: 'dot ' + t[0] }), t[1]); this.chips.save.classList.remove('hidden') }
        break
      }
      case 'key-expired': {
        if (a[0] !== this.roomId) return
        this._keyExpired()
        break
      }
      case 'rotate-progress': this._rotateProgress?.(a[0]); break
    }
  }

  _keyExpired() {
    if (this._keyDlg) return
    this._keyDlg = true
    if (this.world.look.isLocked) this.world.look.unlock()
    this.askPasscode({ roomId: this.roomId, title: this.summary.title }, async (s) => {
      this._keyDlg = false
      this.summary = s; this.index = s.index; this.world.setState(s.scene)
      toast('Welcome back. The room code was updated.', 'good')
    })
    toast('The owner changed the room passcode. Enter the new one to keep going.', 'info', 7000)
  }

  onMetrics(m) {
    if (this.closed || !m) return
    this.dash.update(m)
    const p = m.peers ?? {}, r = m.room ?? {}, c = m.cache ?? {}
    clear(this.chips.peers).append(h('span', { class: 'dot ' + (m.node?.status === 'online' ? 'good' : 'warn') }), `${p.inRoom ?? 0} peers`)
    clear(this.chips.visitors).append('👥 ' + (r.visitorCount ?? 0))
    const col = { healthy: 'good', thin: 'warn', 'at-risk': 'warn', fragile: 'bad' }[c.state] ?? ''
    clear(this.chips.cache).append(h('span', { class: 'dot ' + col }), `Cache ${Math.round(c.survivablePct ?? 0)}%`)
    this.chips.cache.title = c.state === 'healthy' ? 'Visitors hold a full copy: this room stays online without its owner.' : 'Percent of this room available from visitors alone (without the owner).'
    const ownerOff = r.active && !r.ownerOnline && !this.isOwner
    this.chips.owner.classList.toggle('hidden', !ownerOff)
    if (ownerOff) clear(this.chips.owner).append(h('span', { class: 'dot warn' }), 'Owner offline · served by visitors')
    const offline = m.node?.status === 'offline'
    this.banner.classList.toggle('hidden', !offline)
    if (offline) this.banner.textContent = 'You are offline. Cached parts of the room keep working.'
    // reassure the owner the first time their room becomes survivable without them
    if (this.isOwner && this.cacheState && ['fragile', 'at-risk'].includes(this.cacheState) && ['thin', 'healthy'].includes(c.state)) toast('Visitors now hold a full copy: your room stays reachable when your PC is off.', 'good', 6000)
    this.cacheState = c.state
  }

  // ================================================================= owner security
  securityDialog() {
    modal((close) => {
      const msg = h('div', { class: 'small', style: { minHeight: '18px', margin: '6px 0' } })
      const say = (t, bad) => { msg.textContent = t; msg.style.color = bad ? 'var(--bad)' : 'var(--good)' }
      const np = passcodeField('New passcode', estimateStrength, { onGenerate: () => generatePassphrase(4) })
      const prog = h('div', { class: 'progress hidden' }, h('i'))
      const bp = h('input', { class: 'input', type: 'password', placeholder: 'Passphrase for the backup file (8+ chars)', autocomplete: 'off' })
      const run = (btn, fn) => async () => { btn.disabled = true; try { await fn() } catch (e) { say(friendly(e), true) } btn.disabled = false }
      const mk = (label, danger, fn) => { const b = h('button', { class: 'btn ' + (danger ? 'danger' : ''), onclick: () => run(b, fn)() }, label); return b }
      const bChange = mk('Change passcode', false, async () => { await this.roomApi.changePasscode(np.value()); say('Passcode changed. New visitors need the new one; people already inside keep access.') })
      const bRotate = mk('Change & lock everyone out', true, async () => {
        prog.classList.remove('hidden'); this._rotateProgress = (f) => { prog.firstChild.style.width = Math.round(f * 100) + '%' }
        await this.roomApi.rotateKey(np.value()); prog.firstChild.style.width = '100%'
        say('Done. Every file was re-encrypted; everyone must enter the new passcode.')
      })
      const bBackup = mk('Save key backup…', false, async () => { const r = await this.roomApi.exportKey(bp.value); say(r.saved ? 'Backup saved. Keep it somewhere safe.' : 'Cancelled.') })
      return {
        title: 'Room security', wide: true,
        body: h('div', {},
          h('div', { class: 'card', style: { padding: '14px', margin: '0 0 12px' } }, h('strong', {}, 'Passcode'), h('p', { class: 'muted small', style: { margin: '4px 0 0', lineHeight: 1.5 } }, '“Change passcode” is instant: visitors already inside keep access, newcomers need the new code. “Change & lock everyone out” also re-encrypts all files with a new key, so people who knew the old code (or kept a copy) cannot read anything new. It takes longer for big rooms.'), np.el, h('div', { class: 'row' }, bChange, bRotate), prog),
          h('div', { class: 'card', style: { padding: '14px' } }, h('strong', {}, 'Backup your room key'), h('p', { class: 'muted small', style: { margin: '4px 0 8px', lineHeight: 1.5 } }, 'Your room has no server. If this PC is lost, this file (plus any one visitor who cached your room) lets you take it back. Re-export after you rotate the key.'), h('div', { class: 'row' }, h('div', { class: 'grow' }, bp), bBackup)),
          msg),
        actions: [{ label: 'Close', primary: true, onClick: () => close() }],
      }
    })
  }

  // ================================================================= teardown
  async close(navigate = true) {
    if (this.closed) return
    this.closed = true
    removeEventListener('keydown', this._keys)
    try { await this.roomApi.save() } catch { /* not owner / nothing to save */ }
    this.editor?.dispose(); this.world?.dispose()
    api.leaveRoom(this.roomId).catch(() => {})
    if (navigate) this.onLeave()
  }
}
