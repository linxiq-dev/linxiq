/**
 * The account vault on this computer (linxiq-remote docs/account-vault-2026-12-13.md): opening it for the account,
 * opening it here (with the password, which signing in does by itself, or with the rescue code), keeping its key here,
 * and reading and writing its items. The Server keeps only ciphertext (vault-crypto.js says what is derived from what).
 *
 *   here   <home>/vault/<scope>.json { version: 1, account, keyVersion, key: { via: secure-enclave | file, data }, seq }
 *
 * The key kept here: on a Mac sealed by its Secure Enclave (linxiq-device-key seal; a copy of the disk does not open
 * it); elsewhere in the file, which only linxiq's own service account reads (Windows: SYSTEM; Linux: the linxiq
 * user). It is never locked again by itself: Agents work while the person is away. Signing out forgets it.
 */
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { checkKdf, deriveKeys, lockVaultKey, newKdf, newRescueCode, openItem, rescueKey, sealItem, unlockVaultKey } from './vault-crypto.js'

const run = promisify(execFile)
/** JSON with its keys in order: two copies merged on two computers compare equal whatever order they were built in. */
export const canonical = value => JSON.stringify(value, (key, inner) => inner && typeof inner === 'object' && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : inner)
const fail = (message, code) => Object.assign(new Error(message), { code })

/**
 * Keeping the vault key here: the Secure Enclave on a Mac that has one, else the file itself. On Windows the service's
 * folder (ProgramData) lets every user read by default: the vault's folder keeps SYSTEM and administrators only.
 */
