/**
 * Linxiq 1.0 Account Vault (M3.3, §8.2 & §3.5 — Route A zero-click handoff, cures P0-4).
 *
 * Key invariants:
 *   - Zero password KDF, random 256-bit master key per account epoch.
 *   - `vault_epoch` state machine: `0` = uninitialized; `>= 1` = existing vault. When `vault_epoch >= 1` and no
 *     local key is present, device enters `VAULT_AWAITING_HANDOFF` (409) and NEVER creates/overwrites the vault.
 *   - Exact §3.3 error codes (ZERO generic `VAULT_NOT_ALLOWED` misuse; cures P0-4 polling storm):
 *       * `VAULT_DISABLED_ON_DEVICE` (403) -> stops background polling immediately!
 *       * `VAULT_AWAITING_HANDOFF` (409) -> stops invalid polling; waits for `vault_handoff_notify` push!
 *       * `VAULT_ACCOUNT_SWITCHED` (409) -> clears in-memory cache & re-initializes!
 *       * `VAULT_EPOCH_MISMATCH` (409) -> drops stale local epoch key and enters handoff for new epoch!
 *   - §3.5 pubkey/epoch verification & private-key challenge:
 *       * New device answers server challenge signed with its private key before handoff is eligible.
 *       * Unlocked old device verifies `userId + epoch + targetDeviceId + targetPubkey` against verified account
 *         devices before sealing `K`; respects optional `vaultConfirmOnOldDevice` with pubkey fingerprint display.
 *   - Keeps user-mode DPAPI (Windows), Secure Enclave / root guard (macOS), AES-256-GCM item crypto, key rotation,
 *     and KeePass export.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import {
  b64u,
  deviceBoxHex,
  fromB64u,
  newDeviceKey,
  newMasterKey,
  openItem,
  openMasterKeyFromHandoff,
  pubkeyFingerprint,
  sealItem,
  sealMasterKeyForHandoff,
  signHandoffChallenge,
  vaultHandoffChallengeMessage,
} from './vault-crypto.js'

const run = promisify(execFile)

export const canonical = value => JSON.stringify(value, (_key, inner) =>
  inner && typeof inner === 'object' && !Array.isArray(inner)
    ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : inner)

export const VAULT_ERRORS = Object.freeze({
  DISABLED_ON_DEVICE: 'VAULT_DISABLED_ON_DEVICE',
  AWAITING_HANDOFF: 'VAULT_AWAITING_HANDOFF',
  ACCOUNT_SWITCHED: 'VAULT_ACCOUNT_SWITCHED',
  EPOCH_MISMATCH: 'VAULT_EPOCH_MISMATCH',
  HANDOFF_PUBKEY_MISMATCH: 'VAULT_HANDOFF_PUBKEY_MISMATCH',
  HANDOFF_CHALLENGE_FAILED: 'VAULT_HANDOFF_CHALLENGE_FAILED',
  HANDOFF_CONFIRM_REQUIRED: 'VAULT_HANDOFF_CONFIRM_REQUIRED',
  LOCKED: 'VAULT_LOCKED',
})

const fail = (message, code, status = 409) => Object.assign(new Error(message), { code, status })

/**
 * Local OS key keeper: macOS Secure Enclave, Windows real-user DPAPI (CurrentUser), or mode-0600 file on Linux.
 */
