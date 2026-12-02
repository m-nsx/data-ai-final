// Network metrics dashboard overlay. Pure DOM + canvas, driven by the snapshot the node pushes every second.
import { h, fmtBytes, fmtRate, fmtUptime } from './ui.js'

const CACHE_TEXT = {
  healthy: ['good', 'Healthy', 'Every part of this room is held by visitors, so it stays reachable even if the owner is offline.'],
  thin: ['warn', 'Thin', 'Visitors hold the whole room, but only a few copies exist. One more visit makes it sturdier.'],
  'at-risk': ['warn', 'At risk', 'Some parts of this room exist only on the owner\'s PC right now.'],
  fragile: ['bad', 'Fragile', 'Only the owner holds this room. If their PC goes offline, nobody can load it.'],
  unknown: ['', 'Waiting', 'Collecting replica information from peers…'],
  none: ['', 'No room open', 'Open a room to see how well it is replicated.'],
}
const NODE_TEXT = {
  online: ['good', 'Online'], connecting: ['warn', 'Connecting…'], offline: ['bad', 'Offline'], starting: ['warn', 'Starting…'],
}
const REACH_TEXT = {
  open: 'Directly reachable: peers can connect to you without help.',
  holepunch: 'Behind a NAT/router: connecting through hole-punching (works for most home networks).',
  unknown: 'Detecting your network type…',
}

function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() }

function spark(canvas, data, color, { max = null, fill = true } = {}) {
  const dpr = window.devicePixelRatio || 1
  const w = canvas.clientWidth || 200, hgt = canvas.clientHeight || 36
  if (canvas.width !== w * dpr) { canvas.width = w * dpr; canvas.height = hgt * dpr }
  const c = canvas.getContext('2d'); c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, w, hgt)
  if (!data?.length) return
  const m = max ?? Math.max(1, ...data)
  const pts = data.map((v, i) => [(i / Math.max(1, data.length - 1)) * (w - 2) + 1, hgt - 3 - (Math.min(v, m) / m) * (hgt - 6)])
  c.beginPath(); pts.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)))
  c.strokeStyle = color; c.lineWidth = 1.6; c.lineJoin = 'round'; c.stroke()
  if (fill) { c.lineTo(pts.at(-1)[0], hgt); c.lineTo(pts[0][0], hgt); c.closePath(); c.globalAlpha = .13; c.fillStyle = color; c.fill(); c.globalAlpha = 1 }
}

function ring(pct, color) {
  const r = 30, C = 2 * Math.PI * r
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg'); svg.setAttribute('width', 74); svg.setAttribute('height', 74); svg.setAttribute('viewBox', '0 0 74 74')
  const mk = (cls) => { const c = document.createElementNS(ns, 'circle'); c.setAttribute('cx', 37); c.setAttribute('cy', 37); c.setAttribute('r', r); c.setAttribute('fill', 'none'); c.setAttribute('stroke-width', 7); c.setAttribute('class', cls); return c }
  const bg = mk('bg'); bg.setAttribute('stroke', '#0b0f18')
  const fg = mk('fg'); fg.setAttribute('stroke', color); fg.setAttribute('stroke-linecap', 'round'); fg.setAttribute('stroke-dasharray', `${C}`); fg.setAttribute('transform', 'rotate(-90 37 37)'); fg.style.transition = 'stroke-dashoffset .5s, stroke .3s'
  const t = document.createElementNS(ns, 'text'); t.setAttribute('x', 37); t.setAttribute('y', 42); t.setAttribute('text-anchor', 'middle'); t.setAttribute('fill', '#e8ecf5'); t.setAttribute('font-size', 15); t.setAttribute('font-weight', 700)
  svg.append(bg, fg, t)
  svg.update = (p, col) => { fg.setAttribute('stroke-dashoffset', String(C * (1 - Math.max(0, Math.min(100, p)) / 100))); fg.setAttribute('stroke', col); t.textContent = Math.round(p) + '%' }
  svg.update(pct, color)
  return svg
}

