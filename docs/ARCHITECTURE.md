# Architecture

## 1. Stack and why

| Layer | Choice | Why |
|---|---|---|
| Desktop shell | **Electron** (sandboxed renderer, context isolation, strict CSP, IPC allow-list) | One codebase for Windows/macOS/Linux; Node runs the P2P node and Chromium runs WebGL. |
| P2P transport | **Hyperswarm / HyperDHT** (Noise-authenticated UDX streams) | Topic-based discovery on a public DHT and **built-in UDP hole-punching** with no relay servers of ours. Far less glue than libp2p for this use case. |
| Language | JavaScript (ES modules) end to end | The same CRDT/validation code runs in main and renderer. |
| 3D | **Three.js** (GLTFLoader, OrbitControls, TransformControls, PointerLockControls) | Mature gizmos and loaders; no build step needed via import maps. |
| Crypto | Node `crypto` only: Ed25519, AES-256-GCM, scrypt, HKDF, HMAC | No third-party crypto code. |
| State sync | Custom **LWW-Map CRDT** (per-field Lamport clocks) | Tiny, dependency-free, runs in both processes, easy to verify. |
| Persistence | Content-addressed chunk store on disk + atomic JSON files; secrets via OS keychain (`safeStorage`) | Crash-safe, quota-aware. |

Alternatives considered: **libp2p** (more flexible, but you assemble discovery + NAT traversal yourself), **IPFS** (great for static content, awkward for private, mutable, passcode-gated rooms).

## 2. Layers

```
┌──────────────────────────── Renderer (sandboxed Chromium) ───────────────────────────┐
│ app.js (home, onboarding, dialogs) · room-view.js (HUD) · world.js (Three.js)        │
│ editor.js (gizmos, undo, inspector) · dashboard.js (metrics) · api.js (IPC wrapper)  │
└───────────────────────────────── preload.cjs: allow-listed IPC ──────────────────────┘
┌──────────────────────────── Main process (Node) ─────────────────────────────────────┐
│ main.js (window, tray, deep links, dialogs)                                          │
│   └─ core/node.js  RoomverseNode: rooms, assets, scene, settings, metrics            │
│        ├─ room-session.js  per-room: manifest, unlock, index, scene log, presence    │
│        │    └─ replica.js  SOLIDARY CACHE: bitfields, rarest-first, health           │
│        ├─ net/mesh.js      connections, per-room proof-of-passcode auth, rate limits │
│        ├─ net/link.js + framing.js   request/response RPC over any duplex stream     │
│        ├─ net/hyperswarm-transport.js  (prod)   net/memory.js (tests/demo)           │
│        ├─ chunkstore.js (LRU, quota, pinning)  assets.js (chunk + encrypt)           │
│        └─ crypto.js · manifest.js · room-index.js · scenelog.js · vault.js           │
│ shared/scene-crdt.js · shared/strength.js  (also imported by the renderer)           │
└──────────────────────────────────────────────────────────────────────────────────────┘
```
Everything under `core/` has zero Electron dependencies, so the whole backend is tested headlessly (`npm test`, `npm run demo`).

## 3. Core data structures

**Room identity (DID-like).** `roomId = "rv1-" + base32(sha256("roomverse/room/v1" ‖ ownerPublicKey))`. It is self-certifying: anyone can check that a manifest was signed by the key the id commits to. The discovery topic is `sha256("roomverse/topic/v1|" + roomId)`.

**Manifest** (public, tiny, owner-signed, the only mutable object):
```jsonc
{ "v":1, "roomId":"rv1-…", "owner":"<ed25519 pub b64u>", "seq":7, "keyEpoch":2,
  "createdAt":…, "updatedAt":…,
  "gate": { "kdf":{"name":"scrypt","N":32768,"r":8,"p":1,"salt":"…"}, "data":"<AES-GCM(contentKey) b64u>" },
  "indexRef": { "id":"<sha256 of sealed index>", "size":12345 },
  "sig":"<ed25519 over canonical JSON of the rest>" }
```
The **gate** wraps a random 32-byte *content key* under a key derived from the passcode. Changing the passcode only re-wraps (instant); rotating the key re-encrypts every chunk.

