/** The computer doing the work talks to R2 itself. Only the control messages cross link.company. */
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { constants, createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { open, rename, rm, stat } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import tls from 'node:tls'
import { setTimeout as sleep } from 'node:timers/promises'
import { proxyFor } from '../../../core/sdk/jev/proxy.js'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { onlyIn } from '../file-copy.js'
import { systemProxy } from '../agent-jev.js'
import { companyError } from './service.js'

export const PART = 16 * 1024 * 1024
const invalid = message => { throw companyError('INVALID', message) }
const offline = () => companyError('OFFLINE', '公司那台现在不在线，新的取不了、交不了，手里已有的照用')
const unavailable = new Set(['OFFLINE', 'AWAY', 'TIMEOUT', 'CONNECTION_LOST', 'HOST_OFFLINE'])
const json = file => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return undefined } }
const write = (file, value) => writeFileAtomic(file, JSON.stringify(value) + '\n', 0o600)
const settings = home => join(home, 'settings.json')

/** Reuse the machine's disk lease or configured HTTP proxy. Never borrow a browser profile's private lease. */
export function diskProxy(home, target, env = process.env) {
  if (['localhost', '127.0.0.1', '[::1]'].includes(new URL(target).hostname)) return undefined
  const config = home && json(settings(home)), lease = home && json(join(home, 'mihomo-gateway', 'leases.json'))?.leases?.['company-disk']
  const selected = config?.companyDisk?.proxy ?? (lease?.port ? 'http://127.0.0.1:' + lease.port : undefined)
    ?? (config?.proxy?.enabled ? config.proxy.url : undefined) ?? env.HTTPS_PROXY ?? env.https_proxy ?? systemProxy({ env })?.url
  if (!selected) return undefined
  return proxyFor(target, { HTTPS_PROXY: selected, HTTP_PROXY: selected, NO_PROXY: env.NO_PROXY ?? env.no_proxy })
}

function tunnel(target, proxy, signal) {
  return (_, done) => {
    const authority = target.hostname + ':' + (target.port || 443), headers = { host: authority }
    if (proxy.username) headers['proxy-authorization'] = 'Basic ' + Buffer.from(decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password)).toString('base64')
    const req = (proxy.protocol === 'https:' ? https : http).request(proxy, { method: 'CONNECT', path: authority, headers, signal, agent: false })
    req.once('error', done)
    req.once('connect', (response, socket) => {
      if (response.statusCode !== 200) { socket.destroy(); done(new Error('代理没有接通')); return }
      done(null, tls.connect({ socket, servername: target.hostname }))
    })
    req.end()
  }
}

/** No redirects and no raw network error (it might include a presigned query) outside this boundary. */
export async function diskRequest(url, { method = 'GET', headers = {}, body, proxy, signal, pace, timeout = 3 * 3600_000 } = {}) {
  const limit = AbortSignal.timeout(timeout), stop = signal ? AbortSignal.any([signal, limit]) : limit
  try {
    const target = new URL(url), secure = target.protocol === 'https:'
    if (!secure && (target.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname))) invalid('公司盘地址不可用')
    const options = { method, headers: { ...headers }, signal: stop }
    if (proxy && secure) {
      // A custom connection has no HTTPS agent. Node can otherwise append :80 to the signed Host.
      options.headers.host = target.host
      options.createConnection = tunnel(target, proxy, stop)
    }
    if (body !== undefined) options.headers['content-length'] = String(Buffer.byteLength(body))
    const req = (secure ? https : http).request(target, options)
    req.setTimeout(90000, () => req.destroy(new Error('连接没有回音')))
    const sending = async () => {
      if (!pace || !body?.length) { req.end(body); return }
      for (let i = 0; i < body.length; i += 65536) {
        const chunk = body.subarray(i, i + 65536)
        await pace(chunk.length, stop)
        if (!req.write(chunk)) await once(req, 'drain', { signal: stop })
      }
      req.end()
    }
    const reading = async () => {
      const [res] = await once(req, 'response', { signal: stop })
      let size = 0
      const chunks = []
      for await (const chunk of res) {
        size += chunk.length
        if (size > PART) invalid('公司盘返回的内容过大')
        chunks.push(chunk)
      }
      return { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks, size) }
    }
    try { return (await Promise.all([reading(), sending()]))[0] } finally { req.destroy() }
  } catch { throw companyError('BROKEN', '传输中断了，请检查网络和代理，再试会接着传') }
}