export class Dashboard {
  constructor({ onClose } = {}) {
    this.visible = false
    const q = (cls) => h('span', { class: cls })
    this.e = {
      nodeDot: q('dot'), nodeTxt: q(''), nodeNote: h('div', { class: 'note' }), nodeMeta: h('div', { class: 'note mono' }),
      peers: h('span', {}, '0'), peersSub: h('small', {}, ''), peersNote: h('div', { class: 'note' }), peersSpark: h('canvas', { class: 'spark' }),
      vis: h('span', {}, '0'), visNote: h('div', { class: 'note' }), visList: h('div', { class: 'vlist' }), visSpark: h('canvas', { class: 'spark' }),
      ring: ring(0, '#8e99b3'), cacheState: h('span', {}, ''), cacheNote: h('div', { class: 'note' }),
      barLocal: h('i'), barLocalV: h('span', {}, ''), barSurv: h('i'), barSurvV: h('span', {}, ''), barWell: h('i'), barWellV: h('span', {}, ''), barQuota: h('i'), barQuotaV: h('span', {}, ''),
      repl: h('div', { class: 'note' }), bg: h('div', { class: 'note' }),
      inRate: h('span', {}, ''), outRate: h('span', {}, ''), netSpark: h('canvas', { class: 'spark' }), netSpark2: h('canvas', { class: 'spark' }), totals: h('div', { class: 'note' }),
      tbody: h('tbody'),
    }
    const e = this.e
    const bar = (label, i, v) => h('div', { class: 'bar' }, h('span', {}, label), h('div', { class: 'track' }, i), v)
    this.el = h('section', { class: 'panel dash hidden', 'aria-label': 'Network dashboard' },
      h('div', { class: 'dash-head' }, h('h3', {}, 'Network dashboard'), h('span', { class: 'badge', id: 'dash-live' }, 'live'), h('span', { class: 'grow' }),
        h('button', { class: 'btn small', onclick: () => { this.el.classList.toggle('full') }, title: 'Expand' }, 'Expand'),
        h('button', { class: 'btn small', onclick: () => onClose?.(), 'aria-label': 'Close dashboard' }, 'Close')),
      h('div', { class: 'dgrid' },
        h('div', { class: 'dcard', id: 'card-node' }, h('div', { class: 'k' }, 'Decentralized node'), h('div', { class: 'v' }, e.nodeDot, e.nodeTxt), e.nodeNote, e.nodeMeta),
        h('div', { class: 'dcard', id: 'card-peers' }, h('div', { class: 'k' }, 'Connected peers'), h('div', { class: 'v' }, e.peers, e.peersSub), e.peersNote, e.peersSpark),
        h('div', { class: 'dcard', id: 'card-visitors' }, h('div', { class: 'k' }, 'Visitors online in this room'), h('div', { class: 'v' }, e.vis), e.visNote, e.visList, e.visSpark),
        h('div', { class: 'dcard', id: 'card-cache' }, h('div', { class: 'k' }, 'Cache health · Solidary Cache'),
          h('div', { class: 'gauge' }, e.ring, h('div', {}, h('div', { class: 'v', style: { margin: 0 } }, e.cacheState), e.cacheNote)),
          h('div', { class: 'bars' }, bar('On this PC', e.barLocal, e.barLocalV), bar('Survives w/o owner', e.barSurv, e.barSurvV), bar('Well replicated', e.barWell, e.barWellV), bar('Disk quota', e.barQuota, e.barQuotaV)), e.repl, e.bg),
        h('div', { class: 'dcard wide' }, h('div', { class: 'k' }, 'Traffic'), h('div', { class: 'row', style: { gap: '28px' } },
          h('div', { class: 'grow' }, h('div', { class: 'v' }, '↓ ', e.inRate), e.netSpark), h('div', { class: 'grow' }, h('div', { class: 'v' }, '↑ ', e.outRate), e.netSpark2)), e.totals),
        h('div', { class: 'dcard wide' }, h('div', { class: 'k' }, 'Peers'), h('table', { class: 'peers' }, h('thead', {}, h('tr', {}, ['Peer', 'Latency', 'Connected', 'Role'].map((t) => h('th', {}, t)))), e.tbody))))
    this.last = null
  }

  show() { this.visible = true; this.el.classList.remove('hidden'); if (this.last) this.update(this.last) }
  hide() { this.visible = false; this.el.classList.add('hidden') }
  toggle() { this.visible ? this.hide() : this.show() }

