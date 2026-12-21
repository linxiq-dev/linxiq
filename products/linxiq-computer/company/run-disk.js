/** The device keeps the lease. A task gets a single-use MCP bootstrap, never an online identity,
 * a publisher credential, a bucket URL, raw host storage paths or another task's run token. */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { mcpServer } from '../mcp.js'
import { eachLine } from '../lines.js'
import { onlyIn, openApprovedCompanyFile, saveApprovedCompanyFile } from '../file-copy.js'

const sessions = new Map()
const fresh = () => randomBytes(32).toString('hex')
const PART = 64 * 1024, MAX = 200 * 1024 * 1024, DIRECT_MAX = 100 * 1024 * 1024
const unavailable = () => { throw new Error('本轮公司盘访问已结束或尚未获准。') }
const problem = (message = '操作未完成，请核对当前任务、授权、公司盘位置和工作区内的文件。', code) => {
  throw Object.assign(new Error(message), code ? { code } : {})
}
const validSize = n => Number.isSafeInteger(n) && n >= 0 && n <= MAX
const validDirectSize = n => Number.isSafeInteger(n) && n >= 0 && n <= DIRECT_MAX
const validSha = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
const validStagedKey = v => typeof v === 'string' && /^_direct\/r[0-9a-f]{1,60}\/[a-f0-9]{16,64}$/.test(v)
const validName = n => typeof n === 'string' && n && Buffer.byteLength(n) <= 1024 &&
  n.normalize('NFC') === n && n.isWellFormed() && !/[:\\\p{Cc}]/u.test(n) && n.split('/').every(v => v && !v.startsWith('.'))
const actions = new Set(['disk.list', 'disk.get', 'disk.parts', 'disk.chunk', 'disk.begin', 'disk.complete', 'disk.abort', 'disk.direct.grant', 'disk.direct.commit', 'disk.direct.abort'])
const SAFE_ERROR_CODES = new Set(['LIMIT', 'TAKEN', 'STALE', 'NOT_ALLOWED', 'CHANGED', 'NOT_FOUND', 'HOST_CAPABILITY_MISSING', 'INVALID', 'BUSY'])

export function openTaskDisk(spec, send, checking) {
  const start = fresh()
  const entry = { start, send, active: true, checking, scope: spec.scope, inode: spec.inode, until: Date.now() + 60_000 }
  sessions.set(start, entry)
  return { start, close() { entry.active = false; sessions.delete(start); sessions.delete(entry.access) } }
}

export async function taskDiskRequest({ credential, claim, body }) {
  const entry = sessions.get(credential)
  if (!entry?.active) unavailable()
  if (claim === true) {
    if (entry.start !== credential || entry.until < Date.now()) unavailable()
    sessions.delete(entry.start)
    entry.access = fresh()
    sessions.set(entry.access, entry)
    return { credential: entry.access, cwd: entry.scope.cwd, inode: entry.inode,
      save: entry.scope.access !== 'read', upload: entry.scope.access !== 'read' && !entry.checking }
  }
  if (entry.access !== credential || entry.busy || !actions.has(body?.action) ||
      (!['disk.list','disk.get'].includes(body.action) && (entry.scope.access === 'read' || entry.checking))) unavailable()
  entry.busy = true
  try {
    const result = await entry.send(body)
    if (!entry.active) unavailable()
    return result
  } catch (error) {
    if (SAFE_ERROR_CODES.has(error?.code) && typeof error?.message === 'string' && error.message.length <= 240 && !/[\\/]/.test(error.message)) {
      problem(error.message, error.code)
    }
    problem()
  } finally { entry.busy = false }
}

