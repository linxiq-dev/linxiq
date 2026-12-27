/**
 * Linxiq 1.0 Account Vault Cryptography (M3.3, §8.2 & §3.5).
 *
 * Route A zero-click device-key handoff:
 *   - Random 256-bit master key generated on the first device (zero password KDF).
 *   - AES-256-GCM item encryption bound to `(id, epoch)` AAD.
 *   - P-256 ECIES device-key wrapping bound to `(userId, epoch, targetDeviceId, targetPubkey)` AAD (§3.5).
 *   - Ed25519 / P-256 private-key possession challenge proof before any handoff envelope is fulfilled (§3.5).
 */
import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from 'node:crypto'

const fail = (message, code = 'VAULT_INVALID') => Object.assign(new Error(message), { code })

export const b64u = bytes => Buffer.from(bytes).toString('base64url')
export const fromB64u = text => {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) throw fail('Not base64url')
  return Buffer.from(text, 'base64url')
}

/** Generate a fresh random 256-bit vault master key. */
export const newMasterKey = () => randomBytes(32)

/** `{ iv, ct }` (ct ends with 16-byte GCM auth tag) for `plaintext` under `key`, bound to `aad`. */
export function seal(key, plaintext, aad) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(String(aad), 'utf8'))
  const body = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
  return { iv: b64u(iv), ct: b64u(body) }
}

/** Decrypts a `{ iv, ct }` box under `key` and `aad`, or throws `VAULT_TAMPERED`. */
export function open(key, box, aad) {
  try {
    const iv = fromB64u(box?.iv)
    const body = fromB64u(box?.ct)
    if (iv.length !== 12 || body.length < 16) throw new Error('short')
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(Buffer.from(String(aad), 'utf8'))
    decipher.setAuthTag(body.subarray(body.length - 16))
    return Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()])
  } catch {
    throw fail('The vault data does not open with this key or was tampered with', 'VAULT_TAMPERED')
  }
}

/** Encrypt a vault item JSON value bound to its ID and epoch (or keyVersion). */
export function sealItem(vaultKey, { id, epoch, keyVersion }, value) {
  const ver = epoch ?? keyVersion ?? 1
  return { epoch: ver, keyVersion: ver, ...seal(vaultKey, Buffer.from(JSON.stringify(value), 'utf8'), `linxiq vault item|${id}|${ver}`) }
}

export function openItem(vaultKey, { id, epoch }, box) {
  const ver = box?.epoch ?? box?.keyVersion ?? epoch ?? 1
  return JSON.parse(open(vaultKey, box, `linxiq vault item|${id}|${ver}`).toString('utf8'))
}

/**
 * Device keypair for ECIES vault handoff (P-256) + optional Ed25519 challenge signing keypair.
 */
const LOCAL_INFO = 'linxiq vault local v1'
const HANDOFF_INFO = 'linxiq vault handoff-v1'

export function newDeviceKey() {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  return {
    publicKey: b64u(ecdh.getPublicKey()),
    privateKey: b64u(ecdh.getPrivateKey()),
  }
}

/** Ed25519 identity keypair for private-key possession challenge verification (§3.5). */
export function newIdentitySignKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    publicKey: b64u(publicKey.export({ type: 'spki', format: 'der' })),
    privateKey: b64u(privateKey.export({ type: 'pkcs8', format: 'der' })),
  }
}

/** Sign a §3.5 handoff private-key challenge with this device's Ed25519 private key. */
export function signHandoffChallenge(privateKeyB64u, { handoffId, challenge, userId, epoch, targetDeviceId, targetPubkey }) {
  const keyObj = createPrivateKey({ key: fromB64u(privateKeyB64u), format: 'der', type: 'pkcs8' })
  const msg = Buffer.from(JSON.stringify(['linxiq-vault-challenge-v1', handoffId, challenge, userId, epoch, targetDeviceId, targetPubkey]), 'utf8')
  return b64u(cryptoSign(null, msg, keyObj))
}

/** Verify a §3.5 handoff private-key challenge signature against the registered Ed25519 public key. */
export function verifyHandoffChallenge(publicKeyB64u, signatureB64u, { handoffId, challenge, userId, epoch, targetDeviceId, targetPubkey }) {
  try {
    const keyObj = createPublicKey({ key: fromB64u(publicKeyB64u), format: 'der', type: 'spki' })
    const msg = Buffer.from(JSON.stringify(['linxiq-vault-challenge-v1', handoffId, challenge, userId, epoch, targetDeviceId, targetPubkey]), 'utf8')
    return cryptoVerify(null, msg, keyObj, fromB64u(signatureB64u))
  } catch {
    return false
  }
}

function handoffAad({ userId, epoch, targetDeviceId, targetPubkey }) {
  return `linxiq-vault-handoff-v1|${userId}|${epoch}|${targetDeviceId}|${targetPubkey}`
}

const agree = (privateKey, peer) => {
  const ecdh = createECDH('prime256v1')
  ecdh.setPrivateKey(fromB64u(privateKey))
  return ecdh.computeSecret(peer)
}

function openAgreed(shared, epk, iv, body, info = LOCAL_INFO, aad = null) {
  try {
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(hkdfSync('sha256', shared, epk, info, 32)), iv)
    if (aad) decipher.setAAD(Buffer.from(aad, 'utf8'))
    decipher.setAuthTag(body.subarray(body.length - 16))
    return Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()])
  } catch {
    throw fail('This was not sealed to this computer or handoff binding mismatched', 'VAULT_TAMPERED')
  }
}

