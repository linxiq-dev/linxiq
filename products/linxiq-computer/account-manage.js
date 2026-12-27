/**
 * Account & Team management (Linxiq 1.0: pure 6-digit email OTP + /api/v1/teams; zero password login).
 */

const TEXT = {
  AUTH_INVALID: '灵栖登录已失效，请重新使用邮箱 6 位验证码登录',
  ACCOUNT_AUTH_REQUIRED: '请在网页端完成邮箱 6 位验证码登录授权',
  ACCOUNT_DISABLED: '这个账号已停用',
  RATE_LIMITED: '操作太频繁，请稍后再试',
  TEAM_NOT_FOUND: '没有找到这个团队，或你已不在其中',
  TEAM_INVITE_INVALID: '团队邀请无效、已过期或已用过',
  TEAM_ADMIN_REQUIRED: '只有团队管理员能这样做',
  TEAM_ADMIN_CANNOT_LEAVE: '请先把管理员移交给其他成员，再退出团队',
  TEAM_MEMBER_NOT_FOUND: '没有找到这个成员',
  DEVICE_NOT_FOUND: '没有找到这台设备',
  NAME_TAKEN: '这个名字已被使用，请换一个容易区分的设备名称。',
  INVALID_MESSAGE: '填写的内容不符合要求',
  REQUEST_CONFLICT: '已经存在，请刷新后再试',
  METHOD_NOT_FOUND: 'Remote 服务需要更新后才能在这里管理账号',
}
const message = error => TEXT[error?.code] ?? error?.message ?? String(error)

/** What kind of client a registration is, as the person knows it. */
export const SOURCES = {
  linxiq: '灵栖', dsh: 'DSH', codex: 'Codex', 'claude-code': 'Claude Code', 'linxiq-agent': 'Agent',
  'linxiq-browser': '浏览器扩展', 'linxiq-mobile': '灵栖 App', app: '其他应用',
}
const SYSTEMS = { win32: 'Windows', darwin: 'macOS', linux: 'Linux', ios: 'iOS', android: 'Android', browser: '浏览器' }
/** A client's label: its kind, and for an Agent the name after the computer's (TOWER-PC-antigravity → Agent · antigravity). */
function clientLabel(item, computer) {
  // Registrations from before clients declared their source: a browser's is its extension.
  const kind = SOURCES[item.connectionSource] ?? (item.platform === 'browser' ? SOURCES['linxiq-browser'] : '客户端')
  const name = item.displayName || item.name || ''
  if (item.connectionSource === 'linxiq-agent' && computer && name.startsWith(`${computer}-`)) return `${kind} · ${name.slice(computer.length + 1)}`
  if (['codex', 'claude-code', 'linxiq', 'dsh'].includes(item.connectionSource)) return kind
  return name && name !== computer ? `${kind} · ${name}` : kind
}

/**
 * The account's devices, each with the clients signed in on it, from GET /api/v1/account/devices?identity=application.
 * @param {Array<object>} items @param {(item: object) => boolean} mine whether a registration is this computer's own
 */
export function devicesOf(items, mine = () => false) {
  const groups = new Map()
  for (const item of items) {
    const key = item.deviceGroup?.id ? `group:${item.deviceGroup.id}` : `identity:${item.identityId ?? item.deviceId}`
    const group = groups.get(key) ?? { key, name: item.deviceGroup?.name, members: [] }
    group.members.push(item)
    groups.set(key, group)
  }
  const presence = rows => ({ online: rows.some(row => row.online === true), lastSeenAt: Math.max(0, ...rows.map(row => row.lastSeenAt ?? 0)) })
  return [...groups.values()].map(({ key, name, members }) => {
    const host = members.find(row => row.role === 'host' && row.connectionSource === 'linxiq')
      ?? members.find(row => row.role === 'host') ?? members[0]
    const computer = name || host.displayName || host.name
    const shareable = members.filter(row => row.shareable).sort((a, b) => Number(b.online === true) - Number(a.online === true) || (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0))[0]
    const self = members.some(mine)
    const clients = members.map(row => ({
      deviceId: row.deviceId, label: clientLabel(row, computer), source: row.connectionSource ?? null,
      online: row.online === true, lastSeenAt: row.lastSeenAt ?? 0, version: row.clientVersion ?? '', needsSignIn: row.needsSignIn === true,
      // This computer's own linxiq signs out from the account page (that also clears its sign-in here).
      own: self && mine(row) && row.connectionSource === 'linxiq',
    })).sort((a, b) => Number(b.online) - Number(a.online) || Number(b.source === 'linxiq') - Number(a.source === 'linxiq')
      || a.label.localeCompare(b.label, 'zh-CN'))
    return {
      key, name: computer, nameTarget: host.deviceId, originalName: host.deviceGroup?.originalName,
      self, platform: SYSTEMS[host.platform] ?? host.platform ?? '', ...presence(members), clients,
      ...(systemLine(host.system) ? { system: systemLine(host.system) } : {}),
      ...(shareable ? { share: { deviceId: shareable.deviceId, organizations: (shareable.organizationShares ?? []).map(grant => ({
        organizationId: grant.organizationId, organizationName: grant.organizationName, permissions: grant.permissions })) } } : {}),
    }
  }).sort((a, b) => Number(b.self) - Number(a.self) || Number(b.online) - Number(a.online) || a.name.localeCompare(b.name, 'zh-CN'))
}

