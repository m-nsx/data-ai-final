// Tiny DOM + UI helpers (no framework, no build step).
export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue
    if (k === 'class') el.className = v
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v)
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v)
    else if (k === 'html') throw new Error('html prop is disabled; use text children')
    else if (k in el && k !== 'list') { try { el[k] = v } catch { el.setAttribute(k, v) } }
    else el.setAttribute(k, v === true ? '' : v)
  }
  append(el, kids)
  return el
}
function append(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue
    el.append(k instanceof Node ? k : document.createTextNode(String(k)))
  }
}
export const $ = (sel, root = document) => root.querySelector(sel)
export const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el }

export function toast(message, kind = 'info', ms = 3600) {
  const t = h('div', { class: 'toast ' + kind, role: 'status' }, message)
  $('#toasts').append(t)
  setTimeout(() => t.remove(), ms)
}

export function fmtBytes(n) {
  n = Number(n) || 0
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++ }
  return (i === 0 ? n : n.toFixed(n >= 100 ? 0 : n >= 10 ? 1 : 2)) + ' ' + u[i]
}
export const fmtRate = (n) => fmtBytes(n) + '/s'
export function fmtAgo(ts) {
  if (!ts) return 'never'
  const s = Math.max(0, (Date.now() - ts) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return Math.floor(s / 60) + ' min ago'
  if (s < 86400) return Math.floor(s / 3600) + ' h ago'
  return Math.floor(s / 86400) + ' d ago'
}
export function fmtUptime(s) { s = Math.floor(s); const m = Math.floor(s / 60); return m < 1 ? s + 's' : m < 60 ? m + 'm' : Math.floor(m / 60) + 'h ' + (m % 60) + 'm' }

/** Open a modal. `build(close)` returns {title, sub?, body, actions?:[{label, primary?, danger?, onClick(close)}], wide?}. */
export function modal(build) {
  const root = $('#modal-root')
  const prevFocus = document.activeElement
  let closed = false
  const close = (val) => { if (closed) return; closed = true; scrim.remove(); prevFocus?.focus?.(); res?.(val) }
  let res
  const spec = build(close)
  const scrim = h('div', { class: 'scrim', onmousedown: (e) => { if (e.target === scrim && spec.dismissable !== false) close(null) } },
    h('div', { class: 'modal' + (spec.wide ? ' wide' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': spec.title },
      h('h2', {}, spec.title), spec.sub ? h('p', { class: 'sub' }, spec.sub) : null, spec.body,
      spec.actions ? h('div', { class: 'actions' }, spec.actions.map((a) => h('button', { class: 'btn ' + (a.primary ? 'primary ' : '') + (a.danger ? 'danger' : ''), onclick: (e) => a.onClick(close, e.currentTarget) }, a.label))) : null))
  scrim.addEventListener('keydown', (e) => { if (e.key === 'Escape' && spec.dismissable !== false) close(null) })
  root.append(scrim)
  ;(scrim.querySelector('input,textarea,select') ?? scrim.querySelector('button'))?.focus()
  return new Promise((r) => { res = r })
}

export const confirmDialog = (title, sub, { yes = 'Confirm', danger = false } = {}) =>
  modal((close) => ({ title, sub, body: h('div'), actions: [{ label: 'Cancel', onClick: () => close(false) }, { label: yes, primary: !danger, danger, onClick: () => close(true) }] }))

/** Passcode field with live strength meter. Returns {el, input, value()}. */
export function passcodeField(label, estimate, { onGenerate } = {}) {
  const meter = h('i'); const hint = h('div', { class: 'small muted', style: { marginTop: '4px' } }, ' ')
  const input = h('input', { class: 'input', type: 'text', autocomplete: 'off', spellcheck: false, placeholder: 'e.g. four random words, or 12+ characters' })
  const colors = ['#2a3347', '#ff6b6b', '#f2b84b', '#8fd16b', '#4cd08a']
  const upd = () => { const r = estimate(input.value); meter.style.width = (r.score * 25) + '%'; meter.style.background = colors[r.score]; hint.textContent = input.value ? `${r.label} · ~${r.bits} bits` + (r.ok ? '' : ' · too weak') : ' ' }
  input.addEventListener('input', upd)
  const row = h('div', { class: 'row' }, h('div', { class: 'grow' }, input),
    onGenerate ? h('button', { class: 'btn', type: 'button', title: 'Generate a memorable passphrase', onclick: () => { input.value = onGenerate(); upd() } }, 'Generate') : null)
  return { el: h('label', { class: 'field' }, h('span', {}, label), row, h('div', { class: 'strength' }, meter), hint), input, value: () => input.value }
}

const WORDS = ['amber', 'lantern', 'velvet', 'orbit', 'maple', 'comet', 'harbor', 'pixel', 'violet', 'meadow', 'cobalt', 'ember', 'quartz', 'willow', 'tundra', 'saffron', 'nimbus', 'cedar', 'marble', 'falcon', 'ripple', 'juniper', 'copper', 'aurora', 'thistle', 'basalt', 'lotus', 'sparrow', 'canyon', 'mosaic', 'zephyr', 'ivory', 'glacier', 'ferry', 'blossom', 'rocket', 'tulip', 'prairie', 'sonnet', 'coral', 'dune', 'monsoon', 'pebble', 'vortex', 'walnut', 'yonder', 'kettle', 'raven']
export function generatePassphrase(n = 4) {
  const rnd = new Uint32Array(n); crypto.getRandomValues(rnd)
  return Array.from(rnd, (x) => WORDS[x % WORDS.length]).join(' ')
}

export const AVATAR_COLORS = ['#7aa2ff', '#ff8fa3', '#ffc857', '#6ee7b7', '#c4a1ff', '#ff9f6b', '#5fd3f3', '#e5e5e5']
export function colorPicker(initial, onChange) {
  let cur = initial
  const wrap = h('div', { class: 'swatches' })
  const render = () => { wrap.replaceChildren(...AVATAR_COLORS.map((c) => h('button', { class: 'swatch' + (c === cur ? ' on' : ''), style: { background: c }, type: 'button', 'aria-label': c, onclick: () => { cur = c; onChange?.(c); render() } }))) }
  render()
  return { el: wrap, value: () => cur }
}
export function seededColors(id) {
  let hsh = 0; for (const ch of id) hsh = (hsh * 31 + ch.charCodeAt(0)) >>> 0
  const a = hsh % 360, b = (a + 50 + (hsh >> 8) % 60) % 360
  return [`hsl(${a} 55% 38%)`, `hsl(${b} 60% 24%)`]
}
export function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms) } }
