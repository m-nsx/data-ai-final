// Secrets at rest. In Electron the OS keychain (DPAPI / Keychain / libsecret) protects them via safeStorage.
// Without it (tests, headless Linux with no keyring) we fall back to plain base64 and *tell the UI* (vault.encrypted === false).
export class Vault {
  /** @param {{isEncryptionAvailable():boolean, encryptString(s:string):Buffer, decryptString(b:Buffer):string}|null} safeStorage */
  constructor(safeStorage = null) {
    this.ss = safeStorage
    try { this.encrypted = !!safeStorage?.isEncryptionAvailable() } catch { this.encrypted = false }
  }
  seal(bytes) {
    const b64 = Buffer.from(bytes).toString('base64')
    return this.encrypted ? 'ss:' + this.ss.encryptString(b64).toString('base64') : 'pt:' + b64
  }
  open(s) {
    if (typeof s !== 'string') return null
    try {
      if (s.startsWith('ss:')) {
        if (!this.encrypted) return null
        return new Uint8Array(Buffer.from(this.ss.decryptString(Buffer.from(s.slice(3), 'base64')), 'base64'))
      }
      if (s.startsWith('pt:')) return new Uint8Array(Buffer.from(s.slice(3), 'base64'))
    } catch { /* corrupt or from another OS user */ }
    return null
  }
}