export function localKeeper({
  home,
  platform = process.platform,
  helper = join(dirname(process.argv[1] ?? '.'), '..', 'MacOS', 'linxiq-device-key'),
  powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  dpapi = platform === 'win32',
} = {}) {
  const sealer = join(home, 'device-keys', 'vault.kx.se')
  const enclave = platform === 'darwin' && existsSync(helper)
  const protect = (bytes, direction) => protectWithDpapi(powershell, bytes, direction)
  return {
    kind: enclave ? 'secure-enclave' : dpapi ? 'dpapi' : 'file',
    async seal(bytes) {
      if (dpapi) {
        try {
          const sealed = await protect(bytes, 'Protect')
          if ((await protect(sealed, 'Unprotect')).equals(Buffer.from(bytes))) {
            return { via: 'dpapi', data: sealed.toString('base64url') }
          }
        } catch { /* fall back to mode-0600 file when DPAPI is unavailable in headless/CI */ }
      }
      return { via: 'file', data: Buffer.from(bytes).toString('base64url') }
    },
    async unseal(kept) {
      if (kept?.via === 'file') return Buffer.from(kept.data, 'base64url')
      if (kept?.via === 'dpapi') return protect(Buffer.from(kept.data, 'base64url'), 'Unprotect')
      throw fail('No key is kept here', VAULT_ERRORS.LOCKED, 409)
    },
    async prepare(directory) {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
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
    async enclaveKey() {
      if (!enclave) return undefined
      try {
        mkdirSync(dirname(sealer), { recursive: true, mode: 0o700 })
        const { stdout } = await run(helper, ['kxpublic', sealer], { timeout: 10_000, maxBuffer: 65536 })
        return {
          publicKey: Buffer.from(stdout.trim(), 'hex').toString('base64url'),
          open: async box => Buffer.from((await run(helper, ['open', sealer, deviceBoxHex(box)], { timeout: 10_000, maxBuffer: 65536 })).stdout.trim(), 'hex'),
        }
      } catch (error) { if (error.code === 3) return undefined; throw error }
    },
    async take(kept) {
      if (kept?.via === 'file' || kept?.via === 'dpapi') return this.unseal(kept)
      if (kept?.via === 'secure-enclave') {
        const { stdout } = await run(helper, ['open', sealer, kept.data], { timeout: 10_000, maxBuffer: 65536 })
        return Buffer.from(stdout.trim(), 'hex')
      }
      throw fail('No vault key is kept here', VAULT_ERRORS.LOCKED, 409)
    },
  }
}

async function protectWithDpapi(powershell, bytes, direction) {
  const script = `Add-Type -AssemblyName System.Security; $in=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); `
    + `$e=[Text.Encoding]::UTF8.GetBytes('linxiq vault v1'); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${direction}($in,$e,'CurrentUser'))`
  const child = execFile(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { timeout: 30_000, windowsHide: true, maxBuffer: 1 << 20 })
  const done = new Promise((resolve, reject) => {
    let out = '', err = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { err += chunk })
    child.on('error', reject)
    child.on('close', code => code === 0 && out.trim()
      ? resolve(Buffer.from(out.trim(), 'base64'))
      : reject(fail(`DPAPI ${direction} failed${err ? `: ${err.trim().split('\n')[0]}` : ''}`, VAULT_ERRORS.LOCKED, 500)))
  })
  child.stdin.end(Buffer.from(bytes).toString('base64'))
  return done
}

export function vaultFile(home, server, account) {
  const scope = createHash('sha256').update(JSON.stringify([server ?? '', account ?? ''])).digest('hex').slice(0, 24)
  return join(home, 'vault', `${scope}.json`)
}

export class AccountVault {
  /**
   * @param {{
   *   file: string,
   *   account: () => string,
   *   userId?: () => string,
   *   deviceId?: () => string,
   *   server?: () => string,
   *   session?: () => unknown,
   *   name?: () => string,
   *   api: (method: string, path: string, body?: object) => Promise<any>,
   *   keeper: ReturnType<typeof localKeeper>,
   *   vaultEnabled?: () => boolean,
   *   vaultPolicy?: () => string,
   *   log?: (line: string) => void,
   * }} options
   */
  constructor({
    file,
    account = () => undefined,
    userId = () => undefined,
    deviceId = () => undefined,
    server = () => undefined,
    session = () => undefined,
    name = () => 'linxiq',
    api,
    keeper,
    identityKey = null, // optional { publicKey, privateKey, keyType?: 'ed25519'|'x25519', sign?: (msg: string) => string }
    vaultEnabled,
    vaultPolicy = () => 'auto',
    log = () => {},
  }) {
    Object.assign(this, { file, account, userId, deviceId, server, session, name, rawApi: api, keeper, identityKey, vaultPolicy, log })
    this._vaultEnabledFn = vaultEnabled ?? (() => this.vaultPolicy() !== 'none')
    this.who = this.currentAccount()
    this.endpoint = server()
    this.sessionAtStart = session()
    this.identity = undefined // { userId, deviceId, vaultEpoch, confirmOnOldDevice }
    this.key = undefined
    this.cachedKeyData = undefined
    this.state = 'uninitialized' // uninitialized | open | awaiting_handoff | disabled | account_switched | epoch_mismatch
    this.pollingStopped = false
    this.activeHandoffId = undefined
  }

