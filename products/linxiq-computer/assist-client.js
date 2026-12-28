/**
 * Connecting to someone else's computer for temporary assistance (Linxiq 1.0 §10), from this computer's controller:
 * redeem a link token (`lxq_ast_…` or a `/assist/<token>` link), a 9-digit device code + 6-character temporary password,
 * or an invite token with POST /api/v1/assist/redeem. Redeem binds `helper_user_id` (and this controller's device id when
 * authenticated with its DeviceToken), after which GET /api/v1/devices?assist=1 lists the target with `assistGrant` and
 * native `link` connects to it. Helpers must be signed into a Linxiq account (guests cannot redeem).
 */
const DEVICE_CODE = /^[1-9]\d{8}$/
const INVITE_CODE = /^[a-hjkmnp-z2-9]{5}(?:-[a-hjkmnp-z2-9]{5}){3}$/
const PASSWORD = /^[a-z0-9]{6}$/
const LINK_TOKEN = /^lxq_ast_[A-Za-z0-9_-]{16,64}$/

const TEXT = {
  AUTH_REQUIRED: '请先用灵栖账号登录这台电脑再协助别人（临时协助需要登录账号）',
  AUTH_INVALID: '登录状态已失效，请重新登录后再试',
  ASSIST_NOT_FOUND: '设备码、密码或协助链接不对，或者这个邀请已经失效',
  ASSIST_CREDENTIALS_INVALID: '设备码、密码或协助链接不对，或者这个邀请已经失效',
  ASSIST_EXPIRED: '这次协助已经过期，请让对方重新生成协助码或链接',
  ASSIST_DENIED: '对方不允许这次协助，或者该协助已被其他人领取',
  DEVICE_NOT_FOUND: '对方的电脑不在线或已被删除，暂时无法协助',
  ASSIST_HOST_OFFLINE: '对方电脑不在线',
  ASSIST_SELF: '这是你自己账号里的电脑，直接在设备列表里打开即可',
  ASSIST_BUSY: '对方正在处理另一个连接请求，请稍后再试',
  ASSIST_DECLINED: '对方拒绝了这次连接',
  ASSIST_SESSION_NOT_FOUND: '这次协助已经结束',
  RATE_LIMITED: '尝试次数太多，请稍后再试',
  INVALID_REQUEST: '协助码或参数格式不对：需要 9 位设备码加 6 位临时密码，或一个协助链接',
  INVALID_MESSAGE: '设备码是 9 位数字，临时密码是 6 位字母或数字',
  METHOD_NOT_FOUND: 'Remote 服务需要更新后才能使用远程协助',
  CONTROL_NOT_ALLOWED: '这台电脑没有主控权，不能去协助别人。要用的话，请本人在灵栖的设备页给它打开主控',
}
export const assistMessage = error => TEXT[error?.code] ?? error?.message ?? String(error)