async function digest(file) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(file)) hash.update(bytes)
  return hash.digest('hex')
}
const chunkSize = (n, size) => Math.min(PART, size - (n - 1) * PART)
const numbers = size => Array.from({ length: Math.ceil(size / PART) }, (_, i) => i + 1)
const check = response => {
  if (response.status === 412) throw companyError('TAKEN', '交付文件不能覆盖，请换个文件名')
  if (response.status < 200 || response.status >= 300) throw companyError('BROKEN', `公司盘传输失败（${response.status}），请稍后再试`)
  return response
}

// Share one clock across all four senders, including concurrent files in this process.
const clocks = new Map()
function throttle(home, speed) {
  if (!(speed > 0 && Number.isFinite(speed))) return undefined
  return async (length, signal) => {
    const now = performance.now(), until = Math.max(now, clocks.get(home) ?? 0) + length * 1000 / (speed * 0.6)
    clocks.set(home, until)
    await sleep(Math.ceil(until - now), undefined, { signal })
  }
}
async function parallel(todo, work) {
  let at = 0, failed
  await Promise.all(Array.from({ length: Math.min(4, todo.length) }, async () => {
    while (!failed && at < todo.length) try { await work(todo[at++]) } catch (error) { failed ??= error }
  }))
  if (failed) throw failed
}

async function put({ home, company, from, path, ask, send, report, signal }) {
  const info = await stat(from)
  if (!info.isFile() || info.size > PART * 10000) invalid('请选择一个大小合适的普通文件')
  const size = info.size, sha256 = await digest(from), result = { path, size, sha256 }
  const speed = json(settings(home))?.companyDisk?.upBytesPerSec
  let pace = throttle(home, speed)
  const begin = () => ask({ act: 'put', size, sha256 })
  if (size <= PART) {
    const body = readFileSync(from)
    if (body.length !== size || createHash('sha256').update(body).digest('hex') !== sha256) invalid('文件变了，请重新交')
    for (let i = 0; i < 2; i++) {
      const link = await begin()
      try {
        const response = await send(link.url, { method: 'PUT', headers: link.headers, body, pace })
        if (response.status === 403 && !i) { await report(link.log, 'failed', 0); continue }
        check(response)
      } catch (error) { await report(link.log, 'failed', 0).catch(() => {}); throw error }
      await report(link.log, 'done', size, sha256)
      return result
    }
  }
  const file = join(home, 'company-disk', 'uploads', sha256.slice(0, 16) + '.json')
  const saved = json(file)
  let plan, uploaded = []
  const want = numbers(size)
  if (saved?.path === path && saved.sha256 === sha256 && saved.company === company) {
    try {
      const found = await ask({ act: 'parts', upload: saved.upload, want: [] })
      if (found.done) { await rm(file, { force: true }); return result }
      uploaded = found.uploaded
      plan = { ...saved, parts: {} }
    } catch (error) { if (error.code !== 'NOT_FOUND') throw error }
  }
  plan ??= await begin()
  const { upload, parts } = plan, completed = new Map()
  for (const part of uploaded) if (part.size === chunkSize(part.n, size)) completed.set(part.n, part.etag)
  const progress = () => write(file, { company, ...result, upload, parts: Object.fromEntries(completed) })
  progress()
  const pending = want.filter(n => !completed.has(n)), source = await open(from, 'r')
  try {
    async function sign(batch) { Object.assign(parts, (await ask({ act: 'parts', upload, want: batch })).parts) }
    async function one(n) {
      signal?.throwIfAborted()
      const length = chunkSize(n, size), body = Buffer.allocUnsafe(length)
      let offset = 0
      while (offset < length) {
        const { bytesRead } = await source.read(body, offset, length - offset, (n - 1) * PART + offset)
        if (!bytesRead) invalid('文件变了，请重新交')
        offset += bytesRead
      }
      const start = performance.now()
      const writePart = () => send(parts[n], { method: 'PUT', body, pace })
      let sent = await writePart()
      if (sent.status === 403) { await sign([n]); sent = await writePart() }
      const tag = check(sent).headers.etag
      if (!tag) invalid('这一块没有回执，请重新交')
      completed.set(n, tag)
      progress()
      if (!pace) {
        const measured = Math.max(1, Math.round(length * 1000 / Math.max(1, performance.now() - start)))
        const current = json(settings(home))
        if (current || !existsSync(settings(home))) write(settings(home), { ...current, companyDisk: { ...current?.companyDisk, upBytesPerSec: measured } })
        pace = throttle(home, measured)
      }
    }
    while (pending.length) {
      const batch = pending.splice(0, 32), missing = batch.filter(n => !parts[n])
      if (missing.length) await sign(missing)
      if (!pace) await one(batch.shift())
      await parallel(batch, one)
    }
    const after = await source.stat()
    if (after.size !== size || after.mtimeMs !== info.mtimeMs || after.ino !== info.ino) {
      await ask({ act: 'abort', upload })
      await rm(file, { force: true })
      invalid('文件变了，请重新交')
    }
    await ask({ act: 'done', upload, parts: want.map(n => ({ n, etag: completed.get(n) })) })
    await rm(file, { force: true })
    return result
  } finally { await source.close() }
}