/** What the computer reported it is (PUT /api/v1/device/system), on one line: "macOS 26.5.2 · MacBook Pro · Apple M1 Pro · 16 GB". */
export function systemLine(system) {
  if (!system || typeof system !== 'object') return ''
  return [system.os, system.model, system.cpu, Number.isInteger(system.memoryGB) && system.memoryGB > 0 ? `${system.memoryGB} GB` : '']
    .filter(value => typeof value === 'string' && value).join(' · ')
}

/** The code inside an organization invite link (…/app/organizations#invite=<code>) or the code itself. */
export function invitationCode(text) {
  const value = String(text ?? '').trim()
  return /(?:invite=)?([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/.exec(value)?.[1] ?? value
}

const ordinaryPermissions = m => m?.mode === 'control'
  ? { mode: 'control', files: m.files === true, commands: m.commands === true, agents: m.agents === true }
  : { mode: 'view', files: false, commands: false, agents: false }

/**
 * @param {{ server: () => string | undefined, account: () => string | undefined, deviceToken: () => Promise<string>,
 *           self?: () => string | undefined, fetch?: typeof fetch, log?: (line: string) => void, now?: () => number,
 *           open?: (url: string) => void, sharing?: ReturnType<import('./service-sharing.js').createServiceSharing> }} options
 */
export function createAccountManage({ server, account, deviceToken, self = () => undefined, fetch: request = fetch, log = () => {}, now = Date.now, open, sharing }) {
  /** The account session for changes: { token, expiresAt, server, account }. */
  let session
  /** The Server's sign-in and signup methods (GET /api/v1/auth/methods), read now and then. */
  let methods, methodsAt = -Infinity, methodsLoading

  /**
   * Whether the Server still signs people up with invite codes: a Server with open signup (an email code) has none,
   * and 邀请注册 is not shown. Read in the background; false until known.
   */
  function invitesAvailable() {
    const known = serverMethods()
    return known ? known.invites ?? known.signup === 'invite+password' : false
  }
  /** Whether the Server has the service workbench (services.js); false until known. */
  function servicesAvailable() { return serverMethods()?.services === true }
  function organizationServicesAvailable() { return serverMethods()?.organizationServiceSharing === true }
  /** The Server's methods as last read (read again in the background every 5 minutes), or undefined. */
  function serverMethods() {
    const origin = server()
    if (origin && !methodsLoading && now() - methodsAt > 5 * 60_000) {
      methodsLoading = request(new URL('/api/v1/auth/methods', origin), { signal: AbortSignal.timeout(10_000) })
        .then(response => response.ok ? response.json() : undefined)
        .then(value => { if (value && typeof value === 'object') methods = { ...value, server: origin } })
        .catch(() => {})
        .finally(() => { methodsAt = now(); methodsLoading = undefined })
    }
    return methods && methods.server === origin ? methods : undefined
  }

  /** The session for this Server and account (a computer that never learned its account's email takes any of its Server). */
  function sessionFor(origin, email) {
    if (session && (session.server !== origin || (email && session.account !== email) || session.expiresAt - 60_000 <= now())) session = undefined
    return session
  }

  async function call(path, { method = 'GET', body, as = 'device' } = {}) {
    const origin = server(), email = account()
    if (!origin) throw Object.assign(new Error('请先登录灵栖'), { code: 'NOT_SIGNED_IN' })
    let token
    if (as === 'session') {
      token = sessionFor(origin, email)?.token
      if (!token) throw Object.assign(new Error(TEXT.ACCOUNT_AUTH_REQUIRED), { code: 'PASSWORD' })
    } else token = await deviceToken()
    const response = await request(new URL(path, origin), { method, signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${token}`, 'x-linxiq-ui': '1', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) {
      const code = data?.error?.code
      // The session ended (8 hours, a Server restart, a password change): ask for the password again.
      if (as === 'session' && response.status === 401) { session = undefined; throw Object.assign(new Error(TEXT.ACCOUNT_AUTH_REQUIRED), { code: 'PASSWORD' }) }
      throw Object.assign(new Error(data?.error?.message ?? `HTTP ${response.status}`), { code })
    }
    return data
  }
  const change = async (path, method, body) => {
    if (sharing) {
      try { return await sharing.change(path, method, body) }
      catch (error) { if (error.code !== 'ACCOUNT_AUTH_REQUIRED') throw error }
    }
    return call(path, { method, body, as: 'session' })
  }

  /** Password authentication is retired in Linxiq 1.0; use 6-digit email OTP web login. */
  async function unlock() {
    throw Object.assign(new Error('灵栖 1.0 已取消账号密码登录，请前往网页端使用邮箱 6 位验证码登录'), { code: 'AUTH_EMAIL_OTP_ONLY' })
  }

  const mine = item => { const id = self(); return Boolean(id) && (item.endpointId === id || item.deviceId === id) }
  const devices = async () => devicesOf((await call('/api/v1/devices')).items ?? [], mine)
  const organizations = async () => (await call('/api/v1/teams')).items ?? []
  const shareTo = async m => {
    const device = encodeURIComponent(String(m.deviceId ?? '')), teamId = encodeURIComponent(String(m.teamId ?? m.organizationId ?? ''))
    const path = `/api/v1/teams/${teamId}/shares`
    if (m.share === false) { await change(`/api/v1/teams/${teamId}/shares/${encodeURIComponent(String(m.shareId ?? device))}`, 'DELETE'); return '已停止共享' }
    const origin = server(), who = account()
    if (!m.permissions || typeof m.permissions !== 'object') return '已取消，原来的共享没变'
    if (origin !== server() || who !== account()) throw new Error('账号已切换，请重新设置共享')
    const permissions = ordinaryPermissions(m.permissions)
    await change(path, 'POST', { resourceType: 'device', resourceId: device, permissions })
    return '已共享'
  }

  /**
   * One panel page: `load` reads its data, `actions[type](message)` changes something and returns a notice
   * (an object for more to show). A change refused for want of the password waits, asks for it and runs again.
   */
  function page(name, load, actions) {
    return {
      open(send) {
        let data, busy = null, notice, error, pending, extra = {}, loadedAt = 0, loading
        const publish = () => send({ type: 'state', ...data, ...extra, busy, notice, error,
          ...(pending ? { password: { action: pending.type, ...(account() ? {} : { email: true }) } } : {}),
          unlocked: Boolean(sessionFor(server(), account())) })
        async function refresh(force = false) {
          // A read under way is waited for; one asked for by a change (force) runs again after it, for what changed.
          if (loading) { await loading; if (!force) return }
          // The panel's own tick asks every few seconds: the Server is read at most every 15 s unless something changed.
          if (!force && now() - loadedAt < 15_000) return
          loading = (async () => {
            try { data = await load(extra); loadedAt = now() }
            catch (problem) { error = message(problem); log(`${name} page: ${problem.message}`) }
            finally { publish() }
          })()
          try { await loading } finally { loading = undefined }
        }
        async function run(m) {
          busy = '正在处理…'; notice = error = undefined
          publish()
          try {
            const result = await actions[m.type](m, extra)
            if (result && typeof result === 'object') { notice = result.notice; extra = { ...extra, ...result.extra } }
            else notice = result
            pending = undefined
            loadedAt = 0
          } catch (problem) {
            if (problem?.code === 'PASSWORD') pending = m
            else error = message(problem)
          } finally { busy = null }
          await refresh(true)
        }
        async function handle(m) {
          if (m?.type === 'refresh') { notice = error = undefined; await refresh(true); return }
          if (m?.type === 'cancel') { pending = undefined; publish(); return }
          if (busy) return
          if (m?.type === 'unlock') {
            busy = '正在确认密码…'; error = undefined; publish()
            try {
              await unlock(m.password, m.email)
              busy = null
              const next = pending; pending = undefined
              if (next) {
                await run(next)
                // Refused again right after the password was confirmed: say so rather than ask again and again.
                if (pending) { pending = undefined; error = 'Remote 没有接受刚确认的账号会话，请稍后再试'; publish() }
              } else publish()
            }
            catch (problem) { busy = null; error = problem?.code === 'AUTH_INVALID' ? '账号密码不正确' : message(problem); publish() }
            return
          }
          if (Object.hasOwn(actions, m?.type)) await run(m)
        }
        void refresh(true)
        return { handle, refresh: () => refresh(false) }
      },
    }
  }

  const clients = page('clients', async () => {
    const [list, orgs] = await Promise.all([devices(), organizations().catch(() => [])])
    return { devices: list, organizations: orgs.map(({ id, name }) => ({ id, name })),
      deviceCount: list.length, clientCount: list.reduce((sum, device) => sum + device.clients.length, 0) }
  }, {
    renameDevice: async m => {
      const name = typeof m.name === 'string' ? m.name.trim().normalize('NFC') : m.name
      if (name !== null && (typeof name !== 'string' || !name || name.length > 40 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}（）()\\/]/u.test(name))) {
        throw new Error('请输入 1 到 40 个字符，避免使用括号、斜杠或换行。')
      }
      await call(`/api/v1/account/devices/${encodeURIComponent(m.deviceId)}/name?identity=application`, { method: 'PATCH', body: { name } })
      return name === null ? '已恢复原设备名称' : '已保存设备名称'
    },
    signOut: async m => {
      await change(`/api/v1/account/devices/${encodeURIComponent(String(m.deviceId ?? ''))}?identity=application&scope=application`, 'DELETE')
      return '已让这个客户端退出登录'
    },
    share: shareTo,
  })

  const orgs = page('organizations', async extra => {
    const [items, mineList] = await Promise.all([organizations(), devices().catch(() => [])])
    const selected = items.find(item => item.id === extra.selected)?.id ?? items[0]?.id
    const detail = selected ? await call(`/api/v1/organizations/${encodeURIComponent(selected)}`).catch(() => undefined) : undefined
    const computers = mineList.filter(device => device.share).map(device => ({ name: device.name, self: device.self, online: device.online, ...device.share }))
    return { organizations: items, selected, detail, computers }
  }, {
    select: (m, extra) => { extra.selected = String(m.id ?? ''); return { extra: { selected: extra.selected } } },
    openService: async m => {
      const detail = await call(`/api/v1/organizations/${encodeURIComponent(String(m.organizationId ?? ''))}`)
      const service = detail.services?.find(item => item.id === m.serviceId)
      if (!service || !/^https:\/\//.test(service.url) || service.status === 'paused') throw new Error('这个服务暂不可用')
      open?.(service.url)
    },
    create: async m => {
      const name = String(m.name ?? '').trim()
      if (!name) throw new Error('请填写组织名称')
      const created = await change('/api/v1/organizations', 'POST', { name })
      return { notice: `已创建组织「${created.name}」`, extra: { selected: created.id, link: undefined } }
    },
    join: async m => {
      const code = invitationCode(m.code)
      if (!code) throw new Error('请粘贴组织邀请链接或邀请码')
      const joined = await change('/api/v1/organizations/join', 'POST', { code })
      return { notice: `已加入组织「${joined.name}」`, extra: { selected: joined.id, link: undefined } }
    },
    invite: async m => {
      const email = String(m.email ?? '').trim()
      const issued = await change(`/api/v1/organizations/${encodeURIComponent(String(m.organizationId ?? ''))}/invites`, 'POST', email ? { email } : {})
      const link = `${new URL(server()).origin}/app/organizations#invite=${issued.code}`
      return { notice: '邀请链接只显示这一次，请复制后发给对方', extra: { link: { organizationId: m.organizationId, url: link, email: issued.email, expiresAt: issued.expiresAt } } }
    },
    leave: async m => {
      await change(`/api/v1/organizations/${encodeURIComponent(String(m.organizationId ?? ''))}/members/self`, 'DELETE')
      return { notice: '已退出组织', extra: { selected: undefined, link: undefined } }
    },
    share: shareTo,
  })

  const invites = page('invites', async () => {
    const { items = [], limit = null } = await call('/api/v1/account/invites')
    return { invites: items.sort((a, b) => b.createdAt - a.createdAt), limit, signupUrl: `${new URL(server()).origin}/app/signup` }
  }, {
    create: async m => {
      const email = String(m.email ?? '').trim()
      const days = Math.min(30, Math.max(1, Math.round(Number(m.days) || 7)))
      const issued = await change('/api/v1/account/invites', 'POST', { ...(email ? { email } : {}), days })
      return { notice: '邀请码只显示这一次，请复制后发给对方', extra: { issued: { inviteId: issued.inviteId, code: issued.code, email: issued.email, expiresAt: issued.expiresAt } } }
    },
    withdraw: async (m, extra) => {
      await change(`/api/v1/account/invites/${encodeURIComponent(String(m.inviteId ?? ''))}`, 'DELETE')
      return { notice: '已作废', extra: extra.issued?.inviteId === m.inviteId ? { issued: undefined } : {} }
    },
  })

  return { clients, organizations: orgs, invites, unlock, invitesAvailable, servicesAvailable, organizationServicesAvailable,
    forget: () => { session = undefined } }
}
