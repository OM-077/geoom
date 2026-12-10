// AES-256-GCM encryption for stored third-party credentials (API keys, OAuth tokens).
// Requires ENCRYPTION_KEY env var: 32 random bytes as 64 hex chars.
//   generate: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
// Values are stored as "enc:v1:<iv>:<tag>:<ciphertext>" (base64 parts).
// decryptSecret() passes through legacy plaintext so existing rows keep working.

import crypto from 'crypto'

const PREFIX = 'enc:v1:'

function getKey(): Buffer {
  const hex = process.env.ENCRYPTION_KEY || ''
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error('ENCRYPTION_KEY missing or invalid (need 64 hex chars)')
  }
  return Buffer.from(hex, 'hex')
}

export function encryptSecret(plain: string | null | undefined): string | null {
  if (!plain) return null
  if (plain.startsWith(PREFIX)) return plain
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv)
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`
}

export function decryptSecret(stored: string | null | undefined): string {
  if (!stored) return ''
  if (!stored.startsWith(PREFIX)) return stored // legacy plaintext
  const [ivB64, tagB64, dataB64] = stored.slice(PREFIX.length).split(':')
  const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), Buffer.from(ivB64, 'base64'))
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final()
  ]).toString('utf8')
}

// HMAC used for unsubscribe links (no extra env var needed)
export function signToken(value: string): string {
  return crypto.createHmac('sha256', getKey()).update(value).digest('hex').slice(0, 32)
}

export function verifyToken(value: string, token: string): boolean {
  try {
    const expected = Buffer.from(signToken(value))
    const given = Buffer.from(token)
    return expected.length === given.length && crypto.timingSafeEqual(expected, given)
  } catch {
    return false
  }
}