async function get({ to, path, ask, send, report, signal }) {
  const partial = to + '.linxiq-part', file = partial + '.json'
  for (let attempt = 0; attempt < 2; attempt++) {
    let link = await ask({ act: 'get' }), refreshing, transferred = 0
    const { size, sha256 } = link
    try {
      if (!Number.isSafeInteger(size) || size < 0 || size > PART * 10000 || !/^[a-f0-9]{64}$/.test(sha256)) invalid('没有拿到文件大小和校验码')
      const saved = json(file), resume = saved?.sha256 === sha256 && saved.path === path && saved.size === size && existsSync(partial)
      const complete = new Set(resume ? saved.complete : [])
      const flags = (constants.O_NOFOLLOW ?? 0) | (resume ? constants.O_RDWR : constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC)
      const output = await open(partial, flags, 0o600)
      try {
        await output.truncate(size)
        await parallel(numbers(size).filter(n => !complete.has(n)), async n => {
          signal?.throwIfAborted()
          const start = (n - 1) * PART, length = chunkSize(n, size), end = start + length - 1
          const range = current => send(current.url, { headers: { range: `bytes=${start}-${end}` } })
          const used = link
          let got = await range(used)
          if (got.status === 403) {
            if (used === link) {
              refreshing ??= ask({ act: 'get', log: used.log }).then(next => {
                link = next
                if (next.sha256 !== sha256 || next.size !== size) invalid('文件已经变了，请重新取')
              }).finally(() => { refreshing = undefined })
              await refreshing
            }
            got = await range(link)
          }
          if (check(got).status !== 206 || got.headers['content-range'] !== `bytes ${start}-${end}/${size}` || got.body.length !== length) invalid('取到的文件不完整，请重新取')
          transferred += length
          let offset = 0
          while (offset < length) {
            const { bytesWritten } = await output.write(got.body, offset, length - offset, start + offset)
            if (!bytesWritten) invalid('没能保存文件，请检查磁盘空间')
            offset += bytesWritten
          }
          complete.add(n)
          write(file, { path, size, sha256, complete: [...complete] })
        })
      } finally { await output.close() }
      if (await digest(partial) !== sha256) {
        await rm(partial); await rm(file, { force: true })
        if (attempt) invalid('重新取了一次，文件校验码还是对不上')
        await report(link.log, 'failed', transferred)
        continue
      }
      await rename(partial, to)
      await rm(file, { force: true })
    } catch (error) { await report(link.log, 'failed', transferred).catch(() => {}); throw error }
    await report(link.log, 'done', transferred, sha256)
    return { path: to, size, sha256 }
  }
}

