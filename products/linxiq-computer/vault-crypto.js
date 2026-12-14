/**
 * The account vault's cryptography (linxiq-remote docs/account-vault-2026-12-13.md 三、四): what only the person's
 * devices can compute. The Server keeps ciphertext, the login verifier's hash and the KDF parameters; it never sees
 * the password, the unlock key, the vault key or the rescue code.
 *
 *   master     Argon2id(password, kdf.salt; 64 MiB, 3 passes, 4 lanes by default): computed on the device
 *   verifier   HKDF-SHA256(master, "linxiq vault v1 login"): sent to sign in (the Server stores scrypt of it)
 *   unlockKey  HKDF-SHA256(master, "linxiq vault v1 unlock"): never leaves the device; locks the vault key
 *   vaultKey   32 random bytes made when the vault is opened for the account: every item is sealed with it
 *   rescue     a random code shown once (26 letters and digits in groups): HKDF-SHA256 of it also locks the vault key
 *
 * Sealing is AES-256-GCM with a random 96-bit nonce and associated data naming what the box is (the account, the
 * item's ID): a box moved to another item, or changed, fails to open. The web uses the same KDF to sign in (WASM
 * Argon2id and WebCrypto HKDF give the same bytes), and never opens the vault.
 */
import { argon2id } from 'hash-wasm'
import { createCipheriv, createDecipheriv, createECDH, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto'

export const KDF_DEFAULT = { alg: 'argon2id', memoryKiB: 65536, iterations: 3, parallelism: 4 }
const LIMITS = { memoryKiB: [19456, 1048576], iterations: [1, 10], parallelism: [1, 8] }
const fail = (message, code = 'VAULT_INVALID') => Object.assign(new Error(message), { code })

export const b64u = bytes => Buffer.from(bytes).toString('base64url')
export const fromB64u = text => {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) throw fail('Not base64url')
  return Buffer.from(text, 'base64url')
}

/** New KDF parameters for an account: the defaults and a random salt. */
export const newKdf = () => ({ ...KDF_DEFAULT, salt: b64u(randomBytes(16)) })

/** KDF parameters as the Server gave them, within bounds (a Server must not make a device compute for ever, or too little). */
export function checkKdf(kdf) {
  if (!kdf || kdf.alg !== 'argon2id') throw fail('The vault\'s key derivation is not argon2id')
  for (const [key, [low, high]] of Object.entries(LIMITS)) if (!Number.isInteger(kdf[key]) || kdf[key] < low || kdf[key] > high) throw fail(`kdf.${key} is out of bounds`)
  const salt = fromB64u(kdf.salt)
  if (salt.length < 16 || salt.length > 64) throw fail('kdf.salt is 16–64 bytes')
  return { alg: 'argon2id', memoryKiB: kdf.memoryKiB, iterations: kdf.iterations, parallelism: kdf.parallelism, salt: kdf.salt }
}

/** The login verifier and the unlock key from the password (about a second: only at sign-in and when unlocking). */
export async function deriveKeys(password, kdf) {
  if (typeof password !== 'string' || !password) throw fail('A password is needed')
  const { memoryKiB, iterations, parallelism, salt } = checkKdf(kdf)
  const master = Buffer.from(await argon2id({ password, salt: fromB64u(salt), parallelism, iterations, memorySize: memoryKiB, hashLength: 32, outputType: 'binary' }))
  const derive = info => Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), info, 32))
  try { return { verifier: b64u(derive('linxiq vault v1 login')), unlockKey: derive('linxiq vault v1 unlock') } }
  finally { master.fill(0) }
}

/** { iv, ct } (ct carries the 16-byte tag at its end) for `plaintext` under `key`, bound to `aad`. */
export function seal(key, plaintext, aad) {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(aad, 'utf8'))
  const body = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
  return { iv: b64u(iv), ct: b64u(body) }
}
/** What `seal` sealed, or VAULT_TAMPERED (a wrong key, or a box changed or moved). */
export function open(key, box, aad) {
  try {
    const iv = fromB64u(box?.iv), body = fromB64u(box?.ct)
    if (iv.length !== 12 || body.length < 16) throw new Error('short')
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(Buffer.from(aad, 'utf8'))
    decipher.setAuthTag(body.subarray(body.length - 16))
    return Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()])
  } catch { throw fail('The vault data does not open with this key (a wrong password or rescue code, or data changed)', 'VAULT_TAMPERED') }
}

