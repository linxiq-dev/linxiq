/**
 * Linxiq 1.0 Account Vault Cryptography (M3.3, §8.2 & §3.5).
 *
 * Route A zero-click device-key handoff:
 *   - Random 256-bit master key generated on the first device (zero password KDF).
 *   - AES-256-GCM item encryption bound to `(id, epoch)` AAD.
 *   - Single-keypair device identity (Ed25519 with RFC 7748/8032 birational X25519 map, OR native X25519):
 *       * Canonical challenge string `linxiq-vault-handoff-v1:<handoffId>:<userId>:<epoch>:<targetDeviceId>:<targetPubkey>:<challengeNonce>`
 *         matches `linxiq-remote/products/remote-server/src/vault.ts` byte-for-byte.
 *       * Detached signature over canonical challenge string verified by Control Plane `verifyEd25519Detached` / `verifyIdentity`.
 *       * Ephemeral X25519 ECDH + HKDF-SHA256 + AES-256-GCM master-key wrapping bound to `(userId, epoch, targetDeviceId, targetPubkey)` AAD (§3.5).
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from 'node:crypto'

const fail = (message, code = 'VAULT_INVALID') => Object.assign(new Error(message), { code })

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')

const P25519 = (1n << 255n) - 19n
const ED25519_L = (1n << 252n) + 27742317777372353535851937790883648493n

function modP(n) {
  const r = n % P25519
  return r >= 0n ? r : r + P25519
}

function modL(n) {
  const r = n % ED25519_L
  return r >= 0n ? r : r + ED25519_L
}

function modPowP(base, exp) {
  let result = 1n
  let b = modP(base)
  let e = exp
  while (e > 0n) {
    if (e & 1n) result = (result * b) % P25519
    b = (b * b) % P25519
    e >>= 1n
  }
  return result
}

const ED25519_D = modP(-121665n * modPowP(121666n, P25519 - 2n))
const ED25519_BX = 15112221349535400772501151409588531511454012693041857206046113283949847762202n
const ED25519_BY = modP(4n * modPowP(5n, P25519 - 2n))
const ED25519_BASE = [ED25519_BX, ED25519_BY, 1n, modP(ED25519_BX * ED25519_BY)]
const ED25519_ZERO = [0n, 1n, 1n, 0n]

function edAdd([X1, Y1, Z1, T1], [X2, Y2, Z2, T2]) {
  const A = modP((Y1 - X1) * (Y2 - X2))
  const B = modP((Y1 + X1) * (Y2 + X2))
  const C = modP(2n * ED25519_D * T1 * T2)
  const D = modP(2n * Z1 * Z2)
  const E = modP(B - A)
  const F = modP(D - C)
  const G = modP(D + C)
  const H = modP(B + A)
  return [modP(E * F), modP(G * H), modP(F * G), modP(E * H)]
}

function edMul(point, scalar) {
  let acc = ED25519_ZERO
  let cur = point
  let n = scalar
  while (n > 0n) {
    if (n & 1n) acc = edAdd(acc, cur)
    cur = edAdd(cur, cur)
    n >>= 1n
  }
  return acc
}

function edAffine([X, Y, Z]) {
  const zi = modPowP(Z, P25519 - 2n)
  return { x: modP(X * zi), y: modP(Y * zi) }
}

function scalarToLe32(val) {
  const out = Buffer.alloc(32)
  let v = modL(val)
  for (let i = 0; i < 32; i++) {
    out[i] = Number(v & 0xffn)
    v >>= 8n
  }
  return out
}

function edEncode(point) {
  const { x, y } = edAffine(point)
  const out = bigIntToLe32(y)
  if (x & 1n) out[31] |= 0x80
  return out
}

function leBytesToBigInt(bytes) {
  let val = 0n
  for (let i = bytes.length - 1; i >= 0; i--) val = (val << 8n) | BigInt(bytes[i])
  return val
}

function bigIntToLe32(val) {
  const out = Buffer.alloc(32)
  let v = modP(val)
  for (let i = 0; i < 32; i++) {
    out[i] = Number(v & 0xffn)
    v >>= 8n
  }
  return out
}

/**
 * Standard RFC 7748 §4.1 / libsodium birational map: Ed25519 raw 32-byte public key -> X25519 raw 32-byte public key.
 * u = (1 + y) / (1 - y) mod (2^255 - 19).
 */
