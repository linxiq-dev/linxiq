/** Account form providers for the device panel. Authentication stays in the runtime. */
const TEXT = {
  AUTH_INVALID: '账号或密码不正确',
  EMAIL_CODE_INVALID: '验证码不正确或已过期',
  REQUEST_CONFLICT: '这个邮箱已经注册过了，请直接登录',
  INVITE_INVALID: '邀请码无效或已用过',
  INVITE_SIGNUP_CLOSED: '现在可以直接用邮箱验证码注册，不再需要邀请码',
  RATE_LIMITED: '操作太频繁，请稍后再试',
  SIGNUP_CLOSED: '这个服务器暂不开放注册',
  EMAIL_UNAVAILABLE: '这个服务器还没有开通邮件验证码',
  ADMIN_PASSWORD_MANAGED: '管理员的密码不能在这里重设',
  ACCOUNT_DISABLED: '这个账号已停用',
  INVALID_MESSAGE: '请检查邮箱格式；密码至少 12 位',
  ALREADY_SIGNED_IN: '当前已登录，请先退出',
}
const message = error => TEXT[error?.code] ?? error?.message ?? String(error)

/**
 * @param {{ settings: () => object, defaults: () => { server: string, name: string }, login: (credentials: object) => Promise<object>,
 *           loginBrowser?: (request: object) => Promise<object>, logout: () => Promise<object>, signedIn: () => boolean,
 *           account?: () => string | undefined, log?: (line: string) => void, fetch?: typeof fetch }} options
 */
/**
 * protect(password): registers this computer's approval key right after a password login (Touch ID, Windows Hello), what
 * it says done; protectAvailable(): whether this computer has one (the page shows the choice).
 */
export function createAccountPage({ settings, defaults, login, loginBrowser, logout, signedIn, fixedServer, account: currentAccount = () => undefined, log = () => {}, fetch: request = fetch,
  protect, protectAvailable = () => false }) {
  let busy = false, active, joining

  async function api(server, path, body) {
    const response = await request(new URL(path, server), { signal: AbortSignal.timeout(8000), ...(body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw Object.assign(new Error(data?.error?.message ?? `HTTP ${response.status}`), { code: data?.error?.code })
    return data
  }

  function open(send, { page } = {}) {
    const fallback = defaults()
    const now = settings() ?? {}
    let server = fixedServer || now.server || fallback.server
    const fallbackMethods = { signup: 'invite+password', passwordReset: false }
    let methods = fallbackMethods
    function init(form) {
      const latest = settings() ?? {}
      const account = currentAccount() ?? latest.account
      server = fixedServer || latest.server || fallback.server
      send({ type: 'init', signedIn: signedIn(), ...(form ? { page: form } : {}),
        ...(account ? { account } : {}), server,
        name: latest.name || fallback.name, methods, busy, protectAvailable: protectAvailable() })
    }
    const panel = { init, send }
    active = panel
    api(server, '/api/v1/auth/methods').then(value => {
      methods = value
      init(page)
    }, () => init(page))

    async function handle(m) {
      if (m?.type === 'cancel-join') { joining?.abort(new Error('已取消授权登录')); return }
      if (busy || !['login', 'login-browser', 'code', 'signup', 'reset', 'logout'].includes(m?.type)) return
      busy = true
      const target = typeof m.server === 'string' && m.server.trim() ? m.server.trim() : server
      const name = typeof m.name === 'string' && m.name.trim() ? m.name.trim() : (settings()?.name || fallback.name)
      // Remote commands and files, ticked on the page by default; unticked, the computer turns them off after signing in.
      const remote = m.remote !== false
      try {
        if (fixedServer && m.type !== 'logout' && new URL(target).origin !== fixedServer) {
          throw new Error('联调版只连接安装包指定的 Remote 地址')
        }
        if (m.type === 'code') {
          const sent = await api(target, '/api/v1/auth/email-code', { purpose: m.purpose, email: m.email })
          active?.send({ type: 'sent', resendAfterSeconds: sent.resendAfterSeconds ?? 60 })
        } else if (m.type === 'logout') {
          const result = await logout()
          active?.init()
          active?.send({ type: 'done', text: result?.warning ?? '已退出登录' })
        } else if (m.type === 'login-browser' && loginBrowser) {
          joining = new AbortController()
          const result = await loginBrowser({ server: target, name, remote, signal: joining.signal, onCode: code => active?.send({
            type: 'joining', text: `确认码 ${code}。请在已登记的客户端批准，或者在打开的网页上发起确认。`,
          }) })
          active?.init()
          active?.send({ type: 'done', text: `已登录 ${result.account}` })
        } else {
          if (m.type === 'signup') await api(target, '/api/v1/auth/signup', m.invite ? { invite: m.invite, email: m.email, password: m.password } : { email: m.email, code: m.code, password: m.password })
          if (m.type === 'reset') await api(target, '/api/v1/auth/password-reset', { email: m.email, code: m.code, newPassword: m.password })
          const account = m.type === 'login' ? m.account : m.email
          const result = await login({ account, password: m.password, server: target, name, remote })
          log(`account page: signed in as ${result.account}`)
          // 用触控 ID / Windows Hello 保护账号, ticked: this computer's approval key registered with the password just typed.
          let protectedText = ''
          if (m.type === 'login' && m.protect === true && protect) {
            active?.send({ type: 'joining', text: '已登录，正在登记本人确认（会弹一次触控 ID 或 Windows Hello）…' })
            try { protectedText = `；${await protect(m.password)}` }
            catch (error) { protectedText = `；本人确认没有登记：${message(error)}（可以在「安全增强」里再登记）` }
          }
          active?.init()
          active?.send({ type: 'done', text: `已登录 ${result.account}${protectedText}` })
        }
      } catch (error) {
        active?.send({ type: 'error', message: message(error) })
      } finally { busy = false; joining = undefined }
    }
    return { handle, close: () => { if (active === panel) active = undefined } }
  }

  return { open }
}
