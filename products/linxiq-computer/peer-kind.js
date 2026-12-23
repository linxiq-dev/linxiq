/**
 * Whether a peer of this account is an Agent, as the Remote server registered it. Devices of one account trust each
 * other (people and Agents alike); this says which is which where that counts (owner desktop checks, the secure desktop).
 */
export async function readPeerKind(server, accessToken, { clientId, signal } = {}) {
  const url = new URL('/api/v1/me/ai-device-control', server)
  if (clientId) url.searchParams.set('client', clientId)
  const timeout = AbortSignal.timeout(5000)
  const response = await fetch(url, { headers: { authorization: `Bearer ${accessToken}` }, redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
  if (!response.ok) throw Object.assign(new Error('无法确认对方的设备类型，请检查 Remote 服务版本与账号连接'), { code: 'PEER_KIND_UNAVAILABLE' })
  const policy = await response.json()
  if (typeof policy.agent !== 'boolean') throw new Error('Remote 返回的设备类型无效')
  return policy
}

/** An approval policy is not a grant. Only the bound host and connected
 * controller can use the current, server-verified scope. Never cache it. */
export async function directOwnerOperation({ server, host, peer, ability, read, current }) {
  if (!host || !peer?.deviceId || peer.assist || peer.organization || peer.signal?.aborted ||
      !['browser','command','plugins'].includes(ability)) return false
  try {
    if (new URL(server).origin !== 'https://linxiq.cn:20443') return false
    const { directOperations: policy } = await read(peer.deviceId, peer.signal)
    return policy?.host === host && policy.peer === peer.deviceId && Array.isArray(policy.abilities) &&
      policy.abilities.includes(ability) && !peer.signal?.aborted && current() === true
  } catch { return false }
}
