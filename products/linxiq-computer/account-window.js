/**
 * The account window (linxiq-view signin): sign in, sign up and reset a forgotten password with the
 * Remote account, or see the signed-in account and sign out. The tray asks the runtime for it over the
 * control pipe (`signin`); the window only collects what the person types, and every request to the
 * Remote server and the sign-in itself happen here.
 *
 *   window → runtime   { type: "login", account, password, server?, name? }
 *                      { type: "code", purpose: "signup" | "reset", email, server? }
 *                      { type: "signup", email, password, code? , invite?, server?, name? }
 *                      { type: "reset", email, code, password, server?, name? }
 *                      { type: "logout" }
 *   runtime → window   { type: "init", signedIn, account?, server, name, methods: { signup, passwordReset }, page? }
 *                      { type: "sent", resendAfterSeconds }   { type: "error", message }   { type: "done", text }
 *
 * Signing up and resetting end in an ordinary sign-in with the new password, so this computer joins the
 * account as a device either way. Passwords never leave this process except to the Remote server.
 */
import { desktopSpawn } from '../../core/shared/desktop-spawn.js'
import { createInterface } from 'node:readline'
import { viewBinary, viewEnvironment } from './viewer.js'

const TEXT = {
  AUTH_INVALID: '账号或密码不正确',
  EMAIL_CODE_INVALID: '验证码不正确或已过期',
  REQUEST_CONFLICT: '这个邮箱已经注册过了，请直接登录',
  INVITE_INVALID: '邀请码无效或已用过',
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
 *           logout: () => Promise<object>, signedIn: () => boolean, account?: () => string | undefined, log?: (line: string) => void, fetch?: typeof fetch }} options
 */
export function createAccountWindow({ settings, defaults, login, logout, signedIn, fixedServer, account: currentAccount = () => undefined, log = () => {}, fetch: request = fetch }) {
  let current = null

  async function api(server, path, body) {
    const response = await request(new URL(path, server), body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw Object.assign(new Error(data?.error?.message ?? `HTTP ${response.status}`), { code: data?.error?.code })
    return data
  }

  /**
   * `page: "signup" | "reset"` opens on that page instead of sign-in. Answers once the window is up; a window that
   * cannot start (no graphics, a missing library) is an error, and the tray then opens a console sign-in instead.
   */
  async function open({ page } = {}) {
    if (current && current.exitCode === null) { current.stdin.write(JSON.stringify({ type: 'focus' }) + '\n'); return { opened: false } }
    const binary = viewBinary()
    if (!binary) throw new Error('没有找到窗口程序 linxiq-view')
    const child = desktopSpawn(binary, ['signin'], { stdio: ['pipe', 'pipe', 'pipe'], env: viewEnvironment(), windowsHide: false })
    current = child
    let ready, failed
    const started = new Promise((resolve, reject) => { ready = resolve; failed = reject })
    // Up to 10 s for the first frame; a slow start (a busy computer) is taken as started.
    const slow = setTimeout(() => ready(), 10_000)
    const send = value => { if (child.exitCode === null && !child.stdin.destroyed) child.stdin.write(JSON.stringify(value) + '\n') }
    child.stdin.on('error', () => {})
    child.stderr.on('data', chunk => log(`account window: ${String(chunk).trim()}`))
    child.on('error', error => { log(`account window: could not start: ${error.message}`); failed(new Error(`登录窗口没能启动：${error.message}`)) })
    child.on('exit', (code, signal) => {
      if (current === child) current = null
      // 0xC0000135: Windows did not find a library the window needs.
      const why = code === 3221225781 ? '缺少运行所需的库' : `退出码 ${code ?? signal}`
      if (code !== 0) log(`account window: exited (${code === null ? signal : `code ${code}`})`)
      failed(new Error(`登录窗口没能启动（${why}）`))
    })
    started.finally(() => clearTimeout(slow)).catch(() => {})
    const now = settings() ?? {}, fallback = defaults()
    const server = fixedServer || now.server || fallback.server
    const init = methods => send({ type: 'init', signedIn: signedIn(), ...(['signup', 'reset'].includes(page) ? { page } : {}), ...((currentAccount() ?? now.account) ? { account: currentAccount() ?? now.account } : {}), server, name: now.name || fallback.name, methods })
    api(server, '/api/v1/auth/methods').then(init, () => init({ signup: 'invite+password', passwordReset: false }))

    let busy = false
    createInterface({ input: child.stdout }).on('line', async line => {
      let m
      try { m = JSON.parse(line) } catch { return }
      if (m.type === 'ready') { ready(); return }
      if (busy || !['login', 'code', 'signup', 'reset', 'logout'].includes(m.type)) return
      busy = true
      const target = typeof m.server === 'string' && m.server.trim() ? m.server.trim() : server
      const name = typeof m.name === 'string' && m.name.trim() ? m.name.trim() : (settings()?.name || fallback.name)
      try {
        if (fixedServer && m.type !== 'logout' && new URL(target).origin !== fixedServer) {
          throw new Error('联调版只连接安装包指定的 Remote 地址')
        }
        if (m.type === 'code') {
          const sent = await api(target, '/api/v1/auth/email-code', { purpose: m.purpose, email: m.email })
          send({ type: 'sent', resendAfterSeconds: sent.resendAfterSeconds ?? 60 })
        } else if (m.type === 'logout') {
          const result = await logout()
          send({ type: 'done', text: result?.warning ?? '已退出登录' })
        } else {
          if (m.type === 'signup') await api(target, '/api/v1/auth/signup', m.invite ? { invite: m.invite, email: m.email, password: m.password } : { email: m.email, code: m.code, password: m.password })
          if (m.type === 'reset') await api(target, '/api/v1/auth/password-reset', { email: m.email, code: m.code, newPassword: m.password })
          const account = m.type === 'login' ? m.account : m.email
          const result = await login({ account, password: m.password, server: target, name })
          log(`account window: signed in as ${result.account}`)
          send({ type: 'done', text: `已登录 ${result.account}` })
        }
      } catch (error) {
        send({ type: 'error', message: message(error) })
      } finally { busy = false }
    })
    await started
    return { opened: true }
  }

  return { open, close: () => current?.kill() }
}