export function ed25519PubToX25519Pub(edPubRaw) {
  if (!Buffer.isBuffer(edPubRaw) || edPubRaw.length !== 32) {
    throw fail('Ed25519 public key must be 32 raw bytes')
  }
  const yBytes = Buffer.from(edPubRaw)
  yBytes[31] &= 0x7f
  const y = leBytesToBigInt(yBytes)
  if (y >= P25519) throw fail('Invalid Ed25519 public key coordinate')
  const num = modP(1n + y)
  const den = modP(1n - y)
  if (den === 0n) throw fail('Invalid Ed25519 identity point')
  const invDen = modPowP(den, P25519 - 2n)
  return bigIntToLe32(num * invDen)
}

/**
 * Standard RFC 8032 / libsodium birational map: Ed25519 32-byte private seed -> X25519 32-byte scalar.
 */
export function ed25519SeedToX25519Priv(seedRaw) {
  if (!Buffer.isBuffer(seedRaw) || seedRaw.length !== 32) {
    throw fail('Ed25519 private seed must be 32 raw bytes')
  }
  const h = createHash('sha512').update(seedRaw).digest().subarray(0, 32)
  const scalar = Buffer.from(h)
  scalar[0] &= 248
  scalar[31] &= 127
  scalar[31] |= 64
  return scalar
}

export const b64u = bytes => Buffer.from(bytes).toString('base64url')
export const fromB64u = text => {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) throw fail('Not base64url')
  return Buffer.from(text, 'base64url')
}

/** A random 256-bit account vault master key (Route A — zero password derivation). */
export const newMasterKey = () => randomBytes(32)

/** AES-256-GCM. `aad` binds ciphertext to its identity, account/user, and epoch. */
export function seal(key, plaintext, aad) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  if (aad !== undefined) cipher.setAAD(Buffer.from(aad))
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return { v: 1, iv: b64u(iv), tag: b64u(cipher.getAuthTag()), ct: b64u(ciphertext) }
}

export function open(key, box, aad) {
  if (!box || box.v !== 1) throw fail('Unknown vault box')
  const iv = fromB64u(box.iv), tag = fromB64u(box.tag), ct = fromB64u(box.ct)
  if (iv.length !== 12 || tag.length !== 16) throw fail('Invalid vault box')
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  if (aad !== undefined) decipher.setAAD(Buffer.from(aad))
  decipher.setAuthTag(tag)
  try { return Buffer.concat([decipher.update(ct), decipher.final()]) }
  catch { throw fail('Could not open vault box', 'VAULT_DECRYPT_FAILED') }
}

const itemAad = ({ id, epoch = 1 }) => Buffer.from(JSON.stringify(['linxiq-vault-item-v1', id, epoch]), 'utf8')

/** Encrypt a vault item (secret, credential, or note) bound to `(id, epoch)`. */
export function sealItem(vaultKey, { id, epoch = 1, keyVersion = 1 }, value) {
  const key = keyVersion === 1 ? vaultKey : deriveEpochKey(vaultKey, keyVersion)
  return { ...seal(key, Buffer.from(JSON.stringify(value), 'utf8'), itemAad({ id, epoch })), keyVersion, epoch }
}

export function openItem(vaultKey, { id, epoch = 1 }, box) {
  const keyVersion = box?.keyVersion ?? 1
  const boxEpoch = box?.epoch ?? epoch
  const key = keyVersion === 1 ? vaultKey : deriveEpochKey(vaultKey, keyVersion)
  return JSON.parse(open(key, box, itemAad({ id, epoch: boxEpoch })).toString('utf8'))
}

function deriveEpochKey(masterKey, version) {
  return Buffer.from(hkdfSync('sha256', masterKey, Buffer.from(`linxiq-vault-kv-${version}`), Buffer.from('item-key'), 32))
}

function ed25519PublicKeyObj(publicKeyB64u) {
  const raw = fromB64u(publicKeyB64u)
  if (raw.length === 32) {
    return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' })
  }
  return createPublicKey({ key: raw, format: 'der', type: 'spki' })
}

function ed25519PrivateKeyObj(privateKeyB64u) {
  const raw = fromB64u(privateKeyB64u)
  if (raw.length === 32) {
    return createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, raw]), format: 'der', type: 'pkcs8' })
  }
  return createPrivateKey({ key: raw, format: 'der', type: 'pkcs8' })
}

