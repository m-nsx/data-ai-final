// Home screen, onboarding, create/join flows, settings. The 3D room view is loaded lazily (room-view.js).
import { api, ensureBridge, friendly } from './api.js'
import { h, $, toast, modal, confirmDialog, fmtBytes, fmtAgo, passcodeField, generatePassphrase, colorPicker, seededColors, clear, debounce } from './ui.js'
import { Dashboard } from './dashboard.js'
import { estimateStrength } from '../../shared/strength.js'

const S = { settings: null, rooms: [], metrics: null, view: null, busy: false, phase: null }
let homeDash = null

// ================================================================= boot
async function boot() {
  await ensureBridge()
  S.settings = await api.getSettings()
  api.on(onEvent)
  addEventListener('keydown', (e) => { if (e.key === 'Tab' && !S.view) { e.preventDefault(); homeDash?.toggle() } })
  renderHome()
  await refreshRooms()
  if (!S.settings.displayName) onboarding()
  if (api.isMock) toast('Preview mode: no network backend (open the desktop app for real rooms)', 'info', 6000)
}

function onEvent(name, ...args) {
  switch (name) {
    case 'metrics': S.metrics = args[0]; renderChips(); homeDash?.update(args[0]); S.view?.onMetrics(args[0]); break
    case 'rooms-changed': refreshRooms(); break
    case 'phase': S.phase = args[0]; renderPhase(); break
    case 'deeplink': openJoin(args[0]); break
    case 'log': console.info('[node]', ...args); break
    default: S.view?.onEvent(name, ...args)
  }
}

async function refreshRooms() { S.rooms = await api.listRooms(); renderRooms() }

// ================================================================= home
function renderHome() {
  const home = $('#home'); clear(home)
  homeDash = new Dashboard({ onClose: () => homeDash.hide() })
  home.append(
    h('header', { class: 'topbar' },
      h('div', { class: 'logo' }, h('img', { src: '../../assets/icon.png', alt: '' }), 'Roomverse'),
      h('div', { class: 'chips', id: 'chips' })),
    h('div', { class: 'home-body' },
      h('section', { class: 'hero' },
        h('div', { class: 'card' }, h('h2', {}, 'Build your room'), h('p', {}, 'A 3D space for the things you love: music, art, links, places. It lives on your PC and gets cached by every visitor, so it stays reachable even when you are offline. No server, no account.'),
          h('button', { class: 'btn primary', id: 'btn-create', onclick: openCreate }, 'Create a room')),
        h('div', { class: 'card' }, h('h2', {}, 'Visit a room'), h('p', {}, 'Paste a room link (roomverse://…) and the passcode its owner gave you. Rooms are end-to-end encrypted: only people with the passcode can read them.'),
          h('div', { class: 'row' }, h('button', { class: 'btn primary', id: 'btn-join', onclick: () => openJoin() }, 'Join with a link'), h('button', { class: 'btn', onclick: openRecover }, 'Restore my room from a backup')))),
      h('div', { class: 'section-title' }, h('span', {}, 'Your rooms'), h('span', { class: 'row' }, h('button', { class: 'btn small', id: 'btn-net', onclick: () => homeDash.toggle(), title: 'Tab' }, 'Network'), h('button', { class: 'btn small', id: 'btn-settings', onclick: openSettings }, 'Settings'))),
      h('div', { id: 'rooms' })),
    homeDash.el)
  renderChips()
}

function renderChips() {
  const box = $('#chips'); if (!box) return
  const m = S.metrics, st = m?.node?.status ?? 'starting'
  const cls = st === 'online' ? 'good' : st === 'offline' ? 'bad' : 'warn'
  clear(box).append(
    h('div', { class: 'chip click', onclick: () => homeDash.toggle(), title: 'Open network dashboard' }, h('span', { class: 'dot ' + cls + (st === 'online' ? '' : ' pulse') }), st === 'online' ? 'Connected to the network' : st === 'offline' ? 'Offline' : 'Connecting…'),
    h('div', { class: 'chip' }, `${m?.peers?.connected ?? 0} peers`),
    h('div', { class: 'chip', title: 'Rooms you are hosting or caching' }, `${m?.rooms?.open ?? 0} rooms active`))
}

