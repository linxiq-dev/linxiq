/**
 * Canonical inputSchemas and dispatch for the 1.0 gateway's core tools (`link_storage`, `link_services`),
 * plus the shared `link_assist` inputSchema used by `local-mcp.js`.
 *
 * `*_TOOL_SCHEMA` must stay deep-equal to `linxiq-remote/products/remote-server/src/contracts/mcp-manifest.ts`
 * (guarded by `tests/mcp-schema-contract.test.mjs` which imports `mcp-manifest.ts` directly).
 * `additionalProperties` is `false`, so both `action` and legacy `op` are explicit schema fields.
 */

import { checkServiceDeadline, withServiceDeadline } from './service-call-deadline.js'

const STORAGE_OPS = ['list', 'read', 'write', 'delete', 'restore', 'history', 'pin', 'unpin', 'conflicts', 'status', 'sync', 'resolve', 'quota']
const DIRECT_UPLOAD_MAX_BYTES = 4 * 1024 * 1024

export const STORAGE_TOOL_SCHEMA = {
  type: 'object',
  required: [],
  properties: {
    action: { type: 'string', enum: [...STORAGE_OPS] },
    op: { type: 'string', enum: [...STORAGE_OPS] },
    path: { type: 'string' },
    prefix: { type: 'string' },
    includeDeleted: { type: 'boolean' },
    includeItems: { type: 'boolean' },
    limit: { type: 'integer', minimum: 1, maximum: 500 },
    offset: { type: 'integer', minimum: 0 },
    baseRev: { type: 'integer', minimum: 0 },
    content: { type: 'string' },
    text: { type: 'string' },
    encoding: { type: 'string', enum: ['utf8', 'base64'] },
    rev: { type: 'integer', minimum: 1 },
    resolution: { type: 'string', enum: ['local', 'cloud', 'agent'] },
  },
  additionalProperties: false,
}

export const SERVICES_TOOL_SCHEMA = {
  type: 'object',
  required: [],
  properties: {
    action: { type: 'string', enum: ['list', 'publish', 'pause', 'resume', 'delete', 'remove', 'call', 'read_response'] },
    op: { type: 'string', enum: ['list'] },
    device: { type: 'string' },
    serviceId: { type: 'string' },
    slug: { type: 'string' },
    name: { type: 'string' },
    localPort: { type: 'integer', minimum: 1, maximum: 65535 },
    url: { type: 'string' },
    entry: { type: 'string' },
    target: { type: 'string' },
    method: { type: 'string' },
    path: { type: 'string' },
    headers: { type: 'object' },
    body: { type: 'string' },
    saveToPath: { type: 'string' },
    timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000 },
    responseId: { type: 'string' },
    encoding: { type: 'string', enum: ['utf8', 'base64'] },
    maxBytes: { type: 'integer', minimum: 1, maximum: 1048576 },
    limit: { type: 'integer', minimum: 1, maximum: 500 },
    offset: { type: 'integer', minimum: 0 },
  },
  additionalProperties: false,
}

export const ASSIST_TOOL_SCHEMA = {
  type: 'object',
  required: [],
  properties: {
    action: { type: 'string', enum: ['status', 'connect', 'end'] },
    code: { type: 'string' },
    password: { type: 'string' },
    grantId: { type: 'string' },
    end: { type: 'string' },
  },
  additionalProperties: false,
}

const textResult = value => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] })
const conflictCode = error => error?.code === 'CONFLICT' || error?.code === 'STORAGE_CONFLICT' || error?.code === 'INVALID_REQUEST'

/**
 * `link_storage`: unified `action` (primary) / `op` (legacy) dispatch onto `v1Drive(op, ...)` plus
 * optimistic-lock ergonomics per plan §6.3:
 *  - `delete` without explicit `baseRev` reads current rev first (idempotent when already tombstoned).
 *  - `restore` uses `baseRev` (current rev, auto-filled when omitted) + `targetRev` (`rev` in schema = revision to restore).
 *  - `write`/`resolve` keep strict baseRev semantics: overwriting an existing path without `baseRev` refuses with the
 *    current baseRev in the message; conflicts are enriched with the current baseRev so the next call succeeds.
 *  - `encoding: 'base64'` decodes `content` into bytes for real binary cloud-drive files.
 */
