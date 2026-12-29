const records = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const endpointId = value => typeof value === 'string' && (
  /^[0-9A-HJKMNP-TV-Z]{26}$/iu.test(value) || /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
)
const displayName = value => typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 128) : ''
const unavailable = () => new Error('无法读取同账号控制端，请检查灵栖登录和 Remote 连接')

function ownedEndpoint(item) {
  // Remote includes endpointId only in the application view, whose deviceId is not the caller's encrypted identity.
  return records(item) && endpointId(item.deviceId) && item.endpointId === undefined && item.needsSignIn === false &&
    item.revoked !== true && item.suspendedAt === undefined && item.managedHost !== true && item.addedBy === undefined &&
    item.guest !== true && item.assistGrant === undefined && item.assist === undefined && item.organizationShare === undefined &&
    item.organization === undefined && (item.authorization === undefined || item.authorization === 'account')
}

function grantsPluginAccess(scope, hostId) {
  if (scope === undefined) return true
  return records(scope) && Array.isArray(scope.abilities) && scope.abilities.every(ability => typeof ability === 'string') &&
    scope.abilities.includes('plugins') && (scope.devices === '*' ||
      Array.isArray(scope.devices) && scope.devices.every(device => typeof device === 'string') && scope.devices.includes(hostId))
}

/** Read the owner's Remote endpoint directory and project only the IDs that can receive a local plugin grant. */
export async function pluginPeers({ server, token, hostId, fetch: request = globalThis.fetch }) {
  if (typeof server !== 'string' || !server || typeof token !== 'string' || !/^[^\s\p{C}]{1,8192}$/u.test(token) || !endpointId(hostId)) {
    throw new TypeError('插件授权缺少有效的 Remote 设备身份')
  }
  let list
  let v1Devices = false
  try {
    const url = new URL('/api/v1/account/devices', server)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw unavailable()
    const response = await request(url, { method: 'GET', headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000) })
    if (response.status === 404) {
      await response.body?.cancel()
      const v1Url = new URL('/api/v1/devices', server)
      const v1Resp = await request(v1Url, { method: 'GET', headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000) })
      if (!v1Resp.ok) {
        await v1Resp.body?.cancel()
        throw unavailable()
      }
      list = await v1Resp.json()
      v1Devices = true
    } else if (!response.ok) {
      await response.body?.cancel()
      throw unavailable()
    } else {
      list = await response.json()
    }
  } catch { throw unavailable() }

  if (!Array.isArray(list?.items)) throw unavailable()
  if (v1Devices) {
    const items = []
    const seen = new Set()
    for (const item of list.items) {
      if (!records(item) || item.revoked === true || item.status === 'revoked') continue
      const id = typeof item.id === 'string' ? item.id : typeof item.deviceId === 'string' ? item.deviceId : ''
      if (!endpointId(id) || id === hostId || seen.has(id)) continue
      seen.add(id)
      const name = displayName(item.name) || displayName(item.displayName)
      if (name) items.push({ id, name })
    }
    return { items }
  }
  const directory = new Map()
  for (const item of list.items) {
    if (!records(item) || !endpointId(item.deviceId)) continue
    directory.set(item.deviceId, directory.has(item.deviceId) ? null : item)
  }
  const host = directory.get(hostId)
  if (!ownedEndpoint(host) || host.role !== 'host' || typeof host.membershipId !== 'string' || !/^account:[0-9a-f]{16}$/.test(host.membershipId)) {
    throw unavailable()
  }

  // sharedDevices is a different Remote view. The membership marker here also ties each selected row to this host's account.
  const items = []
  for (const client of directory.values()) {
    if (!ownedEndpoint(client) || client.role !== 'client' || client.membershipId !== host.membershipId || !grantsPluginAccess(client.scopes, hostId)) continue
    const name = displayName(client.displayName) || displayName(client.name)
    if (name) items.push({ id: client.deviceId, name })
  }
  return { items }
}
