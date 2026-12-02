// Headless simulation of the Solidary Cache using the real application core (no Electron, no network):
//   owner creates a room with assets -> visitors join and replicate -> owner goes offline -> a newcomer still loads the room.
// Run:  npm run demo
import os from 'node:os'
import fs from 'node:fs/promises'
import path from 'node:path'
import { RoomverseNode } from '../src/core/node.js'
import { MemoryHub, MemoryTransport } from '../src/core/net/memory.js'
import { Vault } from '../src/core/vault.js'
import { randomBytes } from '../src/core/crypto.js'

const hub = new MemoryHub()
const dirs = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function boot(name) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `rv-demo-${name}-`)); dirs.push(dir)
  const n = new RoomverseNode({ dataDir: dir, transport: new MemoryTransport(hub), vault: new Vault(null), kdfParams: { N: 2 ** 12, r: 8, p: 1 } })
  await n.start(); await n.updateSettings({ displayName: name, bgMiBps: 100 }); n.label = name
  return n
}
const say = (m) => console.log(m)
const health = (n, id) => n.sessions.get(id).replica.health()
const row = (n, id) => { const h = health(n, id); return `${n.label.padEnd(8)} local ${String(h.localPct).padStart(5)}%  survives-without-owner ${String(h.survivablePct).padStart(5)}%  state=${h.state}  ownerOnline=${h.ownerOnline}` }
async function until(fn, what, ms = 15000) { const t = Date.now(); while (!(await fn())) { if (Date.now() - t > ms) throw new Error('timeout: ' + what); await sleep(40) } }

const owner = await boot('Owner'), ana = await boot('Ana'), ben = await boot('Ben'), cy = await boot('Cy')
say('1. Owner creates a passcode-protected room and adds a 3 MB "model"')
const room = await owner.createRoom({ title: 'Vinyl Corner', passcode: 'amber lantern velvet orbit' })
const model = randomBytes(3 * 1024 * 1024)
const assetId = await owner.importAsset(room.roomId, { name: 'turntable.glb', mime: 'model/gltf-binary', kind: 'model', bytes: model })
owner.sceneEdit(room.roomId, [{ op: 'create', id: 'tt', props: { type: 'model', asset: assetId, pos: [1, 0, 1], rot: [0, 0, 0], scale: [1, 1, 1] } }])
await owner.saveNow(room.roomId); await owner.enterRoom(room.roomId)
say('   room id  ' + room.roomId + '\n   ' + row(owner, room.roomId))

say('\n2. Ana visits (wrong code first, then the right one)')
await ana.joinRoom({ link: room.link, passcode: 'not the code' }).catch((e) => say('   wrong passcode -> ' + e.code))
await ana.joinRoom({ link: room.link, passcode: 'amber lantern velvet orbit' })
await until(() => health(ana, room.roomId).localPct === 100, 'ana cache')
await sleep(1500)
say('   ' + row(ana, room.roomId)); say('   ' + row(owner, room.roomId))

say('\n3. Ben visits too: chunks now come from both Owner and Ana')
await ben.joinRoom({ link: room.link, passcode: 'amber lantern velvet orbit' })
await until(() => health(ben, room.roomId).localPct === 100, 'ben cache'); await sleep(1500)
say('   ' + row(ben, room.roomId) + `\n   Ben fetched ${(ben.sessions.get(room.roomId).replica.stats.fetchedBytes / 1048576).toFixed(1)} MB`)

say('\n4. The owner switches their PC off')
await owner.stop(); await sleep(800)
say('   ' + row(ana, room.roomId))

say('\n5. Cy visits for the first time while the owner is OFFLINE')
const t0 = Date.now()
const sum = await cy.joinRoom({ link: room.link, passcode: 'amber lantern velvet orbit' })
const { bytes } = await cy.readAsset(room.roomId, assetId)
say(`   loaded "${sum.title}" with ${Object.keys(sum.scene).length} objects in ${Date.now() - t0} ms`)
say('   asset intact: ' + Buffer.from(bytes).equals(model) + `  (${(bytes.length / 1048576).toFixed(1)} MB served by peers)`)
say('   ' + row(cy, room.roomId))
for (const n of [ana, ben, cy]) await n.stop()
for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