function renderRooms() {
  const box = $('#rooms'); if (!box) return
  clear(box)
  if (!S.rooms.length) {
    box.append(h('div', { class: 'empty' }, h('div', { style: { fontSize: '30px', marginBottom: '6px' } }, '🏠'), h('div', {}, 'No rooms yet.'), h('div', { class: 'small' }, 'Create one, or join a friend\'s room with their link.')))
    return
  }
  const grid = h('div', { class: 'rooms-grid' })
  for (const r of S.rooms) {
    const [c1, c2] = seededColors(r.roomId)
    grid.append(h('article', { class: 'card room-card', tabIndex: 0, role: 'button', 'aria-label': `Open ${r.title}`, onclick: () => enter(r), onkeydown: (e) => { if (e.key === 'Enter') enter(r) } },
      h('div', { class: 'thumb', style: { '--c1': c1, '--c2': c2 } }),
      h('h3', {}, r.title),
      h('div', { class: 'meta' }, h('span', { class: 'badge ' + (r.role === 'owner' ? 'owner' : '') }, r.role === 'owner' ? 'Yours' : 'Visitor'), h('span', { class: 'badge' }, fmtBytes(r.cachedBytes) + ' cached'), h('span', { class: 'small muted' }, fmtAgo(r.lastVisited))),
      h('div', { class: 'actions' },
        h('button', { class: 'btn small', title: 'Copy link', onclick: (e) => { e.stopPropagation(); api.copy(r.link); toast('Link copied', 'good') } }, 'Link'),
        h('button', { class: 'btn small danger', title: r.role === 'owner' ? 'Remove from this PC' : 'Forget', onclick: (e) => { e.stopPropagation(); forget(r) } }, '✕'))))
  }
  box.append(grid)
}

async function forget(r) {
  const own = r.role === 'owner'
  const ok = await confirmDialog(own ? 'Remove this room from this PC?' : 'Forget this room?',
    own ? 'Your room key will be deleted from this computer. Unless you exported a key backup, you will lose the ability to edit this room forever. Visitors who cached it can still load the last version.' : 'The cached copy on this PC is deleted. You can join again with the link and passcode.',
    { yes: own ? 'Remove anyway' : 'Forget', danger: true })
  if (ok) { await api.forgetRoom(r.roomId); toast('Removed'); refreshRooms() }
}

// ================================================================= onboarding (first run, zero config)
function onboarding() {
  let step = 0, name = '', color = '#7aa2ff'
  modal((close) => {
    const body = h('div')
    const dots = h('div', { class: 'steps' })
    const nameInput = h('input', { class: 'input', placeholder: 'e.g. Mina', maxLength: 24 })
    const cp = colorPicker(color, (c) => { color = c })
    const render = () => {
      dots.replaceChildren(...[0, 1].map((i) => h('i', { class: i <= step ? 'on' : '' })))
      body.replaceChildren(step === 0
        ? h('div', {}, h('p', { class: 'sub' }, 'Rooms live on people\'s own computers and travel peer-to-peer. There is nothing to sign up for or configure. Everyone who visits a room also helps keep it online (the "Solidary Cache"), so a room stays reachable when its owner is away.'),
          h('div', { class: 'small muted', style: { lineHeight: 1.6 } }, '• Rooms are end-to-end encrypted with a passcode.', h('br'), '• Your computer may use some disk space to cache rooms you visit. You control how much in Settings.'))
        : h('div', {}, h('label', { class: 'field' }, h('span', {}, 'What should people call you?'), nameInput), h('div', { class: 'small muted', style: { marginBottom: '6px' } }, 'Avatar colour'), cp.el))
    }
    render()
    const next = async () => {
      if (step === 0) { step = 1; render(); nameInput.focus(); return }
      S.settings = await api.setSettings({ displayName: nameInput.value.trim() || 'Guest', avatarColor: cp.value() })
      close(true)
    }
    return { title: step === 0 ? 'Welcome to Roomverse' : 'Welcome to Roomverse', dismissable: false, body: h('div', {}, body, dots), actions: [{ label: 'Skip', onClick: async () => { S.settings = await api.setSettings({ displayName: 'Guest' }); close() } }, { label: 'Continue', primary: true, onClick: next }] }
  })
}

// ================================================================= create
function openCreate() {
  modal((close) => {
    const title = h('input', { class: 'input', placeholder: 'e.g. Mina\'s vinyl corner', maxLength: 80 })
    const pc = passcodeField('Passcode (visitors will need it)', estimateStrength, { onGenerate: () => generatePassphrase(4) })
    const err = h('div', { class: 'small', style: { color: 'var(--bad)', minHeight: '18px' } })
    const go = async (btn) => {
      err.textContent = ''
      btn.disabled = true
      try {
        const sum = await api.createRoom({ title: title.value, passcode: pc.value() })
        const passcode = pc.value()
        close(true)
        await openRoom(sum)
        shareDialog(sum.link, passcode, true)
      } catch (e) { err.textContent = friendly(e); btn.disabled = false }
    }
    return {
      title: 'Create a room', sub: 'Pick a name and a passcode. You can change the passcode any time. The room is encrypted with it, and nobody can recover it for you, so keep it somewhere safe.',
      body: h('div', {}, h('label', { class: 'field' }, h('span', {}, 'Room name'), title), pc.el, err),
      actions: [{ label: 'Cancel', onClick: () => close() }, { label: 'Create room', primary: true, onClick: (_c, btn) => go(btn) }],
    }
  })
}

