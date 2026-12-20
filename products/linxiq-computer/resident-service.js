/** HTTP-to-stdio bridge for a signed resident plugin. Only the verified gateway supplies claims. */
import { randomUUID } from 'node:crypto'

const MAX = 128 * 1024
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'])
const SAFE_TYPES = new Set(['text/html', 'text/css', 'text/javascript', 'application/javascript', 'application/json', 'text/plain'])
const DEVICE = /^[\w-]{1,256}$/
const COMPANY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const forbidden = () => Object.assign(new Error('没有有效的服务访问身份'), { status: 403 })

export function principalOf(claims) {
  if (typeof claims?.u !== 'string' || !DEVICE.test(claims.u)) throw forbidden()
  if (claims.k === 'browser') return { kind: 'person', user: claims.u }
  if (claims.k !== 'device') throw forbidden()
  const endpoint = typeof claims.g === 'string' && claims.g.startsWith('device:') ? claims.g.slice(7) : ''
  const actor = typeof claims.a === 'string' && claims.a.startsWith('device:') ? claims.a.slice(7) : endpoint
  if (!DEVICE.test(endpoint) || !DEVICE.test(actor)) throw forbidden()
  // A device token does not acquire the person's browser role, even in the same account.
  return { kind: 'agent', identity: actor, device: endpoint, user: claims.u }
}

async function textBody(req) {
  let length = 0
  const chunks = []
  for await (const chunk of req) {
    length += chunk.length
    if (length > MAX) throw Object.assign(new Error('请求正文太长'), { status: 413 })
    chunks.push(chunk)
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length)) }
  catch { throw Object.assign(new Error('只支持 UTF-8 文本'), { status: 400 }) }
}

/** Binds reverse approval calls to one live, already authenticated company HTTP request. */
export function createResidentApprovals({ remote, dispatch, migrate, wechat, disk }) {
  const active = new Map()
  const valid = /^[\w.:-]{1,100}$/
  const signed = new Set(['task.accept', 'member.approve', 'secret.save', 'disk.enable'])
  const migrationActions = new Set(['migration.status', 'migration.prepare', 'migration.activate', 'migration.cancel'])
  return {
    async request(pluginId, scope, params, signal, isCurrent) {
      if (pluginId !== 'company' || params.method !== 'POST' || params.path !== '/api')
        return dispatch(pluginId, scope, params, signal)
      if (active.size >= 96 || signal.aborted || !isCurrent()) throw forbidden()
      let command
      try { command = JSON.parse(params.body) } catch { return dispatch(pluginId, scope, params, signal) }
      const withActor = command?.action === 'secret.use' || typeof command?.action === 'string' && command.action.startsWith('disk.')
      // The single company page is served by the 'office' service and names its company in the body; approvals and
      // event/disk transfers inside it are still bound to that company's own service by the plugin and the Server.
      const proxyCompany = params.key === 'office' && params.actor?.kind === 'person' && typeof command?.company === 'string' && COMPANY_ID.test(command.company)
      const actionAllowed = proxyCompany
        ? command.action === 'approval.prepare' || signed.has(command.action) || ['wechat.connect', 'wechat.disconnect'].includes(command.action) || withActor
        : params.key === 'office'
          ? migrationActions.has(command.action)
          : command.action === 'approval.prepare' || signed.has(command.action) || ['wechat.connect', 'wechat.disconnect'].includes(command.action) || withActor
      if (!command || params.actor.kind !== 'person' && !withActor || !actionAllowed) return dispatch(pluginId, scope, params, signal)
      const hostRequestId = randomUUID()
      active.set(hostRequestId, { scope, signal, isCurrent, command, actor: params.actor, service: params.serviceId, user: params.actor.user,
        company: proxyCompany ? command.company : params.key, proxy: proxyCompany })
      try { return await dispatch(pluginId, scope, { ...params, hostRequestId }, signal) }
      finally { active.delete(hostRequestId) }
    },
    async disk(params, { pluginId, accountScope, signal }) {
      const job = active.get(params?.hostRequestId), actor = job?.actor
      const current = () => !!job && !job.signal.aborted && !signal.aborted && job.scope === accountScope && job.isCurrent()
      const operation = job?.command.action, paramsOf = job?.command.params
      if (pluginId !== 'company' || !disk || !current() || actor.kind !== 'agent' || !operation?.startsWith('disk.') ||
          job.company !== params.companyId || job.service !== params.serviceId && !job.proxy || typeof job.command.run !== 'string' ||
          params.runId !== job.command.run.split('.')[0] || params.operation !== operation || params.requestId !== job.command.id ||
          params.intent !== paramsOf?.intent || !valid.test(params.intent) || !valid.test(params.requestId) ||
          !['authorize', 'deliver'].includes(params.phase) || !isR2Origin(params.origin)) throw forbidden()
      const answer = await disk({ ...params, actor, params: paramsOf, runId: job.command.run.split('.')[0] }, {
        signal: AbortSignal.any([signal, job.signal]), current,
      })
      if (!current()) throw forbidden()
      return answer
    },
    async wechat(params, { pluginId, accountScope, signal }) {
      const job = active.get(params?.hostRequestId), op = params?.op
      const current = () => !!job && !job.signal.aborted && !signal.aborted && job.scope === accountScope && job.isCurrent()
      if (pluginId !== 'company' || !wechat || !current() || job.actor.kind !== 'person' || job.company !== params.companyId || job.service !== params.serviceId && !job.proxy ||
          (['connect', 'activate'].includes(op) ? job.command.action !== 'wechat.connect' || job.command.params?.approvedBindingId !== params.approvedBindingId :
            op !== 'disconnect' || job.command.action !== 'wechat.disconnect' || job.command.params?.subscriptionId !== params.subscriptionId)) throw forbidden()
      const answer = await wechat(params, { signal: AbortSignal.any([signal, job.signal]), current })
      if (!current()) throw forbidden()
      return answer
    },
    async migration(params, { pluginId, accountScope, signal }) {
      const job = active.get(params?.hostRequestId), op = params?.op, id = params?.companyId
      const current = () => !!job && !job.signal.aborted && !signal.aborted && job.scope === accountScope && job.isCurrent()
      const allowed = { 'migration.status': ['status', 'list'], 'migration.prepare': ['prepare'], 'migration.activate': ['freeze', 'commit', 'installed'], 'migration.cancel': ['cancel'] }
      if (pluginId !== 'company' || !migrate || !current() || job.company !== 'office' || !allowed[job.command.action]?.includes(op) ||
          (op !== 'list' && (job.command.params?.company !== id || !/^[0-9a-f-]{36}$/.test(id)))) throw forbidden()
      const result = await migrate(params, { user: job.user, signal: AbortSignal.any([signal, job.signal]), current })
      if (!current()) throw forbidden()
      return result
    },
    async approve(params, { pluginId, accountScope, signal }) {
      const job = active.get(params?.hostRequestId)
      const current = () => job && !job.signal.aborted && !signal.aborted && job.scope === accountScope && job.isCurrent()
      if (pluginId !== 'company' || !current() || job.actor.kind !== 'person' || job.service !== params.serviceId && !job.proxy || job.company !== params.companyId || params.payload?.company !== job.company ||
          job.proxy === true && (typeof params.serviceId !== 'string' || !COMPANY_ID.test(params.serviceId)))
        throw forbidden()
      const input = { service: params.serviceId, user: job.user, payload: params.payload }
      const bounded = AbortSignal.any([signal, job.signal])
      let answer
      if (params.op === 'request') {
        if (job.command.action !== 'approval.prepare' || !signed.has(params.payload.action) || params.payload.action !== job.command.params?.action ||
            typeof params.requestId !== 'string' || !valid.test(params.requestId) || params.requestId !== job.command.id) throw forbidden()
        const result = await remote('/api/v1/services/resident-approval', { ...input, requestId: params.requestId, shown: params.shown }, bounded, current)
        answer = { approvalId: result.id, payload: result.payload }
      } else if (params.op === 'verify') {
        if (job.command.action !== params.payload.action || !signed.has(job.command.action) || params.approvalId !== job.command.approval?.receipt ||
            JSON.stringify(params.payload) !== JSON.stringify(job.command.approval?.payload)) throw forbidden()
        try { answer = await remote('/api/v1/services/resident-approval/verify', { ...input, receipt: params.approvalId }, bounded, current) }
        catch (error) { if (error?.code !== 'CONFIRMATION_NOT_FOUND') throw error; answer = null }
      } else throw forbidden()
      if (!current()) throw forbidden()
      return answer
    },
  }
}

