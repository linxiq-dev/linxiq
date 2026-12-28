import { awaitDeviceApproval } from './access-receipt.js'
/**
 * Temporary remote assistance on this computer (Linxiq 1.0 §10), backed by `/api/v1/assist/grants`:
 *   - A time-limited 9-digit device code + 6-character temporary password is a `device_code` grant created by
 *     POST /api/v1/assist/grants; its plaintext temporary password is returned only once, so this computer keeps it
 *     locally (0600) next to its grantId to display it while that grant is still active.
 *   - Share links are `link` grants (`lxq_ast_…` token -> `${origin}/assist/<token>`). Helpers must be logged into a
 *     Linxiq account to redeem (§10.3); redeeming binds `helper_user_id` and the grant becomes an active session.
 *   - Ending/revoking (`DELETE /api/v1/assist/grants/:id`) pushes `kick_assist` to the Go data plane (<200 ms close of
 *     both Web E2EE relays and native link connections). One-click widen uses `POST .../:id/elevate`.
 *   - Active sessions' `controller` and strict 4-key `permissions` match `/internal/auth/link`'s `assistGrant` so
 *     `assist-guests.js` recognizes native-link helpers from the grant that redeemed them.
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
/** Strict 4-key LinkPermissions projection (matches projectAssistLinkPermissions on the server). */
export const permissionsOf = value => value?.mode === 'control' || value?.mode === undefined && (value?.files || value?.commands || value?.agents)
  ? (value?.mode === 'view' ? { mode: 'view', files: false, commands: false, agents: false }
    : { mode: 'control', files: value.files === true, commands: value.commands === true, agents: value.agents === true })
  : { mode: 'view', files: false, commands: false, agents: false }

const TEXT = {
  ASSIST_INVITE_LIMIT_REACHED: '未使用的协助邀请已有 20 个，请先作废不用的',
  ASSIST_INVITE_NOT_FOUND: '这个邀请已经用过或不存在',
  ASSIST_NOT_FOUND: '这个协助或邀请已经不存在',
  ASSIST_EXPIRED: '这次协助已经过期',
  ASSIST_DENIED: '这次操作不被允许（可能不是这台电脑的拥有者）',
  ASSIST_SESSION_NOT_FOUND: '这次协助已经结束',
  ASSIST_REQUEST_NOT_FOUND: '这个连接请求已经过期',
  ASSIST_MACHINE_NOT_CLAIMED: '协助码还没有准备好，请稍后再试',
  DEVICE_NOT_FOUND: '这台电脑的设备记录未找到，请重新登录灵栖',
  AUTH_REQUIRED: '请先用灵栖账号登录本机再使用远程协助',
  ASSIST_UNSUPPORTED: '这台电脑暂不支持远程协助',
  RATE_LIMITED: '操作太频繁，请稍后再试',
  INVALID_REQUEST: '填写的内容不符合 1.0 协助接口要求',
  INVALID_MESSAGE: '填写的内容不符合要求',
  METHOD_NOT_FOUND: 'Remote 服务需要更新后才能使用远程协助',
  SERVICE_UNSUPPORTED: '这台电脑还没有登录灵栖账号',
}
const message = error => TEXT[error?.code] ?? error?.message ?? String(error)
const fail = (text, code) => Object.assign(new Error(text), { code })

const isLive = (g, nowMs) => Boolean(g && g.id && g.revokedAt === null && g.expiresAt > nowMs)

/**
 * @param {{ home: string, server: () => string | undefined, token: () => Promise<string>, deviceId?: () => string | undefined,
 *           log?: (line: string) => void, fetch?: typeof fetch, onChange?: (status: object) => void, now?: () => number,
 *           timing?: { pollMs?: number } }} options
 */