  currentAccount() { return String(this.account() ?? '').trim().toLowerCase() }
  isDeviceEnabled() { return this._vaultEnabledFn() === true }
  sameAccountScope() {
    return Boolean(this.who) && this.currentAccount() === this.who && this.server() === this.endpoint && this.session() === this.sessionAtStart
  }

  /**
   * Enforces exact §3.3 error codes — NEVER throws generic `VAULT_NOT_ALLOWED`.
   * Stops background polling immediately on disabled / account_switched states (cures P0-4).
   */
  checkScope() {
    if (!this.sameAccountScope()) {
      this.clearMemoryCache()
      this.state = 'account_switched'
      this.pollingStopped = true
      throw fail('账号或服务器环境已切换，请重新初始化保险箱状态', VAULT_ERRORS.ACCOUNT_SWITCHED, 409)
    }
    if (!this.isDeviceEnabled()) {
      this.state = 'disabled'
      this.pollingStopped = true
      throw fail('本设备已关闭保险箱功能，已停止后台轮询', VAULT_ERRORS.DISABLED_ON_DEVICE, 403)
    }
  }

  /** True ONLY when background polling is permitted (false on disabled / awaiting_handoff / account_switched). */
  shouldPoll() {
    if (!this.sameAccountScope() || !this.isDeviceEnabled()) {
      this.pollingStopped = true
      return false
    }
    if (this.pollingStopped || this.state === 'disabled' || this.state === 'awaiting_handoff' || this.state === 'account_switched') {
      return false
    }
    return true
  }

  clearMemoryCache() {
    if (Buffer.isBuffer(this.key)) this.key.fill(0)
    this.key = undefined
    this.cachedKeyData = undefined
    this.identity = undefined
    this.activeHandoffId = undefined
  }

  async api(method, path, body) {
    this.checkScope()
    const result = await this.rawApi(method, path, body)
    this.checkScope()
    return result
  }

  storageFileFor(uid, did) {
    const id = createHash('sha256').update(JSON.stringify([this.endpoint ?? '', uid, did])).digest('hex').slice(0, 24)
    return join(dirname(this.file), `v1-${id}.json`)
  }

  get storageFile() {
    const uid = this.identity?.userId ?? this.userId() ?? this.who
    const did = this.identity?.deviceId ?? this.deviceId() ?? 'local'
    return this.storageFileFor(uid, did)
  }

  readLocal() {
    if (!this.sameAccountScope()) return undefined
    try {
      const saved = JSON.parse(readFileSync(this.storageFile, 'utf8'))
      if (saved?.version !== 3) return undefined
      if (this.identity?.userId && saved.userId !== this.identity.userId) return undefined
      if (this.identity?.deviceId && saved.deviceId !== this.identity.deviceId) return undefined
      return saved
    } catch {
      // Seamless migration: if the device initialized before server returned UUID userId,
      // migrate the legacy email-keyed v1 file (matching same account email + deviceId) to canonical UUID file.
      const canonicalUid = this.identity?.userId
      const canonicalDid = this.identity?.deviceId ?? this.deviceId() ?? 'local'
      if (canonicalUid && this.who && canonicalUid !== this.who) {
        const legacyFile = this.storageFileFor(this.who, canonicalDid)
        try {
          const legacy = JSON.parse(readFileSync(legacyFile, 'utf8'))
          if (legacy?.version === 3 && legacy.userId === this.who && legacy.deviceId === canonicalDid) {
            const migrated = { ...legacy, userId: canonicalUid, deviceId: canonicalDid }
            mkdirSync(dirname(this.storageFile), { recursive: true, mode: 0o700 })
            writeFileAtomic(this.storageFile, JSON.stringify(migrated) + '\n', 0o600)
            return migrated
          }
        } catch { /* no legacy file to migrate */ }
      }
      return undefined
    }
  }

