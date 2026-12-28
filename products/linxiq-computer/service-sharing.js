const messages = {
  AUTH_INVALID: '灵栖登录已失效，请重新登录',
  APPROVAL_DEVICE_REQUIRED: '请在 Mac 或 Windows 客户端上操作',
  ORGANIZATION_NOT_FOUND: '你已不在该团队中，请刷新',
  TEAM_NOT_FOUND: '团队不存在',
  SERVICE_PUBLISHER_UPDATE_REQUIRED: '请先升级并启动发布这项服务的灵栖客户端',
  SERVICE_NOT_FOUND: '没有这个服务',
  SERVICE_TARGET_NOT_ALLOWED: '灵栖不允许发布这个转发目标',
  DEVICE_PERMISSION_UNSUPPORTED: '请先以账号登录本机，再调整远程权限',
  PRO_PLAN_REQUIRED: '外部分享链接需要 Pro 套餐',
}
const servicePath = serviceId => `/api/v1/services/${encodeURIComponent(serviceId)}`

/**
 * The account's changes this computer makes with its own sign-in. Service CRUD / external share tokens / team
 * shares use the 1.0 REST endpoints (`/api/v1/services`, `/api/v1/services/:id/share-token`, `/api/v1/teams`).
 * `change` and `toolPermissions` stay generic because account device tool permissions also go through them.
 */
export function createServiceSharing({ server, token, request = fetch }) {
  async function call(origin, path, method = 'GET', body, authorized = () => true) {
    if (server() !== origin || !authorized()) throw new Error('灵栖服务器已切换，请重试')
    const access = await token()
    if (server() !== origin || !authorized()) throw new Error('灵栖服务器已切换，请重试')
    const response = await request(new URL(path, origin), { method, redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${access}`, 'x-linxiq-ui': '1', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
    const data = await response.json().catch(() => ({}))
    if (server() !== origin || !authorized()) throw new Error('灵栖账号已切换，请重试')
    if (!response.ok) {
      const code = data?.error?.code ?? `HTTP_${response.status}`
      throw Object.assign(new Error(messages[code] ?? `灵栖服务器拒绝了请求（${code}）`), { code })
    }
    return data
  }
  const toItem = dto => {
    const url = dto.host ? `https://${dto.host}${dto.entry && dto.entry !== '/' ? dto.entry : '/'}` : dto.url
    return {
      id: dto.id,
      name: dto.name,
      ...(dto.slug ? { slug: dto.slug, key: dto.slug } : {}),
      ...(url ? { url } : {}),
      ...(dto.host ? { host: dto.host } : {}),
      ...(dto.localPort !== undefined ? { localPort: dto.localPort, target: `http://127.0.0.1:${dto.localPort}` } : {}),
      status: dto.status ?? 'active',
      paused: dto.status !== undefined && dto.status !== 'active',
      disabled: dto.status === 'paused_by_plan',
      hasShareToken: Boolean(dto.hasShareToken),
      ...(dto.userId ? { userId: dto.userId } : {}),
    }
  }
  // The account's own Mac or Windows computers manage it (the Server checks that too).
  const canManage = process.platform === 'darwin' || process.platform === 'win32'
  return {
    change: (path, method, body, authorized) => call(server(), path, method, body, authorized),
    toolPermissions: () => call(server(), '/api/v1/device/tool-permissions'),
    /** 1.0 external share: a Pro share-token link `/app/s/<token>` (no per-person one-time codes in 1.0). */
    async issuePersonal(serviceId, kind = 'link') {
      if (kind === 'code') throw Object.assign(new Error('灵栖 1.0 已取消一次性个人授权码，请使用「分享链接」（Pro 套餐可用）'), { code: 'SERVICE_SHARE_LINK_ONLY' })
      const origin = server()
      const result = await call(origin, `${servicePath(serviceId)}/share-token`, 'POST', { ttlDays: 7 })
      const tokenValue = result.token ?? result.shareToken
      return { value: tokenValue ? new URL(`/app/s/${encodeURIComponent(tokenValue)}`, origin).href : undefined, label: '分享链接', expiresAt: result.expiresAt }
    },
    /** Another computer's service: pause or resume ({paused} or {status}), rename ({name}). */
    updateService: async (serviceId, patch = {}) => {
      const body = {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.localPort !== undefined ? { localPort: Number(patch.localPort) } : {}),
        ...(patch.paused !== undefined ? { status: patch.paused ? 'paused' : 'active' } : patch.status !== undefined ? { status: patch.status } : {}),
      }
      const result = await call(server(), servicePath(serviceId), 'PATCH', body)
      return toItem(result.service ?? result)
    },
    removeService: serviceId => call(server(), servicePath(serviceId), 'DELETE'),
    /** Revoke the external share token of a service (1.0 has no per-grant personal shares). */
    revokePersonal: (serviceId, type) => {
      if (type && type !== 'shares') return Promise.resolve({ ok: true })
      return call(server(), `${servicePath(serviceId)}/share-token`, 'DELETE')
    },
    async list() {
      const origin = server()
      const [services, teams, me] = await Promise.all([
        call(origin, '/api/v1/services'),
        call(origin, '/api/v1/teams').catch(() => ({ items: [] })),
        call(origin, '/api/v1/me').catch(() => undefined),
      ])
      const all = (services.items ?? []).map(toItem)
      const owned = me?.userId ? all.filter(item => item.userId === me.userId) : all.filter((_, index) => !(services.items?.[index]?.shared))
      const ownedIds = new Set(owned.map(item => item.id))
      const shared = me?.userId ? all.filter(item => item.userId !== me.userId) : all.filter(item => !ownedIds.has(item.id))
      return { items: owned, owned, shared, organizations: teams.items ?? [], canManage }
    },
    async share(serviceId, organizationId) {
      await call(server(), `/api/v1/teams/${encodeURIComponent(organizationId)}/shares`, 'POST', { resourceType: 'service', resourceId: serviceId })
    },
    async revoke(serviceId, organizationId) {
      const detail = await call(server(), `/api/v1/teams/${encodeURIComponent(organizationId)}`)
      const shares = (detail.shares ?? []).filter(s => s.resourceType === 'service' && s.resourceId === serviceId)
      for (const s of shares) await call(server(), `/api/v1/teams/${encodeURIComponent(organizationId)}/shares/${encodeURIComponent(s.id)}`, 'DELETE')
    },
  }
}