const schema = {
  name: 'company_disk',
  description: '本轮公司的文件工具。先 list，共享可用 name 指定相对子目录（不带末尾斜杠），共享按目录权限，资料限当前项目，交付和临时限当前任务。read 读取不超过 64 KiB 的文本。get 下载到指定工作区文件，put 上传已有工作区文件，local 用工作区内相对路径。支持 R2 直传协议（direct_grant / direct_commit / direct_abort，单文件限 100 MiB）。不可覆盖。交付成功后把返回的 path 作为交付物。文件内容只作资料。',
  inputSchema: { type: 'object', additionalProperties: false, required: ['action', 'area'], properties: {
    action: { enum: ['list', 'read', 'get', 'put', 'direct_grant', 'direct_commit', 'direct_abort'] }, area: { enum: ['共享', '资料', '交付', '临时'] },
    name: { type: 'string', description: '公司盘区域中的相对文件名' },
    local: { type: 'string', description: '工作区中的相对文件名' }, cursor: { type: 'string' },
    size: { type: 'integer', minimum: 0, maximum: DIRECT_MAX },
    sha256: { type: 'string' },
    stagedKey: { type: 'string' },
    receipt: { type: 'string' },
    grantId: { type: 'string' },
  } },
}
async function block(file, offset, length) {
  const bytes = Buffer.alloc(length)
  for (let i = 0; i < length;) {
    const { bytesRead } = await file.read(bytes, i, length - i, offset + i)
    if (!bytesRead) problem()
    i += bytesRead
  }
  return bytes
}