/** The vault key locked for one way of opening it (password or rescue), bound to the account. */
export const lockVaultKey = (vaultKey, wrappingKey, purpose, account) => seal(wrappingKey, vaultKey, `linxiq vault key|${purpose}|${account}`)
export function unlockVaultKey(box, wrappingKey, purpose, account) {
  const key = open(wrappingKey, box, `linxiq vault key|${purpose}|${account}`)
  if (key.length !== 32) throw fail('The vault key is not 32 bytes', 'VAULT_TAMPERED')
  return key
}

const RESCUE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
/** A rescue code: 130 random bits as 26 letters and digits (no 0, 1, I, O), in groups of five but the last. */
export function newRescueCode() {
  const bytes = randomBytes(26)
  const letters = [...bytes].map(byte => RESCUE_ALPHABET[byte % 32]).join('')
  return letters.match(/.{1,5}/g).join('-')
}
/** A rescue code as typed (case, spaces and dashes aside), or VAULT_INVALID. */
export function normalRescueCode(code) {
  const letters = String(code ?? '').toUpperCase().replace(/[\s-]/g, '')
  if (letters.length !== 26 || [...letters].some(letter => !RESCUE_ALPHABET.includes(letter))) throw fail('A rescue code is 26 letters and digits')
  return letters
}
/** The key a rescue code locks the vault key with (the code is random enough not to need a slow KDF). */
export const rescueKey = (code, account) => Buffer.from(hkdfSync('sha256', Buffer.from(normalRescueCode(code), 'utf8'), Buffer.from(String(account), 'utf8'), 'linxiq vault v1 rescue', 32))

/** An item sealed for the Server: its JSON value, bound to its ID and to the vault key's version. */
export const sealItem = (vaultKey, { id, keyVersion }, value) => ({ keyVersion, ...seal(vaultKey, Buffer.from(JSON.stringify(value), 'utf8'), `linxiq vault item|${id}|${keyVersion}`) })
export const openItem = (vaultKey, { id }, box) => JSON.parse(open(vaultKey, box, `linxiq vault item|${id}|${box.keyVersion}`).toString('utf8'))

/** How an account derives its login (POST /auth/prelogin): null for one that signs in with the password, and on a Server from before vaults. */
export async function prelogin(origin, email, request = globalThis.fetch) {
  const response = await request(new URL('/api/v1/auth/prelogin', origin), { method: 'POST', signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }) })
  if (response.status === 404) return null
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw Object.assign(new Error(data?.error?.code ?? `HTTP ${response.status}`), { code: data?.error?.code })
  return data.kdf ? checkKdf(data.kdf) : null
}
/**
 * A Server that says an account has no vault, where this computer opened that account's vault (`expectVault`), would
 * be sent the password as it is: a downgrade a tampered Server could try, refused (the SDK's sign-in does the same).
 */
const expectedHere = email => { try { return globalThis[Symbol.for('linxiq.vaultExpected')]?.(email) === true } catch { return false } }
const downgrade = () => Object.assign(new Error('This computer opened the vault of this account, but the Server now says it has none: the password is not sent'), { code: 'VAULT_DOWNGRADE' })
/** What proves the password to the Server: { password } as it is, or { verifier } for an account with a vault. */
export async function passwordProof(origin, email, password, request, { expectVault = expectedHere(email) } = {}) {
  const kdf = await prelogin(origin, email, request)
  if (!kdf && expectVault) throw downgrade()
  return kdf ? { verifier: (await deriveKeys(password, kdf)).verifier } : { password }
}
/** A new password for the Server: { newPassword }, or { verifier, kdf } (fresh parameters) for an account with a vault. */
export async function newPasswordProof(origin, email, password, request, { expectVault = expectedHere(email) } = {}) {
  if (!await prelogin(origin, email, request)) { if (expectVault) throw downgrade(); return { newPassword: password } }
  const kdf = newKdf()
  return { verifier: (await deriveKeys(password, kdf)).verifier, kdf }
}

/**
 * Sealing to a computer's own key (P-256; a Mac's in its Secure Enclave, linxiq-device-key): an ephemeral key, ECDH,
 * HKDF-SHA256 with the ephemeral public key as salt, AES-256-GCM — what CryptoKit's seal and open in device-key.swift
 * do, and what the web's vault-passkey page does to answer. A box { iv, ct }: ct is the ephemeral key (65 bytes)
 * and the ciphertext with its tag.
 */
