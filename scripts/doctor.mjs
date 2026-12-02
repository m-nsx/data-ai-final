// `npm run doctor`: checks that everything Roomverse needs is installed and tells you what to do if not.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(root, 'package.json'))
let bad = 0
const ok = (m) => console.log('  ✔', m)
const no = (m, fix) => { bad++; console.log('  ✘', m, fix ? `\n      → ${fix}` : '') }

console.log('Roomverse doctor\n')
const major = Number(process.versions.node.split('.')[0])
major >= 20 ? ok(`Node.js ${process.versions.node}`) : no(`Node.js ${process.versions.node} is too old`, 'install Node 20.11 or newer from https://nodejs.org')
for (const [pkg, why] of [['electron', 'desktop shell'], ['hyperswarm', 'peer-to-peer networking'], ['hyperdht', 'DHT + NAT hole-punching'], ['three', '3D engine']]) {
  try {
    let packageJson
    try { packageJson = require.resolve(pkg + '/package.json') }
    catch (e) {
      if (e.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw e
      packageJson = path.join(root, 'node_modules', pkg, 'package.json')
    }
    const v = JSON.parse(fs.readFileSync(packageJson, 'utf8')).version
    ok(`${pkg} ${v}  (${why})`)
  }
  catch { no(`${pkg} is not installed (${why})`, 'run: npm install') }
}
for (const f of ['node_modules/three/build/three.module.js', 'node_modules/three/examples/jsm/controls/TransformControls.js', 'node_modules/three/examples/jsm/loaders/GLTFLoader.js']) {
  fs.existsSync(path.join(root, f)) ? ok(f) : no(`missing ${f}`, 'run: npm install')
}
try {
  const crypto = require('node:crypto'); crypto.createCipheriv('aes-256-gcm', Buffer.alloc(32), Buffer.alloc(12)); crypto.generateKeyPairSync('ed25519'); ok('Node crypto: AES-256-GCM + Ed25519')
} catch (e) { no('crypto primitives unavailable: ' + e.message) }
console.log(bad ? `\n${bad} problem(s) found.` : '\nAll good. Start the app with:  npm start')
process.exit(bad ? 1 : 0)
