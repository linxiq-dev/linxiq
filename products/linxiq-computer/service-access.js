/**
 * Calling the account's published services from this computer, without a browser (Linxiq 1.0 §11):
 * the directory is GET /api/v1/services (own services plus team-shared ones), and each request to the service's
 * public https address carries this computer's DeviceToken as `Authorization: Bearer lxq_dev_…`. The Go data
 * plane verifies it through control-plane ServiceAuthorize (findDeviceByTokenHash + hasUserAccess) and signs the
 * 1.0 Ed25519 `Linxiq-Assertion` for the publisher's local gateway. `/oauth/token` and `linxiq-token` are retired.
 *
 *   accessToken(target)   this computer's DeviceToken for scripts (`linxiq token <服务>`)
 *   connect(target, port) a local entry http://127.0.0.1:<port> that this linxiq keeps (across restarts): programs
 *                         and MCP clients call it as if the service ran here; HTTP, streamed answers and WebSockets
 *   call(...)             one request (the Agents' link_services call)
 *
 * A target is a service's https address (its page too) or its name or hostname as GET /api/v1/services lists it.
 * Local entries listen on 127.0.0.1 only: any program of this computer may use them.
 */
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants, createWriteStream, fchmodSync, fchownSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs'
import { createServer, request as localRequest } from 'node:http'
import { connect as localConnect } from 'node:net'
import { request as httpsRequest } from 'node:https'
import { connect as tlsConnect } from 'node:tls'
import { addAbortSignal, Readable } from 'node:stream'
import { basename, dirname, join, resolve as resolvePath } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { isServiceDirectDenial } from './storage/service-directory.js'
import { isSafeLoopbackBrowserRequest } from './storage/service-peer.js'

import { createServiceCatalogCache } from './service-catalog-cache.js'
import { checkServiceDeadline, inheritServiceDeadline, markServiceCommitted, normalizeCallTimeout, waitFor, withServiceDeadline } from './service-call-deadline.js'

const LIST_TTL_MS = 60_000
const MAX_CALL_BODY_BYTES = 65_536
const MAX_SPOOL_BODY_BYTES = 100 * 1024 * 1024 // 100 MiB full response spool / saveToPath cap
const RESPONSE_TTL_MS = 24 * 60 * 60_000
const MAX_SPOOLED_FILES = 50
const DEFAULT_READ_CHUNK_BYTES = 262_144 // 256 KiB per read_response chunk
const MAX_READ_CHUNK_BYTES = 1_048_576 // 1 MiB max per read_response chunk
const RESPONSE_ID_RE = /^resp_[0-9a-f]{24}$/
const AGENT_LOOPBACK_IDLE_MS = 15 * 60_000
/** Local entries: a port per service, stable (derived from its hostname) unless the person picks one. */
const PORT_FIRST = 18100, PORT_SPAN = 800
const MAX_ENTRIES = 20
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'host'])
const MESSAGES = {
  SERVICE_TARGET_UNKNOWN: '账号里没有这个服务：用服务的 https 地址，或者「服务」里列出的名称',
  AUTH_INVALID: '这台电脑不能打开这个服务（没有权限、服务已暂停或已移除）',
  INVALID_REQUEST: '服务地址不对',
}

function truncateUtf8Buffer(buf, maxBytes = MAX_CALL_BODY_BYTES) {
  if (buf.length <= maxBytes) return buf.toString('utf8')
  let end = maxBytes
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1
  return buf.subarray(0, end).toString('utf8')
}

function extensionForContentType(contentType) {
  const ct = String(contentType ?? '').split(';', 1)[0].trim().toLowerCase()
  if (ct === 'application/json' || ct.endsWith('+json')) return '.json'
  if (ct === 'image/png') return '.png'
  if (ct === 'image/jpeg' || ct === 'image/jpg') return '.jpg'
  if (ct === 'image/webp') return '.webp'
  if (ct === 'image/gif') return '.gif'
  if (ct === 'image/svg+xml') return '.svg'
  if (ct === 'application/pdf') return '.pdf'
  if (ct.startsWith('text/')) return '.txt'
  return '.bin'
}

function isTextLikeContentType(contentType) {
  const ct = String(contentType ?? '').split(';', 1)[0].trim().toLowerCase()
  return !ct || ct.startsWith('text/') || ct === 'application/json' || ct.endsWith('+json') || ct === 'application/xml' || ct.endsWith('+xml') || ct === 'application/javascript'
}

function discardResponse(response) {
  try { response?.body?.cancel?.().catch(() => {}) } catch { /* already closed */ }
}

function normalizeSaveToPath(raw) {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string' || raw.includes('\0') || raw.length > 4096) {
    throw fail('saveToPath 必须是有效的文件路径', 'INVALID_ARGUMENT')
  }
  const target = resolvePath(raw)
  try {
    const info = lstatSync(target)
    if (!info.isFile() || info.nlink !== 1) throw fail('saveToPath 不允许符号链接、多重硬链接或非普通文件', 'SERVICE_SAVE_UNSAFE')
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  return target
}