export function createAssistHost({ home, server, token, deviceId: deviceIdOf, log = () => {}, fetch: request = globalThis.fetch, onChange = () => {}, now = Date.now, timing = {} }) {
  const dir = join(home, 'assist'), machineFile = join(dir, 'machine.json'), passwordFile = join(dir, 'password.json'), prefsFile = join(dir, 'prefs.json')
  /** Active AssistGrantDto[] visible to this account (GET /api/v1/assist/grants). */
  let grants = [], available, problem, generation = 0, running = false, refreshedAt = 0, refreshing, pollTimer
  const listeners = new Set()
  const pollMs = timing.pollMs ?? 15_000
  function subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) }
  function changed() {
    const state = status()
    onChange(state)
    for (const listener of listeners) listener(state)
  }
  const read = file => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return undefined } }
  const write = (file, value) => { mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileAtomic(file, JSON.stringify(value) + '\n', 0o600) }

  function localPrefs() {
    const saved = read(prefsFile)
    return { enabled: saved?.enabled !== false, confirm: false, permissions: saved?.permissions ? permissionsOf(saved.permissions) : PRESETS.assist }
  }

  /** Legacy machine secret kept for guest enrollment callers (main.mjs connectGuest). Never sent to 1.0 assist endpoints. */
  function machineSecret(fresh = false) {
    const saved = read(machineFile)
    if (!fresh && typeof saved?.secret === 'string' && /^[A-Za-z0-9_-]{43}$/.test(saved.secret)) return saved.secret
    const secret = randomBytes(32).toString('base64url')
    write(machineFile, { v: 1, secret })
    return secret
  }

  /** The local temporary password record for a `device_code` grant on this Server. */
  function localPassword() {
    const origin = server()
    if (!origin) return undefined
    const saved = read(passwordFile)
    return saved && saved.server === origin && typeof saved.password === 'string' ? saved : undefined
  }

  async function call(path, { method = 'GET', body, timeoutMs = 10_000, signal, desktop = false } = {}) {
    const origin = server()
    if (!origin) throw fail('灵栖还没有连上 Remote', 'NOT_CONNECTED')
    const access = await token()
    if (!access) throw fail('灵栖还在连接 Remote，请稍后再试', 'SERVICE_UNSUPPORTED')
    const response = await request(new URL(path, origin), { method,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${access}`, ...(desktop ? { 'x-linxiq-ui': '1' } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw Object.assign(new Error(TEXT[data?.error?.code] ?? data?.error?.message ?? `HTTP ${response.status}`), { code: data?.error?.code ?? (response.status === 404 ? 'METHOD_NOT_FOUND' : undefined), status: response.status })
    const active = generation
    return awaitDeviceApproval(data, (verb, nextPath, nextBody) => {
      if (server() !== origin || generation !== active) throw fail('账号已切换', 'ACCESS_CHANGED')
      return call(nextPath, { method: verb, body: nextBody, signal, timeoutMs: 30_000, desktop })
    }, { signal, onPending: () => log('assist: 这项协助权限等待账号邮箱批准') })
  }

  const targetId = () => { try { return deviceIdOf?.() } catch { return undefined } }

  /** Grants for which this computer is the assisted target. */
  function targetGrantsAll() {
    const tid = targetId()
    return tid ? grants.filter(g => g.targetDeviceId === tid) : grants
  }
  function liveTargetGrants() {
    const nowMs = now()
    return targetGrantsAll().filter(g => isLive(g, nowMs))
  }
  function activeCodeGrant() {
    const codes = liveTargetGrants().filter(g => g.grantType === 'device_code').sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    const local = localPassword()
    return (local?.grantId ? codes.find(g => g.id === local.grantId) : undefined) ?? codes[0]
  }

  function status() {
    const local = localPassword(), codeGrant = activeCodeGrant()
    const passwordReady = Boolean(codeGrant && local && local.grantId === codeGrant.id)
    return {
      available: available === true, ...(available === false ? { unsupported: true } : {}),
      enabled: localPrefs().enabled, confirm: false, permissions: localPrefs().permissions,
      ...(codeGrant?.deviceCode ? { code: codeGrant.deviceCode, codeText: formatCode(codeGrant.deviceCode) } : {}),
      password: { state: codeGrant ? 'set' : 'none', ready: passwordReady },
      invites: liveTargetGrants().filter(g => g.grantType === 'link').map(g => ({
        id: g.id, permissions: permissionsOf(g.permissions), expiresAt: g.expiresAt, createdAt: g.createdAt, used: Boolean(g.helperUserId),
      })),
      sessions: liveTargetGrants().filter(g => Boolean(g.helperUserId)).map(g => ({
        grantId: g.id, id: g.id,
        controller: { name: g.controllerName || '协助方', kind: g.controllerKind === 'agent' ? 'agent' : 'person', guest: false },
        permissions: permissionsOf(g.permissions),
        endsAt: g.expiresAt, expiresAt: g.expiresAt, startedAt: g.createdAt,
        source: g.grantType === 'link' ? 'invite' : 'password', state: 'active',
      })),
      ...(problem ? { error: problem } : {}),
    }
  }

  async function loadGrants() {
    const answer = await call('/api/v1/assist/grants')
    grants = Array.isArray(answer?.items) ? answer.items : []
    available = true; problem = undefined; refreshedAt = now()
  }

  function schedulePoll(current) {
    clearInterval(pollTimer)
    pollTimer = setInterval(() => {
      if (!running || generation !== current || !server()) return
      void refresh(false)
    }, pollMs)
    pollTimer.unref?.()
  }

  async function createDeviceCodeGrant() {
    const tid = targetId()
    if (!tid) throw fail('这台电脑的设备 ID 还没准备好，请稍后再试', 'SERVICE_UNSUPPORTED')
    const prefs = localPrefs()
    const created = await call('/api/v1/assist/grants', {
      method: 'POST', desktop: true,
      body: {
        targetDeviceId: tid,
        grantType: 'device_code',
        permissions: { ...permissionsOf(prefs.permissions), clipboard: true },
        ttlMinutes: Math.max(5, Math.min(480, Math.round(DEFAULT_ASSIST_TTL_MS / 60_000))),
      },
    })
    const grantId = created.grant?.id ?? created.id
    const code = created.grant?.deviceCode ?? created.deviceCode
    const password = created.tempPassword
    if (!grantId || !password || !code) throw fail('服务器没有返回完整的设备码与临时密码', 'METHOD_NOT_FOUND')
    write(passwordFile, { server: server(), password, setAt: now(), grantId, code, expiresAt: created.expiresAt ?? created.grant?.expiresAt })
    log('assist: a new temporary password (device_code grant) is set')
    return grantId
  }

  async function revokeQuietly(grantId) {
    if (!grantId) return
    try { await call(`/api/v1/assist/grants/${encodeURIComponent(String(grantId))}`, { method: 'DELETE' }) }
    catch (error) { if (!['ASSIST_NOT_FOUND', 'ASSIST_SESSION_NOT_FOUND', 'METHOD_NOT_FOUND'].includes(error.code)) throw error }
  }

  async function start() {
    // Not signed in to an account yet (or guest without account server): stay idle without retry spinning; connectRemote
    // calls start() again once signed in.
    if (!server()) { available = undefined; problem = undefined; return }
    if (running) { await refresh(true); return status() }
    running = true
    const current = ++generation
    for (let attempt = 0; running && generation === current; attempt++) {
      try {
        await loadGrants()
        if (!running || generation !== current) return
        changed()
        schedulePoll(current)
        return status()
      } catch (error) {
        if (error.status === 404 && error.code === 'METHOD_NOT_FOUND') { available = false; problem = undefined; changed(); running = false; return }
        problem = message(error); changed()
        log(`assist: ${error.message}`)
        await new Promise(resolve => { const t = setTimeout(resolve, Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5))); t.unref?.() })
      }
    }
    return status()
  }
  function stop() {
    running = false; generation++; grants = []; available = undefined; problem = undefined
    clearInterval(pollTimer); pollTimer = undefined
    changed()
  }

  /** Reads GET /api/v1/assist/grants again (at most every few seconds unless forced). */
  async function refresh(force = false) {
    if (!running || available !== true) return status()
    if (refreshing) { await refreshing; if (!force) return status() }
    if (!force && now() - refreshedAt < 5000) return status()
    refreshing = (async () => {
      try { await loadGrants(); changed() }
      catch (error) { problem = message(error); changed() }
    })()
    try { await refreshing } finally { refreshing = undefined }
    return status()
  }

  const ready = () => {
    if (!running || available !== true) throw fail(available === false ? TEXT.METHOD_NOT_FOUND : '远程协助还在准备，请稍后再试', 'ASSIST_UNSUPPORTED')
  }
  const actions = {
    /** The assistance page opened: show an active temporary password, creating its device_code grant if none. */
    async show() {
      ready()
      const local = localPassword(), codeGrant = activeCodeGrant()
      if (!(codeGrant && local && local.grantId === codeGrant.id && codeGrant.expiresAt > now() + 30_000)) {
        // Replace an expired/orphan device_code grant so an old code does not linger unused.
        for (const g of liveTargetGrants().filter(g => g.grantType === 'device_code')) await revokeQuietly(g.id)
        await createDeviceCodeGrant()
      }
      await refresh(true)
      return status()
    },
    async rotate() {
      ready()
      for (const g of liveTargetGrants().filter(g => g.grantType === 'device_code')) await revokeQuietly(g.id)
      await createDeviceCodeGrant()
      await refresh(true)
      return status()
    },
    async settings(patch, _desktop = false) {
      ready()
      const prefs = localPrefs()
      if (typeof patch?.enabled === 'boolean') prefs.enabled = patch.enabled
      if (patch?.permissions) prefs.permissions = permissionsOf(patch.permissions)
      write(prefsFile, { enabled: prefs.enabled, permissions: prefs.permissions })
      changed()
      return status()
    },
    /** Creates a link grant (`lxq_ast_…`) and returns its share URL `${origin}/assist/<token>`. */
    async invite({ permissions, preset, sessionMinutes, ttlMinutes } = {}) {
      ready()
      const tid = targetId()
      if (!tid) throw fail('这台电脑的设备 ID 还没准备好，请稍后再试', 'SERVICE_UNSUPPORTED')
      const minutesRaw = Number(ttlMinutes ?? sessionMinutes ?? DEFAULT_ASSIST_TTL_MS / 60_000)
      const minutes = Math.max(5, Math.min(480, Math.ceil(Number.isFinite(minutesRaw) ? minutesRaw : 120)))
      const perms = permissionsOf(permissions ?? PRESETS[preset] ?? PRESETS.assist)
      const created = await call('/api/v1/assist/grants', {
        method: 'POST', desktop: true,
        body: { targetDeviceId: tid, grantType: 'link', permissions: { ...perms, clipboard: true }, ttlMinutes: minutes },
      })
      const tokenValue = created.token
      const url = tokenValue ? new URL(`/assist/${encodeURIComponent(tokenValue)}`, server()).href : undefined
      await refresh(true)
      return {
        id: created.grant?.id ?? created.id,
        grantId: created.grant?.id ?? created.id,
        expiresAt: created.expiresAt ?? created.grant?.expiresAt,
        permissions: permissionsOf(created.grant?.permissions ?? perms),
        ...(tokenValue ? { token: tokenValue, code: tokenValue } : {}),
        ...(url ? { url, inviteUrl: url } : {}),
        grant: created.grant,
      }
    },
    async withdraw({ id } = {}) { ready(); await revokeQuietly(id); await refresh(true); return status() },
    /** End one assistance (by grantId), or all active assists on this computer. Pushes kick_assist on the data plane. */
    async end({ grantId } = {}) {
      if (!running || available !== true) return { ended: 0 }
      const targets = grantId
        ? liveTargetGrants().filter(g => g.id === String(grantId))
        : liveTargetGrants()
      for (const g of targets) await revokeQuietly(g.id)
      await refresh(true)
      return { ended: targets.length }
    },
    /** One-click widen of an active grant ('agents', 'commands' or an array incl. 'files'). Uses 1.0 /elevate. */
    async widen({ grantId, add }) {
      ready()
      const names = (Array.isArray(add) ? add : [add]).filter(n => ['agents', 'commands', 'files'].includes(n))
      if (!names.length || !grantId) throw fail('请指明要提权的协助与要开放的权限（agents / commands）', 'INVALID_REQUEST')
      const permissions = { mode: 'control' }
      for (const name of names) permissions[name] = true
      try {
        const result = await call(`/api/v1/assist/grants/${encodeURIComponent(String(grantId))}/elevate`, { method: 'POST', body: { permissions }, desktop: true })
        const updated = result?.grant
        if (updated?.id) grants = grants.map(g => g.id === updated.id ? { ...g, ...updated } : g)
        changed()
        return updated
      } finally { await refresh(true).catch(() => {}) }
    },
    /** 1.0 redeem is immediate; there are no queued connection requests to approve. Kept idempotent for old callers. */
    async decide({ allow: _allow } = {}) {
      await refresh(true)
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
          if (m?.type === 'invite') return run(async () => { created = await actions.invite(m) }, '已生成一次性协助链接，发给对方即可（对方需登录灵栖账号）')
          if (m?.type === 'withdraw') return run(() => actions.withdraw(m), '已作废')
          if (m?.type === 'end') return run(() => actions.end(m), result => result.ended ? '协助已结束' : '没有进行中的协助')
          if (m?.type === 'decide') return run(() => actions.decide(m), '已刷新')
        },
        async refresh() { await refresh(false); publish() },
        close: off,
      }
    },
  }

  /** Active target grants (for assist-web-bridge.js manager; contains no temporary passwords or link tokens). */
  function activeTargetGrants() {
    return liveTargetGrants().map(g => ({
      grantId: g.id,
      id: g.id,
      grantType: g.grantType,
      permissions: { ...g.permissions },
      expiresAt: g.expiresAt,
      claimed: Boolean(g.helperUserId),
      controller: { name: g.controllerName || '协助方', kind: g.controllerKind === 'agent' ? 'agent' : 'person', guest: false },
    }))
  }

  return {
    start, stop, refresh, status,
    password: () => localPassword()?.password,
    machineSecret,
    activeTargetGrants,
    actions, page, subscribe,
  }
}