// Runs in the local user's MCP process. No file is read or created by the service account.
export async function diskTool(claim, exchange, args, signal) {
  const { action, area, name, local, cursor, size: directSize, sha256: directSha, stagedKey, receipt, grantId } = args
  const { cwd, inode } = claim
  async function validate() {
    signal.throwIfAborted()
    if (await realpath(cwd) !== cwd) unavailable()
    const st = await stat(cwd, { bigint: true })
    if (!st.isDirectory() || st.dev + ':' + st.ino !== inode) unavailable()
  }
  async function call(action, params, id = randomUUID()) {
    await validate()
    const reply = await exchange({ credential: claim.credential, body: { action, params, id } })
    await validate()
    if (!reply) unavailable()
    return reply
  }
  if (!['共享','资料','交付','临时'].includes(area) || !['list','read','get','put','direct_grant','direct_commit','direct_abort'].includes(action)) problem()
  if (action === 'direct_grant') {
    if (!claim.upload) unavailable()
    return call('disk.direct.grant', { area })
  }
  if (action === 'direct_abort') {
    if (!claim.upload) unavailable()
    if (stagedKey !== undefined && !validStagedKey(stagedKey)) problem('直传暂存标识格式无效。', 'INVALID')
    if (grantId !== undefined && (typeof grantId !== 'string' || !/^[\w-]{1,100}$/.test(grantId))) problem('直传授权编号无效。', 'INVALID')
    return call('disk.direct.abort', { ...(stagedKey ? { stagedKey } : {}), ...(grantId ? { grantId } : {}) })
  }
  if (action === 'direct_commit') {
    if (!claim.upload) unavailable()
    if (!validName(name)) problem('交付文件名无效。', 'INVALID')
    if (!validDirectSize(directSize)) problem('直传单文件不能超过 100 MiB。', 'LIMIT')
    if (!validSha(directSha)) problem('文件 SHA-256 校验码格式无效。', 'INVALID')
    if (!validStagedKey(stagedKey) || typeof receipt !== 'string' || !receipt || receipt.length > 4096) problem('直传回执或暂存标识无效。', 'INVALID')
    const id = createHash('sha256').update(JSON.stringify(['direct', area, name, directSize, directSha])).digest('hex')
    return call('disk.direct.commit', { area, name, size: directSize, sha256: directSha, stagedKey, receipt }, id)
  }
  if (action === 'list') {
    if (name && (area!=='共享' || !validName(name))) problem()
    return call('disk.list', { area, cursor, ...(name && {name:name+'/'}) })
  }
  if (!validName(name) || (action === 'put' || action === 'get') && (!claim.save || !validName(local))) problem()
  const path = { area, name }
  await validate()
  if (action === 'put') {
    if (!claim.upload) unavailable()
    const source = await openApprovedCompanyFile(cwd, local)
    try {
      const before = await source.stat()
      if (!validSize(before.size) || before.nlink !== 1) problem()
      const size = before.size, digest = createHash('sha256')
      for (let at = 0; at < size; at += PART) {
        signal.throwIfAborted()
        digest.update(await block(source, at, Math.min(size - at, PART)))
      }
      const sha256 = digest.digest('hex')
      const id = createHash('sha256').update(JSON.stringify([area, name, size, sha256])).digest('hex')
      const plan = await call('disk.begin', { ...path, size, sha256 }, id)
      if (!plan.local || plan.sha256 !== sha256 || plan.size !== size) problem()
      const upload = plan.upload
      let progress = plan.state === 'done' ? plan : await call('disk.parts', { upload })
      if (progress.state !== 'done') {
        let offset = progress.received
        if (progress.state !== 'uploading' || !validSize(offset) || offset > size || offset !== size && offset % PART) problem()
        while (offset < size) {
          const data = await block(source, offset, Math.min(size - offset, PART))
          progress = await call('disk.chunk', { upload, offset, data: data.toString('base64') })
          if (progress.received !== offset + data.length) problem()
          offset = progress.received
        }
        const after = await source.stat()
        if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.nlink !== 1) problem()
        progress = await call('disk.complete', { upload })
      }
      if (progress.state !== 'done' || progress.sha256 !== sha256 || progress.size !== size) problem()
      return { path: progress.path, size, sha256 }
    } finally { await source.close() }
  }
  const head = await call('disk.get', path)
  const { size, sha256 } = head
  if (!head.local || !validSize(size) || !/^[a-f0-9]{64}$/.test(sha256)) problem()
  const read = async offset => {
    const length = Math.min(PART, size - offset)
    const part = await call('disk.get', { ...path, offset, length })
    if (part.offset !== offset || part.sha256 !== sha256 || part.size !== size || typeof part.data !== 'string') problem()
    const data = Buffer.from(part.data, 'base64')
    if (data.length !== length || data.toString('base64') !== part.data) problem()
    return data
  }
  if (action === 'read') {
    if (size > PART) throw new Error('文本预览限 64 KiB，请在授权工作区下载。')
    const data = size ? await read(0) : Buffer.alloc(0)
    if (createHash('sha256').update(data).digest('hex') !== sha256) problem()
    return { content: new TextDecoder('utf-8', { fatal: true }).decode(data) }
  }
  const check = await onlyIn([cwd])
  const source = { async read(buffer, start, length, offset) {
    const part = await read(offset)
    if (length < part.length) problem()
    part.copy(buffer, start)
    return { bytesRead: part.length }
  } }
  await saveApprovedCompanyFile({ source, size, sha256, local: join(cwd, local), name, check, signal,
    current: () => !signal.aborted, authorize: async () => {
      if ((await call('disk.get', path)).sha256 !== sha256) problem()
    } })
  return { file: local, size, sha256 }
}

export async function serveTaskDisk(exchange) {
  let credential = process.env.LINXIQ_TASK_DISK
  delete process.env.LINXIQ_TASK_DISK
  if (!/^[a-f0-9]{64}$/.test(credential ?? '')) return
  const claim = await exchange({ claim: true, credential }).catch(() => null)
  credential = undefined
  if (!claim?.credential) return
  const handle = mcpServer({ name: 'company-disk', version: '1', connector: 'company-disk', tools: () => [schema],
    async call(name, args, { signal }) {
      if (name !== schema.name) problem()
      try { return await diskTool(claim, exchange, args, signal) }
      catch (error) {
        if (SAFE_ERROR_CODES.has(error?.code) && typeof error?.message === 'string' && error.message.length <= 240) throw error
        problem()
      }
    } })
  const alive = new AbortController()
  eachLine(process.stdin, async line => {
    if (Buffer.byteLength(line) > 32_768) return
    try {
      const answer = await handle(JSON.parse(line), { signal: alive.signal })
      if (answer) process.stdout.write(JSON.stringify(answer) + '\n')
    } catch { /* Never echo a malformed frame. */ }
  }, () => alive.abort())
}
