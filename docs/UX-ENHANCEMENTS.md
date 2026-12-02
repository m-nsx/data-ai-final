# UX-driven technical modifications

Status key: ✅ implemented and covered by automated tests/runs · 🟡 implemented, needs your first-run check (Electron/3D/live DHT not executable in the build sandbox) · ➖ deliberately not included.

## Network & availability
1. **Solidary Cache, rarest-first background replication** ✅. Visitors automatically pull the least-replicated chunks so the room survives the owner going offline. Throttled (token bucket), quota-bound, and paused while you are actively loading something. *Why:* availability without anyone hosting 24/7, without eating your bandwidth during play.
2. **Hash-verified chunks from untrusted peers** ✅. Chunks are addressed by the hash of their ciphertext; bad data is rejected and the peer is penalised. *Why:* any stranger can safely be a cache node, so you never see corrupted rooms.
3. **Parallel multi-peer fetch with load/RTT-aware peer choice** ✅. Chunks of one asset stream from several peers at once. *Why:* faster loads, and no single slow peer stalls you.
4. **NAT traversal / hole-punching** 🟡. HyperDHT coordinates UDP hole-punching, so most home routers work without port forwarding. The dashboard states in plain language whether you are directly reachable or hole-punching. Pairs that cannot be punched (e.g. both behind CGNAT) rely on other peers.
5. **Owner recovery from the swarm** ✅. A passphrase-protected key backup + any visitor's cache restores a room on a new PC. *Why:* serverless must not mean "lose the room if the disk dies".
6. **Race-proof synchronisation** ✅. Early cache announcements are stashed, peers re-announce on request, and manifests are relayed only after the new index is cached. *Why:* a first visit never stalls or shows a half-updated room (these were real bugs found and fixed by the tests).
7. **Background hosting from the tray** 🟡. Closing the window keeps serving your rooms (Settings → cache mode). *Why:* more uptime without effort.

## Streaming & 3D
8. **Progressive asset streaming with proximity priority** 🟡. A distance-sorted queue (3 parallel) loads models within ~18 m, unloads them beyond ~34 m (GPU memory), shows a wireframe placeholder meanwhile, and a "Streaming N assets…" pill. Video loads within 12 m and pauses when far; audio loads within 14 m.
9. **Two-tier image LOD** ✅(storage) 🟡(viewer). A 384 px JPEG preview is generated at import and stored as the `low` variant; frames show it from afar and upgrade to full resolution within ~9 m. ➖ No automatic mesh decimation for models (GLB is streamed as authored; keep models light).
10. **Automatic quality scaling** 🟡. If FPS stays under ~38 for 3 s, resolution drops, then shadows turn off, with a notice. Point lights are capped at 8.
11. **Smooth camera & controls** 🟡. Damped orbit, acceleration-smoothed walking with wall/furniture collision, tweened transitions between Walk and Build, focus-on-selection, Alt+drag orbit for trackpads.
12. **Editor ergonomics** 🟡. Move/rotate/scale gizmos with grid snapping (0.25 m / 15° / 0.1), click-to-select, undo/redo (200 steps), duplicate, arrow-key nudging, numeric inspector, drag-and-drop import with automatic placement in front of you.

## State & collaboration
13. **Conflict-free scene sync (LWW-Map CRDT)** ✅. Per-field Lamport clocks: edits commute, repeat safely, and converge regardless of delivery order. *Why:* relays, retries and late joiners never corrupt the scene.
14. **Owner-signed live log + encrypted snapshots** ✅. Live edits stream instantly; snapshots compact the log; visitors relay but cannot forge. Autosave 4 s after the last edit, `Ctrl+S`, and a Saved/Saving/Unsaved indicator.
15. **Interpolated presence** 🟡/✅(protocol). Avatars send at ≤10 Hz (and keep-alive every 2 s), are encrypted with the room key, and are smoothed on the receiving side.

## Onboarding & feedback
16. **Zero-config onboarding** 🟡. No accounts, servers, ports or config. A 2-step welcome, a passphrase generator and strength meter, one-click return to remembered rooms (keys in the OS keychain), `roomverse://` deep links, and a plain-language join progress ("Looking for the room… Room found… Downloading from nearby peers…").
17. **Offline & cache feedback** ✅(data) 🟡(HUD). Always-visible cache chip, "Owner offline · served by visitors" pill, an offline banner, a toast telling owners the moment their room becomes survivable without them, and detailed health in the dashboard.
18. **Friendly, specific errors** ✅. Wrong passcode, room not found, owner & caches offline, weak passcode, etc. each map to an actionable sentence; failed joins leave no residue.
19. **Safety nudges** ✅/🟡. Passcode strength meter, external links always confirmed, keys-not-encrypted warning, key-rotation explainer.

## Performance & robustness
20. **Crash-safe storage** ✅. Atomic writes; chunk index rebuilt from disk if lost; LRU eviction with pinning.
21. **Abuse limits** ✅. Frame size caps, per-peer rate limits, KDF-parameter bounds (a hostile manifest cannot demand gigabytes of RAM), object/field limits in the CRDT, asset size limits.
