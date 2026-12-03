/** Read the live account decision. The account website is the only writer; device credentials are read-only. */
export async function readAccountAI(server, accessToken, { clientId, signal } = {}) {
  const url = new URL('/api/v1/me/ai-device-control', server)
  if (clientId) url.searchParams.set('client', clientId)
  const timeout = AbortSignal.timeout(5000)
  const response = await fetch(url, { headers: { authorization: `Bearer ${accessToken}` }, redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
  if (!response.ok) throw Object.assign(new Error('无法确认账号 AI 授权，请检查 Remote 服务版本与账号连接'), { code: 'AI_AUTHORIZATION_UNAVAILABLE' })
  const policy = await response.json()
  if (typeof policy.enabled !== 'boolean' || typeof policy.agent !== 'boolean') throw new Error('账号 AI 授权响应无效')
  return policy
}

export function requireAccountAI(policy) {
  if (!policy.enabled) throw Object.assign(new Error('请在账号的“我的设备”开启“允许 AI 操作我账号下的设备”'), { code: 'AI_CONTROL_DISABLED' })
}
