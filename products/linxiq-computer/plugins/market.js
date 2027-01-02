/**
 * Linxiq 1.0 Plugin Market Client (M3.8, §14).
 *
 * Talks directly to the 1.0 Control Plane Plugin Market routes:
 *   - GET  /api/v1/plugins?channel=prod|dev
 *   - GET  /api/v1/plugins/:id/versions/:versionId/download
 *   - POST /api/v1/plugins/:id/lease
 *   - GET  /api/v1/site (for `pluginLeasePublicKey`)
 *
 * Enforces SHA-256 verification, optional publisher Ed25519 signature verification,
 * and 24-hour Ed25519 entitlement lease verification (`verifyPluginLease`).
 */
import { createHash, createPublicKey, verify } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { verifyPluginLease } from './lease.js'
import { LXP_MAX_BYTES, SIGNATURE_FILE, decodeLxp } from './lxp.js'
import { readPluginPackage } from './runner.js'

const fail = (code, message) => Object.assign(new Error(message), { code })

export function pluginSigningPayload(pluginId, version, packageSha256) {
  return `linxiq-plugin-v1\n${pluginId}\n${version}\n${String(packageSha256).toLowerCase()}`
}

function toEd25519PublicKey(key) {
  if (typeof key !== 'string') return key
  if (key.includes('BEGIN PUBLIC KEY')) return createPublicKey(key)
  const raw = Buffer.from(key, /^[A-Za-z0-9_-]+$/.test(key) ? 'base64url' : 'base64')
  if (raw.length === 32) {
    // Wrap 32-byte raw Ed25519 public key into SPKI DER (RFC 8410)
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex')
    return createPublicKey({ key: Buffer.concat([spkiPrefix, raw]), format: 'der', type: 'spki' })
  }
  return createPublicKey({ key: raw, format: 'der', type: 'spki' })
}

export function verifyMarketSignature({ pluginId, version, packageSha256, signatureB64, publicKeys = [] }) {
  if (!Array.isArray(publicKeys) || publicKeys.length === 0) return false
  const canonical = Buffer.from(pluginSigningPayload(pluginId, version, packageSha256), 'utf8')
  const rawHash = Buffer.from(String(packageSha256).toLowerCase(), 'utf8')
  const sig = Buffer.from(String(signatureB64 ?? ''), 'base64')
  if (sig.length !== 64) return false
  for (const pub of publicKeys) {
    try {
      const keyObj = toEd25519PublicKey(pub)
      if (verify(null, canonical, keyObj, sig)) return true
      if (verify(null, rawHash, keyObj, sig)) return true
    } catch { /* try next key */ }
  }
  return false
}

async function apiJson({ server, token, method = 'GET', path, body, fetchImpl = globalThis.fetch }) {
  if (!server) throw fail('NOT_SIGNED_IN', '请先登录 Linxiq 账号')
  const headers = {}
  if (token) headers.authorization = `Bearer ${typeof token === 'function' ? await token() : token}`
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetchImpl(new URL(path, server), {
    method,
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const payload = await res.json().catch(() => null)
  if (!res.ok) {
    const code = payload?.error?.code ?? `HTTP_${res.status}`
    const message = payload?.error?.message ?? `Plugin market ${method} ${path} failed (${res.status})`
    throw Object.assign(new Error(message), { code, status: res.status, details: payload?.error?.details })
  }
  return payload
}

export async function fetchMarketCatalog({ server, token, channel, fetchImpl = globalThis.fetch }) {
  const path = channel === 'dev' || channel === 'prod' ? `/api/v1/plugins?channel=${channel}` : '/api/v1/plugins'
  const res = await apiJson({ server, token, path, fetchImpl })
  return Array.isArray(res?.items) ? res.items : []
}

export async function fetchSitePluginKeys({ server, fetchImpl = globalThis.fetch }) {
  const res = await apiJson({ server, path: '/api/v1/site', fetchImpl })
  return {
    pluginLeasePublicKey: res?.pluginLeasePublicKey ?? null,
    trustedPluginPublicKeys: Array.isArray(res?.trustedPluginPublicKeys) ? res.trustedPluginPublicKeys : [],
    environment: res?.environment ?? null,
  }
}

// A TLS-authenticated site key is public, but remains part of the trust
// boundary. Persist only the validated Ed25519 key for that exact HTTPS
// endpoint; never take a key from the ticket, another server or a redirect.
export function leaseSiteIdentity(server) {
  try {
    const url = new URL(server)
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null
    return url.toString()
  } catch { return null }
}

function validatedLeaseKey(value) {
  if (typeof value !== 'string' || value.length > 4096) return null
  try {
    const key = toEd25519PublicKey(value)
    return key?.asymmetricKeyType === 'ed25519' ? key.export({ type: 'spki', format: 'pem' }).toString() : null
  } catch { return null }
}

export function createLeaseSiteKeyCache({ directory, fetchKeys = fetchSitePluginKeys }) {
  const memory = new Map(), pending = new Map()
  const keyPath = site => join(directory, 'site-lease-key-' + createHash('sha256').update(site).digest('hex') + '.json')
  function get(server) {
    const site = leaseSiteIdentity(server)
    if (!site) return null
    if (memory.has(site)) return memory.get(site)
    let key = null
    try {
      const parsed = JSON.parse(readFileSync(keyPath(site), 'utf8'))
      if (parsed?.site === site) key = validatedLeaseKey(parsed.key)
    } catch { /* no trusted persisted key */ }
    memory.set(site, key)
    return key
  }
  async function refresh(server) {
    const site = leaseSiteIdentity(server)
    if (!site) return null
    if (pending.has(site)) return pending.get(site)
    const work = (async () => {
      let metadata
      try { metadata = await fetchKeys({ server: site }) } catch {
        return get(site) // Previously obtained over TLS; permits offline grace.
      }
      const key = validatedLeaseKey(metadata?.pluginLeasePublicKey)
      // A successful response with an absent/invalid key is not a network
      // outage. Do not keep accepting the previous key after rotation/removal.
      memory.set(site, key)
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 })
        writeFileAtomic(keyPath(site), JSON.stringify({ site, key }) + '\n', 0o600)
      } catch { /* the verified in-memory key remains usable for this process */ }
      return key
    })().finally(() => { pending.delete(site) })
    pending.set(site, work)
    return work
  }
  return { get, refresh }
}