/** Extracts `lxq_ast_…` from a full https link or `/assist/<token>` path when present. */
export function assistTokenFromInput(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return undefined
  const fromPath = text.match(/(?:^|\/assist\/)([A-Za-z0-9_-]{6,128})(?:[?#].*)?$/)
  if (fromPath && (text.includes('/assist/') || text.startsWith('assist/'))) return fromPath[1]
  if (LINK_TOKEN.test(text)) return text
  return undefined
}

/**
 * What the person or Agent supplied: a device code (spaces and dashes ok) with its 6-character temporary password,
 * an `lxq_ast_…` link token or `/assist/<token>` URL, or a legacy 4-group one-time invite code.
 * Returns a body safe for 1.0's strict redeem schema.
 */
export function assistCredentials(code, password) {
  // A link token / URL needs no password.
  const token = assistTokenFromInput(code)
  if (token) return { token }

  const text = String(code ?? '').trim().toLowerCase()
  const digits = text.replace(/[\s-]/g, '')
  if (DEVICE_CODE.test(digits)) {
    const secret = String(password ?? '').trim().toLowerCase()
    if (!PASSWORD.test(secret)) throw Object.assign(new Error('请填写对方屏幕上的 6 位临时密码'), { code: 'INVALID_MESSAGE' })
    return { deviceCode: digits, tempPassword: secret }
  }
  const compact = String(code ?? '').trim().replace(/\s+/g, '').toLowerCase()
  if (INVITE_CODE.test(compact)) return { token: compact }
  throw Object.assign(new Error('请填写 9 位设备码（加临时密码），或者对方发来的协助链接（lxq_ast_…）'), { code: 'INVALID_MESSAGE' })
}

/** Builds a strict-schema redeem payload: never forwards unknown keys (e.g. inviteId) to the server. */
function redeemBody(credentials = {}, { controllerKind, controllerName } = {}) {
  const source = { ...(credentials ?? {}) }
  if (source.inviteId !== undefined && source.token === undefined && source.invite === undefined) source.token = String(source.inviteId)
  if (source.deviceCode !== undefined || source.code !== undefined) {
    const dc = String(source.deviceCode ?? source.code ?? '').replace(/[\s-]/g, '')
    if (/^\d{9}$/.test(dc)) {
      const pw = String(source.tempPassword ?? source.password ?? '').trim().toLowerCase()
      const body = { deviceCode: dc, tempPassword: pw }
      if (controllerKind === 'agent' || controllerKind === 'person') body.controllerKind = controllerKind
      if (typeof controllerName === 'string' && controllerName.trim()) body.controllerName = controllerName.trim().slice(0, 128)
      return body
    }
  }
  const token = source.token ?? source.invite ?? (typeof source.code === 'string' ? source.code.trim() : undefined)
  if (typeof token === 'string' && token) {
    const body = { token }
    if (controllerKind === 'agent' || controllerKind === 'person') body.controllerKind = controllerKind
    if (typeof controllerName === 'string' && controllerName.trim()) body.controllerName = controllerName.trim().slice(0, 128)
    return body
  }
  if (source.tempPassword !== undefined || source.password !== undefined) {
    const body = { deviceCode: String(source.deviceCode ?? '').replace(/[\s-]/g, ''), tempPassword: String(source.tempPassword ?? source.password).trim().toLowerCase() }
    if (controllerKind) body.controllerKind = controllerKind
    if (controllerName) body.controllerName = String(controllerName).slice(0, 128)
    return body
  }
  throw Object.assign(new Error(TEXT.INVALID_REQUEST), { code: 'INVALID_REQUEST' })
}

async function call(link, path, { method = 'GET', body, timeoutMs = 10_000, signal, fetch: request = globalThis.fetch } = {}) {
  const send = async accessToken => {
    const response = await request(new URL(path, link.api.baseUrl), { method,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${accessToken}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { response, data: await response.json().catch(() => ({})) }
  }
  const credentials = await link.api.authenticate()
  let { response, data } = await send(credentials.accessToken)
  // This controller's access token was refused (not the code): refreshed once where supported.
  if (response.status === 401 && ['AUTH_INVALID', 'TOKEN_EXPIRED'].includes(data?.error?.code) && typeof link.api.refreshCredentials === 'function') {
    ({ response, data } = await send((await link.api.refreshCredentials(credentials.accessToken)).accessToken))
  }
  if (!response.ok) {
    const code = data?.error?.code
    throw Object.assign(new Error(TEXT[code] ?? data?.error?.message ?? `HTTP ${response.status}`), { code, status: response.status })
  }
  return { status: response.status, data }
}

/**
 * Redeems an assist grant for this controller (1.0 `POST /api/v1/assist/redeem` binds helper_user_id immediately).
 * controllerKind `'agent'` (with controllerName = agent label) is used when an Agent calls; desktop person uses `'person'`.
 */
export async function redeemAssist(link, credentials, { controllerKind, controllerName, signal, onWaiting, fetch } = {}) {
  const body = redeemBody(credentials, { controllerKind, controllerName })
  let { status, data } = await call(link, '/api/v1/assist/redeem', { method: 'POST', body, signal, fetch })
  // Legacy servers that queued an owner-confirmation request (1.0 redeems synchronously and returns status 'active').
  while (status === 202 || data.status === 'awaiting') {
    if (!data.requestId) throw Object.assign(new Error(TEXT.ASSIST_DECLINED), { code: 'ASSIST_DECLINED' })
    onWaiting?.(data.expiresAt)
    ;({ status, data } = await call(link, `/api/v1/assist/requests/${encodeURIComponent(data.requestId)}?wait=25000`, { timeoutMs: 35_000, signal, fetch }))
    if (data.status === 'declined') throw Object.assign(new Error(TEXT.ASSIST_DECLINED), { code: 'ASSIST_DECLINED' })
    if (data.status === 'expired') throw Object.assign(new Error(TEXT.ASSIST_EXPIRED), { code: 'ASSIST_EXPIRED' })
    if (data.status !== 'awaiting' && data.status !== 'active') throw new Error(`Unexpected assistance state ${data.status}`)
    if (data.status === 'awaiting') status = 202
    else status = 200
  }
  const device = data.device ?? (data.grant ? { deviceId: data.grant.targetDeviceId, name: data.targetDeviceName ?? data.grant.targetDeviceId } : undefined)
  if (data.status !== 'active' || typeof device?.deviceId !== 'string') throw new Error('Remote returned an invalid assistance')
  // Clear the device list cache so GET /api/v1/devices?assist=1 is read again with the new assistGrant.
  try { link.cache = undefined } catch { /* ignore */ }
  const grantId = data.grantId ?? data.grant?.id
  return {
    grantId,
    device: { deviceId: device.deviceId, name: device.name ?? data.targetDeviceName ?? device.deviceId, ...(device.platform ? { platform: device.platform } : {}) },
    permissions: data.permissions ?? data.grant?.permissions ?? {},
    endsAt: data.endsAt ?? data.expiresAt ?? data.grant?.expiresAt,
    expiresAt: data.expiresAt ?? data.endsAt ?? data.grant?.expiresAt,
    source: data.source ?? (data.grant?.grantType === 'link' ? 'invite' : 'password'),
    ...(data.wsTicket ? { wsTicket: data.wsTicket } : {}),
    ...(data.targetDeviceIdentityPubkey ? { targetDeviceIdentityPubkey: data.targetDeviceIdentityPubkey } : {}),
    targetDeviceName: data.targetDeviceName ?? device.name,
    controller: { kind: controllerKind === 'agent' ? 'agent' : 'person', name: (controllerName || '').slice(0, 128) },
  }
}

/** Invites made for this account: 1.0 removed recipient-bound invites, so there are none to fetch. */
export async function incomingInvites(_link, _options = {}) {
  return []
}

/**
 * Ends an assistance from the helper's side (POST /api/v1/assist/grants/:id/leave).
 * For link grants the server unbinds and revokes; for device_code grants it unbinds this helper so the code stays valid
 * for its remaining TTL. Both push kick_assist to terminate data-plane sessions immediately.
 */
export async function endAssist(link, grantId, { fetch } = {}) {
  const id = String(grantId ?? '').trim()
  if (!id) throw Object.assign(new Error('要指明结束哪一次协助（grantId）'), { code: 'INVALID_REQUEST' })
  try {
    await call(link, `/api/v1/assist/grants/${encodeURIComponent(id)}/leave`, { method: 'POST', body: {}, fetch })
  } catch (error) {
    // Already ended on 1.0: nothing left to do. Missing route on an older Remote: legacy end endpoint.
    if (error.code === 'ASSIST_NOT_FOUND') return undefined
    if (error.code === 'METHOD_NOT_FOUND' || (error.status === 404 && !error.code)) {
      await call(link, '/api/v1/assist/sessions/end', { method: 'POST', body: { grantId: id }, fetch }).catch(() => {})
      try { link.cache = undefined } catch { /* ignore */ }
      return undefined
    }
    throw error
  }
  try { link.cache = undefined } catch { /* ignore */ }
}