const busy = new Set()
// Resolve every existing ancestor, including symlinks, before accessing a local file on an Agent's behalf.
function within(root, name, writing, check) {
  if (typeof name !== 'string' || !name || /^[\\/]{2}/.test(name) || name.includes('\0')) invalid('请写本机工作文件夹里的路径')
  const base = realpathSync(root), supplied = resolve(root, name)
  const rel = relative(supplied.startsWith(base + sep) ? base : root, supplied), file = resolve(base, rel)
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) invalid('文件要放在工作文件夹里')
  if (check) {
    try { check(file) } catch { invalid('只能在 Agent 打开的工作文件夹里取、交普通文件，请避开隐藏文件') }
  }
  let current = base
  for (const part of rel.split(sep)) {
    current = join(current, part)
    const item = lstatSync(current, { throwIfNoEntry: false })
    if (item?.isSymbolicLink()) invalid('工作路径不能经过链接')
  }
  if (writing) {
    for (const path of [file, file + '.linxiq-part', file + '.linxiq-part.json']) {
      const item = lstatSync(path, { throwIfNoEntry: false })
      if (item && (!item.isFile() || item.nlink > 1)) invalid('目标不是普通文件')
    }
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  }
  return file
}

export async function transferDisk(action, { path, from, to, task, continuation }, { home, company, cwd = process.cwd(), workspace, call, signal }) {
  if (!['disk.list', 'disk.get', 'disk.put'].includes(action)) throw companyError('NOT_ALLOWED', '公司盘只能列目录、取文件或交文件')
  if (typeof path !== 'string' || !path || /[\\\p{Cc}]/u.test(path) || path.split('/').some(s => s === '.' || s === '..')) invalid('请写完整的公司盘路径')
  const ask = async body => {
    try { return await call({ path, ...(task ? { task } : {}), ...body }, signal) }
    catch (error) { if (unavailable.has(error.code)) throw offline(); throw error }
  }
  const report = (log, state, bytes, sha256) => ask({ act: 'report', log, state, bytes, sha256 })
  let proxy
  const send = (url, options) => diskRequest(url, { ...options, signal, proxy: proxy ??= diskProxy(home, url) })
  if (action === 'disk.list') {
    const { items, more } = await ask({ act: 'list', continuation })
    return { items: items.map(({ path, size, at }) => ({ path, size, at })), more }
  }
  const taking = action === 'disk.get', name = taking ? to ?? join('公司盘', path) : from
  const opened = workspace ? await workspace() : [], roots = opened.length ? opened : [cwd]
  const root = roots.find(one => typeof name === 'string' && isAbsolute(name) && resolve(name).startsWith(resolve(one) + sep)) ?? roots[0]
  const local = within(resolve(root), name, taking, workspace ? await onlyIn(roots) : undefined)
  if (busy.has(local)) throw companyError('BUSY', '这个文件正在传，请稍后再试')
  busy.add(local)
  try {
    const options = { company, path, ask, send, report, home, signal }
    return await (taking ? get({ ...options, to: local }) : put({ ...options, from: local }))
  } finally { busy.delete(local) }
}

export function diskWindow({ here, where, me, home, openUrl, downloads }) {
  async function request(action, { company, path, continuation }, signal) {
    if ((await where.get(company)).place.hosted) throw companyError('ELSEWHERE', '托管的公司还不能用公司盘')
    const name = action === 'disk.get' ? basename(path) : null
    if (name) mkdirSync(downloads, { recursive: true })
    const to = name && existsSync(join(downloads, name)) ? Date.now() + '-' + name : name
    const result = await transferDisk(action, { path, to, continuation }, { company, home, cwd: downloads, signal, call: body => where.send(company, 'disk', body, signal) })
    if (name) await openUrl(result.path)
    return result
  }
  return {
    'disk.list': (args, signal) => request('disk.list', args, signal),
    'disk.open': (args, signal) => request('disk.get', args, signal),
    async 'disk.connect'({ company, keys }) {
      if (!here.runs(company)) throw companyError('ELSEWHERE', '请在放公司的那台电脑上填写公司盘钥匙')
      return here.connectDisk(company, await me(), keys)
    },
  }
}