export async function fetchApprovedDownload({ server, token, pluginId, versionId, fetchImpl = globalThis.fetch }) {
  const meta = await apiJson({
    server,
    token,
    path: `/api/v1/plugins/${encodeURIComponent(pluginId)}/versions/${encodeURIComponent(versionId)}/download`,
    fetchImpl,
  })
  if (!meta?.downloadUrl) {
    throw fail('PLUGIN_DOWNLOAD_UNAVAILABLE', `插件 ${pluginId} 暂无可用下载链接`)
  }
  const reply = await fetchImpl(meta.downloadUrl, {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(10 * 60_000),
  })
  if (!reply.ok) {
    throw fail('PLUGIN_DOWNLOAD_FAILED', `下载插件包失败（HTTP ${reply.status}）`)
  }
  const bytes = Buffer.from(await reply.arrayBuffer())
  if (bytes.length === 0 || bytes.length > LXP_MAX_BYTES) {
    throw fail('PLUGIN_PACKAGE_SIZE_INVALID', '插件包大小无效')
  }
  const actualSha = createHash('sha256').update(bytes).digest('hex')
  if (meta.packageSha256 && actualSha !== String(meta.packageSha256).toLowerCase()) {
    throw fail('PLUGIN_SHA256_MISMATCH', `插件包 SHA-256 校验失败（期望 ${meta.packageSha256}，实际 ${actualSha}）`)
  }
  return { meta, bytes, sha256: actualSha }
}

export async function fetchAndVerifyLease({
  server,
  token,
  pluginId,
  leasePublicKey,
  userId,
  deviceId,
  fetchImpl = globalThis.fetch,
}) {
  const res = await apiJson({
    server,
    token,
    method: 'POST',
    path: `/api/v1/plugins/${encodeURIComponent(pluginId)}/lease`,
    body: {},
    fetchImpl,
  })
  const ticket = res?.ticket ?? res?.lease?.ticket ?? res?.token
  if (typeof ticket !== 'string' || !ticket.includes('.')) {
    throw fail('PLUGIN_LEASE_INVALID', '服务器未返回有效的 24h 插件租约票据')
  }
  let verified = null
  if (leasePublicKey) {
    verified = verifyPluginLease(ticket, {
      publicKey: toEd25519PublicKey(leasePublicKey),
      pluginId,
      userId,
      deviceId,
    })
  }
  return { ticket, verified, raw: res }
}

export function loadSavedLeases(directory) {
  const file = join(directory, 'leases.json')
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function savePluginLease(directory, pluginId, leaseEntry) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const current = loadSavedLeases(directory)
  current[pluginId] = leaseEntry
  writeFileAtomic(join(directory, 'leases.json'), JSON.stringify(current, null, 2) + '\n', 0o600)
  return current[pluginId]
}

/**
 * Inspects the inner `.signature.json` keyId of a downloaded `.lxp` package.
 */
export function readLxpSignatureKeyId(lxpBytes) {
  const files = decodeLxp(lxpBytes)
  const sigBuf = files.get(SIGNATURE_FILE)
  if (!sigBuf) return null
  try {
    const env = JSON.parse(sigBuf.toString('utf8'))
    return typeof env?.keyId === 'string' ? env.keyId : null
  } catch {
    return null
  }
}

/**
 * End-to-end 1.0 Plugin Market install flow:
 *   1. Fetch catalog (`prod` or `dev` channel) & find approved `activeVersion`
 *   2. Download `.lxp` from presigned URL & verify SHA-256 (+ optional publisher Ed25519 signature)
 *   3. Request & verify 24h Ed25519 entitlement lease (`POST /api/v1/plugins/:id/lease`)
 *   4. Persist lease & install (and optionally enable) into local `PluginHost`
 */
