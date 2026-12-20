/**
 * Connection policy and vault key handoff are independent. Ordinary links from
 * a personal computer use its existing account authorization plus the transport
 * identity check. This does not enroll it in the vault or release a secret.
 * Unclassified devices and key changes keep the explicit local review.
 */
import { deviceCode } from './vault-crypto.js'

const ITEM = 'devices'
const personal = item => item.accountComputer === true && !item.agent && ['client', 'host'].includes(item.role) &&
  !['none', 'on_demand'].includes(item.vaultPolicy)
const PEER_POLICY = Symbol.for('linxiq.peerPolicy')
const VAULT_EXPECTED = Symbol.for('linxiq.vaultExpected')

export class VaultDevices {
  /** @param {{ vault: () => import('./vault.js').AccountVault, device: () => string, log?: (line: string) => void, notify?: (device: object) => void }} options */
  constructor({ vault, device, log = () => {}, notify = () => {}, vaultPolicy = () => 'on_demand' }) {
    Object.assign(this, { vault, device, log, notify, vaultPolicy })
    /** deviceId → identityKey, as last read (undefined: not read, or the vault is not open here). */
    this.allowed = undefined
    this.loading = undefined
    this.told = new Set()
  }

  async directory(vault = this.vault()) { return (await vault.api('GET', '/api/v1/device/vault/directory')).devices ?? [] }
  async read(vault = this.vault()) { return (await vault.read(ITEM)).value }
  remember(doc) { this.allowed = doc ? new Map(Object.entries(doc.devices ?? {}).map(([id, entry]) => [id, entry.identityKey])) : undefined }

  /**
   * The list compared with the account's devices now: { confirmed, pending, changed } — pending ones are new,
   * changed ones connect with another key than the one confirmed. Starts the list when there is none; devices gone
   * from the account leave it.
   */
  async review() {
    // Cloud workers enrolled with vaultPolicy=none must never create a device-list
    // request or a pending approval. An explicit future secret access can still
    // use the vault APIs directly after policy is changed by the owner.
    if (this.vaultPolicy() === 'none') return { confirmed: [], pending: [], skipped: true }
    const source = this.vault()
    const listed = (await this.directory(source)).filter(item => !['none', 'on_demand'].includes(item.vaultPolicy))
    const now = Date.now(), by = this.device()
    const entry = item => ({ identityKey: item.identityKey, name: item.name, platform: item.platform, role: item.role, ...(item.agent ? { agent: true } : {}) })
    const doc = await source.update(ITEM, current => {
      if (!current) return { version: 1, devices: Object.fromEntries(listed.map(item => [item.deviceId, { ...entry(item), confirmedAt: now, by: `${by}（开始时已有）` }])) }
      const live = new Set(listed.map(item => item.deviceId))
      const kept = Object.fromEntries(Object.entries(current.devices ?? {}).filter(([id]) => live.has(id)))
      return Object.keys(kept).length === Object.keys(current.devices ?? {}).length ? current : { ...current, devices: kept }
    })
    this.ensureCurrent(source)
    this.remember(doc)
    const confirmed = [], pending = []
    for (const item of listed) {
      const known = doc.devices?.[item.deviceId]
      const shown = { id: item.deviceId, name: item.name, platform: item.platform, role: item.role, agent: Boolean(item.agent), code: deviceCode(item.identityKey), ...(item.lastSeenAt ? { lastSeenAt: item.lastSeenAt } : {}) }
      // Account-only peers do not become explicitly trusted vault entries.
      if (!known && personal(item)) continue
      if (known?.identityKey === item.identityKey) confirmed.push(shown)
      else pending.push({ ...shown, changed: Boolean(known) })
    }
    for (const item of pending) if (!this.told.has(`${item.id}:${item.code}`)) { this.told.add(`${item.id}:${item.code}`); this.notify(item) }
    return { confirmed, pending }
  }

  /** The person confirmed a device (its six digits matched what it shows): on the list with the key it has now. */
  async confirm(deviceId) {
    const source = this.vault()
    const item = (await this.directory(source)).find(entry => entry.deviceId === deviceId)
    if (!item) throw Object.assign(new Error('That device is no longer on the account'), { code: 'DEVICE_NOT_FOUND' })
    const doc = await source.update(ITEM, current => ({ version: 1, ...(current ?? {}), devices: { ...(current?.devices ?? {}),
      [deviceId]: { identityKey: item.identityKey, name: item.name, platform: item.platform, role: item.role, ...(item.agent ? { agent: true } : {}), confirmedAt: Date.now(), by: this.device() } } }))
    this.ensureCurrent(source)
    this.remember(doc)
    return item
  }

  /**
   * A new personal controller may connect with the exact key from the account.
   * Without the vault open here, or the list not read yet and not readable, nobody is
   * refused for it (the account's own checks still apply).
   */
  async refusal({ deviceId, identityKey, organization, assist }) {
    if (organization || assist) return undefined
    // Through the Mac's vault guard, whether it is open is the guard's to say: asked first.
    const vault = this.vault()
    await vault.ready?.().catch(() => {})
    if (this.vault() !== vault || !vault.isOpen()) return undefined
    this.ensureCurrent(vault)
    if (!this.allowed) {
      this.loading ??= this.read(vault).then(doc => { if (this.vault() === vault && this.source === vault) this.remember(doc); return doc })
      const pending = this.loading
      void pending.finally(() => { if (this.loading === pending) this.loading = undefined }).catch(() => {})
      const doc = await Promise.race([this.loading, new Promise(resolve => setTimeout(resolve, 5_000).unref?.())]).catch(() => undefined)
      if (!doc || this.vault() !== vault || this.source !== vault) return undefined
    }
    if (!this.allowed || this.allowed.get(deviceId) === identityKey) return undefined
    // The server authorizes the particular endpoint for this host. Unknown
    // endpoints and changed keys must never inherit access from another device.
    if (this.vaultPolicy() !== 'none' && !this.allowed.has(deviceId)) {
      const listed = await this.directory(vault).catch(() => [])
      const peer = Array.isArray(listed) && listed.find(d => d.deviceId === deviceId)
      if (peer && peer.role === 'client' && personal(peer) && peer.identityKey === identityKey &&
          this.vault() === vault && vault.isOpen() && !this.allowed?.has(deviceId)) return undefined
    }
    this.log(`vault: a device not on the confirmed list asked to connect (${deviceId.slice(0, 8)})`)
    void this.review().catch(() => {})
    return { code: 'PEER_NOT_CONFIRMED', message: '这台设备还没在你开着保险箱的电脑上确认。到那台电脑灵栖设备窗口的「保险箱」页，核对数字后确认它。' }
  }
  ensureCurrent(source) {
    if (this.vault() !== source) throw Object.assign(new Error('当前账号已切换'), { code: 'VAULT_ACCOUNT_MISMATCH' })
    if (this.source !== source) { this.forget(); this.source = source }
  }
  forget() { this.source = undefined; this.loading = undefined; this.allowed = undefined; this.told.clear() }
}

/** The Remote SDK's hooks (shared through globals): the device policy, and the accounts whose vault this computer opened. */
export function useVaultHooks({ devices, vault, account }) {
  globalThis[PEER_POLICY] = peer => devices.refusal(peer)
  globalThis[VAULT_EXPECTED] = who => String(who ?? '').trim().toLowerCase() === String(account() ?? '').trim().toLowerCase() && vault().expected()
  return () => { delete globalThis[PEER_POLICY]; delete globalThis[VAULT_EXPECTED] }
}
