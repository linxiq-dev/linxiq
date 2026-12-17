/**
 * Connecting to someone else's computer to help (remote assistance), from this computer's controller (LinkController):
 * with its device code and temporary password, an invite code, or an invite made for this account. Redeemed, the
 * computer is listed with the controller's devices until the assistance ends; it opens like any other.
 */
const DEVICE_CODE = /^[1-9]\d{8}$/
const INVITE_CODE = /^[a-hjkmnp-z2-9]{5}(?:-[a-hjkmnp-z2-9]{5}){3}$/
const PASSWORD = /^[a-hjkmnp-z2-9]{6}$/

const TEXT = {
  ASSIST_CREDENTIALS_INVALID: '设备码或临时密码不对，或者协助码已经失效',
  ASSIST_HOST_OFFLINE: '对方电脑不在线，或者它的灵栖版本太旧',
  ASSIST_SELF: '这是你自己账号里的电脑，直接在设备列表里打开即可',
  ASSIST_BUSY: '对方正在处理另一个连接请求，请稍后再试',
  ASSIST_DECLINED: '对方拒绝了这次连接',
  ASSIST_EXPIRED: '对方没有在 30 秒内允许，请再试一次',
  ASSIST_SESSION_NOT_FOUND: '这次协助已经结束',
  RATE_LIMITED: '尝试次数太多，请 10 分钟后再试',
  INVALID_MESSAGE: '设备码是 9 位数字，临时密码是 6 位字母或数字',
  METHOD_NOT_FOUND: 'Remote 服务需要更新后才能使用远程协助',
  CONTROL_NOT_ALLOWED: '这台电脑没有主控权，不能去协助别人。要用的话，请本人在灵栖的设备页给它打开主控',
}
export const assistMessage = error => TEXT[error?.code] ?? error?.message ?? String(error)

/**
 * What the person typed: a device code (spaces and dashes are fine) with its password, or a one-time invite code.
 * @returns {{ deviceCode: string, password: string } | { invite: string }}
 */
export function assistCredentials(code, password) {
  const text = String(code ?? '').trim().toLowerCase()
  const digits = text.replace(/[\s-]/g, '')
  if (DEVICE_CODE.test(digits)) {
    const secret = String(password ?? '').trim().toLowerCase()
    if (!PASSWORD.test(secret)) throw Object.assign(new Error('请填写对方屏幕上的 6 位临时密码'), { code: 'INVALID_MESSAGE' })
    return { deviceCode: digits, password: secret }
  }
  const invite = text.replace(/\s+/g, '')
  if (INVITE_CODE.test(invite)) return { invite }
  throw Object.assign(new Error('请填写 9 位设备码，或者对方发来的一次性协助码'), { code: 'INVALID_MESSAGE' })
}

async function call(link, path, { method = 'GET', body, timeoutMs = 10_000, signal, fetch: request = fetch } = {}) {
  const send = async accessToken => {
    const response = await request(new URL(path, link.api.baseUrl), { method,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${accessToken}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { response, data: await response.json().catch(() => ({})) }
  }
  const credentials = await link.api.authenticate()
  let { response, data } = await send(credentials.accessToken)
  // This controller's access token was refused (not the code): refreshed once, as the SDK does for its own requests.
  if (response.status === 401 && ['AUTH_INVALID', 'TOKEN_EXPIRED'].includes(data?.error?.code)) {
    ({ response, data } = await send((await link.api.refreshCredentials(credentials.accessToken)).accessToken))
  }
  if (!response.ok) {
    const code = data?.error?.code
    throw Object.assign(new Error(TEXT[code] ?? data?.error?.message ?? `HTTP ${response.status}`), { code, status: response.status })
  }
  return { status: response.status, data }
}

/**
 * Redeem for this controller. With the owner asked to confirm, waits for their answer (`onWaiting(expiresAt)` is told).
 * @returns {Promise<{ grantId: string, device: { deviceId: string, name: string, platform?: string }, permissions: object, endsAt: number, source: string }>}
 */
export async function redeemAssist(link, credentials, { signal, onWaiting, fetch } = {}) {
  let { status, data } = await call(link, '/api/v1/assist/redeem', { method: 'POST', body: credentials, signal, fetch })
  while (status === 202 || data.status === 'awaiting') {
    onWaiting?.(data.expiresAt)
    ;({ status, data } = await call(link, `/api/v1/assist/requests/${encodeURIComponent(data.requestId)}?wait=25000`, { timeoutMs: 35_000, signal, fetch }))
    if (data.status === 'declined') throw Object.assign(new Error(TEXT.ASSIST_DECLINED), { code: 'ASSIST_DECLINED' })
    if (data.status === 'expired') throw Object.assign(new Error(TEXT.ASSIST_EXPIRED), { code: 'ASSIST_EXPIRED' })
    if (data.status !== 'awaiting' && data.status !== 'active') throw new Error(`Unexpected assistance state ${data.status}`)
    if (data.status === 'awaiting') status = 202
    else status = 200
  }
  if (data.status !== 'active' || typeof data.device?.deviceId !== 'string') throw new Error('Remote returned an invalid assistance')
  // The device list now has the computer: read it again rather than wait for its cache.
  link.cache = undefined
  return { grantId: data.grantId, device: data.device, permissions: data.permissions, endsAt: data.endsAt, source: data.source }
}

/** Invites someone made for this account (none for a guest or a Server without assistance). */
export async function incomingInvites(link, { fetch, signal } = {}) {
  try { return (await call(link, '/api/v1/assist/invites/incoming', { fetch, signal })).data.items ?? [] }
  catch (error) { if ([401, 403, 404].includes(error.status)) return []; throw error }
}

/** End an assistance this controller has. */
export async function endAssist(link, grantId, { fetch } = {}) {
  await call(link, '/api/v1/assist/sessions/end', { method: 'POST', body: { grantId }, fetch })
  link.cache = undefined
}