  writeLocal(value) {
    this.checkScope()
    const file = this.storageFile
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const userId = this.identity?.userId ?? this.userId() ?? this.who
    const deviceId = this.identity?.deviceId ?? this.deviceId() ?? 'local'
    writeFileAtomic(file, JSON.stringify({ ...value, version: 3, userId, deviceId }) + '\n', 0o600)
  }

  isOpen() {
    if (!this.sameAccountScope() || !this.isDeviceEnabled()) return false
    const local = this.readLocal()
    if (!local?.key) return false
    if (this.identity?.vaultEpoch && local.epoch !== this.identity.vaultEpoch) return false
    return true
  }

  /** Ensure this device has a single persistent identity keypair used for BOTH §3.5 challenge signing & handoff unsealing. */
  async ensureDeviceKeys() {
    this.checkScope()
    if (this.identityKey?.publicKey && this.identityKey?.privateKey) {
      const keyType = this.identityKey.keyType ?? 'x25519'
      return {
        keyType,
        publicKey: this.identityKey.publicKey,
        fingerprint: pubkeyFingerprint(this.identityKey.publicKey),
        unsealPrivateKey: async () => this.identityKey.privateKey,
        signChallenge: async message => (
          typeof this.identityKey.sign === 'function'
            ? this.identityKey.sign(message)
            : signHandoffChallenge(this.identityKey.privateKey, message)
        ),
      }
    }
    const local = this.readLocal() ?? {}
    let device = local.device
    if (!device?.publicKey || !device?.sealed || device.keyType !== 'ed25519') {
      const made = newDeviceKey()
      device = {
        keyType: 'ed25519',
        publicKey: made.publicKey,
        sealed: await this.keeper.seal(Buffer.from(made.privateKey, 'utf8')),
      }
      await this.keeper.prepare?.(dirname(this.storageFile))
      this.writeLocal({ ...local, device })
    }
    return {
      keyType: 'ed25519',
      publicKey: device.publicKey,
      fingerprint: pubkeyFingerprint(device.publicKey),
      unsealPrivateKey: async () => (await this.keeper.unseal(device.sealed)).toString('utf8'),
      signChallenge: async message => {
        const priv = (await this.keeper.unseal(device.sealed)).toString('utf8')
        return signHandoffChallenge(priv, message)
      },
    }
  }

  /**
   * Synchronize status with Control Plane (`GET /api/v1/vault/status`) and update state machine.
   * The same readiness entry point as GuardVault, so local MCP works with or without the Mac guard.
   */
  async ready() { return this.syncStatus() }

  async syncStatus() {
    this.checkScope()
    const server = await this.api('GET', '/api/v1/vault/status')
    const vaultEpoch = Number(server?.vaultEpoch ?? server?.epoch ?? 0)
    const userId = String(server?.userId ?? this.userId() ?? this.who)
    const deviceId = String(server?.deviceId ?? this.deviceId() ?? 'local')
    const confirmOnOldDevice = server?.vaultConfirmOnOldDevice === true || server?.confirmOnOldDevice === true
    const rebuildPending = server?.rebuildPending === true
    const pendingHandoff = server?.pendingHandoff ?? null
    this.identity = { userId, deviceId, vaultEpoch, confirmOnOldDevice }

    const local = this.readLocal()
    if (vaultEpoch === 0) {
      this.state = 'uninitialized'
      this.pollingStopped = false
      this.activeHandoffId = undefined
      return { state: this.state, vaultEpoch, open: false, confirmOnOldDevice, rebuildPending, pendingHandoff }
    }

    if (local?.key) {
      if (local.epoch === vaultEpoch) {
        this.state = 'open'
        this.pollingStopped = false
        this.activeHandoffId = undefined
        return { state: this.state, vaultEpoch, open: true, confirmOnOldDevice, rebuildPending, pendingHandoff }
      }
      // Vault was wiped & rebuilt at a higher epoch -> invalidate stale key!
      this.clearMemoryCache()
      this.identity = { userId, deviceId, vaultEpoch, confirmOnOldDevice }
      const { key: _drop, ...rest } = local
      this.writeLocal({ ...rest, epoch: 0 })
      this.state = 'epoch_mismatch'
      this.pollingStopped = true
      throw fail('保险箱已在新纪元重建，需要重新接收当前纪元主密钥', VAULT_ERRORS.EPOCH_MISMATCH, 409)
    }

    // vault_epoch >= 1 but this device has no key -> awaiting handoff (NEVER overwrite; stop tight polling!)
    this.state = 'awaiting_handoff'
    this.pollingStopped = true
    this.activeHandoffId = pendingHandoff?.id
    return { state: this.state, vaultEpoch, open: false, confirmOnOldDevice, rebuildPending, code: VAULT_ERRORS.AWAITING_HANDOFF, pendingHandoff }
  }

