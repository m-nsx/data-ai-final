# Security model and honest limits

## What is protected
- **Confidentiality of room content.** Title, objects, assets and presence are encrypted with a random 256-bit content key (AES-256-GCM). The key is wrapped by a passcode-derived key (scrypt N=2^15, r=8, p=1). Cache peers store only ciphertext.
- **Integrity and authenticity.** The manifest is Ed25519-signed by the room owner, and the room id commits to that key, so nobody else can publish a valid manifest for your room. Chunks are verified by hash. Live scene updates are owner-signed.
- **Access control on the live network.** There is no server to check a passcode, so peers prove possession of the room key to each other (HMAC over fresh nonces and both identities). Peers without the proof can only fetch the public manifest.
- **Passcode changes.** *Change passcode* re-wraps the key: new visitors need the new code. *Rotate key* re-encrypts everything and locks out holders of the old code from new content.
- **App hardening.** Sandboxed renderer, context isolation, no Node in the UI, allow-listed IPC, strict CSP (hash-pinned import map), all permission requests denied, external navigation blocked, only http(s) links opened and only after confirmation. Scene data is sanitised before it reaches Three.js.

## Limits you should know about
1. **Offline passcode guessing.** The manifest (with the wrapped key) is public so that peers can fetch it before authenticating. Anyone who knows a room id can download it and try passcodes offline; scrypt makes each guess costly but cannot save a weak code. Use the generator (4 random words ≈ 90+ bits) or a long passphrase. The app rejects weak codes at creation.
2. **Room ids are the discovery secret for metadata.** Anyone who knows an id can join the DHT topic and see the **IP addresses** of peers participating (it is peer-to-peer). Treat the link as semi-private; share the passcode separately.
3. **Members are trusted with each other's cosmetics.** Presence (name/colour/position) is encrypted but not individually signed, so a member can impersonate another member's display name. Scene edits, by contrast, only come from the owner.
4. **Revocation is forward-looking.** Someone who had the passcode may have saved what they saw. Rotate the key to protect *future* content; you cannot un-share the past.
5. **No freshness guarantee.** A malicious peer could serve an older (but validly signed) manifest to someone who has never seen a newer one. Visitors adopt the highest `seq` they see; connecting to several peers mitigates this.
6. **Content safety.** GLB/media files from a room owner are parsed by Chromium and Three.js. The renderer is sandboxed and the CSP blocks network access from content, but you should only visit rooms from people you trust.
7. **Remembered keys** are stored via the OS keychain (`safeStorage`). If the keychain is unavailable the app says so and falls back to unencrypted local storage.
8. **Not independently audited.** The cryptography uses only Node's built-in primitives, but the protocol design has had no external review. Do not use it for secrets that matter before one.