export function shareDialog(link, passcode = null, fresh = false) {
  modal((close) => ({
    title: fresh ? 'Your room is ready 🎉' : 'Share this room',
    sub: 'Send people the link. Share the passcode separately (for example in a different chat) so a leaked link alone is useless.',
    body: h('div', {},
      h('label', { class: 'field' }, h('span', {}, 'Room link'), h('div', { class: 'row' }, h('input', { class: 'input mono', readOnly: true, value: link, onfocus: (e) => e.target.select() }), h('button', { class: 'btn', onclick: () => { api.copy(link); toast('Link copied', 'good') } }, 'Copy'))),
      passcode ? h('label', { class: 'field' }, h('span', {}, 'Passcode'), h('div', { class: 'row' }, h('input', { class: 'input mono', readOnly: true, value: passcode }), h('button', { class: 'btn', onclick: () => { api.copy(passcode); toast('Passcode copied', 'good') } }, 'Copy'))) : null,
      h('div', { class: 'small muted', style: { lineHeight: 1.5 } }, 'Tip: also open Security → Back up key once. If this PC dies, the backup lets you take over your room again from any visitor\'s cached copy.')),
    actions: [{ label: 'Done', primary: true, onClick: () => close() }],
  }))
}

// ================================================================= join
const PHASE_TEXT = { searching: 'Looking for the room on the network…', found: 'Room found. Checking the passcode…', unlocking: 'Unlocking…', downloading: 'Downloading the room from nearby peers…', ready: 'Ready' }
function renderPhase() { const el = $('#join-phase'); if (el && S.phase) el.textContent = PHASE_TEXT[S.phase.phase] ?? '' }

export function openJoin(prefill = '') {
  modal((close) => {
    const link = h('input', { class: 'input mono', placeholder: 'roomverse://rv1-…', value: prefill, spellcheck: false })
    const pass = h('input', { class: 'input', type: 'password', placeholder: 'Passcode from the owner', autocomplete: 'off' })
    const show = h('label', { class: 'small muted row', style: { marginTop: '-4px' } }, h('input', { type: 'checkbox', onchange: (e) => { pass.type = e.target.checked ? 'text' : 'password' } }), 'Show passcode')
    const phase = h('div', { id: 'join-phase', class: 'small muted', style: { minHeight: '20px' } })
    const err = h('div', { class: 'small', style: { color: 'var(--bad)', minHeight: '18px' } })
    const bar = h('div', { class: 'progress hidden' }, h('i'))
    const submit = async () => {
      err.textContent = ''; S.phase = null
      bar.classList.remove('hidden'); bar.firstChild.style.width = '35%'
      try {
        const sum = await api.joinRoom({ link: link.value, passcode: pass.value })
        close(true); await openRoom(sum)
      } catch (e) { err.textContent = friendly(e); phase.textContent = ''; bar.classList.add('hidden') }
    }
    pass.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit() })
    link.addEventListener('keydown', (e) => { if (e.key === 'Enter') pass.focus() })
    return {
      title: 'Join a room', sub: 'Everything happens peer-to-peer. The first visit can take a few seconds while we find someone who holds the room.',
      body: h('div', {}, h('label', { class: 'field' }, h('span', {}, 'Room link'), link), h('label', { class: 'field' }, h('span', {}, 'Passcode'), pass), show, bar, phase, err),
      actions: [{ label: 'Cancel', onClick: () => close() }, { label: 'Join', primary: true, onClick: submit }],
    }
  })
}

async function enter(r) {
  if (S.busy) return
  S.busy = true
  try { await openRoom(await api.enterRoom(r.roomId)) }
  catch (e) {
    if (e.code === 'NEEDS_PASSCODE' || !r.hasKey) askPasscode(r)
    else toast(friendly(e), 'error', 5500)
  } finally { S.busy = false }
}

export function askPasscode(r, then) {
  modal((close) => {
    const pass = h('input', { class: 'input', type: 'password', autocomplete: 'off' }); const err = h('div', { class: 'small', style: { color: 'var(--bad)', minHeight: '18px' } })
    const go = async () => { try { const s = await api.unlockRoom(r.roomId, pass.value); close(true); await (then ? then(s) : openRoom(s)) } catch (e) { err.textContent = friendly(e) } }
    pass.addEventListener('keydown', (e) => { if (e.key === 'Enter') go() })
    return { title: `Passcode for ${r.title ?? 'this room'}`, body: h('div', {}, h('label', { class: 'field' }, h('span', {}, 'Passcode'), pass), err), actions: [{ label: 'Cancel', onClick: () => close() }, { label: 'Unlock', primary: true, onClick: go }] }
  })
}