export function localKeeper({ home, platform = process.platform, helper = join(dirname(process.argv[1] ?? '.'), '..', 'MacOS', 'linxiq-device-key'), icacls = 'icacls', serviceFolder } = {}) {
  const sealer = join(home, 'device-keys', 'vault.kx.se')
  const enclave = platform === 'darwin' && existsSync(helper)
  return {
    /** Before the key is written into `directory`: on Windows, only SYSTEM (S-1-5-18) and administrators (S-1-5-32-544). */
    async prepare(directory) {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      // Only the service's folder (a linxiq run as the person keeps it in their own profile, which is theirs already).
      const shared = (process.env.ProgramData ?? 'C:\\ProgramData').toLowerCase()
      if (platform !== 'win32' || !(serviceFolder ?? directory.toLowerCase().startsWith(shared))) return
      await run(icacls, [directory, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'], { timeout: 15_000, windowsHide: true })
    },
    async keep(key) {
      if (enclave) {
        try {
          mkdirSync(dirname(sealer), { recursive: true, mode: 0o700 })
          const { stdout } = await run(helper, ['seal', sealer, key.toString('hex')], { timeout: 10_000, maxBuffer: 65536 })
          return { via: 'secure-enclave', data: stdout.trim() }
        } catch (error) { if (error.code !== 3) throw error }
      }
      return { via: 'file', data: key.toString('base64url') }
    },
    async take(kept) {
      if (kept?.via === 'file') return Buffer.from(kept.data, 'base64url')
      if (kept?.via === 'secure-enclave') {
        const { stdout } = await run(helper, ['open', sealer, kept.data], { timeout: 10_000, maxBuffer: 65536 })
        return Buffer.from(stdout.trim(), 'hex')
      }
      throw fail('No vault key is kept here', 'VAULT_LOCKED')
    },
  }
}

/** Where this computer keeps what it has of one account's vault. */
export function vaultFile(home, server, account) {
  const scope = createHash('sha256').update(JSON.stringify([server ?? '', account ?? ''])).digest('hex').slice(0, 24)
  return join(home, 'vault', `${scope}.json`)
}

/**
 * @param {{ file: string, account: () => string, api: (method: string, path: string, body?: object) => Promise<any>,
 *   keeper: ReturnType<typeof localKeeper>, log?: (line: string) => void }} options
 */
export class AccountVault {
  constructor({ file, account, api, keeper, log = () => {} }) {
    Object.assign(this, { file, account, api, keeper, log })
    this.key = undefined
  }

  /** The account, normalized: what the locked keys are bound to. */
  get who() { return String(this.account() ?? '').trim().toLowerCase() }
  readLocal() { try { const saved = JSON.parse(readFileSync(this.file, 'utf8')); return saved?.version === 1 && saved.account === this.who ? saved : undefined } catch { return undefined } }
  writeLocal(value) { mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 }); writeFileAtomic(this.file, JSON.stringify(value) + '\n', 0o600) }

  /** Whether the key is here (it does not ask the Server). */
  isOpen() { return Boolean(this.key || this.readLocal()?.key) }

  /** The vault key, from memory or from where it is kept here. */
  async vaultKey() {
    if (this.key) return this.key
    const local = this.readLocal()
    if (!local?.key) throw fail('The vault is not open on this computer', 'VAULT_LOCKED')
    this.key = await this.keeper.take(local.key)
    return this.key
  }
  async keepHere(key, keyVersion) {
    this.key = key
    await this.keeper.prepare?.(dirname(this.file))
    this.writeLocal({ version: 1, account: this.who, keyVersion, key: await this.keeper.keep(key), seq: this.readLocal()?.seq ?? 0 })
  }
  /** Signing out: the key is forgotten here (the vault stays on the account). */
  forget() { this.key = undefined; rmSync(this.file, { force: true }) }

  /**
   * The vault as the account and this computer have it: { enabled, canEnable?, open, passwordLock, items, bytes }.
   * passwordLock false: the password changed where the key was not at hand (relock fixes it from here).
   */
  async status() {
    const server = await this.api('GET', '/api/v1/device/vault')
    if (!server.enabled) return { enabled: false, canEnable: server.canEnable !== false, open: false }
    return { enabled: true, open: this.isOpen(), passwordLock: Boolean(server.wraps?.password), items: server.items ?? 0, bytes: server.bytes ?? 0, kdf: server.kdf }
  }

  /** Opens a vault for the account: its key and a rescue code made here, the login turned into the verifier. */
  async enable(password) {
    const kdf = newKdf(), { verifier, unlockKey } = await deriveKeys(password, kdf)
    const key = randomBytes(32), rescueCode = newRescueCode()
    const wraps = { password: lockVaultKey(key, unlockKey, 'password', this.who), rescue: lockVaultKey(key, rescueKey(rescueCode, this.who), 'rescue', this.who) }
    await this.api('POST', '/api/v1/device/vault', { password, verifier, kdf, wraps })
    await this.keepHere(key, 1)
    return { rescueCode }
  }

  /** Opens it here with the password (signing in does this by itself). */
  async unlock(password) {
    const server = await this.api('GET', '/api/v1/device/vault')
    if (!server.enabled) throw fail('This account has no vault', 'VAULT_NOT_ENABLED')
    if (!server.wraps?.password) throw fail('The password changed where the vault was not open: open it with the rescue code, or on a computer where it is open', 'VAULT_PASSWORD_LOCK_MISSING')
    const { unlockKey } = await deriveKeys(password, checkKdf(server.kdf))
    await this.keepHere(unlockVaultKey(server.wraps.password, unlockKey, 'password', this.who), server.keyVersion)
  }
  /** Opens it here with the rescue code. */
  async unlockWithRescue(code) {
    const server = await this.api('GET', '/api/v1/device/vault')
    if (!server.enabled) throw fail('This account has no vault', 'VAULT_NOT_ENABLED')
    await this.keepHere(unlockVaultKey(server.wraps.rescue, rescueKey(code, this.who), 'rescue', this.who), server.keyVersion)
  }
  /** Locks the key again with the password as it is now (after it changed on the web or by email). */
  async relock(password) {
    const key = await this.vaultKey(), server = await this.api('GET', '/api/v1/device/vault')
    const { verifier, unlockKey } = await deriveKeys(password, checkKdf(server.kdf))
    await this.api('PUT', '/api/v1/device/vault/wraps', { verifier, password: lockVaultKey(key, unlockKey, 'password', this.who) })
  }
  /** A new rescue code (the old one opens nothing any more); the password proves it is the person. */
  async newRescueCode(password) {
    const key = await this.vaultKey(), server = await this.api('GET', '/api/v1/device/vault')
    const { verifier } = await deriveKeys(password, checkKdf(server.kdf))
    const rescueCode = newRescueCode()
    await this.api('PUT', '/api/v1/device/vault/wraps', { verifier, rescue: lockVaultKey(key, rescueKey(rescueCode, this.who), 'rescue', this.who) })
    return { rescueCode }
  }
  /** A new password from here: the login and the key locked with it change together. */
  async changePassword(current, next) {
    const key = await this.vaultKey(), server = await this.api('GET', '/api/v1/device/vault')
    const { verifier: currentVerifier } = await deriveKeys(current, checkKdf(server.kdf))
    const kdf = newKdf(), { verifier, unlockKey } = await deriveKeys(next, kdf)
    await this.api('PUT', '/api/v1/device/vault/login', { currentVerifier, verifier, kdf, wrap: lockVaultKey(key, unlockKey, 'password', this.who) })
  }

  /** One item: { value, version } (version 0 and value undefined: there is none). */
  async read(id) {
    const key = await this.vaultKey(), { items } = await this.api('GET', '/api/v1/device/vault/items?since=0')
    const item = items.find(entry => entry.id === id)
    if (!item || item.deleted) return { version: item?.version ?? 0, value: undefined }
    return { version: item.version, value: openItem(key, { id }, item.box) }
  }
  /**
   * Writes one item as `merge(current)` makes it, over the version read: when another computer wrote it meanwhile,
   * it is read again and merged again (a few times), so nothing is overwritten silently. Returns the value written.
   */
  async update(id, merge) {
    const key = await this.vaultKey()
    for (let attempt = 0; attempt < 4; attempt++) {
      const { version, value } = await this.read(id)
      const next = merge(value)
      if (next === undefined || canonical(next) === canonical(value)) return value
      const keyVersion = this.readLocal()?.keyVersion ?? 1
      try { await this.api('PUT', `/api/v1/device/vault/items/${encodeURIComponent(id)}`, { baseVersion: version, box: sealItem(key, { id, keyVersion }, next) }); return next }
      catch (error) { if (error.code !== 'VAULT_CONFLICT') throw error }
    }
    throw fail('Other computers kept writing this vault item; try again', 'VAULT_CONFLICT')
  }
}
