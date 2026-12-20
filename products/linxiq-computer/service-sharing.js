const messages = {
  AUTH_INVALID: '灵栖登录已失效，请重新登录',
  APPROVAL_DEVICE_REQUIRED: '请在 Mac 或 Windows 客户端上操作',
  ORGANIZATION_NOT_FOUND: '你已不在该组织中，请刷新',
  SERVICE_PUBLISHER_UPDATE_REQUIRED: '请先升级并启动发布这项服务的灵栖客户端',
  SERVICE_NOT_FOUND: '没有这个服务',
  SERVICE_TARGET_NOT_ALLOWED: '灵栖不允许发布这个转发目标',
  DEVICE_PERMISSION_UNSUPPORTED: '请先以账号登录本机，再调整远程权限',
}
const organizationPath = (serviceId, organizationId) =>
  `/api/v1/workbench/services/${encodeURIComponent(serviceId)}/organizations/${encodeURIComponent(organizationId)}`

/**
 * The account's changes this computer makes with its own sign-in (a Mac or Windows linxiq computer manages its account
 * without the password): sharing services, the account's pages. Only the desktop windows use these actions; they are
 * kept out of the local Agent and CLI methods.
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
  // The account's own Mac or Windows computers manage it (the Server checks that too).
  const canManage = process.platform === 'darwin' || process.platform === 'win32'
  return {
    change: (path, method, body, authorized) => call(server(), path, method, body, authorized),
    toolPermissions: () => call(server(), '/api/v1/device/tool-permissions'),
    async issuePersonal(serviceId, kind) {
      const origin = server()
      const result = await call(origin, `/api/v1/workbench/services/${encodeURIComponent(serviceId)}/shares`, 'POST',
        kind === 'link' ? { kind, days: 7, maxUses: 1 } : { kind })
      return { value: result.token ? new URL(`/app/s/${encodeURIComponent(result.token)}`, origin).href : result.code,
        label: kind === 'link' ? '分享链接' : '一次性授权码' }
    },
    /** Another computer's service, through the workbench: pause or resume (paused), rename (name). */
    updateService: (serviceId, patch) => call(server(), `/api/v1/workbench/services/${encodeURIComponent(serviceId)}`, 'PATCH', patch),
    removeService: serviceId => call(server(), `/api/v1/workbench/services/${encodeURIComponent(serviceId)}`, 'DELETE'),
    revokePersonal: (serviceId, type, id) =>
      call(server(), `/api/v1/workbench/services/${encodeURIComponent(serviceId)}/${type}/${encodeURIComponent(id)}`, 'DELETE'),
    async list() {
      const origin = server()
      const [services, organizations] = await Promise.all([call(origin, '/api/v1/workbench/services'), call(origin, '/api/v1/organizations')])
      return { owned: services.items, shared: services.shared, organizations: organizations.items, canManage }
    },
    async share(serviceId, organizationId) { await call(server(), organizationPath(serviceId, organizationId), 'POST') },
    async revoke(serviceId, organizationId) { await call(server(), organizationPath(serviceId, organizationId), 'DELETE') },
  }
}