// ================================================================= recover owner key
function openRecover() {
  modal((close) => {
    const pass = h('input', { class: 'input', type: 'password', autocomplete: 'off', placeholder: 'Backup passphrase' }); const err = h('div', { class: 'small', style: { color: 'var(--bad)', minHeight: '18px' } })
    const go = async () => {
      try {
        const r = await api.importKey(pass.value)
        if (!r.imported) return
        close(true); toast(r.recovering ? 'Key restored. Looking for your room among visitors…' : 'Room restored', 'good', 5000); refreshRooms()
      } catch (e) { err.textContent = friendly(e) }
    }
    return { title: 'Restore a room from a key backup', sub: 'Choose the .rvkey file you saved from Security → Back up key. If anyone who visited your room is online, your room comes back, including everything they cached.',
      body: h('div', {}, h('label', { class: 'field' }, h('span', {}, 'Backup passphrase'), pass), err), actions: [{ label: 'Cancel', onClick: () => close() }, { label: 'Choose file…', primary: true, onClick: go }] }
  })
}

// ================================================================= settings
function openSettings() {
  modal((close) => {
    const s = S.settings
    const name = h('input', { class: 'input', value: s.displayName, maxLength: 24 })
    const cp = colorPicker(s.avatarColor)
    const quota = h('input', { class: 'input', type: 'number', min: 0.1, max: 500, step: 0.5, value: s.cacheQuotaGiB })
    const bw = h('input', { class: 'input', type: 'number', min: 0.1, max: 100, step: 0.5, value: s.bgMiBps })
    const mode = h('select', { class: 'input' }, ...[['adaptive', 'Rooms I open (recommended)'], ['always', 'All rooms I remember, whenever the app runs'], ['off', 'Off: only fetch what I view']].map(([v, l]) => h('option', { value: v, selected: s.cacheMode === v }, l)))
    const remember = h('input', { type: 'checkbox', checked: s.rememberCodes })
    return {
      title: 'Settings', wide: true,
      body: h('div', {},
        h('div', { class: 'row wrap' }, h('label', { class: 'field grow' }, h('span', {}, 'Display name'), name), h('div', { class: 'field' }, h('span', { class: 'muted small' }, 'Avatar colour'), cp.el)),
        h('h3', { style: { margin: '14px 0 2px' } }, 'Solidary Cache'),
        h('p', { class: 'muted small', style: { margin: '0 0 6px', lineHeight: 1.5 } }, 'Help keep rooms online: your PC stores encrypted pieces of rooms you visit and serves them to others. You can never read rooms you don\'t have the passcode for.'),
        h('div', { class: 'row wrap' }, h('label', { class: 'field grow' }, h('span', {}, 'Disk space for cached rooms (GB)'), quota), h('label', { class: 'field grow' }, h('span', {}, 'Background download speed (MB/s)'), bw)),
        h('label', { class: 'field' }, h('span', {}, 'Cache mode'), mode),
        h('label', { class: 'row small', style: { margin: '10px 0' } }, remember, 'Remember room passcodes on this PC (stored in your OS keychain)'),
        s.vaultEncrypted === false ? h('div', { class: 'badge warn', style: { padding: '6px 10px', whiteSpace: 'normal' } }, 'Your OS keychain is unavailable, so remembered keys are stored without OS encryption on this PC.') : null),
      actions: [{ label: 'Cancel', onClick: () => close() }, { label: 'Save', primary: true, onClick: async () => {
        S.settings = await api.setSettings({ displayName: name.value.trim() || 'Guest', avatarColor: cp.value(), cacheQuotaGiB: Number(quota.value), bgMiBps: Number(bw.value), cacheMode: mode.value, rememberCodes: remember.checked })
        close(true); toast('Settings saved', 'good'); refreshRooms()
      } }],
    }
  })
}

// ================================================================= enter a room view
export async function openRoom(summary) {
  const { RoomView } = await import('./room-view.js')       // loads Three.js only when a room is actually opened
  if (S.view) { await S.view.close(false) }
  $('#home').classList.add('hidden'); $('#room').classList.remove('hidden')
  S.view = new RoomView({ root: $('#room'), summary, settings: S.settings, onLeave: backHome, shareDialog, askPasscode, openJoin, getMetrics: () => S.metrics })
  await S.view.start()
}

async function backHome() {
  S.view = null
  $('#room').classList.add('hidden'); clear($('#room')); $('#home').classList.remove('hidden')
  refreshRooms()
}

boot().catch((e) => { console.error(e); document.body.append(h('pre', { style: { color: '#ff8', padding: '20px', whiteSpace: 'pre-wrap' } }, 'Roomverse failed to start:\n' + (e?.stack ?? e))) })
