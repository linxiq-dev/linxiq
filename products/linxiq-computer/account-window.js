/** The device panel starts a browser pairing or signs this computer out. */
import { setTimeout as delay } from 'node:timers/promises'
import { createCompanyShareEditor } from './company-share.js'

// The native account panel hands its share form to the company's window for the additional choices.
let editor
export function companyShareWindow(options) {
  const current = editor = createCompanyShareEditor(options)
  return () => { if (editor === current) editor = undefined; current.close() }
}
export const editCompanyShare = (given, read) => editor ? editor.edit(given, read) : given.permissions

const TEXT = {
  DEVICE_LOGIN_REJECTED: '配对未获批准，请重新发起。',
  DEVICE_LOGIN_EXPIRED: '配对已过期，请重新发起。',
  DEVICE_LOGIN_CONSUMED: '这次配对已使用，请重新发起。',
  DEVICE_LOGIN_FAILED: '设备未能加入账号，请重新发起配对。',
  METHOD_NOT_FOUND: '这个服务器尚不支持网页授权，请更新服务器。',
  PEER_IDENTITY_MISMATCH: '这个设备身份已登记在其他账号下。',
  RATE_LIMITED: '操作太频繁，请稍后再试。',
}
const message = error => TEXT[error?.code] ?? error?.message ?? String(error)

/**
 * @param {{ settings: () => object, defaults: () => { server: string, name: string },
 *           loginBrowser: (request: object) => Promise<object>, logout: () => Promise<object>, signedIn: () => boolean,
 *           fixedServer?: string, account?: () => string | undefined, signed?: () => void }} options
 */
export function createAccountPage({ settings, defaults, loginBrowser, logout, signedIn, fixedServer, account: currentAccount = () => undefined, signed = () => {} }) {
  let busy = false, active, joining

  function open(send) {
    const fallback = defaults()
    function init() {
      const latest = settings() ?? {}
      const account = currentAccount() ?? latest.account
      const server = fixedServer || latest.server || fallback.server
      send({ type: 'init', signedIn: signedIn(), ...(account ? { account } : {}), server,
        name: latest.name || fallback.name, serverEditable: !fixedServer, busy,
        joining: Boolean(joining), ...(joining?.code ? { code: joining.code } : {}) })
    }
    const panel = { init, send }
    active = panel
    init()

    async function handle(m) {
      if (active !== panel) return
      if (m?.type === 'cancel-join') { joining?.controller.abort(new Error('已取消配对')); return }
      if (busy || !['login-browser', 'logout'].includes(m?.type)) return
      busy = true
      let result, error
      try {
        if (m.type === 'logout') result = await logout()
        else {
          const latest = settings() ?? {}
          const server = typeof m.server === 'string' && m.server.trim() ? m.server.trim() : fixedServer || latest.server || fallback.server
          const name = typeof m.name === 'string' && m.name.trim() ? m.name.trim() : latest.name || fallback.name
          if (fixedServer && new URL(server).origin !== fixedServer) throw new Error('联调版只连接安装包指定的 Remote 地址')
          const attempt = joining = { controller: new AbortController() }
          result = await loginBrowser({ server, name, signal: attempt.controller.signal, onCode: code => {
            if (attempt.controller.signal.aborted) return
            attempt.code = code
            active?.send({ type: 'joining', code })
          } })
        }
      } catch (failure) { error = message(failure) }
      finally { busy = false; joining = undefined }
      if (error !== undefined) active?.send({ type: 'error', message: error })
      else {
        active?.init()
        if (m.type === 'logout') active?.send({ type: 'done', text: result?.warning ?? '已退出登录' })
        else {
          active?.send({ type: 'done', text: `已加入 ${result.account}` })
          signed()
        }
      }
    }
    return { handle, close: () => { if (active === panel) active = undefined } }
  }

  return { open }
}

const pairingError = (code, text) => Object.assign(new Error(text), { code })