function rawEd25519Pub(publicKeyB64u) {
  const raw = fromB64u(publicKeyB64u)
  if (raw.length === 32) return raw
  return createPublicKey({ key: raw, format: 'der', type: 'spki' }).export({ type: 'spki', format: 'der' }).subarray(-32)
}

function rawEd25519Seed(privateKeyB64u) {
  const raw = fromB64u(privateKeyB64u)
  if (raw.length === 32) return raw
  return createPrivateKey({ key: raw, format: 'der', type: 'pkcs8' }).export({ type: 'pkcs8', format: 'der' }).subarray(-32)
}

/**
 * Generates a unified single device keypair (Ed25519 raw 32-byte base64url publicKey + 32-byte seed privateKey).
 * Used for BOTH §3.5 challenge signing (compatible with Control Plane `verifyEd25519Detached`) AND
 * X25519 ECDH master-key wrapping via the standard RFC 7748/8032 birational map!
 */
export function newDeviceKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    keyType: 'ed25519',
    publicKey: b64u(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
    privateKey: b64u(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32)),
  }
}

/** Alias retained for callers expecting `newIdentitySignKey()`. */
export const newIdentitySignKey = newDeviceKey

/**
 * Generates a native X25519 device keypair (32-byte raw base64url publicKey + privateKey),
 * matching `@local/remote-crypto` `generateKeyPair()`.
 */
export function newX25519DeviceKey() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  return {
    keyType: 'x25519',
    publicKey: b64u(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
    privateKey: b64u(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32)),
  }
}

/**
 * Canonical §3.5 Vault Handoff challenge string — MUST match
 * `linxiq-remote/products/remote-server/src/vault.ts` `vaultHandoffChallengeMessage` byte-for-byte!
 */
export function vaultHandoffChallengeMessage({
  handoffId,
  userId,
  epoch,
  targetDeviceId,
  targetPubkey,
  challengeNonce,
}) {
  return [
    'linxiq-vault-handoff-v1',
    String(handoffId),
    String(userId),
    String(epoch),
    String(targetDeviceId),
    String(targetPubkey),
    String(challengeNonce),
  ].join(':')
}

function normalizeChallengeMessage(messageOrParams) {
  if (typeof messageOrParams === 'string') return messageOrParams
  return vaultHandoffChallengeMessage({
    handoffId: messageOrParams.handoffId,
    userId: messageOrParams.userId,
    epoch: messageOrParams.epoch,
    targetDeviceId: messageOrParams.targetDeviceId,
    targetPubkey: messageOrParams.targetPubkey,
    challengeNonce: messageOrParams.challengeNonce ?? messageOrParams.challenge,
  })
}

/**
 * Signs the §3.5 canonical handoff challenge string with the device's Ed25519 private key.
 * Output is base64url(64-byte Ed25519 signature), verified directly by Control Plane `verifyEd25519Detached`.
 */
export function signHandoffChallenge(privateKeyB64u, messageOrParams) {
  const msg = normalizeChallengeMessage(messageOrParams)
  const priv = ed25519PrivateKeyObj(privateKeyB64u)
  return b64u(cryptoSign(null, Buffer.from(msg, 'utf8'), priv))
}

/**
 * Signal XEdDSA signature with a 32-byte raw X25519 private key (base64url).
 * Verified directly by Control Plane `@local/remote-crypto` `verifyIdentity(publicKey, text, sig)`.
 */
export function signX25519HandoffChallenge(privateKeyB64u, messageOrParams) {
  const msg = Buffer.from(normalizeChallengeMessage(messageOrParams), 'utf8')
  const clamped = Buffer.from(fromB64u(privateKeyB64u))
  if (clamped.length !== 32) throw fail('X25519 private key must be 32 raw bytes')
  clamped[0] &= 248
  clamped[31] &= 127
  clamped[31] |= 64
  const k = modL(leBytesToBigInt(clamped))
  const { x } = edAffine(edMul(ED25519_BASE, k))
  const a = (x & 1n) === 1n ? modL(ED25519_L - k) : k
  const A = edEncode(edMul(ED25519_BASE, a))
  const prefix = Buffer.alloc(32, 0xff)
  prefix[0] = 0xfe
  const rHash = createHash('sha512').update(prefix).update(scalarToLe32(a)).update(msg).update(randomBytes(64)).digest()
  const r = modL(leBytesToBigInt(rHash))
  const R = edEncode(edMul(ED25519_BASE, r))
  const hHash = createHash('sha512').update(R).update(A).update(msg).digest()
  const h = modL(leBytesToBigInt(hHash))
  const S = scalarToLe32(modL(r + h * a))
  return b64u(Buffer.concat([R, S]))
}