function pruneSpoolDir(dir) {
  try {
    const now = Date.now()
    const entries = readdirSync(dir)
      .filter(name => /^resp_[0-9a-f]{24}\.[a-z0-9]+$/i.test(name))
      .map(name => {
        const full = join(dir, name)
        try { return { full, mtimeMs: statSync(full).mtimeMs } } catch { return null }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    entries.forEach((item, idx) => {
      if (idx >= MAX_SPOOLED_FILES || now - item.mtimeMs > RESPONSE_TTL_MS) {
        try { rmSync(item.full, { force: true }) } catch { /* ignore */ }
      }
    })
  } catch { /* ignore */ }
}

/**
 * Streams an async iterable or Node readable body while capturing:
 * - up to `MAX_CALL_BODY_BYTES` preview in memory
 * - full streaming write to explicit `saveToPath` OR automatic overflow spool when `totalBytes > MAX_CALL_BODY_BYTES`
 * - incremental SHA-256 digest & totalBytes (up to `MAX_SPOOL_BODY_BYTES`)
 */
async function collectServiceResponse({ stream, contentType, saveToPath, spoolDir, signal }) {
  const previewChunks = []
  let previewBytes = 0
  let totalBytes = 0
  let spoolLimitHit = false
  const hash = createHash('sha256')
  const ext = extensionForContentType(contentType)

  let writer = null
  let pendingPath = null
  let writerDone = null
  let savedPath = null
  let responseId = null

  let finalPath, original, fileStamp, directoryStamp, parentPath, stagingStamp
  const sameInode = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino
  const optionalStat = path => {
    try { return lstatSync(path) } catch (error) { if (error.code !== 'ENOENT') throw error; return null }
  }
  const unsafe = () => fail('响应目标是符号链接、多重硬链接、非普通文件或已变化；请选择安全的新文件路径', 'SERVICE_SAVE_UNSAFE')

  const openWriter = targetPath => {
    checkServiceDeadline(signal)
    mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 })
    // Resolve the directory once. Rename/link only in that directory; never follow the destination itself.
    parentPath = realpathSync(dirname(targetPath))
    directoryStamp = statSync(parentPath)
    finalPath = join(parentPath, basename(targetPath))
    original = optionalStat(finalPath)
    if (original) {
      if (!original.isFile() || original.nlink !== 1) throw unsafe()
      // Require existing-file write permission without truncating it. O_NOFOLLOW + inode verification guards swaps.
      const fd = openSync(finalPath, constants.O_WRONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
      try {
        fileStamp = fstatSync(fd)
        if (!sameInode(fileStamp, original) || fileStamp.nlink !== 1 || !fileStamp.isFile()) throw unsafe()
        // Windows exposes synthetic POSIX mode bits; use native open result there.
        if (process.platform !== 'win32' && !(fileStamp.mode & 0o222)) throw fail('响应用途目标文件不可写', 'SERVICE_SAVE_UNSAFE')
      } finally { closeSync(fd) }
    }
    pendingPath = join(parentPath, '.linxiq-response-' + randomBytes(16).toString('hex') + '.part')
    const fd = openSync(pendingPath, 'wx', 0o600)
    try {
      stagingStamp = fstatSync(fd)
      if (fileStamp && process.platform !== 'win32') {
        // Preserve owner/group and permission bits; set-ID files are intentionally not overwritten.
        if (fileStamp.mode & 0o6000) throw unsafe()
        if (stagingStamp.uid !== fileStamp.uid || stagingStamp.gid !== fileStamp.gid) fchownSync(fd, fileStamp.uid, fileStamp.gid)
        fchmodSync(fd, fileStamp.mode & 0o777)
      }
      const ws = createWriteStream(pendingPath, { fd, mode: 0o600, signal })
      writerDone = new Promise((resolve, reject) => {
        ws.once('finish', resolve)
        ws.once('error', reject)
      })
      writerDone.catch(() => {})
      writer = ws
      savedPath = targetPath
    } catch (error) { closeSync(fd); throw error }
  }

  const writeChunk = async buf => {
    if (!writer) return
    checkServiceDeadline(signal)
    if (writer.destroyed) await writerDone
    if (!writer.write(buf)) {
      await new Promise((resolve, reject) => {
        const onDrain = () => { cleanup(); resolve() }
        const onErr = err => { cleanup(); reject(err) }
        const onClose = () => onErr(writer.errored || new Error('Service response writer closed'))
        const cleanup = () => { writer?.off('drain', onDrain); writer?.off('error', onErr); writer?.off('close', onClose) }
        writer.once('drain', onDrain)
        writer.once('error', onErr)
        writer.once('close', onClose)
        if (writer.destroyed) onClose()
      })
    }
  }

  const finishWriter = async () => {
    writer.end()
    await writerDone
    if (writer && !writer.closed) await new Promise(resolve => writer.once('close', resolve))
    checkServiceDeadline(signal)
    if (realpathSync(dirname(savedPath)) !== parentPath ||
        !sameInode(statSync(parentPath), directoryStamp)) throw unsafe()
    const staged = optionalStat(pendingPath)
    if (!sameInode(staged, stagingStamp) || !staged.isFile() || staged.nlink !== 1) throw unsafe()
    const current = optionalStat(finalPath)
    if (fileStamp) {
      if (!sameInode(current, fileStamp) || !current.isFile() || current.nlink !== 1 ||
          current.mode !== fileStamp.mode || current.uid !== fileStamp.uid || current.gid !== fileStamp.gid ||
          current.size !== fileStamp.size || current.mtimeMs !== fileStamp.mtimeMs ||
          current.ctimeMs !== fileStamp.ctimeMs) throw unsafe()
      checkServiceDeadline(signal)
      // Atomic replacement of an unchanged ordinary file. rename never dereferences a symlink at the destination.
      renameSync(pendingPath, finalPath)
      markServiceCommitted(signal)
    } else {
      checkServiceDeadline(signal)
      // Atomically fail if ANY destination appeared, even a dangling symlink. No accidental overwrite.
      linkSync(pendingPath, finalPath)
      markServiceCommitted(signal)
      rmSync(pendingPath, { force: true })
    }
    pendingPath = null
  }
  try {
    checkServiceDeadline(signal)
    if (saveToPath) openWriter(saveToPath)
    const input = !signal ? stream : addAbortSignal(signal, stream instanceof Readable ? stream :
      typeof stream?.getReader === 'function' ? Readable.fromWeb(stream) : Readable.from(stream))
    for await (const rawChunk of input) {
      checkServiceDeadline(signal)
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
      if (!buf.length) continue
      totalBytes += buf.length
      hash.update(buf)

      if (previewBytes < MAX_CALL_BODY_BYTES) {
        const take = Math.min(buf.length, MAX_CALL_BODY_BYTES - previewBytes)
        previewChunks.push(take === buf.length ? buf : buf.subarray(0, take))
        previewBytes += take
      }

      if (!writer && !saveToPath && totalBytes > MAX_CALL_BODY_BYTES && spoolDir) {
        pruneSpoolDir(spoolDir)
        responseId = `resp_${randomBytes(12).toString('hex')}`
        openWriter(join(spoolDir, `${responseId}${ext}`))
        for (const prior of previewChunks) {
          await writeChunk(prior)
        }
        // Write only the tail of current chunk that wasn't already included in previewChunks.
        const already = Math.max(0, previewBytes - (totalBytes - buf.length))
        const rem = already < buf.length ? buf.subarray(already) : Buffer.alloc(0)
        if (rem.length) {
          if (totalBytes <= MAX_SPOOL_BODY_BYTES) await writeChunk(rem)
          else spoolLimitHit = true
        }
      } else if (writer) {
        if (totalBytes <= MAX_SPOOL_BODY_BYTES) {
          await writeChunk(buf)
        } else {
          spoolLimitHit = true
        }
      }
    }
    if (writer) await finishWriter()

    const sha256 = hash.digest('hex')
    const previewBuf = Buffer.concat(previewChunks, previewBytes)
    const truncated = totalBytes > MAX_CALL_BODY_BYTES
    const textLike = isTextLikeContentType(contentType)

    if (saveToPath) {
      const preview = textLike ? truncateUtf8Buffer(previewBuf, Math.min(4096, MAX_CALL_BODY_BYTES)) : undefined
      return {
        savedPath,
        totalBytes,
        sha256,
        ...(spoolLimitHit ? { spoolTruncatedAtBytes: MAX_SPOOL_BODY_BYTES } : {}),
        ...(preview !== undefined ? { preview } : {}),
      }
    }

    // Binary responses (e.g. PNG/JPEG/PDF/ZIP/octet-stream) cannot be losslessly represented as UTF-8 text.
    // Always spool binary payloads (>0 bytes) to disk when spoolDir is available so callers get exact bytes via savedPath/read_response
    // instead of corrupted UTF-8 replacement characters in `body`.
    if (!textLike && totalBytes > 0 && spoolDir && !savedPath) {
      pruneSpoolDir(spoolDir)
      responseId = `resp_${randomBytes(12).toString('hex')}`
      openWriter(join(spoolDir, `${responseId}${ext}`))
      await writeChunk(previewBuf)
      await finishWriter()
    }

    if (!textLike && savedPath) {
      return {
        binary: true,
        truncated,
        totalBytes,
        returnedBytes: 0,
        savedPath,
        ...(responseId ? { responseId } : {}),
        sha256,
        ...(spoolLimitHit ? { spoolTruncatedAtBytes: MAX_SPOOL_BODY_BYTES } : {}),
        hint: `Binary response (${totalBytes} bytes, ${String(contentType ?? 'application/octet-stream')}) was saved losslessly to savedPath. Read savedPath directly, or read base64 chunks via link_services action="read_response" with responseId="${responseId}" (encoding="base64", offset, maxBytes), or pass saveToPath on call.`,
      }
    }

    if (!truncated) {
      return { body: previewBuf.toString('utf8') }
    }
    // Put metadata (savedPath/responseId/totalBytes/sha256/hint) BEFORE the truncated text preview so
    // downstream MCP clients that truncate long tool output never lose the spool pointer at the tail.
    const bodyText = truncateUtf8Buffer(previewBuf, MAX_CALL_BODY_BYTES)
    return {
      truncated: true,
      totalBytes,
      returnedBytes: Buffer.byteLength(bodyText, 'utf8'),
      ...(savedPath ? { savedPath } : {}),
      ...(responseId ? { responseId } : {}),
      sha256,
      ...(spoolLimitHit ? { spoolTruncatedAtBytes: MAX_SPOOL_BODY_BYTES } : {}),
      ...(responseId ? {
        hint: `Full response (${totalBytes} bytes) was saved to savedPath. Read savedPath directly, or paginate via link_services action="read_response" with responseId="${responseId}" (offset/maxBytes/encoding), or pass saveToPath on call.`,
      } : {}),
      body: bodyText,
    }
  } catch (error) {
    if (writer && !writer.closed) {
      const closed = new Promise(resolve => writer.once('close', resolve))
      writer.destroy()
      await closed
    }
    if (pendingPath) { try { if (sameInode(optionalStat(pendingPath), stagingStamp)) rmSync(pendingPath, { force: true }) } catch { /* best effort */ } }
    throw error
  }
}

function diagnosticFor(status, bodyText, found) {
  const lower = String(bodyText ?? '').toLowerCase()
  let code = ''
  try { code = String(JSON.parse(bodyText)?.error?.code ?? '').toUpperCase() } catch { /* plain text */ }
  if (code === 'SERVICE_PAUSED_BY_PLAN' || lower.includes('service_paused_by_plan') || lower.includes('paused_by_plan') || (status === 503 && found?.status === 'paused_by_plan')) {
    return 'Service is paused by plan limits (status=paused_by_plan).'
  }
  if (code === 'SERVICE_PAUSED' || lower.includes('service_paused') || lower.includes('service paused') || (status === 503 && found?.status === 'paused')) {
    return 'Service is currently paused (status=paused); resume it with link_services action="resume" before calling.'
  }
  if (status === 503) {
    return 'Edge returned 503: the host publisher channel is currently disconnected (publisherConnected=false) or reconnecting.'
  }
  if (status === 502) {
    return 'Edge returned 502: the host local upstream application did not respond.'
  }
  return undefined
}

export const stablePort = host => PORT_FIRST + (createHash('sha256').update(host).digest().readUInt32BE(0) % PORT_SPAN)
const fail = (message, code) => Object.assign(new Error(message), { code })

/**
 * @param {{ home: string, server: () => string | undefined, account: () => string | undefined, token: () => Promise<string>,
 *   fetch?: typeof fetch, log?: (line: string) => void, upstream?: { request: typeof httpsRequest, connect: typeof tlsConnect } }} options
 */
export function createServiceAccess({ home, direct, localServices = () => undefined, server, account, token, fetch: request = globalThis.fetch, log = () => {},
  upstream = { request: httpsRequest, connect: tlsConnect } }) {
  const listening = new Map()
  const ephemeral = new Map() // host -> { proxy, port, timer }
  let entries = [], loadedFrom

  async function tryDirectStream(serviceInfo, signal, trace) {
    if (!direct) return null
    const connector = direct.connectStream
    if (typeof connector !== 'function') return null
    try {
      return await waitFor(signal, () => connector.call(direct, serviceInfo, { signal, trace }), late => late?.stream?.destroy())
    } catch (error) { checkServiceDeadline(signal); if (isServiceDirectDenial(error)) throw error; return null }
  }

  async function api(method, path, body, signal, checkIdentity) {
    const base = server()
    if (!base) throw fail('这台电脑还没有登录灵栖账号', 'SERVICE_UNSUPPORTED')
    const stageSignal = inheritServiceDeadline(signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000), signal)
    const credential = await waitFor(stageSignal, token)
    checkIdentity()
    const response = await waitFor(stageSignal, () => request(new URL(path, base), {
      method, headers: { authorization: `Bearer ${credential}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: stageSignal,
    }), discardResponse)
    const data = await waitFor(stageSignal, () => response.json().catch(() => ({})))
    if (!response.ok) throw Object.assign(fail(`灵栖服务器拒绝了请求（${data?.error?.code ?? response.status}）`, data?.error?.code), { httpStatus: response.status })
    return data
  }

  const catalog = createServiceCatalogCache({
    scope: () => JSON.stringify([server(), account()]), ttlMs: LIST_TTL_MS,
    async load(signal, checkIdentity) {
      const list = await api('GET', '/api/v1/services', undefined, signal, checkIdentity)
      return (list.items ?? []).flatMap(item => {
        try {
          const rawUrl = item.url ?? (item.host ? `https://${item.host}/` : undefined)
          if (!rawUrl) return []
          const parsed = new URL(rawUrl)
          if (parsed.protocol !== 'https:') return []
          return [{
            id: item.id,
            slug: typeof item.slug === 'string' && item.slug.trim() ? item.slug.trim().toLowerCase() : parsed.hostname.split('.')[0].toLowerCase(),
            deviceId: item.deviceId ?? item.device,
            userId: item.userId,
            version: item.version,
            status: item.status,
            ...(typeof item.publisherConnected === 'boolean' ? { publisherConnected: item.publisherConnected } : {}),
            name: item.name,
            host: parsed.host.toLowerCase(),
            hostname: parsed.hostname.toLowerCase(),
            port: Number(parsed.port || 443),
            url: `https://${parsed.host}/`,
          }]
        } catch { return [] }
      })
    },
  })
  const services = catalog.list

  function unique(matches) {
    if (matches.length > 1) throw fail('有多个匹配的服务，请使用唯一的 https 地址或 serviceId', 'SERVICE_TARGET_AMBIGUOUS')
    return matches[0]
  }

  /** A target → { host, hostname, port, name, path }: an https address of a service, or a name, slug, serviceId or host from the list. */
  async function resolve(target, signal) {
    const text = String(target ?? '').trim()
    if (!text) throw fail('要指明是哪个服务：它的 https 地址、slug、serviceId 或名称', 'SERVICE_TARGET_UNKNOWN')
    let address
    try { address = new URL(text) } catch { address = undefined }
    if (address && address.protocol !== 'https:') throw fail('服务地址要是 https://…', 'SERVICE_TARGET_UNKNOWN')
    const lower = text.toLowerCase()
    const found = await catalog.find(list => address
      ? unique(list.filter(item => item.host === address.host.toLowerCase()))
      : (unique(list.filter(item => item.host === lower || item.hostname === lower || item.id === text || item.slug === lower))
        ?? unique(list.filter(item => item.name === text))), signal)
    if (!found) throw fail(MESSAGES.SERVICE_TARGET_UNKNOWN, 'SERVICE_TARGET_UNKNOWN')
    return { ...found, path: address ? address.pathname + address.search : '/' }
  }

  /**
   * The credential a request to `host` carries at the edge: this computer's DeviceToken (Bearer). Returned with a
   * short freshness hint (the caller keeps it at most 5 minutes); the token itself stays the server's DeviceToken.
   */
  async function tokenFor() {
    const issued = await token()
    return { token: issued, expiresAt: Date.now() + 5 * 60_000 }
  }

  // ---- Local entries ----

  const files = () => {
    const scope = createHash('sha256').update(JSON.stringify([server() ?? '', account() ?? ''])).digest('hex').slice(0, 24)
    const dir = join(home, 'services')
    return { dir, file: join(dir, `${scope}.entries.json`) }
  }
  function load() {
    const { file } = files()
    if (loadedFrom === file) return
    loadedFrom = file
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      entries = Array.isArray(saved.entries) ? saved.entries.filter(item => typeof item?.host === 'string' && Number.isInteger(item.port)) : []
    } catch { entries = [] }
  }
  function save() {
    const { dir, file } = files()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileAtomic(file, JSON.stringify({ entries }, null, 2) + '\n', 0o600)
  }

  /** The headers a request takes to the service: its own, minus hop-by-hop ones, plus the DeviceToken Bearer. */
  function outgoing(headers, host, access) {
    const out = {}
    for (const [name, value] of Object.entries(headers)) {
      const lower = String(name).toLowerCase()
      if (value !== undefined && !HOP.has(lower) && !lower.startsWith('linxiq-')) out[lower] = value
    }
    out.host = host
    // Go authenticateRequest checks Authorization (Bearer DeviceToken) via ServiceAuthorize; never put it in Linxiq-Token
    // (Linxiq-Token / X-Linxiq-Share-Token is reserved for external share tokens).
    if (access) out.authorization = `Bearer ${access}`
    return out
  }

  /** One local entry: http://127.0.0.1:<port> → direct (local/LAN TCP/WAN P2P) or https://<host>, strictly guarded against DNS Rebinding & CSRF. */
  function listen(entry, { localServices } = {}) {
    let boundPort = entry.port || 0
    const failed = (res, error, status = 502) => {
      if (res.headersSent) { res.destroy(); return }
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { code: error.code ?? 'SERVICE_UNREACHABLE', message: error.message } }))
    }
    const rewriteOriginHeaders = (headers, reqPath) => {
      const localOrigin = `http://127.0.0.1:${boundPort}`
      const remoteOrigin = `https://${entry.host}`
      if (headers.origin && String(headers.origin).toLowerCase() === localOrigin) headers.origin = remoteOrigin
      if (typeof headers.referer === 'string' && headers.referer.toLowerCase().startsWith(localOrigin + '/')) {
        headers.referer = remoteOrigin + headers.referer.slice(localOrigin.length)
      }
      return headers
    }
    const rewriteReplyLocation = replyHeaders => {
      const loc = replyHeaders.location
      if (typeof loc === 'string' && loc.startsWith(`https://${entry.host}/`)) {
        replyHeaders.location = loc.slice(`https://${entry.host}`.length)
      }
      return replyHeaders
    }
    const openLocalDirectStream = () => {
      if (!localServices?.resolveLocal || !localServices?.peer) return null
      const local = localServices.resolveLocal(entry.host)
      if (!local?.active || !local.id) return null
      try {
        const stream = localServices.peer({ id: local.id, host: local.host, version: local.version, user: account() || 'local-owner' }, 'local')
        stream.setTimeout = () => stream
        return { stream, transport: 'local' }
      } catch { return null }
    }
    async function route(req) {
      const access = (await tokenFor(entry.host, entry.actor)).token
      const parsed = new URL('https://' + entry.host)
      const port = Number(parsed.port || 443)
      return { address: { host: parsed.hostname, port, servername: parsed.hostname }, headers: rewriteOriginHeaders(outgoing(req.headers, parsed.host, access), req.url), path: req.url }
    }
    const proxy = createServer(async (req, res) => {
      if (!isSafeLoopbackBrowserRequest(req, boundPort)) {
        failed(res, { code: 'FORBIDDEN', message: 'Rejected non-loopback Host/Origin/cross-site request.' }, 403)
        return
      }
      // Path 1: Same-machine loopback gateway fast-path (<0.5ms); Path 2: LAN Encrypted TCP / WAN P2P binary stream.
      // Route is locked BEFORE forwarding request body (never replays non-idempotent writes across transports).
      let directConn
      try { directConn = openLocalDirectStream() ?? await tryDirectStream(entry.host) } catch (error) { failed(res, error, 403); return }
      if (directConn?.stream) {
        const { stream } = directConn
        const headers = rewriteOriginHeaders(outgoing(req.headers, entry.host, null), req.url)
        headers.connection = 'close'
        const out = localRequest({ method: req.method, path: req.url, headers, createConnection: () => stream }, answer => {
          const replyHeaders = { ...answer.headers }
          delete replyHeaders.connection; delete replyHeaders['keep-alive']; delete replyHeaders['transfer-encoding']
          res.writeHead(answer.statusCode ?? 502, rewriteReplyLocation(replyHeaders))
          if (answer.headers['content-length'] === undefined) res.flushHeaders()
          answer.pipe(res)
        })
        out.on('error', error => { stream.destroy(); failed(res, error) })
        res.on('close', () => { stream.destroy(); out.destroy() })
        req.pipe(out)
        return
      }
      let via
      try { via = await route(req) } catch (error) { failed(res, error); return }
      const out = upstream.request({ ...via.address, method: req.method, path: via.path, headers: via.headers }, answer => {
        const headers = { ...answer.headers }
        delete headers.connection; delete headers['keep-alive']; delete headers['transfer-encoding']
        res.writeHead(answer.statusCode ?? 502, rewriteReplyLocation(headers))
        if (answer.headers['content-length'] === undefined) res.flushHeaders()
        answer.pipe(res)
      })
      out.on('error', error => failed(res, error))
      res.on('close', () => out.destroy())
      req.pipe(out)
    })
    proxy.requestTimeout = 0
    proxy.headersTimeout = 0
    proxy.on('connection', s => { try { s.setNoDelay(true) } catch {} })
    proxy.on('upgrade', async (req, socket, head) => {
      if (!isSafeLoopbackBrowserRequest(req, boundPort)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        return
      }
      let directConn
      try { directConn = openLocalDirectStream() ?? await tryDirectStream(entry.host) } catch { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return }
      if (directConn?.stream) {
        const remote = directConn.stream
        const headers = { ...rewriteOriginHeaders(outgoing(req.headers, entry.host, null), req.url), connection: 'Upgrade', upgrade: req.headers.upgrade }
        remote.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\r\n')}\r\n\r\n`)
        if (head?.length) remote.write(head)
        remote.pipe(socket); socket.pipe(remote)
        const close = () => { remote.destroy(); socket.destroy() }
        for (const side of [remote, socket]) for (const event of ['error', 'end', 'close']) side.on(event, close)
        return
      }
      let via
      try { via = await route(req) } catch { socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); return }
      const remote = upstream.connect({ ...via.address, ALPNProtocols: ['http/1.1'] }, () => {
        const headers = { ...via.headers, connection: 'Upgrade', upgrade: req.headers.upgrade }
        remote.write(`${req.method} ${via.path} HTTP/1.1\r\n${Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\r\n')}\r\n\r\n`)
        if (head?.length) remote.write(head)
        remote.pipe(socket); socket.pipe(remote)
      })
      const close = () => { remote.destroy(); socket.destroy() }
      // Either side ending ends both (the HTTP server keeps upgraded sockets half-open otherwise).
      for (const side of [remote, socket]) for (const event of ['error', 'end', 'close']) side.on(event, close)
    })
    return new Promise((resolve, reject) => {
      proxy.once('error', reject)
      proxy.listen(entry.port, '127.0.0.1', () => {
        boundPort = proxy.address().port
        proxy.off('error', reject)
        proxy.on('error', error => log(`service entry ${entry.host}: ${error.message}`))
        resolve(proxy)
      })
    })
  }

  async function open(entry) {
    if (listening.has(entry.host)) return
    listening.set(entry.host, await listen(entry))
    log(`service entry: http://127.0.0.1:${entry.port} → https://${entry.host}`)
  }
  const view = entry => ({ name: entry.name, host: entry.host, url: `http://127.0.0.1:${entry.port}`, port: entry.port, listening: listening.has(entry.host) })

  return {
    resolve,
    findForCall: catalog.find,
    captureIdentity: catalog.captureIdentity,
    catalogForCall: services,
    invalidate: catalog.invalidate,
    /**
     * Transparent fastest-path opener for desktop "打开" clicks:
     *   1. Service hosted by THIS computer -> 0ms direct http://127.0.0.1:<localPort> (or local gateway loopback if it has private authorization)
     *   2. Service hosted by another computer reachable via LAN Encrypted TCP or WAN P2P -> stable http://127.0.0.1:<stablePort> (zero /s/<id> prefix, strict Host/Origin/CSRF guard)
     *   3. Non-service URL or strict WAN relay-only -> returns null (caller opens the original https:// URL seamlessly)
     */
    async openSmart(targetUrl, { localServices } = {}) {
      let parsed
      try { parsed = new URL(String(targetUrl)) } catch { return null }
      if (parsed.protocol !== 'https:' || !parsed.host) return null
      const host = parsed.host.toLowerCase()
      const suffix = `${parsed.pathname || '/'}${parsed.search || ''}${parsed.hash || ''}`

      // Fast-reject URLs that obviously don't match our service subdomain suffix (0.01ms).
      const hostSuffix = localServices?.hostSuffix?.()
      if (hostSuffix && !host.endsWith(String(hostSuffix).toLowerCase())) {
        if (!localServices?.resolveLocal?.(host)) return null
      }

      // 1. Same-machine loopback short-circuit (<0.5ms, physical 127.0.0.1 speed).
      const local = localServices?.resolveLocal?.(host)
      if (local?.active && local.target) {
        try {
          const target = new URL(local.target)
          const isLoopback = /^(?:127\.|localhost$|\[::1\]$)/i.test(target.hostname)
          if (!local.hasAuthorization && isLoopback && target.protocol === 'http:') {
            return `${target.origin}${suffix}`
          }
          // Service has local secret authorization or non-loopback target: expose via stable local gateway loopback.
          let item = ephemeral.get(host)
          if (!item) {
            const preferred = stablePort(host)
            const proxy = await listen({ host, port: preferred, name: local.name }, { localServices })
              .catch(() => listen({ host, port: 0, name: local.name }, { localServices }))
            const port = proxy.address()?.port ?? 0
            if (!port) { proxy.close(); return null }
            item = { proxy, port, timer: null }
            ephemeral.set(host, item)
          }
          return `http://127.0.0.1:${item.port}${suffix}`
        } catch { /* fall through */ }
      }

      // 2. Remote account/team device: probe Layer 2 LAN Encrypted TCP / WAN P2P Binary Mux.
      const select = items => items.find(item => item.host === host)
      // Do not force a directory refresh for arbitrary non-service links without a known host suffix.
      const found = hostSuffix ? await catalog.find(select).catch(() => undefined) : select(await services().catch(() => []))
      if (!found || found.status !== 'active') return null

      // If user already has a persistent local entry open, reuse it immediately.
      load()
      const saved = entries.find(item => item.host === host)
      if (saved && listening.has(host)) return `http://127.0.0.1:${saved.port}${suffix}`

      const probeFn = direct?.ensureConnected
      if (typeof probeFn !== 'function') return null
      const ready = await probeFn(found).catch(() => null)
      if (!ready) return null

      let item = ephemeral.get(host)
      if (!item) {
        const preferred = stablePort(host)
        const proxy = await listen({ host, port: preferred, name: found.name })
          .catch(() => listen({ host, port: 0, name: found.name }))
        const port = proxy.address()?.port ?? 0
        if (!port) { proxy.close(); return null }
        item = { proxy, port, timer: null }
        ephemeral.set(host, item)
        log(`service smart-direct (${ready.transport}): http://127.0.0.1:${port} → https://${host}`)
      }
      if (item.timer) { clearTimeout(item.timer); item.timer = null }
      return `http://127.0.0.1:${item.port}${suffix}`
    },
    /**
     * Ephemeral loopback HTTP entry for `link_browser` opening an account service URL without
     * hitting `/app/service-enter` (which is blocked by LINXIQ_OWN_UI). Not persisted to disk.
     */
    async agentLoopback(targetUrl) {
      let parsed
      try { parsed = new URL(String(targetUrl)) } catch { return undefined }
      if (parsed.protocol !== 'https:' || !parsed.host) return undefined
      const host = parsed.host.toLowerCase()
      const suffix = `${parsed.pathname || '/'}${parsed.search || ''}${parsed.hash || ''}`
      load()
      const saved = entries.find(item => item.host === host)
      if (saved && listening.has(host)) return `http://127.0.0.1:${saved.port}${suffix}`
      let item = ephemeral.get(host)
      if (!item) {
        const proxy = await listen({ host, port: 0, name: host })
        const addr = proxy.address()
        const port = typeof addr === 'object' && addr ? addr.port : 0
        if (!port) { proxy.close(); return undefined }
        item = { proxy, port, timer: null }
        ephemeral.set(host, item)
      }
      if (item.timer) clearTimeout(item.timer)
      item.timer = setTimeout(() => {
        if (ephemeral.get(host) !== item) return
        ephemeral.delete(host)
        try { item.proxy.close(); item.proxy.closeAllConnections?.() } catch { /* ignore */ }
      }, AGENT_LOOPBACK_IDLE_MS)
      item.timer.unref?.()
      return `http://127.0.0.1:${item.port}${suffix}`
    },
    /** A token to one service for a script; send it as `Authorization: Bearer <token>` (`linxiq token`). */
    async accessToken(target) {
      const found = await resolve(target)
      const issued = await tokenFor(found.host)
      return { token: issued.token, expiresAt: issued.expiresAt, host: found.host, name: found.name }
    },
    /**
     * A local entry for a service (kept across restarts); the same service again answers its entry. actor: the Agent
     * that asked for it (kept for compatibility; 1.0 edge authenticates the calling computer's DeviceToken).
     */
    async connect(target, port, actor) {
      load()
      const found = await resolve(target)
      let entry = entries.find(item => item.host === found.host)
      if (!entry) {
        if (entries.length >= MAX_ENTRIES) throw fail(`本机入口最多 ${MAX_ENTRIES} 个，先断开不用的`, 'SERVICE_ENTRY_LIMIT')
        const wanted = port === undefined ? undefined : Number(port)
        if (wanted !== undefined && (!Number.isInteger(wanted) || wanted < 1024 || wanted > 65535)) throw fail('端口要在 1024 到 65535 之间', 'INVALID_ARGUMENT')
        const used = new Set(entries.map(item => item.port))
        let chosen = wanted ?? stablePort(found.host)
        if (wanted === undefined) while (used.has(chosen)) chosen = PORT_FIRST + ((chosen - PORT_FIRST + 1) % PORT_SPAN)
        else if (used.has(chosen)) throw fail(`端口 ${chosen} 已经给了别的服务`, 'INVALID_ARGUMENT')
        entry = { host: found.host, name: found.name, port: chosen, ...(typeof actor === 'string' && actor ? { actor } : {}) }
        try { await open(entry) } catch (error) { throw fail(error.code === 'EADDRINUSE' ? `本机端口 ${chosen} 已被占用，用 --port 换一个` : error.message, error.code) }
        entries.push(entry); save()
      } else await open(entry)
      return view(entry)
    },
    async disconnect(target) {
      load()
      const text = String(target ?? '').trim()
      let host = text.toLowerCase()
      try { host = new URL(text).host.toLowerCase() } catch {
        host = entries.find(item => item.name === text || item.host === host || item.host.split(':')[0] === host)?.host ?? host
      }
      const entry = entries.find(item => item.host === host)
      if (!entry) throw fail('没有这个服务的本机入口', 'SERVICE_ENTRY_NOT_FOUND')
      const proxy = listening.get(host)
      proxy?.close(); proxy?.closeAllConnections?.(); listening.delete(host)
      entries = entries.filter(item => item !== entry); save()
      return { removed: entry.name ?? entry.host }
    },
    connections() { load(); return { items: entries.map(view) } },
    /** One request to a service (the Agents' link_services call): streams large responses (>64 KiB, up to 100 MiB) to saveToPath or auto-spools without losing data. */
    async call({ target, method = 'GET', path, headers = {}, body, saveToPath: saveToPathArg, timeoutMs, actor: _actor, signal, checkIdentity: parentIdentity }) {
      // A single deadline from tool entry, including discovery, route selection, token, headers and the entire body.
      const identity = catalog.captureIdentity()
      const checkIdentity = () => { parentIdentity?.(); identity() }
      const id = randomBytes(8).toString('hex'), start = performance.now()
      let phase = 'directory', transport = 'unknown'
      const report = (event, extra = {}) => {
        try { log('service.call ' + JSON.stringify({ trace: id, phase, transport, event, elapsedMs: Math.round(performance.now() - start), ...extra })) } catch {}
      }
      const run = withServiceDeadline(timeoutMs, signal, async callSignal => {
        checkIdentity()
        const found = await resolve(target, callSignal)
        checkIdentity()
        report('directory_ready')
        phase = 'route'
        const at = typeof path === 'string' && path.startsWith('/') ? path : found.path
        const payload = body === undefined || body === null ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
        const saveToPath = normalizeSaveToPath(saveToPathArg)
        const spoolDir = join(home, 'service-responses')
        const merged = {}
        for (const [name, value] of Object.entries(headers ?? {})) {
          const lower = String(name).toLowerCase()
          if (value !== undefined && lower !== 'linxiq-token') merged[lower] = value
        }
        delete merged.authorization
        if (payload && typeof body !== 'string' && !merged['content-type']) merged['content-type'] = 'application/json'

        // Layer 2: try direct LAN Encrypted TCP / P2P stream first for same-account/team devices
        // A matching active local publisher uses its gateway peer path, not raw local app access.
        // Keep the authenticated catalog as source of truth and recheck live local service version.
        let directConn
        const workbench = localServices()
        checkIdentity()
        const local = workbench?.resolveLocal?.(found.host)
        if (account() && found.status === 'active' && local?.active && local.id === found.id &&
            local.version === found.version && workbench?.peer) {
          try {
            const stream = workbench.peer({ id: local.id, host: local.host, version: local.version, user: account() }, 'local')
            stream.setTimeout = () => stream
            directConn = { stream, transport: 'local' }
          } catch { /* no request dispatched; use authoritative public route */ }
        }
        directConn ??= await tryDirectStream(found, callSignal, (step, detail) => report(step, detail))
        try { checkServiceDeadline(callSignal); checkIdentity() }
        catch (error) { directConn?.stream?.destroy(); throw error }
        transport = directConn?.transport ?? (directConn?.stream ? 'direct-unknown' : 'public-https')
        report('route_ready')
        try { checkIdentity() } catch (error) { directConn?.stream?.destroy(); throw error }
        if (directConn?.stream) {
          const { stream } = directConn
          const reqHeaders = { ...merged, host: found.host, connection: 'close', ...(payload !== undefined ? { 'content-length': String(Buffer.byteLength(payload)) } : {}) }
          phase = 'headers'
          return await new Promise((resolveCall, rejectCall) => {
            const reqOut = localRequest({ method: String(method).toUpperCase(), path: at, headers: reqHeaders, createConnection: () => stream, signal: callSignal }, answer => {
              const statusCode = answer.statusCode ?? 502
              report('response_headers', { status: statusCode }); phase = 'body'
              const kept = Object.fromEntries(Object.entries(answer.headers).filter(([name]) => ['content-type', 'location', 'mcp-session-id', 'www-authenticate'].includes(name)))
              void collectServiceResponse({ stream: answer, contentType: kept['content-type'], saveToPath, spoolDir, signal: callSignal }).then(collected => {
                const diagnostic = diagnosticFor(statusCode, collected.body ?? collected.preview ?? '', found)
                resolveCall({
                  status: statusCode,
                  headers: kept,
                  ...collected,
                  ...(diagnostic ? { diagnostic } : {}),
                })
              }, err => {
                rejectCall(err)
              })
            })
            reqOut.on('error', err => { stream.destroy(); rejectCall(err) })
            if (payload !== undefined) reqOut.write(payload)
            reqOut.end()
          }).finally(() => stream.destroy())
        }

        phase = 'token'
        checkIdentity()
        const issued = await waitFor(callSignal, () => { checkIdentity(); return tokenFor() })
        checkIdentity()
        report('token_ready'); phase = 'headers'
        merged.authorization = `Bearer ${issued.token}`
        const targetUrl = `https://${found.host}${at}`
        let response
        try {
          response = await waitFor(callSignal, () => { checkIdentity(); return request(targetUrl, {
            method: String(method).toUpperCase(), redirect: 'manual', signal: callSignal,
            headers: merged,
            ...(payload !== undefined ? { body: payload } : {}),
          }) }, discardResponse)
        } catch (error) {
          if (error?.code === 'SERVICE_DIRECTORY_CHANGED') throw error
          checkServiceDeadline(callSignal)
          const causeCode = error?.cause?.code || error?.code
          const causeMsg = error?.cause?.message || error?.message || String(error)
          const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError' || causeCode === 'UND_ERR_CONNECT_TIMEOUT'
          const detail = isTimeout
            ? `调用服务 ${found.name}（${found.host}${at}）超时（${Math.round(normalizeCallTimeout(timeoutMs) / 1000)}s），请检查发布端设备及本机应用是否正常响应`
            : `调用服务 ${found.name}（${found.host}${at}）网络失败：${causeCode ? `${causeCode} ` : ''}${causeMsg}${found.publisherConnected === false ? '（该服务发布通道当前处于断开状态）' : ''}`
          throw fail(detail, isTimeout ? 'SERVICE_CALL_TIMEOUT' : 'SERVICE_UNREACHABLE')
        }
        try { checkServiceDeadline(callSignal) } catch (error) { discardResponse(response); throw error }
        report('response_headers', { status: response.status }); phase = 'body'
        const kept = Object.fromEntries([...response.headers].filter(([name]) => ['content-type', 'location', 'mcp-session-id', 'www-authenticate'].includes(name)))
        const bodyStream = response.body ?? (async function* () {
          const buf = Buffer.from(await response.arrayBuffer())
          if (buf.length) yield buf
        })()
        const collected = await collectServiceResponse({ stream: bodyStream, contentType: kept['content-type'], saveToPath, spoolDir, signal: callSignal })
        const diagnostic = diagnosticFor(response.status, collected.body ?? collected.preview ?? '', found)
        return {
          status: response.status,
          headers: kept,
          ...collected,
          ...(diagnostic ? { diagnostic } : {}),
        }
      })
      return run.then(value => { report('complete', { status: value.status }); return value }, error => {
        report('failed', { code: /^[A-Z_0-9]+$/.test(error?.code ?? '') ? error.code : 'SERVICE_CALL_FAILED' })
        throw error
      })
    },
    /** Reads a byte range from an auto-spooled large service response (`action: "read_response"`). */
    readResponse({ responseId, offset = 0, maxBytes = DEFAULT_READ_CHUNK_BYTES, encoding = 'utf8' } = {}) {
      const id = String(responseId ?? '').trim()
      if (!RESPONSE_ID_RE.test(id)) throw fail('responseId 格式无效（应为 link_services call 返回的 resp_...）', 'INVALID_ARGUMENT')
      const enc = encoding === 'base64' ? 'base64' : 'utf8'
      const off = Number.isInteger(offset) && offset >= 0 ? offset : 0
      const limit = Number.isInteger(maxBytes) ? Math.max(1, Math.min(MAX_READ_CHUNK_BYTES, maxBytes)) : DEFAULT_READ_CHUNK_BYTES
      const spoolDir = join(home, 'service-responses')
      let matched = null
      try {
        const name = readdirSync(spoolDir).find(f => f.startsWith(`${id}.`))
        if (name) matched = join(spoolDir, name)
      } catch { /* directory missing */ }
      if (!matched) throw fail(`找不到响应缓存 ${id}（可能已过期被清理，请重新调用服务）`, 'NOT_FOUND')
      const totalBytes = statSync(matched).size
      if (off >= totalBytes) {
        return { responseId: id, savedPath: matched, offset: off, bytesRead: 0, totalBytes, nextOffset: null, eof: true, encoding: enc, content: '' }
      }
      const toRead = Math.min(limit, totalBytes - off)
      const buf = Buffer.allocUnsafe(toRead)
      const fd = openSync(matched, 'r')
      let actual = 0
      try { actual = readSync(fd, buf, 0, toRead, off) } finally { closeSync(fd) }
      let slice = buf.subarray(0, actual)
      let content
      if (enc === 'base64') {
        content = slice.toString('base64')
      } else {
        // Avoid splitting a multi-byte UTF-8 sequence when more bytes remain in the file.
        let end = slice.length
        if (off + end < totalBytes) {
          let i = end - 1
          while (i >= 0 && (slice[i] & 0xc0) === 0x80) i -= 1
          if (i >= 0) {
            const lead = slice[i]
            const needed = lead < 0x80 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : 4
            if (i + needed > end) end = i
          }
        }
        if (end > 0) slice = slice.subarray(0, end)
        content = slice.toString('utf8')
      }
      const next = off + slice.length
      const eof = next >= totalBytes
      return {
        responseId: id,
        savedPath: matched,
        offset: off,
        bytesRead: slice.length,
        totalBytes,
        nextOffset: eof ? null : next,
        eof,
        encoding: enc,
        content,
      }
    },
    /** Opens the entries kept from before (after signing in or a restart). */
    async start() {
      load()
      for (const entry of entries) await open(entry).catch(error => log(`service entry ${entry.host}: ${error.message}`))
    },
    close() {
      catalog.invalidate()
      for (const proxy of listening.values()) { proxy.close(); proxy.closeAllConnections?.() }
      listening.clear()
      for (const item of ephemeral.values()) {
        if (item.timer) clearTimeout(item.timer)
        try { item.proxy.close(); item.proxy.closeAllConnections?.() } catch { /* ignore */ }
      }
      ephemeral.clear()
    },
  }
}