**Sealed index** (AES-256-GCM, inside a content-addressed chunk, invisible to non-members):
```jsonc
{ "v":1, "title":"…", "description":"…",
  "scene":  { "rev":4, "chunks":["<hash>",…], "bytes":8123 },       // encrypted CRDT snapshot
  "assets": { "<assetId>": { "name":"turntable.glb", "mime":"model/gltf-binary", "kind":"model|image|video|audio",
              "variants":[ {"tag":"low","bytes":…,"chunks":[…]}, {"tag":"full","bytes":…,"chunks":[…]} ], "meta":{…} } } }
```
**Chunks** are 256 KiB plaintext blocks, each `nonce(12) ‖ AES-GCM ciphertext ‖ tag(16)`, addressed by `sha256(blob)`. Because the id is the hash of the *ciphertext*, any peer can verify a chunk without holding a key, so cache peers never need to read what they replicate.

**Scene object** (value in the CRDT; every field is an independent LWW register):
```jsonc
"lamp-x3k9a": { "type":"light", "color":"#ffd9a0", "intensity":12, "dist":12, "pos":[0,2.4,0], "rot":[0,0,0], "scale":[1,1,1] }
// types: prim(shape,color,metal,rough) · model(asset) · frame(asset,title,url) · text · note · link(url,label) · speaker(asset,volume) · light
// "$room": { floor, wall, sky, w, d, h, ambient, spawn }   (room shell settings)
```

## 4. Peer protocol (per connection)

Framing: `u32 length | kind | body`, JSON or JSON+binary, 4 MiB cap.

1. Both sides send `room{room, nonce}` for each room they have open.
2. Each proves passcode knowledge: `auth{proof = HMAC(authKey, "rv-auth|" ‖ verifierNonce ‖ proverPub ‖ verifierPub)}`. `authKey` is derived from the content key, so only members can produce it; both identities and a fresh nonce are bound in, which blocks replay and relay.
3. Unauthenticated peers may only call `manifest.get` and send signature-verified `manifest`/`owner` messages.
4. Authenticated peers exchange `have{layoutHash, bitfield}`, `chunk.get` (binary reply), `scene.log`, encrypted `pres` presence, and `scene` envelopes.
5. The owner sends `owner{sig}` over the peer's nonce, so visitors learn who is the owner by signature, never by claim.

## 5. Solidary Cache (`replica.js`)

- **Layout**: the ordered, de-duplicated list of every chunk id in a room (index → scene → assets), hashed to a short `layoutHash`. Peers only compare bitfields when layouts match.
- **Serving**: any member serves any chunk it holds that belongs to the room, to any authenticated member.
- **On-demand fetch** (what the viewer needs *now*): tries known holders first (ordered by in-flight load then RTT), probes up to 3 unknown peers, verifies `sha256`, retries with back-off. Bad data costs a peer score; repeated offenders are sidelined for 10 min.
- **Background replication**: while the app runs, pull the **rarest** missing chunks first (fewest known copies) through a token bucket (default 2 MiB/s), only when no viewer demand is pending, and **never evicting** other cached data (it fills spare quota only).
- **Pinning**: owned and favourite rooms are exempt from LRU eviction.
- **Health**: `survivablePct` = share of chunks held by at least one **non-owner** peer, i.e. what newcomers could load if the owner vanished right now. State is `fragile → at-risk → thin → healthy` (healthy: fully survivable and ≥90% at the target replica count of 3).
- **Races handled**: announcements arriving before the layout is known are stashed; new peers ask neighbours to re-announce (`have?`); a manifest is relayed only after the new index is cached locally.

## 6. Live state

Owner edits produce CRDT ops → signed by the owner key (`scenelog.js`) → broadcast to members and relayed by any visitor. Late joiners load the latest encrypted **snapshot** (chunks) plus the signed log tail from any peer. The owner publishes a new snapshot ~4 s after editing stops (compacting the log and bumping the manifest `seq`). Visitors can relay but cannot forge updates.

## 7. Metrics

`RoomverseNode` exposes one snapshot per second: node status & reachability, peers (count, RTT, per-peer role), visitors in the active room (encrypted presence), cache health, store usage, traffic rates and 90-sample histories. `dashboard.js` renders it.

## 8. Extending
- New object type: add a builder in `world.js`, a palette entry and inspector fields in `editor.js`. No protocol change.
- Different transport: implement `start/join/leave/status/destroy` and emit `stream(duplex, remoteIdHex)` (see `net/memory.js`).
- Multiple writers (e.g. guestbooks): the CRDT already supports it; the missing piece is per-writer signatures in `scenelog.js`.