/** Seal plaintext to a device's P-256 public key (65-byte uncompressed, base64url). */
export function sealToDevice(publicKey, plaintext) {
  const eph = createECDH('prime256v1')
  eph.generateKeys()
  const epk = eph.getPublicKey()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(hkdfSync('sha256', eph.computeSecret(fromB64u(publicKey)), epk, LOCAL_INFO, 32)), iv)
  const body = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
  return { iv: b64u(iv), ct: b64u(Buffer.concat([epk, body])) }
}

export function openWithDeviceKey(privateKey, box) {
  const all = fromB64u(box?.ct)
  const epk = all.subarray(0, 65)
  return openAgreed(agree(privateKey, epk), epk, fromB64u(box?.iv), all.subarray(65), LOCAL_INFO, null)
}

/**
 * §3.5 Route A handoff sealing: cryptographically binds `(userId, epoch, targetDeviceId, targetPubkey)` into AAD
 * so any server/network tampering with any binding field fails decryption.
 */
export function sealMasterKeyForHandoff(targetPubkey, masterKey, { userId, epoch, targetDeviceId }) {
  if (!Buffer.isBuffer(masterKey) || masterKey.length !== 32) throw fail('Master key must be 32 bytes')
  const eph = createECDH('prime256v1')
  eph.generateKeys()
  const epk = eph.getPublicKey()
  const iv = randomBytes(12)
  const aad = handoffAad({ userId, epoch, targetDeviceId, targetPubkey })
  const key = Buffer.from(hkdfSync('sha256', eph.computeSecret(fromB64u(targetPubkey)), epk, HANDOFF_INFO, 32))
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(aad, 'utf8'))
  const body = Buffer.concat([cipher.update(masterKey), cipher.final(), cipher.getAuthTag()])
  return Buffer.from(JSON.stringify({ v: 1, iv: b64u(iv), ct: b64u(Buffer.concat([epk, body])) }), 'utf8').toString('base64')
}

export function openMasterKeyFromHandoff(privateKey, sealedMasterKeyB64, { userId, epoch, targetDeviceId, targetPubkey }) {
  let parsed
  try {
    parsed = JSON.parse(Buffer.from(String(sealedMasterKeyB64 ?? ''), 'base64').toString('utf8'))
  } catch {
    throw fail('Malformed sealed master key envelope', 'VAULT_TAMPERED')
  }
  const all = fromB64u(parsed?.ct)
  const epk = all.subarray(0, 65)
  const aad = handoffAad({ userId, epoch, targetDeviceId, targetPubkey })
  const masterKey = openAgreed(agree(privateKey, epk), epk, fromB64u(parsed?.iv), all.subarray(65), HANDOFF_INFO, aad)
  if (masterKey.length !== 32) throw fail('Unsealed master key is not 32 bytes', 'VAULT_TAMPERED')
  return masterKey
}

/** Box formatted as hex for macOS `linxiq-device-key open`. */
export const deviceBoxHex = box => {
  const all = fromB64u(box.ct)
  return Buffer.concat([all.subarray(0, 65), fromB64u(box.iv), all.subarray(65)]).toString('hex')
}

const endorseKey = vaultKey => Buffer.from(hkdfSync('sha256', vaultKey, Buffer.alloc(0), 'linxiq vault v1 endorse', 32))
const mac = (vaultKey, fields) => b64u(createHmac('sha256', endorseKey(vaultKey)).update(JSON.stringify(fields)).digest())
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

export const endorseDevice = (vaultKey, { account, keyVersion, publicKey, name }) =>
  mac(vaultKey, ['linxiq vault device v1', account, keyVersion, publicKey, name])
export const endorsed = (vaultKey, account, device) =>
  same(device?.endorsement, endorseDevice(vaultKey, { account, keyVersion: device?.endorsedVersion, publicKey: device?.publicKey, name: device?.name }))
export const commitNextKey = (oldKey, newKey, account, keyVersion) =>
  mac(oldKey, ['linxiq vault next v1', account, keyVersion, createHash('sha256').update(newKey).digest('hex')])
export const committed = (oldKey, newKey, account, keyVersion, commit) =>
  same(commit, commitNextKey(oldKey, newKey, account, keyVersion))
export const closeStatement = (vaultKey, account, keyVersion) =>
  mac(vaultKey, ['linxiq vault closed v1', account, keyVersion])
export const closedByPerson = (vaultKey, account, closed) =>
  Boolean(closed) && same(closed.statement, closeStatement(vaultKey, account, closed.keyVersion))

/** Human-verifiable SHA-256 public key fingerprint (displayed when old-device confirmation is enabled). */
export function pubkeyFingerprint(publicKey) {
  const hex = createHash('sha256').update(String(publicKey ?? '')).digest('hex').slice(0, 32).toUpperCase()
  return hex.match(/.{1,4}/g).join(':')
}

const digits = text => String(parseInt(createHash('sha256').update(text).digest('hex').slice(0, 12), 16) % 1_000_000).padStart(6, '0').replace(/^(\d{3})/, '$1 ')
export const handoffCode = (account, publicKey, identityKey = '') => digits(`linxiq vault handoff v1|${account}|${publicKey}|${identityKey}`)
export const deviceCode = identityKey => digits(`linxiq device v1|${identityKey}`)