  /**
   * Initialize a brand-new vault at epoch 0, or consume the single-use permit left by an explicit email-OTP reset.
   * Otherwise `vault_epoch >= 1` refuses overwrite and requires Route A handoff.
   */
  async initVault() {
    const status = await this.syncStatus()
    if (status.vaultEpoch >= 1 && !status.rebuildPending) {
      this.state = 'awaiting_handoff'
      this.pollingStopped = true
      throw fail('账号已存在保险箱 (vault_epoch >= 1)，禁止覆盖重建；等待任一已解锁旧设备上线交接主密钥', VAULT_ERRORS.AWAITING_HANDOFF, 409)
    }
    const masterKey = newMasterKey()
    const keys = await this.ensureDeviceKeys()
    const created = await this.api('POST', '/api/v1/vault/init', {})
    const epoch = Number(created?.vaultEpoch ?? created?.epoch ?? 1)
    this.identity = { ...this.identity, vaultEpoch: epoch }
    await this.storeMasterKey(masterKey, epoch)
    this.state = 'open'
    this.pollingStopped = false
    return { epoch, open: true }
  }

  async storeMasterKey(masterKey, epoch) {
    this.checkScope()
    await this.keeper.prepare?.(dirname(this.storageFile))
    const kept = await this.keeper.keep(masterKey)
    const prev = this.readLocal() ?? {}
    this.writeLocal({ ...prev, epoch, key: kept })
    this.key = Buffer.from(masterKey)
    this.cachedKeyData = kept.data
    this.state = 'open'
    this.pollingStopped = false
  }

  async vaultKey() {
    this.checkScope()
    if (!this.identity) await this.syncStatus()
    const local = this.readLocal()
    if (!local?.key) {
      if ((this.identity?.vaultEpoch ?? 0) >= 1) {
        this.state = 'awaiting_handoff'
        this.pollingStopped = true
        throw fail('保险箱等待已解锁旧设备自动交接主密钥', VAULT_ERRORS.AWAITING_HANDOFF, 409)
      }
      throw fail('保险箱尚未初始化', VAULT_ERRORS.LOCKED, 409)
    }
    if (this.identity?.vaultEpoch && local.epoch !== this.identity.vaultEpoch) {
      throw fail('本地保险箱主密钥纪元已过期', VAULT_ERRORS.EPOCH_MISMATCH, 409)
    }
    if (this.key && this.cachedKeyData === local.key.data) return this.key
    const raw = await this.keeper.take(local.key)
    this.checkScope()
    this.cachedKeyData = local.key.data
    return (this.key = raw)
  }

