import { createHash } from 'node:crypto'
import { approvalSigner } from './approval-key.js'

const messages = {
  AUTH_INVALID: '灵栖登录已失效，请重新登录',
  APPROVAL_KEY_REQUIRED: '安全增强已打开，这台电脑还没登记，请在已登记的电脑上操作',
  APPROVAL_ENROLLMENT_LOCKED: '安全增强已打开，请在已登记的电脑上批准这台电脑登记',
  APPROVAL_INVALID: '这次确认已失效或服务状态有变化，请重试',
  APPROVAL_DEVICE_REQUIRED: '请在 Mac 或 Windows 客户端确认这项操作',
  ORGANIZATION_NOT_FOUND: '你已不在该组织中，请刷新',
  SERVICE_PUBLISHER_UPDATE_REQUIRED: '请先升级并启动发布这项服务的灵栖客户端',
  SERVICE_NOT_FOUND: '没有这个服务',
  SERVICE_TARGET_NOT_ALLOWED: '灵栖不允许发布这个转发目标',
  DEVICE_PERMISSION_UNSUPPORTED: '请先以账号登录本机，再调整远程权限',
}
const keyPath = '/api/v1/account/approval-key'
const approvalPath = '/api/v1/account/approvals'
const organizationPath = (serviceId, organizationId) =>
  `/api/v1/workbench/services/${encodeURIComponent(serviceId)}/organizations/${encodeURIComponent(organizationId)}`

/** Only the desktop service page uses these actions. They are kept out of the local Agent and CLI methods. */
/** How long a computer that is not registered waits for a registered one to approve (the Server keeps a request 3 min). */
const APPROVAL_WAIT_MS = 170_000

