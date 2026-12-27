import { awaitDeviceApproval } from './access-receipt.js'
/**
 * Remote assistance on this computer, as UU or ToDesk offer it: a device code that follows this installation, a
 * temporary password made here (the Server keeps only a verifier; a used one is replaced at once), one-time invites
 * for someone or for an Agent, and who is assisting now. With "confirm each connection" on, a request waits for the
 * person here to allow it. Works signed in to an account or, signed in to none, as a guest.
 */
import { randomBytes, randomInt } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'
export const newPassword = () => Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')
/** 123 456 789: read out loud in threes. */
export const formatCode = code => String(code ?? '').replace(/^(\d{3})(\d{3})(\d{3})$/, '$1 $2 $3')

/** What an invite or the device code may allow, by name (§10.3: default full open permissions, one-click elevate/end on banner). */
export const PRESETS = {
  assist: { mode: 'control', files: true, commands: true, agents: true },
  view: { mode: 'view', files: false, commands: false, agents: false },
  ai: { mode: 'control', files: true, commands: true, agents: true },
}
export const DEFAULT_ASSIST_TTL_MS = 2 * 60 * 60_000 // 2 hours default (§10.3)
export const permissionsOf = value => value?.mode === 'control'
  ? { mode: 'control', files: value.files === true, commands: value.commands === true, agents: value.agents === true }
  : { mode: 'view', files: false, commands: false, agents: false }

const TEXT = {
  ASSIST_INVITE_LIMIT_REACHED: '未使用的协助邀请已有 20 个，请先作废不用的',
  ASSIST_INVITE_NOT_FOUND: '这个邀请已经用过或不存在',
  ASSIST_SESSION_NOT_FOUND: '这次协助已经结束',
  ASSIST_REQUEST_NOT_FOUND: '这个连接请求已经过期',
  ASSIST_MACHINE_NOT_CLAIMED: '设备码还没有准备好，请稍后再试',
  ASSIST_UNSUPPORTED: '这台电脑暂不支持远程协助',
  RATE_LIMITED: '操作太频繁，请稍后再试',
  INVALID_MESSAGE: '填写的内容不符合要求',
  METHOD_NOT_FOUND: 'Remote 服务需要更新后才能使用远程协助',
}
const message = error => TEXT[error?.code] ?? error?.message ?? String(error)

/**
 * @param {{ home: string, server: () => string | undefined, token: () => Promise<string>, log?: (line: string) => void,
 *           fetch?: typeof fetch, onChange?: (status: object) => void, now?: () => number }} options
 */
