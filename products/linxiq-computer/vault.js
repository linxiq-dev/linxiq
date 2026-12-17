/**
 * The account vault on this computer (linxiq-remote docs/account-vault-2026-12-13.md): opening it for the account,
 * opening it here (with the password, which signing in does by itself, or with the rescue code), keeping its key here,
 * and reading and writing its items. The Server keeps only ciphertext (vault-crypto.js says what is derived from what).
 *
 *   here   <home>/vault/<scope>.json { version: 1, account, keyVersion, key: { via: secure-enclave | dpapi | file, data }, seq,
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
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { b64u, checkKdf, closedByPerson, closeStatement, commitNextKey, committed, deriveKeys, deviceBoxHex, endorseDevice, endorsed, handoffCode, fromB64u, lockVaultKey, newDeviceKey, newKdf, newRescueCode, openItem, openRelayAnswer, openWithDeviceKey, passkeyKey, rescueKey, sealItem, sealToDevice, unlockVaultKey } from './vault-crypto.js'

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
 *   keeper: ReturnType<typeof localKeeper>, log?: (line: string) => void }} options
 */
export class AccountVault {
  constructor({ file, account, name = () => 'linxiq', api, keeper, log = () => {}, vaultPolicy = () => 'auto' }) {
    Object.assign(this, { file, account, name, api, keeper, log, vaultPolicy })
    this.key = undefined
  }

