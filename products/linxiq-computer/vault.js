/**
 * The account vault on this computer (linxiq-remote docs/account-vault-2026-12-13.md): opening it for the account,
 * opening it here (with the password, which signing in does by itself, or with the rescue code), keeping its key here,
 * and reading and writing its items. The Server keeps only ciphertext (vault-crypto.js says what is derived from what).
 *
 *   here   <home>/vault/owner-<scope>.json { version: 2, ownerId, deviceId, binding, generation, keyVersion, key, seq,
 *          device?: { publicKey, privateKey | sealed: { via, data } } }
 *
 * The key kept here: on a Mac sealed by its Secure Enclave (linxiq-device-key seal; a copy of the disk does not open
 * it); on Windows sealed by DPAPI for the account linxiq runs as (SYSTEM for the service: a copy of the disk does not
 * open it without that Windows' own secrets), in a folder only SYSTEM and administrators read; on Linux in the file,
 * which only the linxiq user reads. It is never locked again by itself: Agents work while the person is away. Signing
 * out forgets it.
 */
import { execFile } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { awaitDeviceApproval } from './access-receipt.js'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { b64u, checkKdf, closedByPerson, closeStatement, commitNextKey, committed, deriveKeys, deviceBoxHex, endorseDevice, endorsed, handoffCode, fromB64u, lockVaultKey, newDeviceKey, newKdf, newRescueCode, openItem, openWithDeviceKey, rescueKey, sealItem, sealToDevice, unlockVaultKey } from './vault-crypto.js'

const run = promisify(execFile)
/** JSON with its keys in order: two copies merged on two computers compare equal whatever order they were built in. */
export const canonical = value => JSON.stringify(value, (key, inner) => inner && typeof inner === 'object' && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : inner)
const fail = (message, code) => Object.assign(new Error(message), { code })

/**
 * Keeping the vault key here: the Secure Enclave on a Mac that has one, else the file itself. On Windows the service's
 * folder (ProgramData) lets every user read by default: the vault's folder keeps SYSTEM and administrators only.
 */
export function localKeeper({ home, platform = process.platform, helper = join(dirname(process.argv[1] ?? '.'), '..', 'MacOS', 'linxiq-device-key'), icacls = 'icacls', serviceFolder,
  powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), dpapi = platform === 'win32' } = {}) {
  const sealer = join(home, 'device-keys', 'vault.kx.se')
  const enclave = platform === 'darwin' && existsSync(helper)
  const protect = (bytes, direction) => protectWithDpapi(powershell, bytes, direction)
  return {
    /** How a key is kept here: what an older one kept in the file is moved to (vault.js vaultKey). */
    kind: enclave ? 'secure-enclave' : dpapi ? 'dpapi' : 'file',
    /** A small secret (this computer's own vault key, its private key) sealed the way this computer keeps keys. */
    async seal(bytes) {
      // Sealed, and opened again once to be sure; where DPAPI does not work, kept as before (the folder's rights).
      if (dpapi) {
        try {
          const sealed = await protect(bytes, 'Protect')
          if ((await protect(sealed, 'Unprotect')).equals(Buffer.from(bytes))) return { via: 'dpapi', data: sealed.toString('base64url') }
        } catch { /* below */ }
      }
      return { via: 'file', data: Buffer.from(bytes).toString('base64url') }
    },
    async unseal(kept) {
      if (kept?.via === 'file') return Buffer.from(kept.data, 'base64url')
      if (kept?.via === 'dpapi') return protect(Buffer.from(kept.data, 'base64url'), 'Unprotect')
      throw fail('No key is kept here', 'VAULT_LOCKED')
    },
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
      return this.seal(key)
    },
    /** This computer's own key for the vault (a new vault key reaches it sealed to it): the Secure Enclave's, or none (vault.js keeps a software one). */
    async enclaveKey() {
      if (!enclave) return undefined
      try {
        mkdirSync(dirname(sealer), { recursive: true, mode: 0o700 })
        const { stdout } = await run(helper, ['kxpublic', sealer], { timeout: 10_000, maxBuffer: 65536 })
        return { publicKey: Buffer.from(stdout.trim(), 'hex').toString('base64url'),
          open: async box => Buffer.from((await run(helper, ['open', sealer, deviceBoxHex(box)], { timeout: 10_000, maxBuffer: 65536 })).stdout.trim(), 'hex') }
      } catch (error) { if (error.code === 3) return undefined; throw error }
    },
    async take(kept) {
      if (kept?.via === 'file' || kept?.via === 'dpapi') return this.unseal(kept)
      if (kept?.via === 'secure-enclave') {
        const { stdout } = await run(helper, ['open', sealer, kept.data], { timeout: 10_000, maxBuffer: 65536 })
        return Buffer.from(stdout.trim(), 'hex')
      }
      throw fail('No vault key is kept here', 'VAULT_LOCKED')
    },
  }
}

