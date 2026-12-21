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
export function createResidentApprovals({ remote, dispatch, migrate, wechat, disk, storage, activeOffice = () => false }) {
  const active = new Map()
  const valid = /^[\w.:-]{1,100}$/
  const signed = new Set(['task.accept', 'task.takeover.allow', 'member.approve', 'member.update', 'member.leave', 'signer.remove', 'hiring.end', 'card.answer', 'secret.save', 'disk.enable', 'backup.restore', 'backup.configure', 'backup.fetch'])
  const migrationActions = new Set(['office.list', 'office.create', 'migration.status', 'migration.prepare', 'migration.activate', 'migration.cancel'])
  return {
    async request(pluginId, scope, params, signal, isCurrent, proof) {
      const path = params.path?.split('?')[0], office = params.key === 'office'
      if (pluginId !== 'company' || params.method !== 'POST' ||
          (path !== '/api' && !(office && COMPANY_ID.test(params.serviceId) && path === `/s/${params.serviceId}/api`)))
        return dispatch(pluginId, scope, params, signal)
      if (active.size >= 96 || signal.aborted || !isCurrent()) throw forbidden()
      let command
      try { command = JSON.parse(params.body) } catch { return dispatch(pluginId, scope, params, signal) }
      const action = command?.action
      const diskAction = ['disk.get', 'disk.begin', 'disk.parts', 'disk.part', 'disk.complete', 'disk.abort', 'disk.chunk'].includes(action)
      const company = office ? (typeof command?.company === 'string' && COMPANY_ID.test(command.company) ? command.company : undefined) : params.key
      const actionAllowed = params.actor?.kind === 'person'
        ? company ? action === 'approval.prepare' || signed.has(action) || ['wechat.sources', 'wechat.directory', 'wechat.request',
          'wechat.bindings', 'wechat.connect', 'wechat.disconnect', 'member.candidates', 'member.enroll', 'member.retireAgent', 'storage.setup'].includes(action)
          : office && migrationActions.has(action) && command.company === undefined
        : params.actor?.kind === 'agent' && company && diskAction
      if (!actionAllowed) return dispatch(pluginId, scope, params, signal)
      const hostRequestId = randomUUID()
      active.set(hostRequestId, { scope, signal, isCurrent, command, proof, actor: params.actor, service: params.serviceId, user: params.actor.user,
        company: company ?? 'office' })
      try { return await dispatch(pluginId, scope, { ...params, hostRequestId }, signal) }
      finally { active.delete(hostRequestId) }
    },
    async candidates(params, { pluginId, accountScope, signal }) {
      const job = active.get(params?.hostRequestId)
      const current = () => !!job && !job.signal.aborted && !signal.aborted && job.scope === accountScope && job.isCurrent()
      if (pluginId !== 'company' || !current() || job.actor.kind !== 'person' || !(['member.candidates', 'member.enroll', 'member.retireAgent'].includes(job.command.action) || job.command.action === 'storage.setup' && job.command.params?.kind === 'purpose') ||
          job.company !== params.companyId || job.service !== params.serviceId) throw forbidden()
      if (job.command.action === 'member.retireAgent') {
        if (!activeOffice(job.company, job.service, accountScope) || typeof job.proof !== 'string' ||
            job.command.params.member !== params.member || !params.retire) throw forbidden()
        return remote('/api/v1/services/resident-enroll', { company:job.company, service:job.service, user:job.user,
          request:job.command.id, proof:job.proof, target:params.target, name:params.name, reuse:params.identity, retire:true },
          AbortSignal.any([signal,job.signal]), current)
      }
      if (job.command.action === 'member.enroll') {
        if (!activeOffice(job.company, job.service, accountScope) || typeof job.proof !== 'string' || !valid.test(job.command.id)) throw forbidden()
        const { target, agent, access, name, reuse } = job.command.params
        const response = await remote('/api/v1/services/resident-enroll', { company: job.company, service: job.service, user: job.user,
          request: job.command.id, proof: job.proof, target, agent, access, name, reuse }, AbortSignal.any([signal, job.signal]), current)
        if (!current()) throw forbidden()
        return response
      }
      const result = await remote('/api/v1/services/resident-candidates', { service: job.service, company: job.company, user: job.user }, AbortSignal.any([signal, job.signal]), current)
      if (!current()) throw forbidden()
      return result
    },
    async storage(params, { pluginId, accountScope, signal }) {
      const job = active.get(params?.hostRequestId)
      const current = () => !!job && !job.signal.aborted && !signal.aborted && job.scope === accountScope && job.isCurrent()
      if (pluginId !== 'company' || !storage || !current() || job.actor.kind !== 'person' || job.command.action !== 'storage.setup' ||
          job.company !== params.companyId || job.service !== params.serviceId || job.command.params?.kind !== params.kind ||
          !activeOffice(job.company, job.service, accountScope) ||
          ['name','member','quotaGiB','visibility','attempt','collect'].some(key => job.command.params?.[key] !== params[key]) ||
          params.kind === 'removePurpose' && params.purpose !== job.command.params.purpose) throw forbidden()
      const result = await storage(params, { current })
      if (!current()) throw forbidden()
      return result
    },
    async disk(params, { pluginId, accountScope, signal }) {
      const job = active.get(params?.hostRequestId), actor = job?.actor
      const current = () => !!job && !job.signal.aborted && !signal.aborted && job.scope === accountScope && job.isCurrent()
      const operation = job?.command.action, paramsOf = job?.command.params
      if (pluginId !== 'company' || !disk || !current() || actor.kind !== 'agent' || !operation?.startsWith('disk.') ||
          job.company !== params.companyId || job.service !== params.serviceId || typeof job.command.run !== 'string' ||
          params.runId !== job.command.run.split('.')[0] || params.operation !== operation || params.requestId !== job.command.id ||
          params.intent !== paramsOf?.intent || !valid.test(params.intent) || !valid.test(params.requestId) ||
          !['authorize', 'deliver'].includes(params.phase) || !(isR2Origin(params.origin) || params.origin === 'local' && params.phase === 'authorize')) throw forbidden()
      const answer = await disk({ ...params, actor, params: paramsOf, runId: job.command.run.split('.')[0] }, {
        signal: AbortSignal.any([signal, job.signal]), current,
      })
      if (!current()) throw forbidden()
      return answer
    },
    async wechat(params, { pluginId, accountScope, signal }) {
      const job = active.get(params?.hostRequestId), op = params?.op
      const path = '/api/v1/services/company-wechat-management'
      if (pluginId === 'company' && params?.ticket && ['progress', 'connect', 'activate'].includes(op)) {
        // A continuation may resume only the receipt originally requested from a
        // signed owner browser. It cannot enumerate contacts or start a request.
        const { serviceId: service, companyId: company, ticket, completed } = params
        const live = () => !signal.aborted && activeOffice(company, service, accountScope)
        if (![service, company, ticket].every(id => typeof id === 'string' && COMPANY_ID.test(id)) || !live()) throw forbidden()
        const state = await remote(path, { service, company, input: { op: 'progress', ticket,
          ...(op === 'progress' && completed && { completed }) } }, signal, live)
        if (!live()) throw forbidden()
        if (op === 'progress') return state
        if (!wechat || state?.state !== 'ready' || !state.rows?.some(r => r.approvedBindingId === params.approvedBindingId)) throw forbidden()
        const answer = await wechat(params, { signal, current: live })
        if (!live()) throw forbidden()
        return answer
      }
      const current = () => !!job && !job.signal.aborted && !signal.aborted && job.scope === accountScope && job.isCurrent()
      if (pluginId === 'company' && ['sources', 'directory', 'request'].includes(op)) {
        if (!current() || job.actor.kind !== 'person' || job.company !== params.companyId || job.service !== params.serviceId ||
            job.command.action !== 'wechat.' + op || typeof job.proof !== 'string') throw forbidden()
        const input = { ...job.command.params, op, ...(op === 'request' && { requestId: job.command.id, recipient: params.recipient }) }
        const answer = await remote(path, { service: job.service, company: job.company, input, proof: job.proof },
          AbortSignal.any([signal, job.signal]), current)
        if (!current()) throw forbidden()
        return answer
      }
      if (pluginId !== 'company' || !wechat || !current() || job.actor.kind !== 'person' || job.company !== params.companyId || job.service !== params.serviceId ||
          (op === 'list' ? job.command.action !== 'wechat.bindings' :
            ['connect', 'activate'].includes(op) ? job.command.action !== 'wechat.connect' || job.command.params?.approvedBindingId !== params.approvedBindingId :
            op !== 'disconnect' || job.command.action !== 'wechat.disconnect' || job.command.params?.subscriptionId !== params.subscriptionId)) throw forbidden()
      const answer = await wechat(params, { signal: AbortSignal.any([signal, job.signal]), current })
      if (!current()) throw forbidden()
      return answer
    },
    async migration(params, { pluginId, accountScope, signal }) {
      const job = active.get(params?.hostRequestId), op = params?.op, id = params?.companyId
      const current = () => !!job && !job.signal.aborted && !signal.aborted && job.scope === accountScope && job.isCurrent()
      const allowed = { 'office.list': ['list'], 'office.create': ['list'], 'migration.status': ['status', 'list'], 'migration.prepare': ['prepare'], 'migration.activate': ['freeze', 'commit', 'installed'], 'migration.cancel': ['cancel'] }
      if (pluginId !== 'company' || !migrate || !current() || job.company !== 'office' || !allowed[job.command.action]?.includes(op) ||
          (op !== 'list' && (job.command.params?.company !== id || !/^[0-9a-f-]{36}$/.test(id)))) throw forbidden()
      const result = await migrate(params, { user: job.user, signal: AbortSignal.any([signal, job.signal]), current })
      if (!current()) throw forbidden()
      return result
    },
    async approve(params, { pluginId, accountScope, signal }) {
      // Background jobs only check an existing mailbox decision. A request for
      // approval still needs a live authenticated browser and the exact action.
      if (params?.op === 'decision' || params?.op === 'completed') {
        const { user, serviceId, companyId, payload, approvalId, op, state } = params
        const live = () => pluginId === 'company' && !signal.aborted && activeOffice(companyId, serviceId, accountScope)
        if (!live() || ![user, serviceId, companyId, approvalId].every(id => typeof id === 'string' && COMPANY_ID.test(id)) ||
            payload?.company !== companyId || !signed.has(payload.action) || op === 'completed' && !['applied', 'failed'].includes(state))
          throw forbidden()
        const answer = await remote('/api/v1/services/resident-approval/' + op,
          { service: serviceId, user, payload, receipt: approvalId, ...(op === 'completed' && { state }) }, signal, live)
        if (!live() || (answer?.state === 'approved' && answer.user !== user)) throw forbidden()
        return answer
      }
      const job = active.get(params?.hostRequestId)
      const current = () => job && !job.signal.aborted && !signal.aborted && job.scope === accountScope && job.isCurrent()
      if (pluginId !== 'company' || !current() || job.actor.kind !== 'person' || job.service !== params.serviceId || job.company !== params.companyId || params.payload?.company !== job.company)
        throw forbidden()
      const input = { service: params.serviceId, user: job.user, payload: params.payload }
      const bounded = AbortSignal.any([signal, job.signal])
      let answer
      if (params.op === 'request') {
        if (job.command.action !== 'approval.prepare' || !signed.has(params.payload.action) || params.payload.action !== job.command.params?.action ||
            typeof params.requestId !== 'string' || !valid.test(params.requestId) || params.requestId !== job.command.id) throw forbidden()
        const result = await remote('/api/v1/services/resident-approval', { ...input, requestId: params.requestId, shown: params.shown, ...(params.auto === true && { auto: true }) }, bounded, current)
        answer = { approvalId: result.id, payload: result.payload, ...(params.auto === true && result.auto === true && { auto: true }) }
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
      const answer = await dispatch({ key, serviceId: claims.s, method: req.method === 'HEAD' ? 'GET' : req.method, path, actor, ...(body !== undefined ? { body } : {}) }, stop.signal, req.headers['linxiq-assertion'])
      const contentType = typeof answer?.contentType === 'string' && answer.contentType.toLowerCase().replace(/;\s*charset=utf-8$/, '')
      if (!answer || !Number.isInteger(answer.status) || answer.status < 200 || answer.status > 599 || !SAFE_TYPES.has(contentType) ||
          typeof answer.body !== 'string' || Buffer.byteLength(answer.body) > MAX) return reply(502, '插件返回了不支持的响应')
      const pathname = typeof path === 'string' ? path.split(/[?#]/)[0] : ''
      const pageForCompany = key === 'office'
        ? /^(?:\/s\/[^/]+)?\/(?:c|company)\/[0-9a-f-]{36}(?:\/|$)/i.test(pathname)
        : pathname === '/'
      const r2 = pluginId === 'company' && (req.method === 'GET' || req.method === 'HEAD') && pageForCompany &&
        actor.kind === 'person' && answer.status === 200 && contentType === 'text/html' && isR2Origin(answer.r2Origin) ? answer.r2Origin : undefined
      reply(answer.status, answer.body, contentType, r2)
    } catch (error) {
      reply([400, 403, 413].includes(error?.status) ? error.status : 503,
        error?.status === 403 ? '无权访问这项服务' : '插件暂时没有响应，请稍后重试')
    }
  }
}