  /** The account, normalized: what the locked keys are bound to. */
  get who() { return String(this.account() ?? '').trim().toLowerCase() }
  readLocal() { try { const saved = JSON.parse(readFileSync(this.file, 'utf8')); return saved?.version === 1 && saved.account === this.who ? saved : undefined } catch { return undefined } }
  writeLocal(value) { mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 }); writeFileAtomic(this.file, JSON.stringify(value) + '\n', 0o600) }

  /** Nothing to wait for here (the guard's client asks the guard first: vault-guard-client.js). */
  async ready() {}
  /** Whether the key is here (it does not ask the Server). */
  isOpen() { return this.vaultPolicy() !== 'none' && Boolean(this.key || this.readLocal()?.key) }

  /** The vault key, from memory or from where it is kept here. */
  async vaultKey() {
    if (this.vaultPolicy() === 'none') throw fail('Vault access is disabled for this device', 'VAULT_NOT_ALLOWED')
    if (this.key) return this.key
    const local = this.readLocal()
    if (!local?.key) throw fail('The vault is not open on this computer', 'VAULT_LOCKED')
    this.key = await this.keeper.take(local.key)
    // Kept in the file by an older linxiq where this one seals it (DPAPI on Windows): sealed now.
    if (local.key.via === 'file' && this.keeper.kind && this.keeper.kind !== 'file') {
      try { this.writeLocal({ ...this.readLocal(), key: await this.keeper.keep(this.key) }) } catch (error) { this.log(`vault: key not sealed (${error.code ?? error.message})`) }
    }
    return this.key
  }
  async keepHere(key, keyVersion) {
    this.key = key
    await this.keeper.prepare?.(dirname(this.file))
    const before = this.readLocal()
    this.writeLocal({ version: 1, account: this.who, keyVersion, key: await this.keeper.keep(key), seq: before?.seq ?? 0, ...(before?.device ? { device: before.device } : {}) })
    // Its own key on the account, endorsed with the vault key it has: a new vault key (after a computer was removed)
    // reaches this one sealed to it, and a key the Server added itself has no endorsement.
    try {
      const publicKey = (await this.deviceKey()).publicKey, name = String(this.name() ?? 'linxiq').slice(0, 128) || 'linxiq'
      await this.api('PUT', '/api/v1/device/vault/device', { publicKey, name, keyVersion, endorsement: endorseDevice(key, { account: this.who, keyVersion, publicKey, name }) })
    } catch (error) { this.log(`vault: this computer's key not registered (${error.code ?? error.message})`) }
  }
  /** This computer's key for the vault: the Secure Enclave's on a Mac, else a software one kept beside the vault key. */
  async deviceKey() {
    const enclave = await this.keeper.enclaveKey?.()
    if (enclave) return enclave
    const local = this.readLocal()
    let device = local?.device
    if (!device) {
      const made = newDeviceKey()
      device = { publicKey: made.publicKey, sealed: await this.keeper.seal?.(Buffer.from(made.privateKey, 'base64url')) ?? { via: 'file', data: made.privateKey } }
      this.writeLocal({ ...(this.readLocal() ?? { version: 1, account: this.who }), device })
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
      if (key.length === 32 && committed(old, key, this.who, server.keyVersion, server.commit)) {
        await this.keepHere(key, server.keyVersion)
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
  forget() { this.key = undefined; rmSync(this.file, { force: true }) }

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
      ...(server.rotation ? { rotation: server.rotation } : {}), passkeys: (server.passkeys ?? []).map(({ id, addedAt }) => ({ id, addedAt })), devices: (server.devices ?? []).length,
      handoffs: (server.handoffs ?? []).map(ask => ({ id: ask.id, name: ask.name, at: ask.at, code: handoffCode(this.who, ask.publicKey) })),
      ...(!this.isOpen() && local?.asked && local.asked.at + 10 * 60_000 > Date.now() ? { asked: local.asked } : {}) }
  }
  /**
   * The Server says the account has no vault. Where this computer had it, that is believed only when the computer
   * that closed it said so with the vault key (closeStatement); else this computer keeps signing in with the
   * verifier (no password sent as it is) until the person says they closed it themselves (forgetClosed).
   */
  async noVault(server) {
    const local = this.readLocal()
    if (!local) return { enabled: false, canEnable: server.canEnable !== false, open: false }
    if (local.key && server.closed) {
      const key = await this.vaultKey().catch(() => undefined)
      if (key && closedByPerson(key, this.who, server.closed)) { this.log('vault: closed on another computer (its statement checks); forgotten here'); this.forget(); return { enabled: false, canEnable: server.canEnable !== false, open: false, closed: 'verified' } }
    }
    this.log('vault: the Server says this account has no vault, without the statement of a computer that closed it')
    return { enabled: false, canEnable: false, open: false, closed: 'unverified' }
  }
  /** The person says they closed it (on a computer too old to say so with the key): this computer forgets it. */
  forgetClosed() { this.forget() }
  /** Whether this computer knows the account to have a vault (signing in must not send the password as it is). */
  expected() { return Boolean(this.readLocal()) }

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
    const asked = { at: Date.now(), code: handoffCode(this.who, publicKey) }
    // A Mac's key is the Secure Enclave's: nothing was written here for it yet.
    this.writeLocal({ ...(this.readLocal() ?? { version: 1, account: this.who }), asked })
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
    await this.keepHere(key, server.keyVersion)
    this.log(`vault: opened here with the key handed over (version ${server.keyVersion})`)
    return true
  }
  /**
   * The person confirms it is them, here: the account password, or a passkey added to the vault (opens the browser).
   * What an Agent working on this computer could not do: what takes the key or the secrets away asks for it.
   */
  async confirmPerson({ password, openUrl } = {}) {
    const key = await this.vaultKey(), server = await this.api('GET', '/api/v1/device/vault')
    let theirs
    if (password) {
      if (!server.wraps?.password) throw fail('The password changed where the vault was not open: lock it again with the new password first', 'VAULT_PASSWORD_LOCK_MISSING')
      const { unlockKey } = await deriveKeys(password, checkKdf(server.kdf))
      try { theirs = unlockVaultKey(server.wraps.password, unlockKey, 'password', this.who) } catch { throw fail('The password is not right', 'PASSWORD_INVALID') }
    } else if (openUrl) {
      if (!server.passkeys?.length) throw fail('No passkey opens this vault yet', 'VAULT_NO_PASSKEY')
      const { credential, prf } = await this.askPasskey(server, 'unlock', { creds: server.passkeys.map(item => `${item.id}.${item.salt}`).join(',') }, openUrl)
      const entry = server.passkeys.find(item => item.id === credential)
      if (!entry) throw fail('That passkey does not open this vault', 'VAULT_NO_PASSKEY')
      theirs = unlockVaultKey(entry.box, passkeyKey(fromB64u(prf), entry.salt), `passkey:${credential}`, this.who)
    } else throw fail('Type the account password, or use a passkey', 'PASSWORD_REQUIRED')
    if (theirs.length !== key.length || !timingSafeEqual(theirs, key)) throw fail('That does not open this vault', 'VAULT_TAMPERED')
    return server
  }
  /** Hands the key to a computer that asked (the person compared the six digits and confirmed it is them). */
  async approveHandoff(id, confirm) {
    const server = await this.confirmPerson(confirm), key = await this.vaultKey()
    const ask = (server.handoffs ?? []).find(item => item.id === id)
    if (!ask) throw fail('That computer no longer asks', 'VAULT_HANDOFF_NOT_FOUND')
    await this.api('POST', `/api/v1/device/vault/handoff/${encodeURIComponent(id)}`, { keyVersion: server.keyVersion, box: sealToDevice(ask.publicKey, key),
      endorsement: endorseDevice(key, { account: this.who, keyVersion: server.keyVersion, publicKey: ask.publicKey, name: ask.name }) })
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
    await this.api('POST', '/api/v1/device/vault/close', { verifier, password, keyVersion: server.keyVersion, statement: closeStatement(key, this.who, server.keyVersion) })
    this.forget()
  }

  /**
   * A new vault key after a computer that had it was removed (the person typed the password here): every item
   * sealed again, the password's lock and a new rescue code, and the key sealed to each computer still registered,
   * which take it by themselves. Passkeys are added again afterwards.
   */
  /**
   * Who a new vault key would go to: the computers whose key the current vault key endorsed, but those removed (the
   * account's rotation request names them); the others are named, not given it.
   */
  async rotationPlan(server) {
    const old = await this.vaultKey(), current = server ?? await this.api('GET', '/api/v1/device/vault')
    const removed = new Set(current.rotation?.devices ?? []), recipients = [], refused = []
    for (const device of current.devices ?? []) {
      const valid = device.endorsedVersion === current.keyVersion && endorsed(old, this.who, device)
      if (removed.has(device.id)) refused.push({ id: device.id, name: valid ? device.name : undefined, why: 'removed' })
      else if (!valid) refused.push({ id: device.id, name: undefined, why: 'unverified' })
      else recipients.push({ id: device.id, name: device.name, publicKey: device.publicKey })
    }
    for (const id of removed) if (!refused.some(item => item.id === id)) refused.push({ id, why: 'removed' })
    return { recipients, refused }
  }

  async rotate(password) {
    const old = await this.vaultKey(), server = await this.api('GET', '/api/v1/device/vault')
    const plan = await this.rotationPlan(server)
    const { verifier, unlockKey } = await deriveKeys(password, checkKdf(server.kdf))
    const { items } = await this.api('GET', '/api/v1/device/vault/items?since=0')
    const key = randomBytes(32), keyVersion = server.keyVersion + 1, rescueCode = newRescueCode()
    const sealed = Object.fromEntries(items.filter(item => !item.deleted).map(item => [item.id, sealItem(key, { id: item.id, keyVersion }, openItem(old, { id: item.id }, item.box))]))
    const wraps = { password: lockVaultKey(key, unlockKey, 'password', this.who), rescue: lockVaultKey(key, rescueKey(rescueCode, this.who), 'rescue', this.who) }
    // Only to the computers the vault key endorsed, removed ones aside; and a commitment to the new key, with the old.
    const devices = Object.fromEntries(plan.recipients.map(device => [device.id, sealToDevice(device.publicKey, key)]))
    const commit = commitNextKey(old, key, this.who, keyVersion)
    await this.api('POST', '/api/v1/device/vault/rotate', { verifier, keyVersion, commit, wraps, devices, items: sealed })
    await this.keepHere(key, keyVersion)
    return { rescueCode, recipients: plan.recipients.map(device => device.name) }
  }

  /**
   * A passkey asked in the browser (the web's vault-passkey page, opened by `openUrl`): its PRF output comes back
   * sealed to a one-time key of this computer through the Server's relay, which cannot open it.
   */
  async askPasskey(server, mode, fields, openUrl) {
    const once = newDeviceKey()
    const { id: relay } = await this.api('POST', '/api/v1/device/vault/relay', {})
    const hash = new URLSearchParams({ mode, relay, key: once.publicKey, account: this.who, ...fields })
    openUrl(`${server.origin}/app/vault-passkey#${hash}`)
    for (const until = Date.now() + 5 * 60_000; Date.now() < until;) {
      const reply = await this.api('GET', `/api/v1/device/vault/relay/${relay}?wait=25000`)
      if (reply.status === 'answered') return openRelayAnswer(once.privateKey, reply.answer)
    }
    throw Object.assign(new Error('No passkey answered within 5 minutes'), { code: 'VAULT_PASSKEY_TIMEOUT' })
  }
  /** A passkey of the account added to open the vault (it is open here; the person typed the password). */
  async addPasskey(openUrl, password) {
    const server = await this.confirmPerson({ password }), key = await this.vaultKey()
    // One salt for all the vault's passkeys: opening it then asks the browser once with it, which Windows Hello answers
    // (a salt each it does not). Each passkey's PRF output is its own anyway; the salt is no secret (the Server keeps it).
    const shared = server.passkeys?.map(item => item.salt).find(salt => /^[A-Za-z0-9_-]{43}$/.test(salt ?? ''))
    const salt = shared ?? b64u(randomBytes(32))
    const { credential, prf } = await this.askPasskey(server, 'enroll', { salt }, openUrl)
    await this.api('PUT', `/api/v1/device/vault/passkeys/${credential}`, { salt, box: lockVaultKey(key, passkeyKey(fromB64u(prf), salt), `passkey:${credential}`, this.who) })
    return { credential }
  }
  async removePasskey(credential) { await this.api('DELETE', `/api/v1/device/vault/passkeys/${encodeURIComponent(credential)}`) }
  /** Opens it here with one of the passkeys added to it. */
  async unlockWithPasskey(openUrl) {
    const server = await this.api('GET', '/api/v1/device/vault')
    if (!server.passkeys?.length) throw Object.assign(new Error('No passkey opens this vault yet: add one where it is open'), { code: 'VAULT_NO_PASSKEY' })
    const { credential, prf } = await this.askPasskey(server, 'unlock', { creds: server.passkeys.map(item => `${item.id}.${item.salt}`).join(',') }, openUrl)
    const entry = server.passkeys.find(item => item.id === credential)
    if (!entry) throw Object.assign(new Error('That passkey does not open this vault'), { code: 'VAULT_NO_PASSKEY' })
    await this.keepHere(unlockVaultKey(entry.box, passkeyKey(fromB64u(prf), entry.salt), `passkey:${credential}`, this.who), server.keyVersion)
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
    const key = await this.vaultKey()
    for (let attempt = 0; attempt < 4; attempt++) {
      const { version, value } = await this.read(id)
      const next = merge(value)
      if (next === undefined || canonical(next) === canonical(value)) return value
      const keyVersion = this.readLocal()?.keyVersion ?? 1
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