export function createServiceSharing({ home, server, token, request = fetch, signer = approvalSigner, wait = APPROVAL_WAIT_MS, every = 2000 }) {
  async function call(origin, path, method = 'GET', body, approvalId) {
    if (server() !== origin) throw new Error('灵栖服务器已切换，请重试')
    const access = await token()
    if (server() !== origin) throw new Error('灵栖服务器已切换，请重试')
    const response = await request(new URL(path, origin), { method, redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${access}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(approvalId ? { 'x-linxiq-approval': approvalId } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) {
      const code = data?.error?.code ?? `HTTP_${response.status}`
      if (path === keyPath && method === 'POST' && code === 'AUTH_INVALID') throw new Error('灵栖账号密码不正确')
      throw Object.assign(new Error(messages[code] ?? `灵栖服务器拒绝了请求（${code}）`), { code, approval: data.approval })
    }
    return data
  }

  function localSigner(origin, userId, deviceId) {
    const scope = 'remote-' + createHash('sha256').update(JSON.stringify([new URL(origin).origin, userId, deviceId])).digest('hex').slice(0, 24)
    const approval = signer({ home, scope })
    if (!approval) throw new Error('这台电脑不支持本人确认，请在 Mac 或 Windows 上操作')
    return approval
  }
  /** The Server's own address, as it names itself (its account listing): a computer may reach it by another (an IP). */
  const named = new Map()
  async function sameServer(origin, stated) {
    if (stated === new URL(origin).origin) return true
    if (!named.has(origin)) {
      const { serverUrl } = await call(origin, '/api/v1/account/devices?identity=application')
      if (typeof serverUrl === 'string' && URL.canParse(serverUrl)) named.set(origin, new URL(serverUrl).origin)
    }
    return named.get(origin) === stated
  }
  async function sign(origin, challenge, expected) {
    const parsed = JSON.parse(challenge.text)
    if (parsed.purpose !== 'linxiq.remote.approval' || parsed.version !== 1 || typeof parsed.origin !== 'string'
      || parsed.id !== challenge.id || Object.entries(expected).some(([name, value]) => parsed.action?.[name] !== value)
      || !await sameServer(origin, parsed.origin)) {
      throw new Error('灵栖服务器返回的确认内容与请求不一致')
    }
    const approval = localSigner(origin, parsed.userId, parsed.deviceId)
    const proof = await approval.sign(challenge.text)
    return { id: challenge.id, signature: proof.sig, key: proof.key }
  }

  const platformSupportsApproval = process.platform === 'darwin' || process.platform === 'win32'
  async function answer(origin, id, allow) {
    const path = `${approvalPath}/${encodeURIComponent(id)}`
    if (!allow) { await call(origin, path, 'DELETE'); return }
    const challenge = await call(origin, `${path}/sign`)
    const { signature } = await sign(origin, challenge, { type: 'account.change' })
    await call(origin, path, 'PUT', { id, signature })
  }
  /**
   * A change the Server holds for the person's approval (APPROVAL_REQUIRED): a registered computer signs it here; one
   * that is not waits for a registered one to approve it (the Server tells them at once, notices), then goes on by
   * itself. `onWait(text)` says what it waits for.
   */
  async function guarded(origin, path, method, body, { onWait } = {}) {
    try { return await call(origin, path, method, body) }
    catch (error) {
      if (error.code !== 'APPROVAL_REQUIRED' || typeof error.approval?.id !== 'string') throw error
      const id = error.approval.id
      let pending = await call(origin, `${approvalPath}/${id}`)
      if (pending.status !== 'approved') {
        if (pending.status !== 'pending') throw new Error(messages.APPROVAL_INVALID)
        const status = platformSupportsApproval ? await call(origin, keyPath) : null
        if (status?.registered) await answer(origin, id, true)
        else {
          onWait?.('已把这项修改发到已登记的电脑：在那台电脑上打开灵栖「设置 → 安全增强」批准（3 分钟内有效），批准后这里自动完成')
          const until = Date.now() + wait
          while (pending.status === 'pending' && Date.now() < until) {
            await new Promise(resolve => setTimeout(resolve, every))
            pending = await call(origin, `${approvalPath}/${id}`)
          }
          if (pending.status !== 'approved') {
            throw new Error(pending.status === 'pending' ? '已登记的电脑没有在 3 分钟内批准这项修改，可以再试一次'
              : '这项修改被拒绝了，或批准请求已过期')
          }
        }
      }
      return call(origin, path, method, body, id)
    }
  }
  async function enroll(password, recoveryCode) {
    const origin = server()
    const state = await call(origin, keyPath)
    const key = await localSigner(origin, state.userId, state.deviceId).prepare()
    const data = { key, ...(password ? { password } : {}), ...(recoveryCode ? { recoveryCode } : {}) }
    let pending
    try { pending = await call(origin, keyPath, 'POST', data) }
    catch (error) {
      if (error.code !== 'APPROVAL_REQUIRED' || !error.approval?.id) throw error
      const id = error.approval.id
      const status = await call(origin, `${approvalPath}/${id}`)
      if (status.status !== 'approved') throw new Error('请在已登记的电脑上打开「安全增强」批准这台电脑登记，再点一次「登记这台电脑」。')
      pending = await call(origin, keyPath, 'POST', data, id)
    }
    const proof = await sign(origin, pending, { type: 'key.enroll' })
    if (proof.key !== key) throw new Error('这台电脑的确认密钥已改变，请重试')
    await call(origin, keyPath, 'PUT', proof)
  }
  return {
    change: (path, method, body, options) => guarded(server(), path, method, body, options),
    toolPermissions: () => call(server(), '/api/v1/device/tool-permissions'),
    /** 安全增强: { enabled, computers: [{ deviceId, name, platform }] }. */
    protection: () => call(server(), '/api/v1/account/protection'),
    platformSupportsApproval,
    answer: (id, allow) => answer(server(), id, allow),
    async approvalState() {
      if (!platformSupportsApproval) return {}
      const origin = server()
      const [key, inbox] = await Promise.all([call(origin, keyPath), call(origin, approvalPath)])
      return { key, items: inbox.items }
    },
    enroll,
    async issuePersonal(serviceId, kind) {
      const origin = server()
      const result = await guarded(origin, `/api/v1/workbench/services/${encodeURIComponent(serviceId)}/shares`, 'POST',
        kind === 'link' ? { kind, days: 7, maxUses: 1 } : { kind })
      return { value: result.token ? new URL(`/app/s/${encodeURIComponent(result.token)}`, origin).href : result.code,
        label: kind === 'link' ? '分享链接' : '一次性授权码' }
    },
    /** Another computer's service, through the workbench: pause or resume (paused), rename (name). */
    updateService: (serviceId, patch) => guarded(server(), `/api/v1/workbench/services/${encodeURIComponent(serviceId)}`, 'PATCH', patch),
    removeService: serviceId => guarded(server(), `/api/v1/workbench/services/${encodeURIComponent(serviceId)}`, 'DELETE'),
    async revokePersonal(serviceId, type, id) {
      return guarded(server(), `/api/v1/workbench/services/${encodeURIComponent(serviceId)}/${type}/${encodeURIComponent(id)}`, 'DELETE')
    },
    async sendRecoveryCode(email) {
      const response = await request(new URL('/api/v1/auth/email-code', server()), { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ purpose: 'approval-recovery', email }), signal: AbortSignal.timeout(10_000) })
      if (!response.ok) throw new Error('暂时无法发送验证码')
    },
    async list() {
      const origin = server()
      const [services, organizations, approval] = await Promise.all([
        call(origin, '/api/v1/workbench/services'), call(origin, '/api/v1/organizations'),
        platformSupportsApproval ? call(origin, keyPath) : Promise.resolve({ registered: false, canEnroll: false }),
      ])
      return { owned: services.items, shared: services.shared, organizations: organizations.items, approval, platformSupportsApproval }
    },
    async share(serviceId, organizationId) {
      const origin = server(), path = organizationPath(serviceId, organizationId)
      const pending = await call(origin, path, 'POST')
      // 安全增强 off: shared at once, nothing to sign.
      if (typeof pending?.text !== 'string') return
      const { id, signature } = await sign(origin, pending, { type: 'service.organization.share', serviceId, organizationId })
      await call(origin, path, 'PUT', { id, signature })
    },
    async revoke(serviceId, organizationId) {
      await call(server(), organizationPath(serviceId, organizationId), 'DELETE')
    },
  }
}