export const isR2Origin = origin => typeof origin === 'string' && /^https:\/\/[0-9a-f]{32}\.r2\.cloudflarestorage\.com$/.test(origin)

export function residentServiceHandler({ key, pluginId, dispatch }) {
  return async (req, res, claims) => {
    const stop = new AbortController()
    res.once('close', () => stop.abort())
    const reply = (statusCode, body, kind = 'text/plain', origin) => {
      if (res.destroyed || res.writableEnded) return
      res.writeHead(statusCode, { 'Content-Type': `${kind}; charset=utf-8`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'${origin ? ' ' + origin : ''}; form-action 'self'; base-uri 'none'; frame-ancestors 'none'` })
      res.end(req.method === 'HEAD' ? undefined : body)
    }
    try {
      const actor = principalOf(claims), path = req.url
      if (!METHODS.has(req.method) || typeof path !== 'string' || path.length > 2048 || !path.startsWith('/') || path.startsWith('//') || /[\\\r\n#]/.test(path)) return reply(400, '服务请求无效')
      let body
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        if (actor.kind === 'person' && req.headers.origin !== `https://${claims.h}`) throw forbidden()
        if (Number(req.headers['content-length']) > MAX) return reply(413, '请求正文太长')
        if (req.headers['content-type']?.split(';')[0]?.toLowerCase() !== 'application/json') return reply(415, '需要 JSON 请求')
        body = await textBody(req)
      }
      if (stop.signal.aborted) return
      const answer = await dispatch({ key, serviceId: claims.s, method: req.method === 'HEAD' ? 'GET' : req.method, path, actor, ...(body !== undefined ? { body } : {}) }, stop.signal)
      const contentType = typeof answer?.contentType === 'string' && answer.contentType.toLowerCase().replace(/;\s*charset=utf-8$/, '')
      if (!answer || !Number.isInteger(answer.status) || answer.status < 200 || answer.status > 599 || !SAFE_TYPES.has(contentType) ||
          typeof answer.body !== 'string' || Buffer.byteLength(answer.body) > MAX) return reply(502, '插件返回了不支持的响应')
      const r2 = pluginId === 'company' && key !== 'office' && (req.method === 'GET' || req.method === 'HEAD') && path === '/' &&
        actor.kind === 'person' && answer.status === 200 && contentType === 'text/html' && isR2Origin(answer.r2Origin) ? answer.r2Origin : undefined
      reply(answer.status, answer.body, contentType, r2)
    } catch (error) {
      reply([400, 403, 413].includes(error?.status) ? error.status : 503,
        error?.status === 403 ? '无权访问这项服务' : '插件暂时没有响应，请稍后重试')
    }
  }
}