  /**
   * Route A (New Device): Request zero-click key handoff + prove private-key possession via §3.5 challenge.
   */
  async requestHandoff() {
    const status = await this.syncStatus()
    if (status.open) return { status: 'already_open', epoch: status.vaultEpoch }
    if (status.vaultEpoch < 1) {
      throw fail('账号尚未建立保险箱', 'VAULT_NOT_INITIALIZED', 404)
    }
    const keys = await this.ensureDeviceKeys()
    const createdRaw = await this.api('POST', '/api/v1/vault/handoffs/request', {
      targetPubkey: keys.publicKey,
      expectedEpoch: status.vaultEpoch,
    })
    const created = createdRaw?.handoff ?? createdRaw
    const handoffId = created?.id ?? created?.handoffId
    const challengeNonce = createdRaw?.challengeNonce ?? created?.challengeNonce ?? created?.challenge_nonce ?? created?.challenge
    if (!handoffId || !challengeNonce) {
      throw fail('服务端未返回有效的私钥持有挑战', VAULT_ERRORS.HANDOFF_CHALLENGE_FAILED, 403)
    }
    // §3.5: Compute canonical challenge string locally and verify server's challengeMessage (if present) matches byte-for-byte
    const expectedMessage = vaultHandoffChallengeMessage({
      handoffId,
      userId: this.identity.userId,
      epoch: status.vaultEpoch,
      targetDeviceId: this.identity.deviceId,
      targetPubkey: keys.publicKey,
      challengeNonce,
    })
    if (createdRaw?.challengeMessage && createdRaw.challengeMessage !== expectedMessage) {
      throw fail('服务端返回的挑战消息与本地设备身份/纪元不匹配', VAULT_ERRORS.HANDOFF_CHALLENGE_FAILED, 403)
    }
    const signature = await keys.signChallenge(expectedMessage)
    const verifiedRaw = await this.api('POST', `/api/v1/vault/handoffs/${encodeURIComponent(handoffId)}/verify-challenge`, {
      signature,
    })
    const verified = verifiedRaw?.handoff ?? verifiedRaw
    this.activeHandoffId = handoffId
    this.state = 'awaiting_handoff'
    // Stop invalid polling; caller awaits push event `vault_handoff_notify` or single explicit check!
    this.pollingStopped = true
    return {
      handoffId,
      epoch: status.vaultEpoch,
      challengeVerified: verified?.challengeVerified === true || verified?.challenge_verified === true || verified?.challenge_verified === 1 || Boolean(verified?.challengeVerifiedAt ?? verified?.challenge_verified_at),
      fingerprint: keys.fingerprint,
      status: verified?.status ?? 'pending',
    }
  }

  /**
   * Route A (New Device): Unseal delivered master key envelope verifying §3.5 AAD binding.
   */
  async receiveHandoff(handoffId = this.activeHandoffId) {
    this.checkScope()
    if (!handoffId) throw fail('缺少交接单编号', 'VAULT_HANDOFF_NOT_FOUND', 404)
    if (!this.identity) await this.syncStatus()
    const handoffRaw = await this.api('GET', `/api/v1/vault/handoffs/${encodeURIComponent(handoffId)}`)
    const handoff = handoffRaw?.handoff ?? handoffRaw
    const sealedMasterKeyB64 = handoff?.sealedMasterKeyB64 ?? handoff?.sealed_master_key_b64
    if (!sealedMasterKeyB64) {
      this.state = 'awaiting_handoff'
      this.pollingStopped = true
      throw fail('旧设备尚未投递加密主密钥', VAULT_ERRORS.AWAITING_HANDOFF, 409)
    }
    const keys = await this.ensureDeviceKeys()
    const hUserId = handoff.userId ?? handoff.user_id
    const hTargetDeviceId = handoff.targetDeviceId ?? handoff.target_device_id
    const hTargetPubkey = handoff.targetPubkey ?? handoff.target_pubkey
    if (hUserId !== this.identity.userId || hTargetDeviceId !== this.identity.deviceId ||
        hTargetPubkey !== keys.publicKey || Number(handoff.epoch) !== this.identity.vaultEpoch) {
      throw fail('交接信封的目标用户/设备/公钥或纪元不匹配', VAULT_ERRORS.HANDOFF_PUBKEY_MISMATCH, 403)
    }
    const priv = await keys.unsealPrivateKey()
    const masterKey = openMasterKeyFromHandoff(priv, sealedMasterKeyB64, {
      userId: this.identity.userId,
      epoch: this.identity.vaultEpoch,
      targetDeviceId: this.identity.deviceId,
      targetPubkey: keys.publicKey,
    })
    await this.storeMasterKey(masterKey, this.identity.vaultEpoch)
    this.activeHandoffId = undefined
    return { open: true, epoch: this.identity.vaultEpoch }
  }

