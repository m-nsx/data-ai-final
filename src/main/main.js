// Electron main process: window + OS integration + IPC. All product logic lives in core/node.js.
import { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, clipboard, Tray, Menu, nativeImage, session } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { RoomverseNode } from '../core/node.js'
import { HyperswarmTransport } from '../core/net/hyperswarm-transport.js'
import { Vault } from '../core/vault.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(here, '..', '..')
const DEV = process.env.RV_DEV === '1'
const PROTOCOL = 'roomverse'

// Run several instances on one PC for testing:  RV_DATA_DIR=/tmp/rv2 npm start
if (process.env.RV_DATA_DIR) app.setPath('userData', path.resolve(process.env.RV_DATA_DIR))
app.setName('Roomverse')

let win = null, tray = null, node = null, quitting = false, pendingLink = null

// ------------------------------------------------------------------ single instance + deep links (roomverse://rv1-…)
const lock = app.requestSingleInstanceLock()
if (!lock) { app.quit() } else {
  app.on('second-instance', (_e, argv) => { const l = argv.find((a) => a.startsWith(PROTOCOL + '://')); if (l) deliverLink(l); showWindow() })
}
if (process.defaultApp && process.argv.length >= 2) app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1])])
else app.setAsDefaultProtocolClient(PROTOCOL)
app.on('open-url', (e, url) => { e.preventDefault(); deliverLink(url) })   // macOS
function deliverLink(url) { if (win && !win.webContents.isLoading()) send('deeplink', url); else pendingLink = url }

const send = (name, ...args) => { if (win && !win.isDestroyed()) win.webContents.send('rv:event', { name, args }) }
const handle = (channel, fn) => ipcMain.handle('rv:' + channel, async (_e, args) => {
  try { return { ok: true, v: await fn(args ?? {}) } }
  catch (e) { return { ok: false, code: e.code ?? 'ERROR', message: e.message ?? String(e) } }
})

// ------------------------------------------------------------------ window
function createWindow() {
  win = new BrowserWindow({
    width: 1360, height: 860, minWidth: 980, minHeight: 640, show: false, backgroundColor: '#0d1017', title: 'Roomverse',
    icon: path.join(ROOT, 'assets', 'icon.png'), autoHideMenuBar: true,
    webPreferences: { preload: path.join(here, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false },
  })
  win.once('ready-to-show', () => win.show())
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  win.webContents.on('did-finish-load', () => { if (pendingLink) { send('deeplink', pendingLink); pendingLink = null } })
  win.on('close', (e) => {
    const bg = node?.settings?.cacheMode !== 'off'
    if (!quitting && bg && tray) { e.preventDefault(); win.hide() }   // keep serving rooms from the tray
  })
  win.loadFile(path.join(ROOT, 'src', 'renderer', 'index.html'))
  if (DEV) win.webContents.openDevTools({ mode: 'detach' })
}
function showWindow() { if (!win) createWindow(); if (win.isMinimized()) win.restore(); win.show(); win.focus() }

function createTray() {
  try {
    const img = nativeImage.createFromPath(path.join(ROOT, 'assets', 'icon.png')).resize({ width: 18, height: 18 })
    tray = new Tray(img)
    tray.setToolTip('Roomverse: serving your rooms')
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open Roomverse', click: showWindow },
      { label: 'Quit (stop serving rooms)', click: () => { quitting = true; app.quit() } },
    ]))
    tray.on('click', showWindow)
  } catch { tray = null }
}

// ------------------------------------------------------------------ helpers
const EXT = {
  glb: ['model', 'model/gltf-binary', 250], png: ['image', 'image/png', 40], jpg: ['image', 'image/jpeg', 40], jpeg: ['image', 'image/jpeg', 40],
  webp: ['image', 'image/webp', 40], gif: ['image', 'image/gif', 40], mp4: ['video', 'video/mp4', 500], webm: ['video', 'video/webm', 500],
  mp3: ['audio', 'audio/mpeg', 60], ogg: ['audio', 'audio/ogg', 60], wav: ['audio', 'audio/wav', 60], m4a: ['audio', 'audio/mp4', 60],
}
function classify(file) {
  const ext = path.extname(file).slice(1).toLowerCase()
  const t = EXT[ext]
  if (!t) throw Object.assign(new Error(`.${ext || '?'} files are not supported. Use GLB models, PNG/JPG/WebP/GIF images, MP4/WebM video or MP3/OGG/WAV audio.`), { code: 'BAD_TYPE' })
  const size = fs.statSync(file).size
  if (size > t[2] * 1024 * 1024) throw Object.assign(new Error(`That ${t[0]} is larger than ${t[2]} MB`), { code: 'TOO_BIG' })
  return { kind: t[0], mime: t[1], size, name: path.basename(file) }
}

function safeUrl(u) {
  const url = new URL(String(u))
  if (!['http:', 'https:'].includes(url.protocol)) throw Object.assign(new Error('Only http(s) links can be opened'), { code: 'BAD_URL' })
  return url.toString()
}