/**
 * DPAPI (Windows) through Windows PowerShell's ProtectedData, for the account this runs as (CurrentUser: SYSTEM for the
 * service), with linxiq's own entropy; the bytes go through stdin, never the command line.
 */
async function protectWithDpapi(powershell, bytes, direction) {
  const script = `Add-Type -AssemblyName System.Security; $in=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); `
    + `$e=[Text.Encoding]::UTF8.GetBytes('linxiq vault v1'); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${direction}($in,$e,'CurrentUser'))`
  const child = execFile(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { timeout: 30_000, windowsHide: true, maxBuffer: 1 << 20 })
  const done = new Promise((resolve, reject) => {
    let out = '', err = ''
    child.stdout.on('data', chunk => { out += chunk }); child.stderr.on('data', chunk => { err += chunk })
    child.on('error', reject)
    child.on('close', code => code === 0 && out.trim() ? resolve(Buffer.from(out.trim(), 'base64')) : reject(fail(`DPAPI ${direction} failed${err ? `: ${err.trim().split('\n')[0]}` : ''}`, 'VAULT_LOCKED')))
  })
  child.stdin.end(Buffer.from(bytes).toString('base64'))
  return done
}

/** Where this computer keeps what it has of one account's vault. */
export function vaultFile(home, server, account) {
  const scope = createHash('sha256').update(JSON.stringify([server ?? '', account ?? ''])).digest('hex').slice(0, 24)
  return join(home, 'vault', `${scope}.json`)
}

/**
 * @param {{ file: string, account: () => string, name?: () => string, api: (method: string, path: string, body?: object) => Promise<any>,
 *   server?: () => string, session?: () => unknown, keeper: ReturnType<typeof localKeeper>, log?: (line: string) => void }} options
 */
export class AccountVault {
  constructor({ file, account = () => undefined, server, session = () => undefined, name = () => 'linxiq', api, keeper, log = () => {}, vaultPolicy = () => 'auto' }) {
    Object.assign(this, { file, account, server, session, name, keeper, log, vaultPolicy })
    this.who = this.currentAccount()
    this.endpoint = server?.()
    this.sessionAtStart = session()
    this.identity = undefined
    this.epoch = 0
    this.dismissedLegacy = false
    this.api = async (method, path, data) => {
      const epoch = this.epoch
      this.checkScope(epoch)
      const meta = method === 'GET' && path === '/api/v1/device/vault'
      if (!meta && !this.identity) await this.api('GET', '/api/v1/device/vault')
      this.checkScope(epoch)
      const scoped = this.identity, target = new URL(path, 'https://vault.invalid')
      target.searchParams.set('vaultProtocol', '2')
      if (scoped) {
        target.searchParams.set('vaultOwner', scoped.ownerId)
        target.searchParams.set('vaultDevice', scoped.deviceId)
        if (!meta) target.searchParams.set('vaultGeneration', scoped.generation)
      }
      const original = await api(method, target.pathname + target.search, data)
      this.checkScope(epoch)
      if (meta) {
        await this.bind(original, epoch, api)
        this.checkScope(epoch)
        return original
      }
      const result = await awaitDeviceApproval(original, async (verb, target, body) => {
        this.checkScope(epoch)
        const result = await api(verb, target, body)
        this.checkScope(epoch)
        return result
      })
      this.checkScope(epoch)
      return result
    }
  }