export function createLinkStorageCoreTool({ v1Drive }) {
  async function findObject(path) {
    const res = await v1Drive({ op: 'list', prefix: path, includeDeleted: true })
    const items = Array.isArray(res?.items) ? res.items : []
    return items.find(item => item?.path === path) ?? null
  }

  return {
    name: 'link_storage',
    description: 'Operate on the 1.0 R2 Cloud Drive: list (active files by default; prefix matches standard path prefix; pass includeDeleted: true for trash), read (returns text + current rev, or encoding:"base64" for binary contentBase64), write (<= 4 MiB direct upload per call; for > 4 MiB use CLI `linxiq storage put`; encoding:"utf8"|"base64"), delete, restore (path + optional rev), history, pin, unpin, conflicts, resolve, status (compact summary by default; pass includeItems:true or limit/offset to include file entries), sync, quota. Uses action (or legacy op). New-file writes accept baseRev: 0 or omitted; overwriting an existing path or resolve requires explicit baseRev and stops on conflict with current baseRev in the error; delete auto-reads current baseRev when omitted.',
    inputSchema: STORAGE_TOOL_SCHEMA,
    async call(args = {}) {
      const op = args.action ?? args.op
      if (!op) throw Object.assign(new Error('link_storage 需要 action（如 list/read/write/delete/restore/history/sync/quota）'), { code: 'INVALID_REQUEST' })
      let out
      try {
        if (op === 'list') {
          out = await v1Drive({ op: 'list', prefix: args.prefix, ...(args.path ? { path: args.path } : {}), includeDeleted: args.includeDeleted === true })
          if ((args.limit !== undefined || args.offset !== undefined) && Array.isArray(out?.items)) {
            const total = out.items.length
            const offset = Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0
            const limit = Number.isInteger(args.limit) ? Math.max(1, Math.min(500, args.limit)) : total
            const items = out.items.slice(offset, offset + limit)
            out = { ...out, items, total, offset, limit, hasMore: offset + items.length < total }
          }
        } else if (op === 'status') {
          const raw = await v1Drive({ op: 'status' })
          const allItems = Array.isArray(raw?.items) ? raw.items : []
          const activeCount = allItems.filter(i => !i?.deletedAt).length
          const trashCount = allItems.length - activeCount
          const { items: _dropped, ...rest } = raw ?? {}
          const summary = {
            ...rest,
            counts: {
              active: activeCount,
              trash: trashCount,
              total: allItems.length,
              pins: Array.isArray(raw?.pins) ? raw.pins.length : 0,
              conflicts: Array.isArray(raw?.conflicts) ? raw.conflicts.length : 0,
            },
            maxDirectUploadBytes: DIRECT_UPLOAD_MAX_BYTES,
          }
          if (args.includeItems === true || args.limit !== undefined || args.offset !== undefined) {
            const filtered = args.includeDeleted === false ? allItems.filter(i => !i?.deletedAt) : allItems
            const total = filtered.length
            const offset = Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0
            const limit = Number.isInteger(args.limit) ? Math.max(1, Math.min(500, args.limit)) : total
            const page = filtered.slice(offset, offset + limit)
            out = { ...summary, items: page, total, offset, limit, hasMore: offset + page.length < total }
          } else {
            out = summary
          }
        } else if (op === 'read') {
          out = await v1Drive({
            op: 'read',
            path: args.path,
            ...(args.rev !== undefined ? { rev: args.rev } : {}),
            ...(args.encoding !== undefined ? { encoding: args.encoding } : {}),
          })
        } else if (op === 'write') {
          const bytes = args.encoding === 'base64'
            ? Buffer.from(String(args.content ?? args.text ?? ''), 'base64')
            : Buffer.from(String(args.content ?? args.text ?? ''), 'utf8')
          if (bytes.byteLength > DIRECT_UPLOAD_MAX_BYTES) {
            throw Object.assign(
              new Error(`单次直传写入大小 ${bytes.byteLength} 字节，超出 4 MiB（${DIRECT_UPLOAD_MAX_BYTES} 字节）上限；更大文件请使用 CLI \`linxiq storage put <本机文件> <云盘路径>\` 走两段流式上传。`),
              { code: 'PAYLOAD_TOO_LARGE', details: { maxBytes: DIRECT_UPLOAD_MAX_BYTES, actualBytes: bytes.byteLength } },
            )
          }
          let baseRev = args.baseRev
          if (baseRev === undefined) {
            const existing = await findObject(args.path)
            if (existing) {
              throw Object.assign(new Error(`覆盖已有云盘文件必须显式传 baseRev（当前版本 baseRev 为 ${existing.rev}，请带上该值重试）；新建文件可省略或传 baseRev: 0`), { code: 'BASE_REV_REQUIRED' })
            }
            baseRev = 0
          }
          out = await v1Drive({ op: 'write', path: args.path, baseRev: Number(baseRev), bytes })
        } else if (op === 'delete') {
          let baseRev = args.baseRev
          if (baseRev === undefined) {
            const existing = await findObject(args.path)
            if (!existing) throw Object.assign(new Error(`云盘里找不到要删除的文件：${args.path}`), { code: 'STORAGE_NOT_FOUND' })
            if (existing.deletedAt || existing.deleted === true) {
              out = { alreadyDeleted: true, path: args.path, rev: existing.rev }
              return textResult(out)
            }
            baseRev = existing.rev
          }
          out = await v1Drive({ op: 'delete', path: args.path, baseRev: Number(baseRev) })
        } else if (op === 'restore') {
          const targetRev = args.rev !== undefined ? Number(args.rev) : undefined
          const existing = await findObject(args.path)
          const baseRev = args.baseRev !== undefined ? Number(args.baseRev) : existing?.rev
          if (baseRev === undefined) throw Object.assign(new Error(`云盘里找不到要恢复的文件：${args.path}`), { code: 'STORAGE_NOT_FOUND' })
          out = await v1Drive({ op: 'restore', path: args.path, baseRev, ...(targetRev !== undefined ? { targetRev } : {}) })
        } else if (op === 'history') {
          out = await v1Drive({ op: 'history', path: args.path })
        } else if (op === 'resolve') {
          out = await v1Drive({ op: 'resolve', path: args.path, resolution: args.resolution, ...(args.baseRev !== undefined ? { baseRev: Number(args.baseRev) } : {}) })
        } else {
          out = await v1Drive({ op, ...(args.path !== undefined ? { path: args.path } : {}), ...(args.prefix !== undefined ? { prefix: args.prefix } : {}), ...(args.baseRev !== undefined ? { baseRev: args.baseRev } : {}) })
        }
      } catch (error) {
        if (conflictCode(error) && error?.code !== 'BASE_REV_REQUIRED' && args.path) {
          let currentRev = error?.details?.currentRev
          if (currentRev === undefined) {
            try { currentRev = (await findObject(args.path))?.rev } catch { /* best-effort */ }
          }
          const hint = currentRev !== undefined ? `当前版本 baseRev 为 ${currentRev}，请带上该值重试` : '请先用 link_storage list 查询当前版本 baseRev 再重试'
          throw Object.assign(new Error(`${error?.message ?? error}（${hint}）`), { code: error?.code ?? 'CONFLICT', details: error?.details })
        }
        throw error
      }
      return textResult(out)
    },
  }
}