const LOCAL_INFO = 'linxiq vault local v1'
export function newDeviceKey() {
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys()
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()) }
}
const agree = (privateKey, peer) => { const ecdh = createECDH('prime256v1'); ecdh.setPrivateKey(fromB64u(privateKey)); return ecdh.computeSecret(peer) }
function openAgreed(shared, epk, iv, body) {
  try {
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(hkdfSync('sha256', shared, epk, LOCAL_INFO, 32)), iv)
    decipher.setAuthTag(body.subarray(body.length - 16))
    return Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()])
  } catch { throw fail('This was not sealed to this computer', 'VAULT_TAMPERED') }
}
/** `plaintext` sealed to a computer's public key (base64url, 65 bytes). */
export function sealToDevice(publicKey, plaintext) {
  const eph = createECDH('prime256v1'); eph.generateKeys()
  const epk = eph.getPublicKey(), iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(hkdfSync('sha256', eph.computeSecret(fromB64u(publicKey)), epk, LOCAL_INFO, 32)), iv)
  const body = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
  return { iv: b64u(iv), ct: b64u(Buffer.concat([epk, body])) }
}
/** A box sealed to this computer, opened with its software key. */
export function openWithDeviceKey(privateKey, box) {
  const all = fromB64u(box?.ct), epk = all.subarray(0, 65)
  return openAgreed(agree(privateKey, epk), epk, fromB64u(box?.iv), all.subarray(65))
}
/** The same box as linxiq-device-key open takes it (hex: ephemeral key, nonce, ciphertext and tag). */
export const deviceBoxHex = box => { const all = fromB64u(box.ct); return Buffer.concat([all.subarray(0, 65), fromB64u(box.iv), all.subarray(65)]).toString('hex') }
/** The vault-passkey page's answer ({ epk, iv, ct }), opened with the one-time key whose public half was in its address. */
export function openRelayAnswer(privateKey, answer) {
  const epk = fromB64u(answer?.epk)
  return JSON.parse(openAgreed(agree(privateKey, epk), epk, fromB64u(answer?.iv), fromB64u(answer?.ct)).toString('utf8'))
}
/** The key a passkey's PRF output (for `salt`) locks the vault key with. */
export const passkeyKey = (prf, salt) => Buffer.from(hkdfSync('sha256', prf, fromB64u(salt), 'linxiq vault v1 passkey', 32))

/**
 * What the vault key vouches for, so a Server cannot slip in a key of its own (account-vault 六, rotation): a
 * computer's key it registers (the name it had then, for that key version), and each new vault key (its hash, MACed
 * with the key before it). Only a holder of the vault key can make these; the Server never has it.
 */
const endorseKey = vaultKey => Buffer.from(hkdfSync('sha256', vaultKey, Buffer.alloc(0), 'linxiq vault v1 endorse', 32))
const mac = (vaultKey, fields) => b64u(createHmac('sha256', endorseKey(vaultKey)).update(JSON.stringify(fields)).digest())
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
/** A computer's key, endorsed with the vault key of `keyVersion`. */
export const endorseDevice = (vaultKey, { account, keyVersion, publicKey, name }) => mac(vaultKey, ['linxiq vault device v1', account, keyVersion, publicKey, name])
export const endorsed = (vaultKey, account, device) => same(device?.endorsement, endorseDevice(vaultKey, { account, keyVersion: device?.endorsedVersion, publicKey: device?.publicKey, name: device?.name }))
/** The commitment to the next vault key, made with the one before it. */
export const commitNextKey = (oldKey, newKey, account, keyVersion) => mac(oldKey, ['linxiq vault next v1', account, keyVersion, createHash('sha256').update(newKey).digest('hex')])
export const committed = (oldKey, newKey, account, keyVersion, commit) => same(commit, commitNextKey(oldKey, newKey, account, keyVersion))
/** The vault closed by the person on a computer where it was open: what the others, which have the key, check. */
export const closeStatement = (vaultKey, account, keyVersion) => mac(vaultKey, ['linxiq vault closed v1', account, keyVersion])
export const closedByPerson = (vaultKey, account, closed) => Boolean(closed) && same(closed.statement, closeStatement(vaultKey, account, closed.keyVersion))

/** Six digits from a key, to compare on two screens ("123 456"): the new computer's and the one handing it the vault. */
const digits = text => String(parseInt(createHash('sha256').update(text).digest('hex').slice(0, 12), 16) % 1_000_000).padStart(6, '0').replace(/^(\d{3})/, '$1 ')
export const handoffCode = (account, publicKey, identityKey = '') => digits(`linxiq vault handoff v1|${account}|${publicKey}|${identityKey}`)
export const deviceCode = identityKey => digits(`linxiq device v1|${identityKey}`)
