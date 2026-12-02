// Passcode strength estimate. Pure JS, shared by main + renderer.
// The room gate is scrypt-hardened, but a passcode is still attackable offline
// by anyone who can fetch the (public) manifest - so we nudge users to long ones.

const COMMON = ['password', 'passw0rd', '123456', 'qwerty', 'letmein', 'welcome', 'admin', 'iloveyou', 'roomverse', 'abc123', '111111']

export const MIN_PASSCODE_LENGTH = 8

export function estimateStrength(input) {
  const s = String(input ?? '')
  if (!s) return { bits: 0, score: 0, label: 'empty', ok: false }

  let pool = 0
  if (/[a-z]/.test(s)) pool += 26
  if (/[A-Z]/.test(s)) pool += 26
  if (/\d/.test(s)) pool += 10
  if (/[^a-zA-Z0-9]/.test(s)) pool += 33
  const perChar = Math.log2(Math.max(pool, 2))

  const unique = new Set(s.toLowerCase()).size
  const effectiveLen = unique + (s.length - unique) * 0.25
  let bits = effectiveLen * perChar

  // keyboard / alphabet runs (abc, 123, 987)
  let runs = 0
  for (let i = 2; i < s.length; i++) {
    const a = s.charCodeAt(i - 2), b = s.charCodeAt(i - 1), c = s.charCodeAt(i)
    if ((b - a === 1 && c - b === 1) || (a - b === 1 && b - c === 1)) runs++
  }
  bits -= runs * 3

  const lower = s.toLowerCase()
  if (COMMON.some((w) => lower.includes(w))) bits -= 20

  // multi-word passphrases are strong by length even with a small alphabet
  const words = s.trim().split(/\s+/).filter((w) => w.length >= 3)
  if (words.length >= 4) bits = Math.max(bits, words.length * 10)

  bits = Math.max(0, Math.round(bits))
  const score = bits < 28 ? 1 : bits < 40 ? 2 : bits < 60 ? 3 : 4
  const label = ['empty', 'weak', 'fair', 'good', 'strong'][score]
  return { bits, score, label, ok: s.length >= MIN_PASSCODE_LENGTH && score >= 2 }
}