  /**
   * Route A (Unlocked Old Device): Fulfill verified pending handoffs (triggered by `vault_handoff_notify`).
   * Strictly enforces §3.5: re-verifies `userId + epoch + targetDeviceId + targetPubkey` against verified account
   * device list AND requires `challengeVerified === true`. Refuses & logs on ANY mismatch.
   */
  async fulfillPendingHandoffs({ verifiedDevices, onConfirmRequired } = {}) {
    const masterKey = await this.vaultKey()
    const pendingRes = await this.api('GET', '/api/v1/vault/handoffs/pending')
    const pending = Array.isArray(pendingRes?.items) ? pendingRes.items : (Array.isArray(pendingRes) ? pendingRes : [])
    const devices = verifiedDevices ?? (await this.api('GET', '/api/v1/devices'))?.items ?? []
    const deviceById = new Map(devices.map(d => [d.id ?? d.deviceId, d]))

    const delivered = []
    const rejected = []

    for (const rawReq of pending) {
      const req = {
        id: rawReq.id,
        userId: rawReq.userId ?? rawReq.user_id,
        targetDeviceId: rawReq.targetDeviceId ?? rawReq.target_device_id,
        targetPubkey: rawReq.targetPubkey ?? rawReq.target_pubkey,
        targetKeyType: rawReq.targetKeyType ?? rawReq.keyType ?? undefined,
        epoch: Number(rawReq.epoch),
        challengeVerified: rawReq.challengeVerified === true || rawReq.challenge_verified === true || rawReq.challenge_verified === 1 || Boolean(rawReq.challengeVerifiedAt ?? rawReq.challenge_verified_at),
        confirmRequired: rawReq.confirmRequired === true || rawReq.confirm_required === true || rawReq.confirm_required === 1,
        confirmedAt: rawReq.confirmedAt ?? rawReq.confirmed_at ?? null,
      }
      const targetDevice = deviceById.get(req.targetDeviceId)
      const targetDeviceUserId = targetDevice?.userId ?? targetDevice?.user_id ?? targetDevice?.membershipId
      const targetDevicePubkey = targetDevice?.identityPubkey ?? targetDevice?.identity_pubkey ?? targetDevice?.identityKey ?? targetDevice?.pubkey
      const targetDeviceStatus = targetDevice?.status ?? 'active'
      const pubkeyOk = Boolean(
        targetDevice &&
        targetDeviceStatus === 'active' &&
        targetDeviceUserId === this.identity.userId &&
        targetDevicePubkey === req.targetPubkey,
      )
      const bindingOk = (
        req.userId === this.identity.userId &&
        req.epoch === this.identity.vaultEpoch &&
        req.challengeVerified === true &&
        pubkeyOk
      )

      if (!bindingOk) {
        const code = req.challengeVerified !== true
          ? VAULT_ERRORS.HANDOFF_CHALLENGE_FAILED
          : VAULT_ERRORS.HANDOFF_PUBKEY_MISMATCH
        this.log(`vault: rejected handoff ${req.id} (${code})`)
        rejected.push({ id: req.id, code })
        continue
      }

      if (req.confirmRequired === true && !req.confirmedAt) {
        const fingerprint = pubkeyFingerprint(req.targetPubkey)
        const approved = typeof onConfirmRequired === 'function'
          ? await onConfirmRequired({ handoffId: req.id, targetDeviceId: req.targetDeviceId, targetDeviceName: targetDevice.name, fingerprint })
          : false
        if (!approved) {
          rejected.push({ id: req.id, code: VAULT_ERRORS.HANDOFF_CONFIRM_REQUIRED })
          continue
        }
        await this.api('POST', `/api/v1/vault/handoffs/${encodeURIComponent(req.id)}/confirm`, {
          targetDeviceId: req.targetDeviceId,
          targetPubkey: req.targetPubkey,
          approve: true,
        })
      }

      const sealedMasterKeyB64 = sealMasterKeyForHandoff(req.targetPubkey, masterKey, {
        userId: this.identity.userId,
        epoch: this.identity.vaultEpoch,
        targetDeviceId: req.targetDeviceId,
        keyType: targetDevice?.keyType ?? req.targetKeyType ?? this.identityKey?.keyType ?? 'ed25519',
      })
      await this.api('POST', `/api/v1/vault/handoffs/${encodeURIComponent(req.id)}/deliver`, {
        expectedUserId: this.identity.userId,
        expectedEpoch: this.identity.vaultEpoch,
        expectedTargetDeviceId: req.targetDeviceId,
        expectedTargetPubkey: req.targetPubkey,
        sealedMasterKeyB64,
      })
      delivered.push(req.id)
    }

    return { delivered, rejected }
  }

