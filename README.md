<div align="center">

# Roomverse

</div>

<p align="center">
  <img src="assets/icon.png" alt="Roomverse icon" width="160">
</p>

<p align="center">
  <strong>Serverless, peer-to-peer 3D rooms for the things you love.</strong>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT-green.svg"></a>
  <img alt="Node.js" src="https://img.shields.io/badge/node.js-20.11+-339933.svg?logo=node.js&logoColor=white">
  <img alt="Electron" src="https://img.shields.io/badge/Electron-desktop-47848F.svg?logo=electron&logoColor=white">
  <img alt="Three.js" src="https://img.shields.io/badge/Three.js-3D-000000.svg?logo=threedotjs&logoColor=white">
  <img alt="Peer-to-peer" src="https://img.shields.io/badge/network-peer--to--peer-7957D5.svg">
</p>

<p align="center">
  Create a room, curate images and 3D models, invite visitors, and keep the experience available across a peer network — with no account or central media server.
</p>

---

## Table of contents

- [Overview](#overview)
- [Why Roomverse](#why-roomverse)
- [Key features](#key-features)
- [Quick start](#quick-start)
- [Using the application](#using-the-application)
- [Architecture](#architecture)
- [Security model](#security-model)
- [Project structure](#project-structure)
- [Development](#development)
- [Verification status](#verification-status)
- [Limitations](#limitations)
- [Documentation](#documentation)
- [License](#license)

---

## Overview

**Roomverse** is a cross-platform Electron application that turns collections of media and 3D objects into explorable virtual spaces called rooms.

Each room can contain:

- 2D images and framed displays
- GLB 3D models
- MP4/WebM video
- MP3/OGG/WAV audio
- Shapes, lights, text, notes, and links
- Custom floor, walls, sky, room dimensions, and spawn settings

Content is encrypted and distributed between peers. Roomverse uses Hyperswarm and HyperDHT for discovery and peer connections; visitors may cache and serve encrypted chunks, creating a **Solidary Cache** that can keep a room reachable when the owner is offline.

There is no account system and no Roomverse-hosted content server.

---

## Why Roomverse

Collection and sharing tools are usually scattered across folders, chat threads, file hosts, and centralized platforms. Roomverse provides one spatial environment for related material while preserving user control.

Typical uses include:

- Personal galleries and digital scrapbooks
- Art and design portfolios
- Collections of models, photographs, music, or references
- Small private exhibitions
- Interest-based spaces shared with friends or communities
- Offline-resilient sharing for a small group

The owner controls the room and access code; visitors explore the content without creating an account.

---

## Key features

### 3D rooms

- First-person walkthrough with keyboard and mouse controls
- Orbit-based construction mode
- Shape, model, frame, text, note, link, speaker, and light objects
- Move, rotate, and scale gizmos
- Grid snapping and numeric inspector
- Duplicate, delete, nudge, undo, and redo
- Drag-and-drop media import
- Customizable room shell and spawn position

### Peer-to-peer sharing

- `roomverse://rv1-…` deep links
- Owner and visitor room roles
- Passcode-protected room entry
- Chunked, hash-verified peer downloads
- Rarest-first background replication
- Owner and visitor availability indicators
- NAT traversal through HyperDHT
- Configurable cache quota and bandwidth

### Synchronization

- Owner-signed scene updates
- Encrypted scene snapshots
- LWW-Map CRDT with independent field clocks
- Safe convergence after reordered or duplicated updates
- Autosave and manual save
- Encrypted visitor presence

### Recovery and security

- Passcode change and key rotation
- Passphrase-protected owner-key backup
- Room recovery from a key backup plus cached data
- Hash integrity checks for every encrypted chunk
- OS keychain integration through Electron `safeStorage`
- Sandbox, context isolation, allow-listed IPC, strict CSP, and external-link confirmation

---

## Quick start

### Requirements

- Node.js 20.11 or newer
- Internet access for first-time dependency installation
- An internet connection and outbound UDP for live peer discovery

### Windows

Double-click:

```text
install-and-run.bat
```

### macOS and Linux

```bash
./install-and-run.sh
```

### Manual start

```bash
npm install
npm run doctor
npm start
```

> `npm ci` is recommended for reproducible dependency installation from `package-lock.json`.

### First room

1. Create a room and choose a name and a strong passcode.
2. Press **B** or choose **Build**.
3. Add shapes or import supported media.
4. Save the room and copy its `roomverse://` link.
5. Share the link and passcode through separate channels.
6. Open **Network** with **Tab** to inspect peers and cache health.

---

## Using the application

### Walk mode

| Action | Control |
|---|---|
| Look around | Move the mouse |
| Capture mouse | Click the room |
| Move | `W`, `A`, `S`, `D` or arrow keys |
| Run | `Shift` |
| Interact | Click links, notes, audio, or video objects |
| Open build mode | `B` |
| Open network dashboard | `Tab` |
| Release mouse | `Esc` |

### Build mode

| Action | Control |
|---|---|
| Orbit | Right-drag or middle-drag |
| Pan | Middle-drag |
| Zoom | Mouse wheel |
| Alt-orbit | `Alt` + left-drag |
| Select | Click |
| Move / rotate / scale | `W` / `E` / `R` |
| Snap | `G` |
| Focus | `F` |
| Duplicate | `Ctrl+D` |
| Delete | `Del` |
| Undo / redo | `Ctrl+Z` / `Ctrl+Shift+Z` |
| Save | `Ctrl+S` |
| Fine nudge | Arrow keys |

### Try two instances locally

Run one instance with a dedicated data directory, then open Roomverse in a second instance using another directory:

**Linux / macOS**

```bash
RV_DATA_DIR=/tmp/roomverse-a npm start
RV_DATA_DIR=/tmp/roomverse-b npm start
```

**Windows PowerShell**

```powershell
$env:RV_DATA_DIR="C:\roomverse-a"; npm start
$env:RV_DATA_DIR="C:\roomverse-b"; npm start
```

The second instance can join a room created by the first.

---

## Architecture

```text
┌────────────────────── Renderer / Chromium ──────────────────────┐
│ Home · Onboarding · Room view · Three.js world · Editor         │
│ Dashboard · Inspector · Media import · IPC API wrapper          │
└───────────────────────────────┬─────────────────────────────────┘
                                │ allow-listed IPC
┌───────────────────────────────▼─────────────────────────────────┐
│ Electron Main Process                                             │
│ Window · Tray · Deep links · File dialogs · OS keychain            │
└───────────────────────────────┬─────────────────────────────────┘
                                │
┌───────────────────────────────▼─────────────────────────────────┐
│ Roomverse Core                                                    │
│ Room lifecycle · CRDT scene state · Asset processing               │
│ Peer mesh · Scene replication · Chunk store · Metrics · Vault     │
└───────────────┬──────────────────────────────┬────────────────────┘
                │                              │
      ┌─────────▼─────────┐          ┌─────────▼─────────┐
      │ Hyperswarm / DHT  │          │ Local persistence │
      │ Discovery / UDP   │          │ Encrypted chunks  │
      │ NAT traversal     │          │ Atomic JSON files │
      └───────────────────┘          └───────────────────┘
```

### Technology stack

| Layer | Technology |
|---|---|
| Desktop shell | Electron |
| Renderer | HTML, CSS, JavaScript, sandboxed Web APIs |
| 3D engine | Three.js |
| P2P transport | Hyperswarm and HyperDHT |
| Cryptography | Node.js `crypto`: Ed25519, AES-256-GCM, scrypt, HKDF, HMAC |
| Scene synchronization | LWW-Map CRDT |
| Local persistence | Atomic JSON files and content-addressed chunk storage |
| Secret storage | Electron `safeStorage` / OS keychain |
| Distribution | electron-builder |

The Electron UI never receives direct Node.js access. Product logic is kept under `src/core/`, and the Electron process is a thin IPC integration layer.

---

## Security model

### Protected

- Scene, room metadata, assets, and presence are encrypted with a random 256-bit content key.
- Room IDs commit to the owner Ed25519 public key.
- Manifests are signed by the room owner.
- Live scene updates are owner-signed.
- Cache peers verify chunk hashes and do not receive the content key.
- Peer passcode proof binds identities and fresh nonces.
- Local writes are atomic.
- Pinned and owned rooms are protected from normal cache eviction.

### Important risks

- **Weak passcodes:** a public manifest can be downloaded and tested offline. Long passphrases or the built-in random passcode generator are strongly recommended.
- **Room discovery:** knowing a room ID reveals participation in the room's DHT topic and may expose peer IP addresses.
- **Revocation:** key rotation protects future content but cannot erase files or fragments already obtained.
- **Presence:** encrypted presence prevents the network from reading it, but it is not independently signed per participant.
- **Freshness:** a peer can relay an older, validly signed manifest. Roomverse uses sequence numbers and peer comparisons, but cannot guarantee absolute freshness.
- **Untrusted media:** GLB and media files come from room owners; imported content should still be trusted.

Roomverse has not received an independent security audit. Do not rely on it for secrets that require professionally audited protection.

---

## Project structure

```text
roomverse/
├── assets/                 # Application and installer icons
├── docs/
│   ├── ARCHITECTURE.md     # Protocol, data structures, and transport design
│   ├── SECURITY.md         # Threat model and security limitations
│   └── UX-ENHANCEMENTS.md  # UX decisions and implementation status
├── scripts/
│   ├── demo-swarm.mjs      # Headless Solidary Cache simulation
│   ├── doctor.mjs          # Dependency and runtime diagnostics
│   └── include-three-examples.cjs
├── src/
│   ├── core/
│   │   ├── assets.js       # Asset ingestion and chunked storage
│   │   ├── chunkstore.js   # Quota, LRU, pinning, and chunk persistence
│   │   ├── crypto.js       # Identity, encryption, gates, and signatures
│   │   ├── manifest.js     # Signed room manifests
│   │   ├── metrics.js      # Network, cache, and traffic metrics
│   │   ├── node.js         # Main application backend
│   │   ├── replica.js      # Rarest-first Solidary Cache
│   │   ├── room-index.js   # Sealed room index
│   │   ├── room-session.js # Per-room network and scene session
│   │   ├── scenelog.js     # Signed scene operation log
│   │   ├── vault.js        # OS-backed local secret storage
│   │   └── net/            # Mesh, framing, and transport implementations
│   ├── main/
│   │   ├── main.js         # Electron window, tray, and OS integration
│   │   └── preload.cjs     # Allow-listed IPC bridge
│   ├── renderer/
│   │   ├── index.html
│   │   ├── styles.css
│   │   └── js/             # UI, Three.js world, editor, and dashboard
│   └── shared/
│       ├── scene-crdt.js   # Shared conflict-free scene state
│       └── strength.js     # Passcode strength estimation
└── test/
    ├── core.test.mjs
    ├── crdt.test.mjs
    ├── node.test.mjs
    ├── room-view.test.mjs
    └── solidary.test.mjs
```

---

## Development

### Commands

| Command | Purpose |
|---|---|
| `npm start` | Run the desktop application |
| `npm run dev` | Run Electron with the development flag |
| `npm test` | Run the automated Node test suite |
| `npm run demo` | Simulate the Solidary Cache with in-memory peers |
| `npm run doctor` | Check Node.js, dependencies, and crypto support |
| `npm run dist` | Build installers for the current platform |
| `npm run dist:win` | Build Windows NSIS and portable installers |
| `npm run dist:mac` | Build macOS DMG installers |
| `npm run dist:linux` | Build AppImage and `.deb` packages |

### Tests

```bash
npm test
```

The suite covers cryptography, room flows, the CRDT, peer protocol behavior, cache replication, the application core, and renderer/core integration with a headless DOM.

Run a deterministic cache simulation:

```bash
npm run demo
```

### Building installers

```bash
npm ci
npm run dist:win
npm run dist:linux
npm run dist:mac
```

Installers are written to `dist/`.

The project can also publish native Windows, Linux, and macOS artifacts through the GitHub Actions workflow when a version tag is pushed. macOS builds include x64 and arm64 targets.

---

## Verification status

### Covered by automated tests or sandbox runs

- Cryptography and signed manifests
- Passcode gate and key rotation
- Owner-key backup and recovery
- Peer authentication and chunk exchange
- LWW-Map CRDT convergence
- Application core room, asset, scene, cache, and metrics flows
- Solidary Cache behavior including owner-offline joins
- Hash rejection of invalid peer data
- Home screen, dialogs, and network dashboard in headless Chromium

### Requires first-run verification

The build sandbox cannot exercise every desktop integration. The following still need real-device testing:

- Electron window, tray, deep links, and OS dialogs
- Live Hyperswarm discovery and NAT traversal
- Three.js world, editor gizmos, and media rendering
- OS keychain behavior
- Installer behavior and code-signing/platform warnings

For a first run, use `npm run doctor`, create a room, build a simple scene, import an image, join from a second instance, and disconnect the owner to test cached availability.

---

## Limitations

- Room availability depends on the owner or enough visitors holding the required chunks.
- UDP-blocking or restrictive NAT networks may prevent peer connections.
- A room will not work for a visitor until the public manifest and required encrypted data are available.
- Large media consumes bandwidth and cache quota.
- Complex GLB models may reduce frame rate; lower-complexity assets are recommended.
- GPU memory is limited in the 3D renderer.
- Cache replication is bounded by disk quota and background bandwidth settings.
- Old visitors may retain data even after key rotation.
- The Electron desktop shell and live P2P transport should be considered unverified until exercised on the target network.

---

## License

Roomverse is released under the **MIT License**. See [LICENSE](LICENSE).