/**
 * Verifies a §3.5 handoff challenge Ed25519 detached signature against the raw 32-byte or SPKI public key.
 */
export function verifyHandoffChallenge(publicKeyB64u, signatureB64u, messageOrParams) {
  try {
    const msg = normalizeChallengeMessage(messageOrParams)
    const pub = ed25519PublicKeyObj(publicKeyB64u)
    const sig = fromB64u(signatureB64u)
    if (sig.length !== 64) return false
    return cryptoVerify(null, Buffer.from(msg, 'utf8'), pub, sig)
  } catch {
    return false
  }
}

function x25519PubObjFromRaw(raw32) {
  return createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, raw32]), format: 'der', type: 'spki' })
}

function x25519PrivObjFromRaw(raw32) {
  return createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, raw32]), format: 'der', type: 'pkcs8' })
}

function wrapWithX25519(targetX25519PubRaw, plaintext, aad, keyType) {
  const eph = generateKeyPairSync('x25519')
  const ephPubRaw = eph.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
  const shared = diffieHellman({
    privateKey: eph.privateKey,
    publicKey: x25519PubObjFromRaw(targetX25519PubRaw),
  })
  const wrapKey = Buffer.from(
    hkdfSync('sha256', shared, Buffer.from('linxiq-vault-handoff-v1', 'utf8'), aad, 32),
  )
  const box = seal(wrapKey, plaintext, aad)
  return { ...box, alg: keyType === 'x25519' ? 'x25519-aes256gcm' : 'ed25519-x25519-aes256gcm', epk: b64u(ephPubRaw) }
}

function unwrapWithX25519(myX25519PrivRaw, box, aad) {
  if (!box?.epk) throw fail('Invalid handoff box')
  const ephPubRaw = fromB64u(box.epk)
  if (ephPubRaw.length !== 32) throw fail('Invalid ephemeral X25519 key')
  const shared = diffieHellman({
    privateKey: x25519PrivObjFromRaw(myX25519PrivRaw),
    publicKey: x25519PubObjFromRaw(ephPubRaw),
  })
  const wrapKey = Buffer.from(
    hkdfSync('sha256', shared, Buffer.from('linxiq-vault-handoff-v1', 'utf8'), aad, 32),
  )
  return open(wrapKey, box, aad)
}

/** Seal raw bytes directly to a device key (Ed25519 default, or native X25519). */
export function sealToDevice(publicKey, plaintext, { keyType = 'ed25519' } = {}) {
  const targetX25519 = keyType === 'x25519' ? fromB64u(publicKey) : ed25519PubToX25519Pub(rawEd25519Pub(publicKey))
  return wrapWithX25519(targetX25519, plaintext, Buffer.from('linxiq-vault-device-v1', 'utf8'), keyType)
}

export function openWithDeviceKey(privateKey, box) {
  const myX25519 = box?.alg === 'x25519-aes256gcm'
    ? fromB64u(privateKey)
    : ed25519SeedToX25519Priv(rawEd25519Seed(privateKey))
  return unwrapWithX25519(myX25519, box, Buffer.from('linxiq-vault-device-v1', 'utf8'))
}

/**
 * Route A (§3.5): Seals the 32-byte account master key to a verified target device public key
 * with AAD binding `(userId, epoch, targetDeviceId, targetPubkey)` so neither Control Plane
 * nor a MITM can retarget or replay the sealed envelope across users/epochs/devices.
 */