/**
 * `link_services`: unified `action` / `op: 'list'` dispatch.
 * `deps`:
 *  - servicesV1({ op, id?, patch? })  control-plane REST wrapper
 *  - services()                       local services workbench (or undefined when not logged in)
 *  - serviceAccess()                  local service-access helper (`.call({target, method, path, headers, body})`)
 *  - isLocalDevice(deviceArg)         true when `device` omitted or refers to this computer
 *  - callDevice({ args, agentLabel, sessionId, requestId })  forwards to device-side link_services via gateway sessions
 *  - selfLabel()                      human label for `by`
 */
export function createLinkServicesCoreTool(deps) {
  const normalizeDto = (s, localItem) => {
    const publisherConnected = typeof s.publisherConnected === 'boolean' ? s.publisherConnected : null
    let runtimeStatus
    if (s.status === 'paused' || s.status === 'paused_by_plan') runtimeStatus = s.status
    else if (localItem?.status === 'app-down') runtimeStatus = 'app-down'
    else if (localItem?.status === 'online') runtimeStatus = 'online'
    else if (localItem?.status === 'connecting') runtimeStatus = 'connecting'
    else if (publisherConnected === true) runtimeStatus = 'online'
    else if (publisherConnected === false) runtimeStatus = 'channel-disconnected'
    return {
      id: s.id, slug: s.slug, name: s.name, deviceId: s.deviceId,
      ...(s.host ? { host: s.host } : {}),
      url: s.url || (s.host ? `https://${s.host}` : undefined),
      ...(s.localPort !== undefined ? { localPort: s.localPort } : {}),
      entry: s.entry ?? '/',
      status: s.status,
      ...(publisherConnected !== null ? { publisherConnected } : {}),
      ...(runtimeStatus ? { runtimeStatus } : {}),
      ...(localItem?.error ? { healthError: localItem.error } : {}),
    }
  }

  async function registryItems() {
    const res = await deps.servicesV1({ op: 'list' })
    return Array.isArray(res?.items) ? res.items : []
  }

  function matchItem(items, args, { unique = false } = {}) {
    const pick = list => {
      const matches = args.serviceId ? list.filter(s => s.id === args.serviceId)
        : args.slug ? list.filter(s => s.slug === args.slug)
        : args.target ? list.filter(s => s.host === args.target || s.url === args.target || s.slug === args.target || s.name === args.target)
        : args.name ? list.filter(s => s.name === args.name) : []
      if (unique && matches.length > 1) throw Object.assign(new Error('有多个匹配的服务，请用唯一的 serviceId 或完整地址'), { code: 'SERVICE_TARGET_AMBIGUOUS' })
      return matches[0]
    }
    const localFirst = args.device && deps.isLocalDevice(args.device) ? items.filter(s => deps.isLocalDevice(s.deviceId)) : items
    return pick(localFirst) ?? pick(items)
  }

  async function resolveServiceId(args) {
    if (args.serviceId && !args.slug && !args.name) return args.serviceId
    const item = matchItem(await registryItems(), args)
    if (item?.id) return item.id
    if (args.serviceId) return args.serviceId
    throw Object.assign(new Error('请用 serviceId 或 slug 指明要操作的服务（可用 link_services action:"list" 查看）'), { code: 'SERVICE_NOT_FOUND' })
  }

  return {
    name: 'link_services',
    description: 'List, publish, pause, resume, delete/remove, call, or read large responses of HTTP/WS shared services (1.0). action="list" without device returns account service registry; action="publish" {name, localPort or url, slug?, entry?} publishes a local app; action="call" {serviceId/slug/target, method?, path?, headers?, body?, saveToPath?, timeoutMs?} sends one authenticated request (responses >64 KiB up to 100 MiB are automatically spooled to savedPath with responseId, or written directly to saveToPath); action="read_response" {responseId, offset?, maxBytes?, encoding?} reads chunks of a spooled large response. Legacy op:"list" returns the raw registry.',
    inputSchema: SERVICES_TOOL_SCHEMA,
    async call(args = {}, { agentLabel = 'Agent', sessionId, requestId, signal } = {}) {
      const action = args.action ?? args.op
      if (!action) throw Object.assign(new Error('请传 action（list/publish/pause/resume/delete/call）或 op: "list"'), { code: 'INVALID_REQUEST' })
      const callDevice = (forwardArgs) => deps.callDevice({ args: forwardArgs, agentLabel, sessionId, requestId })

      if (action === 'list') {
        if (args.op === 'list' && !args.action) return textResult(await deps.servicesV1({ op: 'list' }))
        if (args.device && !deps.isLocalDevice(args.device)) return callDevice({ action: 'list', device: args.device })
        const items = await registryItems()
        const localById = new Map((deps.services()?.list?.().items ?? []).filter(i => i?.id).map(i => [i.id, i]))
        const normalized = items.map(s => normalizeDto(s, localById.get(s.id)))
        if (args.limit !== undefined || args.offset !== undefined) {
          const total = normalized.length
          const offset = Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0
          const limit = Number.isInteger(args.limit) ? Math.max(1, Math.min(500, args.limit)) : total
          const page = normalized.slice(offset, offset + limit)
          return textResult({ items: page, total, offset, limit, hasMore: offset + page.length < total })
        }
        return textResult({ items: normalized })
      }

      if (action === 'publish') {
        if (args.device && !deps.isLocalDevice(args.device)) {
          return callDevice({ action: 'publish', device: args.device, name: args.name, slug: args.slug, localPort: args.localPort, url: args.url, entry: args.entry })
        }
        const workbench = deps.services()
        if (!workbench) throw new Error('这台电脑还没有登录灵栖账号，不能发布服务')
        const published = await workbench.publish({
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.localPort !== undefined ? { localPort: args.localPort } : {}),
          ...(args.url !== undefined ? { url: args.url } : {}),
          ...(args.slug !== undefined ? { slug: args.slug } : {}),
          ...(args.entry !== undefined ? { entry: args.entry } : {}),
        }, { localOnly: true, by: { kind: 'agent', name: agentLabel || deps.selfLabel?.() || 'Agent' } })
        return textResult(normalizeDto({ ...published, status: published.status ?? 'active', deviceId: published.deviceId }, published))
      }

      if (action === 'pause' || action === 'resume' || action === 'delete' || action === 'remove') {
        if (args.device && !deps.isLocalDevice(args.device)) {
          return callDevice({ action: action === 'remove' ? 'delete' : action, device: args.device, serviceId: args.serviceId, slug: args.slug, name: args.name })
        }
        const items = await registryItems()
        const item = matchItem(items, args)
        const id = item?.id ?? (args.serviceId ? await resolveServiceId(args) : undefined)
        if (!id) throw Object.assign(new Error('请用 serviceId 或 slug/name 指明要操作的服务（可用 link_services action:"list" 查看）'), { code: 'SERVICE_NOT_FOUND' })
        const workbench = deps.services()
        const localItem = workbench?.list?.().items?.find(entry => entry.id === id)
        if (localItem && item?.deviceId !== undefined) {
          // Local workbench calls 1.0 PATCH/DELETE and immediately revokes affected local gateway streams.
          const which = localItem.key ?? localItem.id
          if (action === 'pause' || action === 'resume') {
            const view = await workbench.setPaused(which, action === 'pause')
            return textResult(normalizeDto({ ...item, ...view, deviceId: item.deviceId }, view))
          }
          await workbench.remove(which)
          return textResult({ removed: id })
        }
        if (action === 'pause' || action === 'resume') {
          const out = await deps.servicesV1({ op: 'patch', id, patch: { status: action === 'pause' ? 'paused' : 'active' } })
          return textResult(normalizeDto(out?.service ?? out))
        }
        await deps.servicesV1({ op: 'delete', id })
        return textResult({ removed: id })
      }

      if (action === 'call') {
        const remote = args.device && !deps.isLocalDevice(args.device)
        const access = remote ? undefined : deps.serviceAccess()
        const checkIdentity = access?.captureIdentity?.()
        return withServiceDeadline(args.timeoutMs, signal, async callSignal => {
          if (remote) {
            const { device: _d, action: _a, op: _o, ...rest } = args
            return deps.callDevice({ args: { action: 'call', device: args.device, ...rest, target: args.target ?? args.url }, agentLabel, sessionId, requestId, signal: callSignal })
          }
          if (!access) throw new Error('这台电脑还没有登录灵栖账号，不能调用共享服务')
          checkIdentity?.()
          let target = args.target ?? args.url
          if (!target && (args.serviceId || args.slug || args.name)) {
            // Look up the typed selector in the authenticated directory. Refresh a cached miss once,
            // on the original budget, without reissuing the subsequent business request.
            const pick = items => matchItem(items, args, { unique: true })
            const item = access.findForCall ? await access.findForCall(pick, callSignal)
              : pick(access.catalogForCall ? await access.catalogForCall(callSignal) : await registryItems())
            checkServiceDeadline(callSignal)
            if (!item) throw Object.assign(new Error('账号里没有这个服务'), { code: 'SERVICE_TARGET_UNKNOWN' })
            target = item.host ? `https://${item.host}` : (item.slug ?? args.serviceId ?? args.slug ?? args.name)
          }
          if (!target) throw Object.assign(new Error('调用服务需要 serviceId、slug 或 target（https 地址/服务名）'), { code: 'INVALID_REQUEST' })
          checkIdentity?.()
          const out = await access.call({
            target, signal: callSignal, checkIdentity, method: args.method ?? 'GET', path: args.path,
            headers: args.headers ?? {},
            ...(args.body !== undefined ? { body: args.body } : {}),
            ...(args.saveToPath !== undefined ? { saveToPath: args.saveToPath } : {}),
            ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
          })
          return textResult(out)
        })
      }

      if (action === 'read_response') {
        if (args.device && !deps.isLocalDevice(args.device)) {
          const { device: _d, action: _a, op: _o, ...rest } = args
          return callDevice({ action: 'read_response', device: args.device, ...rest })
        }
        const access = deps.serviceAccess()
        if (!access?.readResponse) throw new Error('当前版本不支持分片读取共享服务大响应')
        const out = access.readResponse({
          responseId: args.responseId,
          offset: args.offset,
          maxBytes: args.maxBytes,
          encoding: args.encoding,
        })
        return textResult(out)
      }

      throw Object.assign(new Error('action 只能是 list、publish、pause、resume、delete、remove、call 或 read_response'), { code: 'INVALID_REQUEST' })
    },
  }
}
