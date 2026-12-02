import fs from 'node:fs/promises'
import path from 'node:path'

/** Tiny atomic JSON persistence (write temp + rename) so a crash never leaves a half-written file. */
export class JsonFile {
  constructor(file, fallback) { this.file = file; this.fallback = fallback; this.data = structuredClone(fallback); this._chain = Promise.resolve() }
  async load() {
    try { this.data = { ...structuredClone(this.fallback), ...JSON.parse(await fs.readFile(this.file, 'utf8')) } }
    catch { this.data = structuredClone(this.fallback) }
    return this.data
  }
  save() {
    const snapshot = JSON.stringify(this.data)
    this._chain = this._chain.then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true })
      const tmp = this.file + '.tmp'
      await fs.writeFile(tmp, snapshot, { mode: 0o600 })
      await fs.rename(tmp, this.file)
    }).catch(() => {})
    return this._chain
  }
}