// ------------------------------------------------------------------ IPC
function registerIpc() {
  handle('app:info', () => ({ version: app.getVersion(), selfId: node.selfId, platform: process.platform, settings: node.getSettings(), dataDir: node.dataDir }))
  handle('settings:get', () => node.getSettings())
  handle('settings:set', (p) => node.updateSettings(p))

  handle('rooms:list', () => node.listRooms())
  handle('rooms:create', (p) => node.createRoom(p))
  handle('rooms:join', (p) => node.joinRoom(p))
  handle('rooms:enter', (p) => node.enterRoom(p.roomId))
  handle('rooms:unlock', (p) => node.unlockRoom(p.roomId, p.passcode))
  handle('rooms:leave', (p) => node.leaveRoom(p.roomId))
  handle('rooms:forget', (p) => node.forgetRoom(p.roomId))
  handle('rooms:favorite', (p) => node.toggleFavorite(p.roomId))
  handle('rooms:summary', (p) => node.summary(p.roomId))

  handle('scene:edit', (p) => node.sceneEdit(p.roomId, p.ops))
  handle('scene:save', (p) => node.saveNow(p.roomId))

  handle('asset:pick', async (p) => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Add to your room', properties: ['openFile', 'multiSelections'],
      filters: [{ name: p.filter === 'image' ? 'Images' : 'Models, images, video, audio', extensions: p.filter === 'image' ? ['png', 'jpg', 'jpeg', 'webp', 'gif'] : Object.keys(EXT) }],
    })
    return r.canceled ? [] : r.filePaths.map((f) => { const c = classify(f); return { path: f, ...c, bytes: c.kind === 'image' ? new Uint8Array(fs.readFileSync(f)) : null } })
  })
  handle('asset:import-path', async (p) => {
    const info = classify(p.path)
    const id = await node.importAsset(p.roomId, { ...info, filePath: p.path, meta: p.meta ?? null, previewBytes: p.previewBytes ? Buffer.from(p.previewBytes) : null,
      onProgress: (bytes) => send('import-progress', { name: info.name, bytes, total: info.size }) })
    return { assetId: id, ...info }
  })
  handle('asset:import-bytes', async (p) => {
    const bytes = Buffer.from(p.bytes)
    const id = await node.importAsset(p.roomId, { name: p.name, mime: p.mime, kind: p.kind, bytes, previewBytes: p.previewBytes ? Buffer.from(p.previewBytes) : null, meta: p.meta ?? null })
    return { assetId: id, kind: p.kind, name: p.name, size: bytes.length }
  })
  handle('asset:remove', (p) => node.removeAsset(p.roomId, p.assetId))
  handle('asset:read', (p) => node.readAsset(p.roomId, p.assetId, { tag: p.tag, priority: p.priority ?? 1 }))

  handle('security:passcode', (p) => node.changePasscode(p.roomId, p.passcode))
  handle('security:rotate', (p) => node.rotateKey(p.roomId, p.passcode, (f) => send('rotate-progress', f)))
  handle('security:export', async (p) => {
    const json = await node.exportOwnerKey(p.roomId, p.passphrase)
    const r = await dialog.showSaveDialog(win, { title: 'Save room key backup', defaultPath: 'roomverse-key-backup.rvkey', filters: [{ name: 'Roomverse key backup', extensions: ['rvkey'] }] })
    if (r.canceled || !r.filePath) return { saved: false }
    fs.writeFileSync(r.filePath, json, { mode: 0o600 })
    return { saved: true, path: r.filePath }
  })
  handle('security:import', async (p) => {
    const r = await dialog.showOpenDialog(win, { title: 'Open room key backup', properties: ['openFile'], filters: [{ name: 'Roomverse key backup', extensions: ['rvkey'] }] })
    if (r.canceled || !r.filePaths[0]) return { imported: false }
    return { imported: true, ...(await node.importOwnerKey(fs.readFileSync(r.filePaths[0], 'utf8'), p.passphrase)) }
  })

  handle('presence:set', (p) => { node.setPresence(p.roomId, p.state) })
  handle('metrics:get', () => node.metrics.snapshot())
  handle('shell:open', (p) => shell.openExternal(safeUrl(p.url)))
  handle('clipboard:write', (p) => { clipboard.writeText(String(p.text).slice(0, 2000)) })
}

function forwardEvents() {
  for (const name of ['metrics', 'scene-change', 'presence', 'index', 'rooms-changed', 'phase', 'key-expired', 'save-state', 'log']) {
    node.on(name, (...args) => send(name, ...args))
  }
}

// ------------------------------------------------------------------ boot
app.whenReady().then(async () => {
  // Deny every permission request (camera, mic, geolocation…): the UI never needs them.
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => {
    cb(permission === 'pointerLock' && wc === win?.webContents)
  })
  Menu.setApplicationMenu(null)

  node = new RoomverseNode({
    dataDir: path.join(app.getPath('userData'), 'roomverse'),
    transport: new HyperswarmTransport(),
    vault: new Vault(safeStorage),
  })
  registerIpc()
  forwardEvents()
  createWindow()
  createTray()
  node.start().catch((e) => { dialog.showErrorBox('Roomverse could not start', String(e?.stack ?? e)); quitting = true; app.quit() })
})

app.on('activate', showWindow)
app.on('before-quit', () => { quitting = true })
app.on('window-all-closed', () => { if (process.platform !== 'darwin' && (quitting || !tray)) app.quit() })
app.on('will-quit', (e) => {
  if (node?.started) { e.preventDefault(); const n = node; node = null; n.stop().finally(() => app.exit(0)) }
})