  currentAccount() { return String(this.account() ?? '').trim().toLowerCase() }
  active() { return Boolean(this.who) && this.currentAccount() === this.who && this.server?.() === this.endpoint && this.session() === this.sessionAtStart && this.vaultPolicy() !== 'none' }
  checkScope(epoch = this.epoch) {
    if (!this.active() || epoch !== this.epoch) throw fail('账号、设备或保险箱权限已变化', 'VAULT_NOT_ALLOWED')
  }
  get binding() {
    if (!this.identity?.binding) throw fail('没有核对保险箱的数据绑定', 'VAULT_BINDING_UNAVAILABLE')
    return this.identity.binding
  }
  get storageFile() {
    const scope = this.identity
    if (!scope) return undefined
    const id = createHash('sha256').update(JSON.stringify([this.endpoint ?? scope.origin, scope.ownerId, scope.deviceId])).digest('hex').slice(0, 24)
    return join(dirname(this.file), `owner-${id}.json`)
  }
  readFile(file) { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return undefined } }
  readLocal() {
    if (!this.active() || !this.identity) return undefined
    const saved = this.readFile(this.storageFile)
    if (saved?.version !== 2 || saved.ownerId !== this.identity.ownerId || saved.deviceId !== this.identity.deviceId) return undefined
    if (this.identity.generation && (saved.binding !== this.binding || saved.generation !== this.identity.generation)) return undefined
    return saved
  }
  writeLocal(value) {
    this.checkScope()
    const file = this.storageFile
    if (!file) throw fail('没有核对保险箱的所属账号', 'VAULT_BINDING_UNAVAILABLE')
    const { ownerId, deviceId, generation, binding } = this.identity
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileAtomic(file, JSON.stringify({ ...value, version: 2, ownerId, deviceId, generation, binding }) + '\n', 0o600)
  }

  legacyFiles(binding, origin) {
    const endpoint = this.endpoint ?? origin
    return new Set([...(endpoint ? [vaultFile(join(dirname(this.file), '..'), endpoint, binding)] : []), ...(binding === this.who ? [this.file] : [])])
  }

  /** The former filename alone proves nothing: the address may have been assigned to another account since. */
  async bind(meta, epoch, request) {
    const before = this.identity
    if (!meta || meta.account !== this.who || typeof meta.ownerId !== 'string' || !meta.ownerId || typeof meta.deviceId !== 'string' || !meta.deviceId ||
      typeof meta.origin !== 'string' || typeof meta.binding !== 'string' || !meta.binding || typeof meta.generation !== 'string' ||
      (before && (before.ownerId !== meta.ownerId || before.deviceId !== meta.deviceId || before.origin !== meta.origin))) {
      throw fail('设备凭据与当前保险箱账号不符', 'VAULT_ACCOUNT_MISMATCH')
    }
    if (before?.generation && meta.generation && before.generation === meta.generation && before.binding !== meta.binding) throw fail('保险箱绑定不一致', 'VAULT_BINDING_UNAVAILABLE')
    if (before && before.generation !== meta.generation) this.key = undefined
    const { ownerId, deviceId, origin, binding, generation } = meta
    this.identity = { ownerId, deviceId, origin, binding, generation }
    if (!meta.enabled || this.readLocal()) return
    for (const path of this.legacyFiles(binding, origin)) {
      const saved = this.readFile(path)
      if (saved?.version !== 1 || saved.account !== binding || !saved.key) continue
      const key = await this.keeper.take(saved.key).catch(() => undefined)
      this.checkScope(epoch)
      if (key?.length !== 32) continue
      const own = (meta.devices ?? []).find(item => item.id === deviceId)
      // A retained endorsement also proves an empty vault or the previous revision during a rotation.
      const endorsedHere = own?.endorsedVersion === (saved.keyVersion ?? 1) && endorsed(key, binding, own)
      let matches = endorsedHere
      if (!matches && meta.keyVersion === (saved.keyVersion ?? 1)) {
        const result = await request('GET', `/api/v1/device/vault/items?since=0&vaultProtocol=2&vaultOwner=${encodeURIComponent(ownerId)}&vaultDevice=${encodeURIComponent(deviceId)}&vaultGeneration=${encodeURIComponent(generation)}`)
        const live = result.items.filter(item => !item.deleted)
        matches = live.length > 0 && live.every(item => { try { openItem(key, { id: item.id }, item.box); return true } catch { return false } })
      }
      this.checkScope(epoch)
      if (matches && this.identity.generation === generation && !this.readLocal()) {
        await this.keeper.prepare?.(dirname(this.storageFile))
        this.checkScope(epoch)
        if (this.identity.generation !== generation || this.readLocal()) return
        const { asked: _pending, device, ...copy } = saved
        this.writeLocal({ ...copy, ...(endorsedHere && device?.publicKey === own.publicKey ? { device } : {}) })
        // The same data is now durable and owner-scoped. Do not leave a second copy on logout.
        rmSync(path, { force: true })
        return
      }
    }
  }
  async ready() { if (!this.identity) await this.api('GET', '/api/v1/device/vault') }
  /** No unverified legacy key is ever reported as open. */
  isOpen() { return Boolean(this.readLocal()?.key) }

  /** The vault key, from memory or from where it is kept here. */
  async vaultKey() {
    const epoch = this.epoch
    this.checkScope(epoch)
    await this.ready()
    this.checkScope(epoch)
    const local = this.readLocal()
    if (!local?.key) throw fail('The vault is not open on this computer', 'VAULT_LOCKED')
    if (this.key && this.cachedKey === local.key.data) return this.key
    const key = await this.keeper.take(local.key)
    this.checkScope(epoch)
    if (local.key.via === 'file' && this.keeper.kind && this.keeper.kind !== 'file') {
      try {
        const sealed = await this.keeper.keep(key)
        this.checkScope(epoch)
        if (this.readLocal()?.key?.data === local.key.data) this.writeLocal({ ...local, key: sealed })
      } catch (error) { this.log(`vault: key not sealed (${error.code ?? error.message})`) }
    }
    this.checkScope(epoch)
    const final = this.readLocal()
    if (!final?.key || final.keyVersion !== local.keyVersion || final.generation !== local.generation) throw fail('保险箱钥匙已变化', 'VAULT_KEY_STALE')
    this.cachedKey = final.key.data
    return this.key = key
  }
  async keepHere(key, keyVersion, expectedGeneration = this.identity?.generation) {
    const epoch = this.epoch, scope = this.identity
    this.checkScope(epoch)
    if (!scope?.generation || scope.generation !== expectedGeneration) throw fail('没有核对保险箱的数据绑定', 'VAULT_BINDING_UNAVAILABLE')
    await this.keeper.prepare?.(dirname(this.storageFile))
    const kept = await this.keeper.keep(key)
    this.checkScope(epoch)
    if (this.identity.generation !== scope.generation) throw fail('保险箱已变化', 'VAULT_BINDING_UNAVAILABLE')
    const before = this.readLocal()
    this.writeLocal({ keyVersion, key: kept, seq: before?.seq ?? 0, ...(before?.device ? { device: before.device } : {}) })
    this.key = key
    this.cachedKey = kept.data
    try {
      const publicKey = (await this.deviceKey()).publicKey, name = String(this.name() ?? 'linxiq').slice(0, 128) || 'linxiq'
      this.checkScope(epoch)
      await this.api('PUT', '/api/v1/device/vault/device', { publicKey, name, keyVersion, endorsement: endorseDevice(key, { account: scope.binding, keyVersion, publicKey, name }) })
    } catch (error) { this.log(`vault: this computer's key not registered (${error.code ?? error.message})`) }
    this.checkScope(epoch)
  }
  /** This computer's key for the vault: the Secure Enclave's on a Mac, else a software one kept beside the vault key. */
  async deviceKey() {
    const epoch = this.epoch
    this.checkScope(epoch)
    const enclave = await this.keeper.enclaveKey?.()
    this.checkScope(epoch)
    if (enclave) return enclave
    const local = this.readLocal()
    let device = local?.device
    if (!device) {
      const made = newDeviceKey()
      device = { publicKey: made.publicKey, sealed: await this.keeper.seal?.(Buffer.from(made.privateKey, 'base64url')) ?? { via: 'file', data: made.privateKey } }
      this.checkScope(epoch)
      this.writeLocal({ ...this.readLocal(), device })
    }
    const privateKey = async () => device.privateKey ?? b64u(await this.keeper.unseal(device.sealed))
    return { publicKey: device.publicKey, open: async box => openWithDeviceKey(await privateKey(), box) }
  }
  /**
   * When the account has a newer vault key than the one here (another computer made one, rotate): it is taken from
   * the box sealed to this computer; without one (this computer was not registered) the vault is locked here.
   */
  async follow(server) {
    const local = this.readLocal()
    if (!local?.key || !server?.enabled || server.keyVersion <= (local.keyVersion ?? 1)) return false
    // One step only: the new key's commitment is made with the key before it, which is the one here.
    if (server.keyVersion === (local.keyVersion ?? 1) + 1 && server.device?.box && server.device.keyVersion === server.keyVersion && server.commit) {
      const old = await this.vaultKey()
      const key = await (await this.deviceKey()).open(server.device.box).catch(() => Buffer.alloc(0))
      if (key.length === 32 && committed(old, key, this.binding, server.keyVersion, server.commit)) {
        await this.keepHere(key, server.keyVersion, server.generation)
        this.log(`vault: took the new key (version ${server.keyVersion})`)
        return true
      }
      // Not the key the computer that made it committed to: not taken (a Server's own key would end here).
      this.log(`vault: a new key (version ${server.keyVersion}) did not match its commitment; locked here until the password opens it`)
    } else this.log(`vault: the account has a newer key (version ${server.keyVersion}) this computer cannot take by itself; locked here until the password opens it`)
    this.key = undefined
    const { key: _old, ...rest } = local
    this.writeLocal(rest)
    return false
  }
  /** Signing out: the key is forgotten here (the vault stays on the account). */
  forget() { this.epoch++; this.key = undefined; if (this.active() && this.storageFile) rmSync(this.storageFile, { force: true }) }

  /**
   * The vault as the account and this computer have it: { enabled, canEnable?, open, passwordLock, items, bytes }.
   * passwordLock false: the password changed where the key was not at hand (relock fixes it from here).
   */
  async status() {
    if (this.vaultPolicy() === 'none') return { enabled: false, open: false, handoffs: [] }
    const server = await this.api('GET', '/api/v1/device/vault')
    if (!server.enabled) return this.noVault(server)
    await this.follow(server).catch(error => this.log(`vault: new key not taken (${error.code ?? error.message})`))
    if (!this.isOpen()) await this.takeHandoff(server).catch(error => this.log(`vault: handed key not taken (${error.code ?? error.message})`))
    const local = this.readLocal()
    return { enabled: true, open: this.isOpen(), passwordLock: Boolean(server.wraps?.password), items: server.items ?? 0, bytes: server.bytes ?? 0, kdf: server.kdf,
      ...(server.rotation ? { rotation: server.rotation } : {}), legacyPasskey: server.legacyPasskey === true, devices: (server.devices ?? []).length,
      handoffs: (server.handoffs ?? []).map(ask => ({ id: ask.id, name: ask.name, at: ask.at, code: handoffCode(this.binding, ask.publicKey) })),
      ...(!this.isOpen() && local?.asked && local.asked.at + 10 * 60_000 > Date.now() ? { asked: local.asked } : {}) }
  }
  /**
   * The Server says the account has no vault. Where this computer had it, that is believed only when the computer
   * that closed it said so with the vault key (closeStatement); else this computer keeps signing in with the
   * verifier (no password sent as it is) until the person says they closed it themselves (forgetClosed).
   */
  async noVault(server) {
    const local = this.readLocal()
    if (!local) {
      const epoch = this.epoch
      const legacy = !this.dismissedLegacy && [...this.legacyFiles(server.binding, server.origin)].map(path => ({ path, saved: this.readFile(path) })).find(({ saved }) => saved?.version === 1 && saved.account === server.binding && saved.key)
      if (!legacy) return { enabled: false, canEnable: server.canEnable !== false, open: false }
      // An old file isn't permission to open. Only a valid closure statement can retire it automatically.
      if (server.closed) {
        const key = await this.keeper.take(legacy.saved.key).catch(() => undefined)
        this.checkScope(epoch)
        if (key && closedByPerson(key, server.binding, server.closed)) {
          rmSync(legacy.path, { force: true })
          return { enabled: false, canEnable: server.canEnable !== false, open: false, closed: 'verified' }
        }
      }
      return { enabled: false, canEnable: false, open: false, closed: 'unverified' }
    }
    if (local.key && server.closed) {
      const key = await this.vaultKey().catch(() => undefined)
      if (key && closedByPerson(key, local.binding, server.closed)) { this.log('vault: closed on another computer (its statement checks); forgotten here'); this.forget(); return { enabled: false, canEnable: server.canEnable !== false, open: false, closed: 'verified' } }
    }
    this.log('vault: the Server says this account has no vault, without the statement of a computer that closed it')
    return { enabled: false, canEnable: false, open: false, closed: 'unverified' }
  }
  /** The person says they closed it (on a computer too old to say so with the key): this computer forgets it. */
  forgetClosed() { this.forget(); this.dismissedLegacy = true }
  /** Whether this computer knows the account to have a vault (signing in must not send the password as it is). */
  expected() { return this.active() && Boolean(this.readLocal() || (!this.dismissedLegacy && this.readFile(this.file)?.account === this.who)) }

  /**
   * This computer (where the vault is not open) asks for its key: one where it is open shows the request with the
   * same six digits as here, and hands it over once the person confirmed there (approveHandoff).
   */
  async askHandoff() {
    if (this.vaultPolicy() === 'none') throw fail('Request an individual secret instead of the vault key', 'VAULT_NOT_ALLOWED')
    const server = await this.api('GET', '/api/v1/device/vault')
    if (!server.enabled) throw fail('This account has no vault', 'VAULT_NOT_ENABLED')
    if (this.isOpen()) throw fail('The vault is open here already', 'VAULT_OPEN')
    const { publicKey } = await this.deviceKey(), name = String(this.name() ?? 'linxiq').slice(0, 128) || 'linxiq'
    await this.api('POST', '/api/v1/device/vault/handoff', { publicKey, name })
    const asked = { at: Date.now(), code: handoffCode(this.binding, publicKey) }
    // A Mac's key is the Secure Enclave's: nothing was written here for it yet.
    this.writeLocal({ ...this.readLocal(), asked })
    return asked
  }
  /**
   * A key sealed to this computer at the account's key version (a handoff, or a new key it could not check step by
   * step): taken only when it opens every item there is — a key the Server chose itself opens none of them.
   */
  async takeHandoff(server) {
    const local = this.readLocal()
    // Only where this computer asked for it, or had an older key (a new one it could not check step by step).
    if (!server.device?.box || server.device.keyVersion !== server.keyVersion || !(local?.asked || (local?.keyVersion && local.keyVersion < server.keyVersion))) return false
    const key = await (await this.deviceKey()).open(server.device.box).catch(() => Buffer.alloc(0))
    if (key.length !== 32) return false
    const { items } = await this.api('GET', '/api/v1/device/vault/items?since=0')
    const live = items.filter(entry => !entry.deleted && entry.box)
    // Nothing to check it against: only when this computer asked (the person confirmed it on the other one).
    if (!live.length && !local.asked) return false
    for (const item of live) {
      try { openItem(key, { id: item.id }, item.box) }
      catch { this.log('vault: a key sealed to this computer does not open the vault\'s items; not taken'); return false }
    }
    const { asked: _asked, ...kept } = this.readLocal() ?? {}
    if (Object.keys(kept).length) this.writeLocal(kept)
    await this.keepHere(key, server.keyVersion, server.generation)
    this.log(`vault: opened here with the key handed over (version ${server.keyVersion})`)
    return true
  }
  /** Local password proof, independent of the mailbox decision. The key never comes from the email. */
  async keyAt(server) {
    await this.follow(server)
    const key = await this.vaultKey()
    if (!server.enabled || (this.readLocal()?.keyVersion ?? 1) !== server.keyVersion || this.identity.generation !== server.generation) throw fail('保险箱钥匙或版本已变化', 'VAULT_KEY_STALE')
    return key
  }
  async confirmPerson({ password } = {}) {
    if (!password) throw fail('Type the account password', 'PASSWORD_REQUIRED')
    const server = await this.api('GET', '/api/v1/device/vault')
    const key = await this.keyAt(server)
    if (!server.wraps?.password) throw fail('The password changed where the vault was not open: lock it again with the new password first', 'VAULT_PASSWORD_LOCK_MISSING')
    const { unlockKey } = await deriveKeys(password, checkKdf(server.kdf))
    this.checkScope()
    let theirs
    try { theirs = unlockVaultKey(server.wraps.password, unlockKey, 'password', server.binding) } catch { throw fail('The password is not right', 'PASSWORD_INVALID') }
    if (theirs.length !== key.length || !timingSafeEqual(theirs, key)) throw fail('That does not open this vault', 'VAULT_TAMPERED')
    return server
  }
  async confirmExport(password) {
    await this.confirmPerson({ password })
    const receipt = await this.api('POST', '/api/v1/device/vault/export')
    if (receipt?.approved !== true) throw fail('未收到导出批准', 'CONFIRMATION_NOT_FOUND')
  }
  /** Hands the key to a computer that asked (the person compared the six digits and confirmed it is them). */
  async approveHandoff(id, confirm) {
    const server = await this.confirmPerson(confirm), key = await this.vaultKey()
    const ask = (server.handoffs ?? []).find(item => item.id === id)
    if (!ask) throw fail('That computer no longer asks', 'VAULT_HANDOFF_NOT_FOUND')
    await this.api('POST', `/api/v1/device/vault/handoff/${encodeURIComponent(id)}`, { keyVersion: server.keyVersion, box: sealToDevice(ask.publicKey, key),
      endorsement: endorseDevice(key, { account: server.binding, keyVersion: server.keyVersion, publicKey: ask.publicKey, name: ask.name }) })
    return ask
  }
  async refuseHandoff(id) { await this.api('DELETE', `/api/v1/device/vault/handoff/${encodeURIComponent(id)}`) }

  /**
   * Closes the vault for the account (the person typed the password): the login is the password again, the items go
   * (the secrets with them: export them first), and the other computers forget the key once they read the
   * statement made here with it.
   */
  async close(password) {
    const server = await this.confirmPerson({ password }), key = await this.vaultKey()
    const { verifier } = await deriveKeys(password, checkKdf(server.kdf))
    await this.api('POST', '/api/v1/device/vault/close', { verifier, password, keyVersion: server.keyVersion, statement: closeStatement(key, server.binding, server.keyVersion) })
    this.forget()
  }

  /**
   * A new vault key after a computer that had it was removed (the person typed the password here): every item
   * sealed again, the password's lock and a new rescue code, and the key sealed to each computer still registered,
   * which take it by themselves.
   */
  /**
   * Who a new vault key would go to: the computers whose key the current vault key endorsed, but those removed (the
   * account's rotation request names them); the others are named, not given it.
   */
  async rotationPlan(server) {
    const current = server ?? await this.api('GET', '/api/v1/device/vault'), old = await this.keyAt(current)
    const removed = new Set(current.rotation?.devices ?? []), recipients = [], refused = []
    for (const device of current.devices ?? []) {
      const valid = device.endorsedVersion === current.keyVersion && endorsed(old, current.binding, device)
      if (removed.has(device.id)) refused.push({ id: device.id, name: valid ? device.name : undefined, why: 'removed' })
      else if (!valid) refused.push({ id: device.id, name: undefined, why: 'unverified' })
      else recipients.push({ id: device.id, name: device.name, publicKey: device.publicKey })
    }
    for (const id of removed) if (!refused.some(item => item.id === id)) refused.push({ id, why: 'removed' })
    return { recipients, refused }
  }

  async rotate(password) {
    const server = await this.api('GET', '/api/v1/device/vault'), old = await this.keyAt(server)
    const plan = await this.rotationPlan(server)
    const { verifier, unlockKey } = await deriveKeys(password, checkKdf(server.kdf))
    const { items, seq: baseSeq } = await this.api('GET', '/api/v1/device/vault/items?since=0')
    const key = randomBytes(32), keyVersion = server.keyVersion + 1, rescueCode = newRescueCode()
    const sealed = Object.fromEntries(items.filter(item => !item.deleted).map(item => [item.id, sealItem(key, { id: item.id, keyVersion }, openItem(old, { id: item.id }, item.box))]))
    const wraps = { password: lockVaultKey(key, unlockKey, 'password', server.binding), rescue: lockVaultKey(key, rescueKey(rescueCode, server.binding), 'rescue', server.binding) }
    // Only to the computers the vault key endorsed, removed ones aside; and a commitment to the new key, with the old.
    const devices = Object.fromEntries(plan.recipients.map(device => [device.id, sealToDevice(device.publicKey, key)]))
    const commit = commitNextKey(old, key, server.binding, keyVersion)
    await this.api('POST', '/api/v1/device/vault/rotate', { verifier, baseSeq, keyVersion, commit, wraps, devices, items: sealed })
    await this.keepHere(key, keyVersion, server.generation)
    return { rescueCode, recipients: plan.recipients.map(device => device.name) }
  }

  /** Opens a vault for the account: its key and a rescue code made here, the login turned into the verifier. */
  async enable(password) {
    const server = await this.api('GET', '/api/v1/device/vault')
    if (server.enabled) throw fail('This account already has a vault', 'VAULT_EXISTS')
    const kdf = newKdf(), { verifier, unlockKey } = await deriveKeys(password, kdf)
    const key = randomBytes(32), rescueCode = newRescueCode()
    const binding = server.account // The closed vault, if any, had a different binding.
    const wraps = { password: lockVaultKey(key, unlockKey, 'password', binding), rescue: lockVaultKey(key, rescueKey(rescueCode, binding), 'rescue', binding) }
    await this.api('POST', '/api/v1/device/vault', { password, verifier, kdf, wraps })
    await this.api('GET', '/api/v1/device/vault')
    await this.keepHere(key, 1)
    return { rescueCode }
  }

  /** Opens it here with the password (signing in does this by itself). */
  async unlock(password) {
    const server = await this.api('GET', '/api/v1/device/vault')
    if (!server.enabled) throw fail('This account has no vault', 'VAULT_NOT_ENABLED')
    if (!server.wraps?.password) throw fail('The password changed where the vault was not open: open it with the rescue code, or on a computer where it is open', 'VAULT_PASSWORD_LOCK_MISSING')
    const { unlockKey } = await deriveKeys(password, checkKdf(server.kdf))
    await this.keepHere(unlockVaultKey(server.wraps.password, unlockKey, 'password', server.binding), server.keyVersion, server.generation)
  }
  /** Opens it here with the rescue code. */
  async unlockWithRescue(code) {
    const server = await this.api('GET', '/api/v1/device/vault')
    if (!server.enabled) throw fail('This account has no vault', 'VAULT_NOT_ENABLED')
    await this.keepHere(unlockVaultKey(server.wraps.rescue, rescueKey(code, server.binding), 'rescue', server.binding), server.keyVersion, server.generation)
  }
  /** Locks the key again with the password as it is now (after it changed on the web or by email). */
  async relock(password) {
    const server = await this.api('GET', '/api/v1/device/vault'), key = await this.keyAt(server)
    const { verifier, unlockKey } = await deriveKeys(password, checkKdf(server.kdf))
    await this.api('PUT', '/api/v1/device/vault/wraps', { keyVersion: server.keyVersion, verifier, password: lockVaultKey(key, unlockKey, 'password', server.binding) })
  }
  /** A new rescue code (the old one opens nothing any more); the password proves it is the person. */
  async newRescueCode(password) {
    const server = await this.api('GET', '/api/v1/device/vault'), key = await this.keyAt(server)
    const { verifier } = await deriveKeys(password, checkKdf(server.kdf))
    const rescueCode = newRescueCode()
    await this.api('PUT', '/api/v1/device/vault/wraps', { keyVersion: server.keyVersion, verifier, rescue: lockVaultKey(key, rescueKey(rescueCode, server.binding), 'rescue', server.binding) })
    return { rescueCode }
  }
  /** A new password from here: the login and the key locked with it change together. */
  async changePassword(current, next) {
    const server = await this.api('GET', '/api/v1/device/vault'), key = await this.keyAt(server)
    const { verifier: currentVerifier } = await deriveKeys(current, checkKdf(server.kdf))
    const kdf = newKdf(), { verifier, unlockKey } = await deriveKeys(next, kdf)
    await this.api('PUT', '/api/v1/device/vault/login', { keyVersion: server.keyVersion, currentVerifier, verifier, kdf, wrap: lockVaultKey(key, unlockKey, 'password', server.binding) })
  }

  /** One item: { value, version } (version 0 and value undefined: there is none). */
  async read(id) {
    let key = await this.vaultKey(), { items } = await this.api('GET', '/api/v1/device/vault/items?since=0')
    const item = items.find(entry => entry.id === id)
    // Sealed with a newer key than the one here: take it first.
    if (item?.box?.keyVersion > (this.readLocal()?.keyVersion ?? 1)) { await this.follow(await this.api('GET', '/api/v1/device/vault')); key = await this.vaultKey() }
    if (!item || item.deleted) return { version: item?.version ?? 0, value: undefined }
    return { version: item.version, value: openItem(key, { id }, item.box) }
  }
  /** Writes one item as it is over `baseVersion` (the vault guard's caller merged it): VAULT_CONFLICT when it changed meanwhile. */
  async put(id, baseVersion, value) {
    const key = await this.vaultKey(), keyVersion = this.readLocal()?.keyVersion ?? 1
    await this.api('PUT', `/api/v1/device/vault/items/${encodeURIComponent(id)}`, { baseVersion, box: sealItem(key, { id, keyVersion }, value) })
    return { written: true }
  }
  /**
   * Writes one item as `merge(current)` makes it, over the version read: when another computer wrote it meanwhile,
   * it is read again and merged again (a few times), so nothing is overwritten silently. Returns the value written.
   */
  async update(id, merge) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const { version, value } = await this.read(id)
      const next = merge(value)
      if (next === undefined || canonical(next) === canonical(value)) return value
      const key = await this.vaultKey(), keyVersion = this.readLocal()?.keyVersion ?? 1
      try { await this.api('PUT', `/api/v1/device/vault/items/${encodeURIComponent(id)}`, { baseVersion: version, box: sealItem(key, { id, keyVersion }, next) }); return next }
      catch (error) {
        // Another computer made a new key meanwhile: take it (or the vault is locked here now), then again.
        if (error.code === 'VAULT_KEY_STALE') { if (!await this.follow(await this.api('GET', '/api/v1/device/vault'))) throw Object.assign(new Error('The vault has a new key this computer was not given'), { code: 'VAULT_LOCKED' }); return this.update(id, merge) }
        if (error.code !== 'VAULT_CONFLICT') throw error
      }
    }
    throw fail('Other computers kept writing this vault item; try again', 'VAULT_CONFLICT')
  }
}