  /** Read and decrypt one vault item by ID. */
  async read(id) {
    const key = await this.vaultKey()
    const raw = await this.api('GET', `/api/v1/vault/items/${encodeURIComponent(id)}`)
    const res = raw?.item ?? raw
    if (!res || res.deletedAt) return { version: res?.rev ?? 0, value: undefined }
    const box = typeof res.ciphertextB64 === 'string'
      ? JSON.parse(Buffer.from(res.ciphertextB64, 'base64').toString('utf8'))
      : res.box
    return {
      id: res.id ?? id,
      version: res.rev ?? res.version ?? 1,
      value: openItem(key, { id: box?.aadId ?? res.id ?? id, epoch: this.identity.vaultEpoch }, box),
      meta: res.meta ?? {},
      kind: res.kind ?? 'other',
      name: res.name ?? id,
    }
  }

  /** List (and optionally decrypt) all vault items for the signed-in account. */
  async list({ decrypt = false } = {}) {
    const res = await this.api('GET', '/api/v1/vault/items')
    const items = Array.isArray(res?.items) ? res.items : []
    if (!decrypt) {
      return items.map(item => ({
        id: item.id,
        kind: item.kind,
        name: item.name,
        rev: item.rev,
        epoch: item.epoch,
        meta: item.meta ?? {},
        updatedAt: item.updatedAt,
        deletedAt: item.deletedAt ?? null,
      }))
    }
    const key = await this.vaultKey()
    const out = []
    for (const item of items) {
      if (item.deletedAt) continue
      const box = typeof item.ciphertextB64 === 'string'
        ? JSON.parse(Buffer.from(item.ciphertextB64, 'base64').toString('utf8'))
        : item.box
      out.push({
        id: item.id,
        kind: item.kind,
        name: item.name,
        rev: item.rev,
        meta: item.meta ?? {},
        updatedAt: item.updatedAt ?? 0,
        value: openItem(key, { id: box?.aadId ?? item.id, epoch: this.identity.vaultEpoch }, box),
      })
    }
    return out
  }

  /** Encrypt and write one vault item with optimistic revision check (`baseRev === 0` creates via POST; `>= 1` updates via PUT). */
  async put(id, baseRev, value, { kind = 'other', name = id, meta = {} } = {}) {
    const key = await this.vaultKey()
    const aadId = id || name
    const box = { ...sealItem(key, { id: aadId, epoch: this.identity.vaultEpoch }, value), aadId }
    const ciphertextB64 = Buffer.from(JSON.stringify(box), 'utf8').toString('base64')
    const payload = {
      epoch: this.identity.vaultEpoch,
      baseRev,
      kind,
      name,
      ciphertextB64,
      meta,
    }
    const res = baseRev === 0
      ? await this.api('POST', '/api/v1/vault/items', payload)
      : await this.api('PUT', `/api/v1/vault/items/${encodeURIComponent(id)}`, payload)
    return res?.item ?? res
  }

  async update(id, merge, metaOptions) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const { version, value } = await this.read(id).catch(err => (err?.status === 404 || err?.code === 'VAULT_ITEM_NOT_FOUND' ? { version: 0, value: undefined } : Promise.reject(err)))
      const next = merge(value)
      if (next === undefined || canonical(next) === canonical(value)) return value
      try {
        await this.put(id, version, next, metaOptions)
        return next
      } catch (err) {
        if (err?.code !== 'CONFLICT' && err?.code !== 'VAULT_CONFLICT') throw err
      }
    }
    throw fail('Other devices kept updating this vault item; retry', 'CONFLICT', 409)
  }

  /** Forget local cached key & disk file (e.g. on logout). */
  forget() {
    this.clearMemoryCache()
    try { rmSync(this.storageFile, { force: true }) } catch { /* ignore */ }
    this.state = 'uninitialized'
  }
}