export function sealMasterKeyForHandoff(targetPubkey, masterKey, { userId, epoch, targetDeviceId, keyType = 'ed25519' }) {
  if (!Buffer.isBuffer(masterKey) || masterKey.length !== 32) throw fail('Master key must be 32 bytes')
  if (!userId || !targetDeviceId || !Number.isInteger(epoch) || epoch < 1) {
    throw fail('Handoff binding requires userId, epoch >= 1, and targetDeviceId')
  }
  const aad = Buffer.from(JSON.stringify(['linxiq-vault-handoff-v1', userId, epoch, targetDeviceId, targetPubkey]), 'utf8')
  const targetX25519 = keyType === 'x25519' ? fromB64u(targetPubkey) : ed25519PubToX25519Pub(rawEd25519Pub(targetPubkey))
  const box = wrapWithX25519(targetX25519, masterKey, aad, keyType)
  return Buffer.from(JSON.stringify(box), 'utf8').toString('base64')
}

/**
 * Route A (§3.5): Opens a sealed master-key handoff envelope verifying AAD `(userId, epoch, targetDeviceId, targetPubkey)`.
 * Accepts BOTH standard base64 (`+`, `/`, `=`) and base64url (`-`, `_`).
 */
export function openMasterKeyFromHandoff(privateKey, sealedMasterKeyB64, { userId, epoch, targetDeviceId, targetPubkey }) {
  let box
  try {
    if (typeof sealedMasterKeyB64 !== 'string' || !sealedMasterKeyB64 || !/^[A-Za-z0-9+/_-]+=*$/.test(sealedMasterKeyB64)) {
      throw new Error('invalid base64')
    }
    const normalized = sealedMasterKeyB64.replaceAll('-', '+').replaceAll('_', '/')
    box = JSON.parse(Buffer.from(normalized, 'base64').toString('utf8'))
  } catch {
    throw fail('Malformed sealed master key envelope')
  }
  const aad = Buffer.from(JSON.stringify(['linxiq-vault-handoff-v1', userId, epoch, targetDeviceId, targetPubkey]), 'utf8')
  const myX25519 = box?.alg === 'x25519-aes256gcm'
    ? fromB64u(privateKey)
    : ed25519SeedToX25519Priv(rawEd25519Seed(privateKey))
  const masterKey = unwrapWithX25519(myX25519, box, aad)
  if (masterKey.length !== 32) throw fail('Invalid master key length in handoff envelope')
  return masterKey
}

/** Deterministic fingerprint of a device public key matching `@local/remote-crypto` `identityFingerprint()` (12 uppercase hex chars). */
export function pubkeyFingerprint(publicKey) {
  try {
    const raw = fromB64u(String(publicKey ?? ''))
    return createHash('sha256').update(raw).digest('hex').slice(0, 12).toUpperCase()
  } catch {
    return createHash('sha256').update(String(publicKey ?? ''), 'utf8').digest('hex').slice(0, 12).toUpperCase()
  }
}

export const deviceCode = pubkeyFingerprint

export const deviceBoxHex = box => {
  const bytes = createHash('sha256').update(JSON.stringify([box?.epk ?? '', box?.iv ?? '', box?.tag ?? '', box?.ct ?? ''])).digest()
  return bytes.subarray(0, 6).toString('hex').toUpperCase()
}

const mac = (key, fields) => b64u(createHmac('sha256', key).update(JSON.stringify(fields)).digest())
const checkMac = (key, fields, value) => {
  if (typeof value !== 'string') return false
  const got = Buffer.from(value, 'utf8'), want = Buffer.from(mac(key, fields), 'utf8')
  return got.length === want.length && timingSafeEqual(got, want)
}

export const endorseDevice = (vaultKey, { account, keyVersion, publicKey, name }) =>
  mac(vaultKey, ['device', account, keyVersion, publicKey, name])
export const endorsed = (vaultKey, account, device) =>
  checkMac(vaultKey, ['device', account, device.keyVersion, device.publicKey, device.name], device.endorsement)
export const commitNextKey = (oldKey, newKey, account, keyVersion) =>
  mac(oldKey, ['rotate', account, keyVersion, b64u(createHash('sha256').update(newKey).digest())])
export const committed = (oldKey, newKey, account, keyVersion, commit) =>
  checkMac(oldKey, ['rotate', account, keyVersion, b64u(createHash('sha256').update(newKey).digest())], commit)
export const closeStatement = (vaultKey, account, keyVersion) =>
  mac(vaultKey, ['close', account, keyVersion])
export const closedByPerson = (vaultKey, account, closed) =>
  Boolean(closed) && checkMac(vaultKey, ['close', account, closed.keyVersion], closed.statement)
