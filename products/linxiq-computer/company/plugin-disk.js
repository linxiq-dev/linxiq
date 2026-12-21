/** Employee-device data plane for the independent company plugin. Never export it as a raw MCP transport. */
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { lstat, link, mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

export const COMPANY_DISK_PART = 16 * 1024 * 1024
const LOCAL = 64 * 1024
const PART = COMPANY_DISK_PART, MAX = PART * 10_000, LIFE = 120_000
const ORIGIN = /^https:\/\/[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/, ID = /^[\w.:-]{1,100}$/
const SHA = /^[a-f0-9]{64}$/, ETAG = /^"[\w-]{1,128}"$/
const safe = (message, code = 'BROKEN') => Object.assign(new Error(message), { code })
const deny = () => safe('当前设备没有这一项公司盘传输授权。', 'NOT_ALLOWED')
const invalid = () => safe('公司盘传输资料不正确。', 'INVALID')
const interrupted = () => safe('公司盘传输未确认，重试可接着传。')
const stale = () => safe('这一段的直传权限已到期。', 'STALE')
const changed = () => safe('文件已变化或校验不一致，未保存。', 'CHANGED')
const hash = value => createHash('sha256').update(value).digest('hex')
const checksum = value => Buffer.from(value, 'hex').toString('base64')
const count = size => Math.max(1, Math.ceil(size / PART)), len = (n, size) => Math.min(PART, size - (n - 1) * PART)
const isSize = n => Number.isSafeInteger(n) && n >= 0 && n <= MAX
const valid = (value, re) => typeof value === 'string' && re.test(value)
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ?
  Object.fromEntries(Object.keys(value).sort().filter(key => value[key] != null).map(key => [key, canonical(value[key])])) : value
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
const identityOf = actor => [actor?.kind, actor?.user, actor?.device, actor?.identity]
const scopeOf = b => [b.companyId, b.serviceId, ...identityOf(b.actor), b.taskId, b.runId, b.publisher.device, b.publisher.key]

/** Use the SAME canonicalization at the verified resident callback. Nothing from an Agent gets this signing API. */
export function companyDiskIntentText({ companyId, serviceId, actor, taskId, runId, requestId, intent, operation, params }) {
  const { intentProof, ...args } = params
  return JSON.stringify(['linxiq-company-disk-intent-v1', companyId, serviceId, ...identityOf(actor), taskId, runId, requestId,
    intent, operation, intentProof?.expires, canonical(args)])
}

function localPath(path) {
  return typeof path === 'string' && path.isWellFormed() && path.normalize('NFC') === path && Buffer.byteLength(path) <= 1024 &&
    !/[\\\p{Cc}]/u.test(path) && ['共享', '交付', '资料', '临时'].includes(path.split('/')[0]) &&
    path.split('/').length > 1 && path.split('/').every(segment => segment && segment !== '.' && segment !== '..')
}
function checkBinding(binding, signal) {
  if (signal.aborted || binding.current() !== true) throw deny()
}
const inode = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino
function normal(st, max = MAX, allowLink = false) {
  if (!st?.isFile() || (st.nlink !== 1 && !(allowLink && st.nlink === 2)) || !Number.isSafeInteger(st.size) || st.size > max) throw deniedFile()
  return st
}
const deniedFile = () => safe('本机传输暂存文件不可用。', 'NOT_ALLOWED')
async function maybeStat(file) {
  try { return await lstat(file) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
}
async function privateDir(path) {
  await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
  const st = await lstat(path)
  if (!st.isDirectory() || st.isSymbolicLink() || (process.platform !== 'win32' && ((st.mode & 0o077) || process.getuid?.() !== st.uid))) throw deny()
}
async function record(file) {
  const st = await maybeStat(file)
  if (!st) return undefined
  normal(st, 8192)
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    if (!inode(normal(await handle.stat(), 8192), st)) throw deniedFile()
    return JSON.parse(await handle.readFile('utf8'))
  } finally { await handle.close() }
}
async function persist(file, value) {
  const staged = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(staged, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
    await rename(staged, file)
  } finally { await rm(staged, { force: true }).catch(() => {}) }
}
async function readAt(handle, offset, length, check) {
  const data = Buffer.allocUnsafe(length)
  for (let i = 0; i < length;) {
    check()
    const { bytesRead } = await handle.read(data, i, length - i, offset + i)
    if (!bytesRead) throw changed()
    i += bytesRead
  }
  return data
}
async function scan(handle, size, check, needParts = false) {
  const whole = createHash('sha256'), parts = []
  for (let n = 1; n <= count(size); n++) {
    check()
    const data = await readAt(handle, (n - 1) * PART, len(n, size), check)
    whole.update(data)
    if (needParts) parts.push(hash(data))
  }
  check()
  if ((await handle.stat()).size !== size) throw changed()
  return { sha256: whole.digest('hex'), parts }
}
async function defaultRequest(url, options, home) {
  const { diskProxy, diskRequest } = await import('./disk-transfer.js')
  return diskRequest(url, { ...options, proxy: diskProxy(home, url) })
}

/** One resident device runner per account/device owns the private spool (0700 or private Windows ACL).
 * binding/current/keypair and any already-open source handle are supplied by trusted client code, only after the
 * device authorizes the local file and task. The remote or Agent never chooses a local path. Do not print/log raw RPC replies.
 */
export function createCompanyDiskDevice({ spool, home, crypto, identity, request = defaultRequest, now = Date.now }) {
  if (typeof spool !== 'string' || !isAbsolute(spool) || typeof identity !== 'function' ||
      typeof crypto?.openLetter !== 'function' || typeof crypto?.signWithIdentity !== 'function') throw invalid()
  let active = false
  function validated(binding, signal) {
    if (!binding || !signal || binding.actor?.kind !== 'agent' || typeof binding.current !== 'function' ||
        ![binding.companyId, binding.serviceId, binding.taskId, binding.runId, binding.actor.user, binding.actor.device, binding.actor.identity, binding.publisher?.device]
          .every(value => valid(value, ID)) || typeof binding.publisher.key !== 'string' || !binding.publisher.key || binding.origin !== undefined && !valid(binding.origin, ORIGIN)) throw deny()
    checkBinding(binding, signal)
    return { ...binding, actor: { ...binding.actor }, publisher: { ...binding.publisher } }
  }
  async function transfer({ binding: given, operation, path, source, call, signal }) {
    if (!['put', 'get'].includes(operation) || !localPath(path) || typeof call !== 'function' || operation === 'put' && (!source?.read || !source?.stat)) throw invalid()
    const binding = validated(given, signal), keys = identity()
    if (keys?.device !== binding.actor.device || !keys.privateKey || !keys.publicKey) throw deny()
    if (active) throw safe('本机已有公司盘文件在传。', 'BUSY')
    active = true
    let pinned = binding.origin
    const local = new AbortController(), stop = AbortSignal.any([signal, local.signal])
    const check = () => checkBinding(binding, stop)
    const watcher = setInterval(() => { try { check() } catch { local.abort() } }, 1000)
    watcher.unref?.()
    const intent = randomUUID()
    // Remote rechecks each signed block, up to 500 requests/minute per publisher.
    let next = 0
    const pace = async () => {
      if (next > Date.now()) await wait(next - Date.now(), undefined, { signal: stop })
      next = Date.now() + 160
      check()
    }
    async function talk(action, params, id = randomUUID(), transferInfo) {
      check()
      params = { ...params, intent, intentProof: { expires: now() + 60_000 } }
      const expected = { companyId: binding.companyId, serviceId: binding.serviceId, actor: binding.actor,
        taskId: binding.taskId, runId: binding.runId, requestId: id, intent, operation: action, params }
      params.intentProof.signature = crypto.signWithIdentity(keys.privateKey, companyDiskIntentText(expected))
      const output = await call({ action, id, params: structuredClone(params) }, stop)
      check()
      if (!output || typeof output !== 'object' || Object.hasOwn(output, 'tickets')) throw deny()
      if (!transferInfo) {
        if (Object.hasOwn(output, 'deviceDelivery')) throw deny()
        return output
      }
      if (!output.deviceDelivery) {
        if (output.dispatched === true) throw interrupted()
        return { result: output, tickets: [] }
      }
      const env = output.deviceDelivery
      if (output.dispatched !== true || env.id !== `disk:${intent}:${id}` || env.target !== binding.actor.device || env.sender !== binding.publisher.device ||
          !Number.isSafeInteger(env.expires) || env.expires <= now() || env.expires > now() + LIFE || typeof env.sealed !== 'string' || env.sealed.length > 100_000) throw deny()
      let packet
      try {
        packet = crypto.openLetter({ company: binding.companyId, id: env.id, expires: env.expires }, env.sealed,
          { privateKey: keys.privateKey, publicKey: keys.publicKey }, { from: binding.publisher.device, key: binding.publisher.key }, now()).body
      } catch { throw deny() }
      if (!packet || !same(identityOf(packet.actor), identityOf(binding.actor)) ||
          ['companyId', 'serviceId', 'taskId', 'runId', 'requestId', 'intent', 'operation'].some(k => packet[k] !== expected[k]) || !same(packet.params, params) ||
          packet.path !== path || packet.upload !== transferInfo.upload || packet.size !== transferInfo.size || packet.sha256 !== transferInfo.sha256 ||
          !valid(packet.origin, ORIGIN) || pinned && packet.origin !== pinned || !Array.isArray(packet.tickets) || !packet.tickets.length || packet.tickets.length > 4) throw deny()
      pinned ??= packet.origin
      return { result: output, tickets: packet.tickets.map(ticket => ({ ...ticket, deliveryUntil: env.expires })) }
    }
    function target(ticket, method, headers, match) {
      let url, object
      try { url = new URL(ticket?.url); object = decodeURIComponent(url.pathname) } catch { throw deny() }
      if (!pinned || url.origin !== pinned || ticket.method !== method || url.username || url.password || url.hash ||
          !object.endsWith(`/${path}`) || !SHA.test(url.searchParams.get('X-Amz-Signature') ?? '') || url.searchParams.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256' ||
          url.searchParams.get('X-Amz-SignedHeaders') !== [...Object.keys(headers), 'host'].sort().join(';') || !same(ticket.headers, headers) ||
          !Number.isSafeInteger(ticket.expiresAt) || ticket.expiresAt > now() + LIFE + 5000 || !match(url.searchParams)) throw deny()
      if (Math.min(ticket.expiresAt, ticket.deliveryUntil) <= now()) throw stale()
      return url.href
    }
    async function data(url, ticket, method, headers, body) {
      check()
      const remaining = Math.min(ticket.expiresAt, ticket.deliveryUntil) - now()
      if (remaining <= 0) throw stale()
      const limit = AbortSignal.timeout(remaining)
      let reply
      try { reply = await request(url, { method, headers, body, signal: AbortSignal.any([stop, limit]) }, home) }
      catch { check(); if (limit.aborted) throw stale(); throw interrupted() }
      check()
      if (reply.status === 403 && ticket.expiresAt <= now() + 1500) throw stale()
      if (reply.status === 412) throw changed()
      if (reply.status < 200 || reply.status >= 300) throw interrupted()
      return reply
    }
    const infoOf = value => {
      if (!value || value.path !== path || !isSize(value.size) || !valid(value.sha256, SHA)) throw invalid()
      return { path, size: value.size, sha256: value.sha256 }
    }
    const planOf = (value, info) => {
      if (!same(infoOf(value), info) || value.partSize !== PART || value.parts !== count(info.size) || !valid(value.upload, ID) ||
          !['done', 'uploading', 'aborted', 'unconfirmed'].includes(value.state)) throw invalid()
      return value
    }
    const readyOf = (value, parts) => {
      if (!Array.isArray(value.uploaded) || value.uploaded.length > parts || value.uploaded.some(n => !Number.isInteger(n) || n < 1 || n > parts)) throw invalid()
      return new Set(value.uploaded)
    }
    try {
      await privateDir(spool)
      const scope = scopeOf(binding)
      if (operation === 'put') {
        const sourceStat = await source.stat(), { size } = sourceStat
        if (!sourceStat.isFile() || !isSize(size)) throw invalid()
        const { sha256, parts } = await scan(source, size, check, true), info = { path, size, sha256 }
        const file = join(spool, `${hash(JSON.stringify([scope, 'put', path, size, sha256]))}.json`)
        const prior = await record(file), id = prior?.id ?? randomUUID()
        if (!valid(id, ID)) throw deniedFile()
        if (!prior) await persist(file, { id })
        const begin = planOf(await talk('disk.begin', info, id), info), { upload } = begin
        let status = begin
        if (begin.state === 'uploading') {
          try { status = planOf(await talk('disk.parts', { upload }), info) }
          catch (error) {
            if (error.code === 'NOT_FOUND') status = planOf(await talk('disk.abort', { upload }), info)
            else { if (error.code === 'STALE') await rm(file, { force: true }); throw error }
          }
        }
        if (status.state === 'aborted') { await rm(file, { force: true }); throw interrupted() }
        if (status.state === 'uploading' && status.local === true) {
          let offset = status.received
          if (!Number.isSafeInteger(offset) || offset < 0 || offset > size || (offset !== size && offset % LOCAL)) throw invalid()
          while (offset < size) {
            await pace()
            const data = await readAt(source, offset, Math.min(LOCAL, size - offset), check)
            const sent = planOf(await talk('disk.chunk', { upload, offset, data: data.toString('base64') }), info)
            if (!sent.local || sent.upload !== upload || sent.received !== offset + data.length) throw interrupted()
            offset = sent.received
          }
          const saved = planOf(await talk('disk.complete', { upload }), info)
          if (!saved.local || saved.state !== 'done' || saved.upload !== upload) throw interrupted()
        } else if (status.state === 'uploading') {
          const ready = readyOf(status, parts.length), pending = parts.map((_, i) => i + 1).filter(n => !ready.has(n))
          while (pending.length) {
            const batch = pending.splice(0, 4), params = { upload, parts: batch, digests: batch.map(n => parts[n - 1]) }
            const { result, tickets } = await talk('disk.part', params, randomUUID(), { ...info, upload })
            const plan = planOf(result, info)
            if (plan.state === 'done') break
            if (plan.state !== 'uploading' || plan.upload !== upload) throw interrupted()
            const uploaded = readyOf(plan, parts.length), missing = new Set(batch.filter(n => !uploaded.has(n)))
            if (tickets.length !== missing.size) throw interrupted()
            const work = tickets.map(ticket => {
              const { n } = ticket
              if (!missing.delete(n) || ticket.size !== len(n, size)) throw deny()
              const headers = ticket.headers?.['x-amz-content-sha256'] !== undefined
                ? { 'content-length': String(ticket.size), 'x-amz-content-sha256': parts[n - 1] }
                : { 'content-length': String(ticket.size), 'x-amz-checksum-sha256': checksum(parts[n - 1]) }
              return { ticket, headers, url: target(ticket, 'PUT', headers, q => q.has('uploadId') && q.get('partNumber') === String(n)) }
            })
            const resultList = await Promise.allSettled(work.map(async ({ ticket, headers, url }) => {
              const buffer = await readAt(source, (ticket.n - 1) * PART, ticket.size, check)
              if (hash(buffer) !== parts[ticket.n - 1]) throw changed()
              if (!ETAG.test((await data(url, ticket, 'PUT', headers, buffer)).headers?.etag ?? '')) throw interrupted()
            }))
            if (resultList.some(r => r.status === 'rejected')) throw resultList.find(r => r.status === 'rejected').reason
          }
          if (planOf(await talk('disk.complete', { upload }), info).state !== 'done') throw interrupted()
        } else if (status.state !== 'done') throw interrupted()
        await rm(file, { force: true })
        return info
      }
      const first = await talk('disk.get', { path })
      const info = infoOf(first), { size, sha256 } = info
      const chunkSize = first.local === true ? LOCAL : PART
      const sections = Math.max(1, Math.ceil(size / chunkSize))
      const fileId = hash(JSON.stringify([scope, 'get', path, size, sha256]))
      const base = join(spool, fileId), complete = `${base}.file`, partial = `${base}.partial`, journal = `${base}${first.local ? '.local' : ''}.json`
      const priorFile = await maybeStat(complete), partialStat = await maybeStat(partial)
      if (priorFile) {
        normal(priorFile, size, inode(priorFile, partialStat))
        await verify(complete, size, sha256, check, priorFile)
        if (inode(priorFile, partialStat)) await rm(partial, { force: true })
        await rm(journal, { force: true })
        return { ...info, fileId }
      }
      let state = await record(journal) ?? { next: 1 }
      if (!Number.isInteger(state.next) || state.next < 1 || state.next > sections + 1 || state.id !== undefined && !valid(state.id, ID)) throw deniedFile()
      if (partialStat) normal(partialStat, size)
      const file = await open(partial, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (partialStat ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600)
      try {
        const stat = normal(await file.stat(), size)
        if (partialStat && !inode(partialStat, stat) || stat.size < Math.min(size, (state.next - 1) * chunkSize)) throw deniedFile()
        await file.truncate(Math.min(size, (state.next - 1) * chunkSize))
        for (let n = state.next; n <= sections; n++) {
          const offset = (n - 1) * chunkSize, length = Math.min(chunkSize, size - offset), params = { path, offset, length }
          for (let attempt = 0; ; attempt++) {
            if (!state.id) await persist(journal, state = { next: n, id: randomUUID() })
            try {
              let body
              if (first.local === true) {
                if (size === 0) break
                await pace()
                const result = await talk('disk.get', params, state.id)
                if (!result.local || result.offset !== offset || !same(infoOf(result), info) || typeof result.data !== 'string') throw changed()
                body = Buffer.from(result.data, 'base64')
                if (body.length !== length || body.toString('base64') !== result.data) throw changed()
              } else {
                const { result, tickets } = await talk('disk.get', params, state.id, info)
                if (!same(infoOf(result), info)) throw changed()
                const [ticket] = tickets
                const range = length ? `bytes=${offset}-${offset + length - 1}` : undefined
                if (tickets.length !== 1 || ticket.offset !== offset || ticket.length !== length || !ETAG.test(ticket.headers?.['if-match'] ?? '')) throw deny()
                const headers = { 'if-match': ticket.headers['if-match'], ...(range && { range }) }
                const url = target(ticket, 'GET', headers, q => !q.has('uploadId') && !q.has('partNumber'))
                const response = await data(url, ticket, 'GET', headers)
                if (response.status !== (length ? 206 : 200) || length && response.headers?.['content-range'] !== `${range.replace('=', ' ')}/${size}` ||
                    !Buffer.isBuffer(response.body) || response.body.length !== length) throw interrupted()
                body = response.body
              }
              for (let i = 0; i < length;) {
                const { bytesWritten } = await file.write(body, i, length - i, offset + i)
                if (!bytesWritten) throw interrupted()
                i += bytesWritten
              }
              await file.sync()
              await persist(journal, state = { next: n + 1 })
              break
            } catch (error) {
              if (error.code !== 'STALE' || attempt) throw error
              await persist(journal, state = { next: n })
            }
          }
        }
        if ((await scan(file, size, check)).sha256 !== sha256) throw changed()
      } catch (error) {
        if (error.code === 'CHANGED') { await file.close(); await rm(partial, { force: true }); await rm(journal, { force: true }) }
        throw error
      } finally { await file.close().catch(() => {}) }
      check()
      await link(partial, complete) // Publish atomically without replacing an existing file.
      await rm(partial, { force: true }); await rm(journal, { force: true })
      return { ...info, fileId }
    } catch (error) {
      // A lower layer may put a URL or filesystem name in an exception; never pass the message through.
      const code = ['STALE', 'TAKEN', 'LIMIT', 'APPROVAL_NEEDED', 'NOT_ALLOWED', 'NOT_FOUND', 'BUSY', 'CHANGED', 'INVALID', 'HOST_CAPABILITY_MISSING'].includes(error?.code) ? error.code : 'BROKEN'
      const text = { STALE: '公司盘权限或任务已到期。', TAKEN: '交付文件不能覆盖，请换个文件名。', LIMIT: '公司盘额度已达上限。', APPROVAL_NEEDED: '请先确认公司盘费用。',
        NOT_ALLOWED: '这台设备没有这一项公司盘传输授权。', NOT_FOUND: '没有找到这个文件或上传记录。', BUSY: '有同名文件正在上传，请用原设备和文件继续。',
        CHANGED: '文件发生变化或完整性校验未通过。', INVALID: '公司盘的路径或传输资料不正确。', HOST_CAPABILITY_MISSING: '当前宿主尚未配置设备直传。' }
      throw safe(text[code] ?? '公司盘传输未确认，重试可接着传。', code)
    } finally { local.abort(); clearInterval(watcher); active = false }
  }
  async function verify(path, size, sha256, check, stat) {
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const st = normal(await file.stat(), size, stat.nlink === 2)
      if (!inode(st, stat) || st.size !== size || (await scan(file, size, check)).sha256 !== sha256) throw changed()
    } finally { await file.close() }
  }
  // This is a trusted local-only consumer, not a tool. A file ID never authorizes another account/task or path.
  async function openDownload({ binding: given, path, size, sha256, fileId, signal }) {
    const binding = validated(given, signal)
    if (identity()?.device !== binding.actor.device || !localPath(path) || !isSize(size) || !valid(sha256, SHA) ||
        fileId !== hash(JSON.stringify([scopeOf(binding), 'get', path, size, sha256]))) throw deny()
    const check = () => checkBinding(binding, signal)
    await privateDir(spool)
    const pathOnDevice = join(spool, `${fileId}.file`), stat = normal(await maybeStat(pathOnDevice), size)
    const file = await open(pathOnDevice, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const st = normal(await file.stat(), size)
      if (!inode(st, stat) || st.size !== size || (await scan(file, size, check)).sha256 !== sha256) throw changed()
      check()
      return file
    } catch (error) { await file.close(); throw error }
  }
  return Object.freeze({ transfer, openDownload })
}