export async function installFromMarket({
  host,
  server,
  token,
  directory,
  pluginId,
  // With no explicit channel, let the authenticated server select its environment default.
  channel,
  enable = true,
  publisherPublicKeyPem,
  trustedPublisherKeys,
  leasePublicKey,
  userId,
  deviceId,
  fetchImpl = globalThis.fetch,
  assertCurrent = () => {},
}) {
  const catalog = await fetchMarketCatalog({ server, token, channel, fetchImpl })
  const entry = catalog.find(item => item.id === pluginId)
  if (!entry || !entry.activeVersion) {
    throw fail('PLUGIN_NOT_FOUND', `插件市场（${channel ?? '默认频道'}）未找到已审核上架的插件：${pluginId}`)
  }
  const active = entry.activeVersion
  const siteKeys = (!leasePublicKey || !trustedPublisherKeys)
    ? await fetchSitePluginKeys({ server, fetchImpl }).catch(() => ({ pluginLeasePublicKey: null, trustedPluginPublicKeys: [] }))
    : { pluginLeasePublicKey: leasePublicKey, trustedPluginPublicKeys: trustedPublisherKeys }

  const effectiveLeaseKey = leasePublicKey || siteKeys.pluginLeasePublicKey
  if (!validatedLeaseKey(effectiveLeaseKey)) throw fail('PLUGIN_LEASE_INVALID', '插件租约验证公钥不可用')
  const effectivePublisherKeys = Array.isArray(trustedPublisherKeys) && trustedPublisherKeys.length
    ? trustedPublisherKeys
    : (publisherPublicKeyPem ? [publisherPublicKeyPem] : siteKeys.trustedPluginPublicKeys)

  const { bytes, sha256, meta } = await fetchApprovedDownload({
    server,
    token,
    pluginId,
    versionId: active.id,
    fetchImpl,
  })
  if (sha256 !== String(active.packageSha256).toLowerCase()) {
    throw fail('PLUGIN_SHA256_MISMATCH', '下载包与目录 SHA-256 不一致')
  }
  if (effectivePublisherKeys.length === 0) {
    throw fail('PLUGIN_UNTRUSTED_SIGNER', '服务器未配置受信任的插件发布者公钥')
  }
  const okSig = verifyMarketSignature({
    pluginId,
    version: active.version,
    packageSha256: sha256,
    signatureB64: meta.signatureB64 ?? active.signatureB64,
    publicKeys: effectivePublisherKeys,
  })
  if (!okSig) {
    throw fail('PLUGIN_SIGNATURE_INVALID', '插件包 Ed25519 发布者签名校验失败')
  }

  // Request & verify 24h Ed25519 entitlement lease
  const lease = await fetchAndVerifyLease({
    server,
    token,
    pluginId,
    leasePublicKey: effectiveLeaseKey,
    userId,
    deviceId,
    fetchImpl,
  })
  assertCurrent()
  if (directory) {
    savePluginLease(directory, pluginId, {
      pluginId,
      server: leaseSiteIdentity(server),
      ticket: lease.ticket,
      verifiedAt: Date.now(),
      payload: lease.verified?.payload ?? null,
    })
  }

  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const staging = mkdtempSync(join(directory, '.market-install-'))
  try {
    const lxpFile = join(staging, `${pluginId}-${active.version}.lxp`)
    writeFileSync(lxpFile, bytes, { flag: 'wx', mode: 0o600 })

    // Verify the inner package with each trusted candidate, then register only
    // the key that actually verified it under the package's own keyId. This
    // keeps multi-publisher site configuration from overwriting one keyId.
    let innerPublisherPem = null
    let keyId = null
    const innerCandidates = publisherPublicKeyPem ? [publisherPublicKeyPem] : effectivePublisherKeys
    for (const candidate of innerCandidates) {
      try {
        const pem = toEd25519PublicKey(candidate).export({ type: 'spki', format: 'pem' }).toString()
        const inspected = readPluginPackage(lxpFile, pem)
        innerPublisherPem = pem
        keyId = inspected.keyId
        break
      } catch { /* try the next explicitly trusted publisher */ }
    }
    if (!innerPublisherPem || !keyId) {
      throw fail('PLUGIN_UNTRUSTED_SIGNER', '插件内层签名与受信任的发布者公钥不匹配')
    }
    if (typeof host?.admin === 'function') {
      await host.admin('trust', { keyId, publicKey: innerPublisherPem })
      await host.admin('install', { sourceDir: lxpFile })
      if (enable) await host.admin('enable', { id: pluginId })
    }
    return {
      ok: true,
      id: pluginId,
      version: active.version,
      channel: active.channel,
      sha256,
      keyId,
      lease: lease.verified?.payload ?? { ticketPresent: true },
      instructions: active.manifest?.instructions ?? null,
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}