/** Pair a host through the browser. Pending requests (including after the web asks for an email) never return credentials. */
export async function pairHostInBrowser({ endpoint, device, renewDevice, announce, signal, email }) {
  const request = async (path, { method = 'GET', payload, token } = {}) => {
    const timeout = AbortSignal.timeout(35_000)
    const response = await fetch(new URL(path, endpoint), { method, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { ...(payload ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(payload ? { body: JSON.stringify(payload) } : {}) })
    const data = await response.json().catch(() => null)
    if (!response.ok) throw pairingError(data?.error?.code ?? (response.status === 404 ? 'METHOD_NOT_FOUND' : 'DEVICE_LOGIN_FAILED'), `Remote 请求失败（HTTP ${response.status}）`)
    return data
  }
  // Unified sign-in: the Server's OAuth device authorization (RFC 8628) when its metadata names one;
  // its own /api/v1/auth/device-login otherwise.
  const form = async (path, fields) => {
    const timeout = AbortSignal.timeout(35_000)
    const response = await fetch(path, { method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) })
    return { status: response.status, data: (await response.json().catch(() => null)) ?? {} }
  }
  const ownUrl = value => {
    try {
      const url = typeof value === 'string' ? new URL(value) : undefined
      if (url?.origin === endpoint.origin && url.protocol === endpoint.protocol && !url.username && !url.password) return url
    } catch {}
  }
  const metadata = await request('/.well-known/oauth-authorization-server').catch(() => undefined)
  signal?.throwIfAborted()
  const deviceEndpoint = ownUrl(metadata?.device_authorization_endpoint), tokenEndpoint = ownUrl(metadata?.token_endpoint)
  const oauth = deviceEndpoint && tokenEndpoint ? { device: deviceEndpoint, token: tokenEndpoint } : undefined
  const begin = async descriptor => {
    if (!oauth) return request('/api/v1/auth/device-login', { method: 'POST', payload: { v: 1, hostJoin: true, device: descriptor, ...(email ? { email } : {}) } })
    // Only the CLI may supply a login hint to mail the link, not the native account panel.
    const { status, data } = await form(oauth.device, { client_id: 'linxiq', device: JSON.stringify(descriptor), ...(email ? { login_hint: email } : {}) })
    if (status !== 200) throw pairingError(data.error_description === 'DEVICE_REVOKED' ? 'DEVICE_REVOKED' : data.error === 'slow_down' ? 'RATE_LIMITED' : 'DEVICE_LOGIN_FAILED', `Remote 无法创建配对请求（HTTP ${status}）`)
    return { requestId: String(data.device_code ?? '').split('.')[0], code: data.user_code, pollToken: data.device_code,
      verificationUrl: data.verification_uri_complete, emailSent: data.email_sent,
      expiresAt: typeof data.expires_in === 'number' ? Date.now() + data.expires_in * 1000 : undefined, interval: data.interval }
  }
  let initial
  try { initial = await begin(device) }
  catch (error) {
    if (error.code !== 'DEVICE_REVOKED') throw error
    signal?.throwIfAborted()
    initial = await begin(await renewDevice())
  }
  const { requestId, code, pollToken, verificationUrl, emailSent, expiresAt, interval } = initial ?? {}
  const cancelToken = typeof pollToken === 'string' ? (oauth ? pollToken.split('.')[1] : pollToken) : undefined
  if (!/^[0-9a-f-]{36}$/.test(requestId) || !cancelToken) throw new Error('Remote 返回了无效的配对请求')
  const pollPath = `/api/v1/auth/device-login/${requestId}`
  try {
    signal?.throwIfAborted()
    const link = ownUrl(verificationUrl)
    if (typeof code !== 'string' || !/^\d{6}$/.test(code) || !link) throw new Error('Remote 返回了无效的配对请求')
    announce({ code, verificationUrl: link.href, emailed: emailSent === true, email })
    const deadline = Math.min(Date.now() + 10 * 60_000, Number.isFinite(expiresAt) ? expiresAt : Infinity)
    let waitMs = Number.isFinite(interval) && interval >= 1 && interval <= 60 ? interval * 1000 : 5000
    while (Date.now() < deadline) {
      signal?.throwIfAborted()
      const started = Date.now()
      let reply
      if (oauth) {
        const { status, data } = await form(oauth.token, { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: 'linxiq', device_code: pollToken, wait: '25' })
        if (data.error === 'slow_down') waitMs += 5000
        reply = status === 200 && !data.error ? { status: 'approved', tokens: data.tokens, account: data.account }
          : data.error === 'authorization_pending' || data.error === 'slow_down' || status >= 500 ? { status: 'pending' }
            : { status: data.error === 'access_denied' ? 'rejected' : data.error === 'expired_token' ? 'expired' : data.error_description === 'DEVICE_LOGIN_CONSUMED' ? 'consumed' : 'failed' }
      } else {
        try { reply = await request(`${pollPath}?wait=25000`, { token: pollToken }) }
        catch (error) { if (error.code === 'DEVICE_LOGIN_NOT_FOUND') reply = { status: 'expired' }; else throw error }
      }
      signal?.throwIfAborted()
      if (reply?.status === 'approved') {
        if (typeof reply.account !== 'string' || !reply.account.trim() || !reply.tokens) throw pairingError('DEVICE_LOGIN_FAILED', 'Remote 未返回批准的账号凭据')
        return { account: reply.account, tokens: reply.tokens }
      }
      if (reply?.status === 'rejected') throw pairingError('DEVICE_LOGIN_REJECTED', '配对未获批准，请重新发起')
      if (reply?.status === 'expired') break
      if (reply?.status === 'consumed') throw pairingError('DEVICE_LOGIN_CONSUMED', '这次配对已使用，请重新发起')
      if (reply?.status !== 'pending') throw pairingError(reply?.error === 'PEER_IDENTITY_MISMATCH' ? reply.error : 'DEVICE_LOGIN_FAILED', '设备未能加入账号，请重新发起配对')
      const pause = Math.min(waitMs - (Date.now() - started), deadline - Date.now())
      if (pause > 0) await delay(pause, undefined, { signal })
    }
    throw pairingError('DEVICE_LOGIN_EXPIRED', '配对已过期，请重新发起')
  } finally {
    // The device code is <request>.<poll secret>: the secret cancels it as the older poll token did.
    if (signal?.aborted) await fetch(new URL(pollPath, endpoint), {
      method: 'DELETE', redirect: 'error', headers: { authorization: `Bearer ${cancelToken}` }, signal: AbortSignal.timeout(4000),
    }).catch(() => {})
  }
}