  update(s) {
    this.last = s
    if (!this.visible || !s) return
    const e = this.e
    const good = cssVar('--good'), warn = cssVar('--warn'), bad = cssVar('--bad'), accent = cssVar('--accent'), muted = cssVar('--muted')

    // --- node
    const [cls, label] = NODE_TEXT[s.node?.status] ?? ['', s.node?.status ?? '—']
    e.nodeDot.className = 'dot ' + cls + (s.node?.status !== 'online' ? ' pulse' : ''); e.nodeTxt.textContent = label
    e.nodeNote.textContent = REACH_TEXT[s.node?.reachability] ?? ''
    e.nodeMeta.textContent = `id ${s.node?.peerId ?? '—'} · up ${fmtUptime(s.node?.uptimeS ?? 0)}` + (s.node?.vaultEncrypted === false ? ' · keys not OS-encrypted' : '')

    // --- peers
    const p = s.peers ?? {}
    e.peers.textContent = String(p.connected ?? 0)
    e.peersSub.textContent = `${p.inRoom ?? 0} in this room` + (p.avgRttMs != null ? ` · ${p.avgRttMs} ms avg` : '')
    e.peersNote.textContent = p.connected ? '' : (s.node?.status === 'online' ? 'No peers yet. When someone visits a room you hold, they will appear here.' : 'Waiting for the network…')
    spark(e.peersSpark, s.history?.peers, accent)

    // --- visitors
    const r = s.room ?? {}
    e.vis.textContent = r.active ? String(r.visitorCount ?? 0) : '–'
    e.visNote.textContent = !r.active ? 'Open a room to see who is inside.' : r.ownerOnline ? (r.role === 'owner' ? 'You are hosting this room.' : 'The owner is online.') : 'The owner is offline: this room is being served by visitors.'
    e.visList.replaceChildren(...(r.visitors ?? []).map((v) => h('span', { class: 'vchip' }, h('i', { style: { background: v.color } }), v.name + (v.owner ? ' (host)' : ''))))
    spark(e.visSpark, s.history?.visitors, '#c4a1ff')

    // --- cache
    const c = s.cache ?? {}
    const [ccls, ctxt, cnote] = CACHE_TEXT[c.state] ?? CACHE_TEXT.none
    const col = ccls === 'good' ? good : ccls === 'warn' ? warn : ccls === 'bad' ? bad : muted
    e.ring.update(c.survivablePct ?? 0, col)
    e.cacheState.textContent = ctxt; e.cacheNote.textContent = cnote
    const setBar = (i, v, pct, txt, color = accent) => { i.style.width = Math.max(0, Math.min(100, pct)) + '%'; i.style.background = color; v.textContent = txt }
    setBar(e.barLocal, e.barLocalV, c.localPct ?? 0, Math.round(c.localPct ?? 0) + '%')
    setBar(e.barSurv, e.barSurvV, c.survivablePct ?? 0, Math.round(c.survivablePct ?? 0) + '%', col)
    setBar(e.barWell, e.barWellV, c.wellReplicatedPct ?? 0, Math.round(c.wellReplicatedPct ?? 0) + '%')
    const st = c.store ?? { bytes: 0, quotaBytes: 1 }
    setBar(e.barQuota, e.barQuotaV, (st.bytes / st.quotaBytes) * 100, fmtBytes(st.bytes), st.bytes / st.quotaBytes > .9 ? warn : accent)
    e.repl.textContent = c.total ? `${c.haveLocal}/${c.total} chunks here · copies per chunk: avg ${c.avgReplicas}, min ${c.minReplicas}, target ${c.target} · ${c.peersReporting} peer(s) reporting` : ''
    const bgTxt = { syncing: 'Replicating this room in the background…', complete: 'Fully cached on this PC. You are now helping serve it.', waiting: 'Caught up with what peers currently offer.', 'quota-full': 'Cache quota reached: raise it in Settings to keep more.', off: 'Background caching is off.', idle: '' }[c.background] ?? ''
    e.bg.textContent = bgTxt + (c.stats ? ` Served ${fmtBytes(c.stats.servedBytes)} · fetched ${fmtBytes(c.stats.fetchedBytes)}` + (c.stats.rejected ? ` · ${c.stats.rejected} bad chunk(s) rejected` : '') : '')

    // --- traffic
    const t = s.traffic ?? {}
    e.inRate.textContent = fmtRate(t.inBps ?? 0); e.outRate.textContent = fmtRate(t.outBps ?? 0)
    spark(e.netSpark, s.history?.inBps, good); spark(e.netSpark2, s.history?.outBps, warn)
    e.totals.textContent = `Session total: ${fmtBytes(t.inTotal ?? 0)} down · ${fmtBytes(t.outTotal ?? 0)} up`

    // --- peer table
    const rows = (p.list ?? []).map((x) => h('tr', {}, h('td', { class: 'mono' }, x.id), h('td', {}, x.rttMs != null ? x.rttMs + ' ms' : '…'), h('td', {}, fmtUptime(x.sinceS)),
      h('td', {}, x.owner ? h('span', { class: 'badge owner' }, 'owner') : x.inRoom ? h('span', { class: 'badge good' }, 'in room') : h('span', { class: 'badge' }, 'other room'))))
    e.tbody.replaceChildren(...(rows.length ? rows : [h('tr', {}, h('td', { colspan: 4, class: 'muted' }, 'No connections'))]))
  }
}