export function createAssistHost({ home, server, token, log = () => {}, fetch: request = fetch, onChange = () => {}, now = Date.now }) {
  const dir = join(home, 'assist'), machineFile = join(dir, 'machine.json'), passwordFile = join(dir, 'password.json')
  /** The Server's state of this computer (GET /api/v1/assist/machine), and whether the Server has assistance at all. */
  let view, available, problem, generation = 0, running = false, refreshedAt = 0, refreshing
  /** The page open in the device window follows changes too. */
  const listeners = new Set()
  function subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) }
  function changed() { const state = status(); onChange(state); for (const listener of listeners) listener(state) }
  const read = file => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return undefined } }
  const write = (file, value) => { mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileAtomic(file, JSON.stringify(value) + '\n', 0o600) }

  /** This installation's secret, which the device code follows (kept when signing in or out). */
  function machineSecret(fresh = false) {
    const saved = read(machineFile)
    if (!fresh && typeof saved?.secret === 'string' && /^[A-Za-z0-9_-]{43}$/.test(saved.secret)) return saved.secret
    const secret = randomBytes(32).toString('base64url')
    write(machineFile, { v: 1, secret })
    return secret
  }
  /** The temporary password shown here, for this Server. */
  function localPassword() {
    const saved = read(passwordFile)
    // Not connected yet (server() is undefined): no password, and none read from a missing file either.
    return saved && saved.server === server() && typeof saved.password === 'string' ? saved : undefined
  }

  async function call(path, { method = 'GET', body, timeoutMs = 10_000, signal, desktop = false } = {}) {
    const origin = server()
    if (!origin) throw Object.assign(new Error('灵栖还没有连上 Remote'), { code: 'NOT_CONNECTED' })
    const response = await request(new URL(path, origin), { method,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${await token()}`, ...(desktop ? { 'x-linxiq-ui': '1' } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw Object.assign(new Error(data?.error?.message ?? `HTTP ${response.status}`), { code: data?.error?.code, status: response.status })
    const active = generation
    return awaitDeviceApproval(data, (verb, path, next) => {
      if (server() !== origin || generation !== active) throw Object.assign(new Error('账号已切换'), { code: 'ACCESS_CHANGED' })
      return call(path, { method: verb, body: next, signal, timeoutMs: 30_000 })
    }, { signal, onPending: () => log('assist: 这项协助权限等待账号邮箱批准') })
  }

  function status() {
    const local = localPassword()
    return {
      available: available === true, ...(available === false ? { unsupported: true } : {}),
      ...(view ? {
        code: view.code, codeText: formatCode(view.code), enabled: view.enabled, confirm: view.confirm, permissions: view.permissions,
        password: { state: view.password?.state ?? 'none', ready: view.password?.state === 'set' && local?.setAt === view.password.setAt },
        invites: view.invites ?? [], sessions: view.sessions ?? [], ...(view.request && view.request.expiresAt > now() ? { request: view.request } : {}),
      } : {}),
      ...(problem ? { error: problem } : {}),
    }
  }
  function accept(next) {
    view = next; available = true; problem = undefined; refreshedAt = now()
    changed()
  }

  async function put(password) {
    const next = await call('/api/v1/assist/machine/password', { method: 'PUT', body: { password } })
    write(passwordFile, { server: server(), password, setAt: next.password.setAt })
    accept(next)
    log('assist: a new temporary password is set')
  }
  /**
   * The Server's password is the one shown here: a used one is replaced, one the Server lost is set again. A computer
   * that never showed its password (nobody opened 远程协助) has none: the device code alone lets nobody in.
   */
  async function syncPassword() {
    const local = localPassword()
    if (!view || !local) return
    // Do not silently mint another password after the authorised one was used or replaced.
    if (view.password?.state !== 'set' || view.password.setAt !== local.setAt) return
  }

  async function claim() {
    try {
      accept(await call('/api/v1/assist/machine', { method: 'POST', body: { machineSecret: machineSecret() } }))
    } catch (error) {
      // Another computer online holds this secret (an installation copied with its files): this one takes a code of its own.
      if (error.code !== 'ASSIST_MACHINE_CONFLICT') throw error
      log('assist: another computer holds this device code (a copied installation); taking a new one')
      accept(await call('/api/v1/assist/machine', { method: 'POST', body: { machineSecret: machineSecret(true) } }))
    }
  }

  /** While "confirm each connection" is on, the Server is asked (a long poll) for requests to allow. */
  async function watch(current) {
    let backoff = 1000
    while (running && generation === current && view?.confirm) {
      const asked = now()
      try {
        const next = await call(`/api/v1/assist/machine?version=${view.version}&wait=25000`, { timeoutMs: 35_000 })
        if (!running || generation !== current) return
        const fresh = next.request?.id && next.request.id !== view.request?.id
        accept(next)
        if (fresh) log(`assist: ${next.request.controller?.name ?? 'someone'} asks to connect`)
        await syncPassword()
        backoff = 1000
        // A Server that answers at once (it does not wait) is asked at most once a second.
        const quick = 1000 - (now() - asked)
        if (quick > 0) await new Promise(resolve => setTimeout(resolve, quick).unref?.())
      } catch (error) {
        if (!running || generation !== current) return
        await new Promise(resolve => setTimeout(resolve, backoff).unref?.())
        backoff = Math.min(backoff * 2, 30_000)
      }
    }
  }

  async function start() {
    running = true
    const current = ++generation
    for (let attempt = 0; running && generation === current; attempt++) {
      try {
        await claim()
        await syncPassword()
        void watch(current)
        return
      } catch (error) {
        // An earlier Server has no assistance: say so, and do not ask again until the next start.
        if (error.status === 404 && (error.code === 'METHOD_NOT_FOUND' || error.code === undefined)) { available = false; changed(); return }
        problem = message(error); changed()
        log(`assist: ${error.message}`)
        await new Promise(resolve => setTimeout(resolve, Math.min(60_000, 2000 * 2 ** attempt)).unref?.())
      }
    }
  }
  function stop() { running = false; generation++; view = undefined; available = undefined; problem = undefined; changed() }

  /** Read the Server's state again (at most every few seconds unless forced), and fix the password if it was used. */
  async function refresh(force = false) {
    if (!running || available !== true) return status()
    if (refreshing) { await refreshing; if (!force) return status() }
    if (!force && now() - refreshedAt < 5000) return status()
    refreshing = (async () => {
      try { accept(await call('/api/v1/assist/machine')); await syncPassword() }
      catch (error) { problem = message(error); changed() }
    })()
    try { await refreshing } finally { refreshing = undefined }
    return status()
  }

  const ready = () => { if (!running || available !== true || !view) throw new Error(available === false ? TEXT.METHOD_NOT_FOUND : '远程协助还在准备，请稍后再试') }
  const actions = {
    /** The assistance page opened: this computer shows a password from now on. */
    async show() { ready(); if (!localPassword()) await put(newPassword()); else await syncPassword(); return status() },
    async rotate() { ready(); await put(newPassword()); return status() },
    async settings(patch, desktop = false) {
      ready()
      const body = {}
      if (typeof patch?.enabled === 'boolean') body.enabled = patch.enabled
      if (typeof patch?.confirm === 'boolean') body.confirm = patch.confirm
      if (patch?.permissions) body.permissions = permissionsOf(patch.permissions)
      const wasWatching = view.confirm
      accept(await call('/api/v1/assist/machine/settings', { method: 'PATCH', body, desktop }))
      if (view.confirm && !wasWatching) void watch(generation)
      return status()
    },
    async invite({ permissions, preset, recipient, redeemMinutes = 60, sessionMinutes = 120 } = {}) {
      ready()
      const body = { permissions: permissionsOf(permissions ?? PRESETS[preset] ?? PRESETS.assist), redeemMinutes, sessionMinutes,
        ...(typeof recipient === 'string' && recipient.trim() ? { recipient: recipient.trim() } : {}) }
      const created = await call('/api/v1/assist/invites', { method: 'POST', body, desktop: true })
      await refresh(true)
      return created
    },
    async withdraw({ id }) { ready(); await call(`/api/v1/assist/invites/${encodeURIComponent(String(id))}`, { method: 'DELETE' }); return refresh(true) },
    /** End one assistance, or all of them. */
    async end({ grantId } = {}) {
      if (!running || available !== true) return { ended: 0 }
      const result = await call('/api/v1/assist/sessions/end', { method: 'POST', body: grantId ? { grantId } : {} })
      await refresh(true)
      return { ended: result.count ?? 0 }
    },
    /** This assistance may do more, as the person here just allowed: 'agents', 'commands'. */
    async widen({ grantId, add }) {
      ready()
      try { await call(`/api/v1/assist/sessions/${encodeURIComponent(String(grantId))}`, { method: 'PATCH', body: { add }, desktop: true }) }
      finally { await refresh(true) }
    },
    async decide({ requestId, allow }) {
      ready()
      try { await call(`/api/v1/assist/requests/${encodeURIComponent(String(requestId))}`, { method: 'POST', body: { allow: allow === true } }) }
      finally { await refresh(true) }
      return status()
    },
  }

  /** The 远程协助 page of the device window (desktop-window.js pages): open(send) → { handle, refresh }. */
  const page = {
    open(send) {
      let busy = null, notice, error, created
      const publish = () => send({ type: 'state', ...status(), passwordText: localPassword()?.password ?? '', busy, notice, error,
        ...(created ? { created } : {}) })
      const off = subscribe(publish)
      async function run(task, done) {
        busy = '正在处理…'; notice = error = undefined; publish()
        try { const result = await task(); notice = typeof done === 'function' ? done(result) : done }
        catch (problem) { error = message(problem) }
        finally { busy = null; publish() }
      }
      void (async () => { try { await actions.show() } catch (problem) { if (running && available !== false) error = message(problem) } publish() })()
      return {
        async handle(m) {
          if (m?.type === 'refresh') { await refresh(true); publish(); return }
          if (m?.type === 'dismiss') { created = undefined; publish(); return }
          if (busy) return
          if (m?.type === 'rotate') return run(() => actions.rotate(), '已换成新的临时密码')
          if (m?.type === 'settings') return run(() => actions.settings(m, true), '已保存')
          if (m?.type === 'invite') return run(async () => { created = await actions.invite(m) }, '已生成一次性协助码，发给对方即可')
          if (m?.type === 'withdraw') return run(() => actions.withdraw(m), '已作废')
          if (m?.type === 'end') return run(() => actions.end(m), result => result.ended ? '协助已结束' : '没有进行中的协助')
          if (m?.type === 'decide') return run(() => actions.decide(m), m.allow ? '已允许连接' : '已拒绝')
        },
        async refresh() { await refresh(false); publish() },
        close: off,
      }
    },
  }

  return { start, stop, refresh, status, password: () => localPassword()?.password, machineSecret: () => machineSecret(), actions, page, subscribe }
}
