/** Calls a published company with the Agent controller's own access token and the standard service exchange. */
export async function controllerServiceCall(link, target, body, { signal, timeoutMs = 30_000 } = {}) {
  if (link?.shared) return await link.serviceCall(target, body, { signal })
  const address = new URL(target), base = link.api.baseUrl
  if (address.protocol !== 'https:' && !/^(?:localhost|127\.0\.0\.1|\[::1\])$/.test(address.hostname))
    throw Object.assign(new Error('公司服务地址不是 https 地址'), { code: 'SERVICE_TARGET_INVALID' })
  const { accessToken } = await link.api.authenticate()
  const late = AbortSignal.timeout(timeoutMs), bound = signal ? AbortSignal.any([signal, late]) : late
  const exchangeUrl = new URL('/oauth/token', base)
  const proof = globalThis[Symbol.for('linxiq.dpop')]?.proof('POST', exchangeUrl.href, accessToken)
  let exchanged
  try {
    exchanged = await fetch(exchangeUrl, { method: 'POST', redirect: 'error', signal: bound,
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...(proof ? { dpop: proof } : {}) },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token: accessToken,
        subject_token_type: 'urn:ietf:params:oauth:token-type:access_token', resource: `https://${address.host}` }) })
  } catch { throw Object.assign(new Error('连不上灵栖服务器，暂时拿不到公司服务令牌'), { code: 'OFFLINE' }) }
  const tokens = await exchanged.json().catch(() => ({}))
  if (!exchanged.ok || typeof tokens.access_token !== 'string') {
    const code = String(tokens.error ?? `HTTP_${exchanged.status}`)
    if (['SERVICE_ACCESS_DENIED', 'SERVICE_PAUSED', 'SERVICE_DISABLED', 'invalid_grant', 'invalid_target'].includes(code))
      throw Object.assign(new Error('这个 Agent 无权访问公司服务，或服务已停用'), { code: 'NOT_ALLOWED' })
    if (exchanged.status >= 500) throw Object.assign(new Error('暂时拿不到公司服务令牌'), { code: 'OFFLINE' })
    throw Object.assign(new Error(`没能取得公司服务的访问令牌（${code}）`), { code: code === 'invalid_request' ? 'INVALID' : code })
  }
  let response, data
  try {
    response = await fetch(new URL('/api', address), { method: 'POST', redirect: 'error', signal: bound,
      headers: { 'content-type': 'application/json', 'linxiq-token': tokens.access_token }, body: JSON.stringify(body) })
    data = await response.json().catch(() => null)
  } catch { throw Object.assign(new Error('公司服务没有回答，可能公司所在电脑不在线'), { code: 'OFFLINE' }) }
  return { status: response.status, ...(data ? { data } : {}) }
}
