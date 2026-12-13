/**
 * The account in the device panel: its devices and the clients on each, organizations, and signup invites.
 * Reading and changing use this computer's own linxiq credentials (the Server lets the account's Mac or Windows linxiq
 * manage it). With 安全增强 on, a change that widens access is confirmed with Windows Hello or Touch ID here or on another
 * registered computer (service-sharing.js). A Server that still wants the account session gets the password once, kept
 * in memory only for as long as the Server keeps it (8 hours).
 */
import { activityText, actorText } from './activity-text.js'

const TEXT = {
  // Refused credentials: this computer's sign-in (a password is checked only when one is typed: unlock).
  AUTH_INVALID: '灵栖登录已失效，请重新登录这台电脑',
  ACCOUNT_AUTH_REQUIRED: '需要确认账号密码',
  ACCOUNT_DISABLED: '这个账号已停用',
  RATE_LIMITED: '操作太频繁，请稍后再试',
  INVITE_LIMIT_REACHED: '未使用的邀请码已达上限，作废不用的或等对方注册后再生成',
  INVITE_NOT_FOUND: '这个邀请已经用过或不存在',
  ORGANIZATION_NOT_FOUND: '没有找到这个组织，或你已不在其中',
  ORGANIZATION_INVITE_INVALID: '组织邀请无效、已过期或已用过',
  ORGANIZATION_ADMIN_REQUIRED: '只有组织管理员能这样做',
  ORGANIZATION_ADMIN_CANNOT_LEAVE: '请先把管理员移交给其他成员，再退出组织',
  ORGANIZATION_MEMBER_NOT_FOUND: '没有找到这个成员',
  ORGANIZATION_DEVICE_UNSUPPORTED: '只有装了灵栖的电脑能共享',
  DEVICE_NOT_FOUND: '没有找到这台设备',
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
/** A client's label: its kind, and for an Agent the name after the computer's (HOME-PC-antigravity → Agent · antigravity). */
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
      key, name: computer, self, platform: SYSTEMS[host.platform] ?? host.platform ?? '', ...presence(members), clients,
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

const permissionsOf = m => m?.mode === 'control'
  ? { mode: 'control', files: m.files === true, commands: m.commands === true, agents: m.agents === true }
  : { mode: 'view', files: false, commands: false, agents: false }

/**
 * @param {{ server: () => string | undefined, account: () => string | undefined, deviceToken: () => Promise<string>,
 *           self?: () => string | undefined, fetch?: typeof fetch, log?: (line: string) => void, now?: () => number,
 *           open?: (url: string) => void, approvals?: ReturnType<import('./service-sharing.js').createServiceSharing> }} options
 */
export function createAccountManage({ server, account, deviceToken, self = () => undefined, fetch: request = fetch, log = () => {}, now = Date.now, open, approvals, approvalsUrl = () => undefined }) {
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
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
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
  const change = async (path, method, body, options) => {
    if (approvals) {
      try { return await approvals.change(path, method, body, options) }
      catch (error) { if (error.code !== 'ACCOUNT_AUTH_REQUIRED') throw error }
    }
    return call(path, { method, body, as: 'session' })
  }

  /** An account session from the password; `typed` is the account's email when this computer does not know it. */
  async function unlock(password, typed) {
    const origin = server(), email = account() ?? (typeof typed === 'string' && typed.trim() ? typed.trim() : undefined)
    if (!origin) throw Object.assign(new Error('请先登录灵栖'), { code: 'NOT_SIGNED_IN' })
    if (!email) throw new Error('请填写账号邮箱')
    if (typeof password !== 'string' || !password) throw new Error('请输入账号密码')
    const response = await request(new URL('/api/v1/auth/login', origin), { method: 'POST', signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) })
    const data = await response.json().catch(() => ({}))
    if (!response.ok || typeof data.token !== 'string') throw Object.assign(new Error(data?.error?.message ?? `HTTP ${response.status}`), { code: data?.error?.code })
    // How long the session lasts, by the Server's own clock (its Date header), counted on this computer's clock:
    // a computer whose clock is hours off took a fresh session for an ended one and asked for the password again.
    const issued = Date.parse(response.headers.get('date') ?? '')
    const lasts = Number.isFinite(issued) && Number(data.expiresAt) > issued ? Number(data.expiresAt) - issued : 8 * 3600_000
    session = { token: data.token, expiresAt: now() + Math.min(lasts, 8 * 3600_000), server: origin, account: email }
    log('account manage: account session confirmed')
  }

  const mine = item => { const id = self(); return Boolean(id) && (item.endpointId === id || item.deviceId === id) }
  const devices = async () => devicesOf((await call('/api/v1/account/devices?identity=application')).items ?? [], mine)
  const organizations = async () => (await call('/api/v1/organizations')).items ?? []
  const shareTo = (m) => {
    const device = encodeURIComponent(String(m.deviceId ?? '')), organization = encodeURIComponent(String(m.organizationId ?? ''))
    return m.share === false
      ? change(`/api/v1/organizations/${organization}/devices/${device}`, 'DELETE').then(() => '已停止共享')
      : change(`/api/v1/organizations/${organization}/devices/${device}`, 'PUT', permissionsOf(m.permissions)).then(() => '已共享')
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
          // What a long action waits for (a registered computer's approval), shown while it waits.
          const progress = text => { busy = text; publish() }
          try {
            const result = await actions[m.type](m, extra, progress)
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
    admitDevice: async m => {
      const code = String(m.code ?? '').trim().toUpperCase()
      if (!/^[A-Z0-9]{4}-?[A-Z0-9]{4}$/.test(code)) throw new Error('请输入终端上显示的 8 位确认码')
      await change('/api/v1/account/device-login/decision', 'POST', { code, allow: true })
      return '已批准设备加入'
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

  /**
   * 安全增强 (off by default): on, changes that widen access (remote terminal and files, shares, new devices, members)
   * need Windows Hello or Touch ID on a registered computer; narrowing ones never do. Registering this computer with the
   * password turns it on; turning it off is confirmed like any widening change.
   */
  const security = page('security', async () => {
    // A Server since 2026-12-13 uses no approval keys (retired): the page only says how steps are confirmed now.
    const protection = await approvals?.protection?.().catch(() => undefined)
    if (protection?.retired) return { supported: true, retired: true, email: account() }
    if (!approvals?.platformSupportsApproval) return { supported: false }
    const state = await approvals.approvalState()
    return { supported: true, key: state.key, items: state.items ?? [], enabled: protection?.enabled ?? state.key?.protected === true,
      computers: protection?.computers ?? [], self: self(), email: account() }
  }, {
    enable: async m => { await approvals.enroll(m.password, m.recoveryCode); return '已打开安全增强，这台电脑已登记' },
    register: async m => { await approvals.enroll(m.password, m.recoveryCode); return '这台电脑已登记' },
    disable: async (m, extra, progress) => { await change('/api/v1/account/protection', 'DELETE', undefined, { onWait: progress }); return '已关闭安全增强' },
    approve: async m => { await approvals.answer(String(m.id), m.allow === true); return m.allow ? '已批准' : '已拒绝' },
    sendRecoveryCode: async () => { await approvals.sendRecoveryCode(account()); return '如果账号可接收邮件，验证码已发出' },
  })

  /** 14:05 today, 12-10 14:05 another day (this computer's time zone). */
  const shortTime = (at, today) => {
    const date = new Date(at), pad = value => String(value).padStart(2, '0')
    const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`
    return new Date(today).toDateString() === date.toDateString() ? clock : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`
  }
  /**
   * 权限 (identity-and-access.md 7.6): who has what in the account, in one place, each to stop or narrow at once —
   * the security policy's preset, the account's Agents by computer (narrowed: which computers, what there), the cloud
   * connectors allowed, the services shared out, what is suspended (and until when it can come back), the activity.
   */
  const permissions = page('permissions', async extra => {
    const [waiting, devicesList, suspended, grants, policy, workbench, activity] = await Promise.all([
      call('/api/v1/account/confirmations').catch(() => ({ items: [] })),
      call('/api/v1/account/devices'), call('/api/v1/account/devices/suspended').catch(() => ({ items: [] })),
      call('/api/v1/oauth/grants').catch(() => ({ items: [] })), call('/api/v1/account/policy').catch(() => undefined),
      call('/api/v1/workbench/services').catch(() => ({ items: [] })),
      call(`/api/v1/account/activity?limit=40${extra.device ? `&device=${encodeURIComponent(extra.device)}` : ''}`).catch(() => ({ items: [] })),
    ])
    const items = devicesList.items ?? []
    const name = device => device.displayName ?? device.name
    const computers = items.filter(device => device.role === 'host').map(device => ({ id: device.deviceId, name: name(device), online: device.online === true,
      platform: device.platform, self: device.deviceId === self(), ...(device.addedBy ? { addedBy: device.addedBy } : {}), physical: device.physicalDeviceId }))
    // Which computer an Agent runs on: the one with its hardware (device continuity), else none known (a cloud Agent).
    const agents = items.filter(device => device.agent === true).map(device => {
      const on = computers.find(computer => computer.physical && computer.physical === device.physicalDeviceId)
      return { id: device.deviceId, name: name(device), online: device.online === true, lastSeenAt: device.lastSeenAt, platform: device.platform,
        ...(on ? { on: on.name } : {}), ...(device.scopes ? { scopes: device.scopes } : {}),
        added: computers.filter(computer => computer.addedBy === device.deviceId).map(computer => computer.id) }
    })
    const shared = (workbench.items ?? []).filter(item => item.grants?.length || item.shares?.length || item.organizations?.length).map(item => ({
      id: item.id, name: item.name, people: item.grants?.length ?? 0, links: item.shares?.length ?? 0, organizations: item.organizations?.length ?? 0 }))
    return {
      // Steps a computer holds for the person (confirm.js): 同意 / 拒绝 here.
      waiting: (waiting.items ?? []).map(item => ({ id: item.id, title: item.title, device: item.deviceName, details: item.details ?? [], expiresAt: item.expiresAt })),
      policy: policy ? { preset: policy.preset, canConfirm: policy.canConfirm === true } : undefined,
      computers: computers.map(({ physical: _physical, ...computer }) => computer), agents,
      connectors: (grants.items ?? []).map(grant => ({ id: grant.id, client: grant.client, service: grant.service?.name ?? grant.service?.host ?? '', usedAt: grant.usedAt })),
      shared, suspended: suspended.items ?? [], device: extra.device,
      activity: (activity.items ?? []).map(entry => ({ at: entry.at, when: shortTime(entry.at, now()), who: actorText(entry.actor), what: activityText(entry), where: entry.device?.name, ok: entry.ok })),
      workbench: `${new URL(server()).origin}/app/services`, history: `${new URL(server()).origin}/app/activity`,
    }
  }, {
    // What waits for the person is answered on the web, signed in (OAuth): this page opens it, it approves nothing itself.
    approvals: async () => {
      const url = approvalsUrl()
      if (!url) throw new Error('还没登录灵栖服务器')
      open?.(url)
      return `已在浏览器里打开「权限」：${url}，在那里同意或拒绝`
    },
    narrow: async m => {
      const scopes = m.scopes === null ? null : { devices: m.scopes?.devices === '*' ? '*' : [...(m.scopes?.devices ?? [])].map(String),
        abilities: [...(m.scopes?.abilities ?? [])].map(String) }
      await change(`/api/v1/account/agents/${encodeURIComponent(String(m.id ?? ''))}/scopes`, 'PUT', { scopes })
      return scopes ? '已收窄这个 Agent 的权限范围，几秒内各台电脑都按新的范围办' : '已恢复这个 Agent 的全部权限'
    },
    suspend: async m => { await change(`/api/v1/account/devices/${encodeURIComponent(String(m.id ?? ''))}`, 'DELETE'); return '已停用，可以在“已停用”里恢复' },
    restore: async m => { await change(`/api/v1/account/devices/${encodeURIComponent(String(m.id ?? ''))}/restore`, 'POST', {}); return '已恢复' },
    revokeConnector: async m => { await change(`/api/v1/oauth/grants/${encodeURIComponent(String(m.id ?? ''))}`, 'DELETE'); return '已收回这个连接器' },
    preset: async m => { await change('/api/v1/account/policy', 'PUT', { preset: String(m.preset ?? '') }); return '已换成新的安全策略预设' },
    device: (m, extra) => { extra.device = m.id ? String(m.id) : undefined; return { extra: { device: extra.device } } },
    open: async m => { if (typeof m.url === 'string' && /^https?:\/\//.test(m.url)) open?.(m.url) },
  })

  return { clients, organizations: orgs, invites, security, permissions, unlock, invitesAvailable, servicesAvailable, organizationServicesAvailable,
    forget: () => { session = undefined } }
}
