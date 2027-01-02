/**
 * Client-side 24-hour Ed25519 Plugin Entitlement Lease verifier (M3.8, §14.1).
 *
 * Wire format (frozen in linxiq-remote plugin-manifest.ts):
 *   `<base64url(JSON(PluginLeasePayload))>.<base64url(ed25519_sig)>`
 * Payload:
 *   `{ v: 1, leaseId, userId, deviceId, pluginId, tier: 'free'|'pro', iat, exp }`
 * Offline grace window: 7 days past `exp` when offline; hard-rejected when online & expired or revoked.
 */
import { createPublicKey, verify } from 'node:crypto'

export const PLUGIN_LEASE_TTL_MS = 24 * 3600_000
export const PLUGIN_LEASE_OFFLINE_GRACE_MS = 7 * 86_400_000

const fail = (code, message) => Object.assign(new Error(message), { code })

// Concrete entitlement refusals issued by the control plane. Generic
// connectivity or token errors are not evidence of revocation.
export const isLeaseAuthorityDenial = code =>
  ['DEVICE_REVOKED', 'PLUGIN_NOT_FOUND', 'PRO_PLAN_REQUIRED', 'PLUGIN_LEASE_REVOKED'].includes(code)

function decodeB64u(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) {
    throw fail('PLUGIN_LEASE_INVALID', 'Malformed base64url segment in plugin lease')
  }
  return Buffer.from(text, 'base64url')
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

function toPublicKey(key) {
  if (typeof key === 'string') {
    if (key.includes('BEGIN PUBLIC KEY')) return createPublicKey(key)
    const raw = Buffer.from(key, /^[A-Za-z0-9_-]+$/.test(key) ? 'base64url' : 'base64')
    if (raw.length === 32) {
      return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' })
    }
    return createPublicKey({ key: raw, format: 'der', type: 'spki' })
  }
  return key
}

/**
 * Verifies a 24h Ed25519 plugin lease ticket against the platform public key and current device/user/plugin context.
 */
export function verifyPluginLease(ticket, {
  publicKey,
  pluginId,
  deviceId,
  userId,
  offline = false,
  revokedIds = new Set(),
  now = Date.now,
} = {}) {
  if (typeof ticket !== 'string' || !ticket.includes('.')) {
    throw fail('PLUGIN_LEASE_INVALID', 'Missing or malformed plugin entitlement lease')
  }
  const parts = ticket.split('.')
  if (parts.length !== 2) throw fail('PLUGIN_LEASE_INVALID', 'Invalid plugin lease token structure')

  const [payloadB64, sigB64] = parts
  const payloadBytes = decodeB64u(payloadB64)
  const sigBytes = decodeB64u(sigB64)

  const keyObj = toPublicKey(publicKey)
  const validSig = verify(null, Buffer.from(payloadB64, 'ascii'), keyObj, sigBytes)
  if (!validSig) {
    throw fail('PLUGIN_LEASE_INVALID', 'Plugin entitlement lease Ed25519 signature verification failed')
  }

  let payload
  try {
    payload = JSON.parse(payloadBytes.toString('utf8'))
  } catch {
    throw fail('PLUGIN_LEASE_INVALID', 'Plugin entitlement lease JSON is malformed')
  }

  if (
    !payload ||
    payload.v !== 1 ||
    typeof payload.leaseId !== 'string' || !payload.leaseId ||
    typeof payload.userId !== 'string' || !payload.userId ||
    typeof payload.deviceId !== 'string' || !payload.deviceId ||
    typeof payload.pluginId !== 'string' || !payload.pluginId ||
    !['free', 'pro'].includes(payload.tier) ||
    !Number.isInteger(payload.iat) || !Number.isInteger(payload.exp) ||
    payload.exp <= payload.iat
  ) {
    throw fail('PLUGIN_LEASE_INVALID', 'Plugin entitlement lease payload failed schema check')
  }

  if (pluginId && payload.pluginId !== pluginId) {
    throw fail('PLUGIN_LEASE_MISMATCH', `Lease pluginId mismatch: expected ${pluginId}, got ${payload.pluginId}`)
  }
  if (deviceId && payload.deviceId !== deviceId) {
    throw fail('PLUGIN_LEASE_MISMATCH', 'Lease deviceId does not match this device')
  }
  if (userId && payload.userId !== userId) {
    throw fail('PLUGIN_LEASE_MISMATCH', 'Lease userId does not match signed-in account')
  }
  if (revokedIds.has(payload.leaseId)) {
    throw fail('PLUGIN_LEASE_REVOKED', 'Plugin entitlement lease has been revoked')
  }

  const currentMs = now()
  const expMs = payload.exp < 1e12 ? payload.exp * 1000 : payload.exp
  const expired = currentMs > expMs
  if (expired) {
    const withinOfflineGrace = offline && currentMs <= expMs + PLUGIN_LEASE_OFFLINE_GRACE_MS
    if (!withinOfflineGrace) {
      throw fail('PLUGIN_LEASE_EXPIRED', 'Plugin entitlement lease has expired')
    }
    return { valid: true, offlineGrace: true, payload }
  }

  return { valid: true, offlineGrace: false, payload }
}

/**
 * Compares two semver strings (`major.minor.patch`). Returns -1, 0, or 1.
 */
export function compareSemver(a, b) {
  const parse = v => String(v ?? '0.0.0').split(/[-+]/)[0].split('.').map(n => Number.parseInt(n, 10) || 0)
  const [a1 = 0, a2 = 0, a3 = 0] = parse(a)
  const [b1 = 0, b2 = 0, b3 = 0] = parse(b)
  if (a1 !== b1) return a1 < b1 ? -1 : 1
  if (a2 !== b2) return a2 < b2 ? -1 : 1
  if (a3 !== b3) return a3 < b3 ? -1 : 1
  return 0
}
