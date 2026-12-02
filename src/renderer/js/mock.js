// In-browser stand-in for the Electron bridge: lets the UI run (and be tested) without the P2P backend.
// It simulates rooms, phases, metrics and a scene so every screen can be exercised. NOT used inside Electron.
export function createMock() {
  const listeners = new Set()
  const emit = (name, ...args) => listeners.forEach((cb) => cb(name, ...args))
  const id = () => 'rv1-' + Array.from({ length: 52 }, () => 'abcdefghijklmnopqrstuvwxyz234567'[Math.floor(Math.random() * 32)]).join('')
  let settings = { displayName: '', avatarColor: '#7aa2ff', cacheQuotaGiB: 2, bgMiBps: 2, cacheMode: 'adaptive', rememberCodes: true, targetReplicas: 3, vaultEncrypted: true }
  const rooms = new Map()
  const scene = () => ({ $room: { name: 'Mock', floor: '#2b3040', wall: '#3b4358', sky: '#0e1220', w: 14, d: 14, h: 4, ambient: 0.85, spawn: [0, 0, 5] }, rug: { type: 'prim', shape: 'box', color: '#6c4f8f', pos: [0, 0.02, 0], rot: [0, 0, 0], scale: [5, 0.04, 3.4] } })
  const summary = (r) => ({ roomId: r.roomId, title: r.title, status: 'ready', role: r.role, link: 'roomverse://' + r.roomId, index: { title: r.title, assets: {} }, scene: scene(), settings, selfId: 'mockpeer', peersAuthed: 2, ownerOnline: true })
  const t0 = Date.now(); const hist = { peers: [], visitors: [], inBps: [], outBps: [], survivable: [] }
  let tick = 0
  const metrics = () => {
    tick++
    const s = Math.min(100, 20 + tick * 4)
    const push = (k, v) => { hist[k].push(v); if (hist[k].length > 90) hist[k].shift() }
    push('peers', 2 + (tick % 3)); push('visitors', 1 + (tick % 2)); push('inBps', 20000 + Math.random() * 90000); push('outBps', 5000 + Math.random() * 40000); push('survivable', s)
    return {
      t: Date.now(), node: { status: 'online', reachability: 'holepunch', peerId: 'a1b2c3d4e5f60718', uptimeS: (Date.now() - t0) / 1000, detail: '', vaultEncrypted: true },
      traffic: { inBps: hist.inBps.at(-1), outBps: hist.outBps.at(-1), inTotal: 5.2e6, outTotal: 1.4e6 },
      peers: { connected: 3, inRoom: 2, avgRttMs: 74, list: [{ id: '7f3a91c2d0', rttMs: 41, sinceS: 120, inRoom: true, owner: true }, { id: 'c20be8a417', rttMs: 98, sinceS: 64, inRoom: true, owner: false }, { id: '19ad5e7733', rttMs: null, sinceS: 3, inRoom: false, owner: false }] },
      room: { active: true, visitorCount: 2, role: 'visitor', ownerOnline: false, visitors: [{ name: 'Mina', color: '#ff8fa3', owner: false }, { name: 'Host', color: '#7aa2ff', owner: true }] },
      cache: { state: s >= 100 ? 'healthy' : s > 60 ? 'thin' : 'at-risk', survivablePct: s, wellReplicatedPct: Math.max(0, s - 30), localPct: 100, total: 42, haveLocal: 42, minReplicas: 2, avgReplicas: 3.1, target: 3, peersReporting: 2, background: 'complete', stats: { fetched: 40, fetchedBytes: 9.4e6, served: 12, servedBytes: 2.2e6, rejected: 0 }, store: { count: 42, bytes: 11e6, quotaBytes: 2 * 1024 ** 3 } },
      history: hist,
    }
  }
  setInterval(() => emit('metrics', metrics()), 1000)
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const api = {
    'app:info': () => ({ version: '0.1.0-mock', selfId: 'mockpeer', platform: 'mock', settings, dataDir: '(browser)' }),
    'settings:get': () => settings,
    'settings:set': (p) => (settings = { ...settings, ...p }),
    'rooms:list': () => [...rooms.values()].map((r) => ({ ...r, link: 'roomverse://' + r.roomId, cachedBytes: 3.4e6, hasKey: true, status: 'closed', peers: 0 })),
    'rooms:create': async (p) => {
      if ((p.passcode ?? '').length < 8) throw Object.assign(new Error('weak'), { code: 'WEAK_PASSCODE' })
      const r = { roomId: id(), title: p.title, role: 'owner', lastVisited: Date.now() }; rooms.set(r.roomId, r); emit('rooms-changed'); return summary(r)
    },
    'rooms:join': async (p) => {
      emit('phase', { phase: 'searching' }); await wait(500); emit('phase', { phase: 'found' }); await wait(300)
      if (p.passcode === 'wrong') throw Object.assign(new Error('x'), { code: 'WRONG_PASSCODE' })
      emit('phase', { phase: 'downloading' }); await wait(400)
      const m = String(p.link).match(/rv1-[a-z2-7]{52}/); if (!m) throw Object.assign(new Error('x'), { code: 'BAD_ROOM_LINK' })
      const r = { roomId: m[0], title: 'Joined mock room', role: 'visitor', lastVisited: Date.now() }; rooms.set(r.roomId, r); return summary(r)
    },
    'rooms:enter': (p) => summary(rooms.get(p.roomId)),
    'rooms:leave': () => {}, 'rooms:forget': (p) => { rooms.delete(p.roomId); emit('rooms-changed') }, 'rooms:favorite': () => true,
    'rooms:summary': (p) => summary(rooms.get(p.roomId)),
    'metrics:get': metrics, 'clipboard:write': () => {}, 'shell:open': () => {},
    'security:import': async () => ({ imported: false }),
  }
  return {
    platform: 'mock',
    async invoke(ch, args) { const f = api[ch]; if (!f) throw new Error('mock: unsupported ' + ch); return f(args ?? {}) },
    on(cb) { listeners.add(cb); return () => listeners.delete(cb) },
    pathFor: () => null,
  }
}
