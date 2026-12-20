/**
 * The pictures, films and other files of what an Agent draws: fetched once, when it is put up, and kept by what is in them
 * (<folder>/<sha256>.<ext>), so a page never asks the network for anything. What somebody types into a drawing cannot leave
 * with a request for a picture either: there is none.
 *
 *   take({ name: source }) → { name: path }
 *     source   https://…  from the public internet only, without any sign-in: the Agent names the address, and this computer
 *                         stands in a network of its owner's that the Agent may not reach
 *              /a/path    a file of this computer, as link_files reads it: where its owner lets files be read, by who may read
 *                         files here (take's `files`), and with the person's rights, not the service's
 *              data:…     the bytes themselves
 */
import { createHash } from 'node:crypto'
import { lookup as resolveName } from 'node:dns'
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from 'node:fs'
import { request as ask } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { extname, isAbsolute, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { FILE_PIECE_BYTES, localFileOperation } from '../computer/operations.js'
import { whereToTurnOn } from '../where-to.js'

const ONE_MAX = 50 * 1024 * 1024, ALL_MAX = 200 * 1024 * 1024, MOST = 40, REDIRECTS = 5, TIME_MS = 60_000
const KINDS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif', 'image/svg+xml': 'svg', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
  'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/flac': 'flac', 'font/woff2': 'woff2', 'font/woff': 'woff', 'font/ttf': 'ttf', 'application/json': 'json', 'model/gltf-binary': 'glb', 'text/csv': 'csv', 'text/plain': 'txt' }
const KNOWN = new Set([...Object.values(KINDS), 'jpeg', 'm4v', 'otf', 'gltf', 'bin', 'md', 'pdf'])

/** Addresses that are not the public internet: this computer, its own network, the carrier's, and what is kept for other uses.
 *  198.18/15 is let through: a proxy on this computer (Clash and the like) answers every name with an address from it. */
const inner = new BlockList()
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) inner.addSubnet(net, bits, 'ipv4')
for (const [net, bits] of [['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) inner.addSubnet(net, bits, 'ipv6')
export const isPublic = address => {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1] ?? address, kind = isIP(mapped)
  return kind !== 0 && !(kind === 6 && /^::ffff:/i.test(mapped)) && !inner.check(mapped, kind === 6 ? 'ipv6' : 'ipv4')
}
/** The address a name stands for is looked at as it is used, not before: a name may answer differently the next time. */
const publicOnly = (name, options, done) => resolveName(name, { ...options, all: true }, (error, found) => {
  if (error) return done(error)
  const good = found.filter(one => isPublic(one.address))
  if (!good.length) return done(Object.assign(new Error(`${name} 不在公网上`), { code: 'NOT_PUBLIC' }))
  options.all ? done(null, good) : done(null, good[0].address, good[0].family)
})

/**
 * @param {{ folder: string, filesAllowed?: () => boolean, file?: typeof localFileOperation, request?: typeof ask, lookup?: Function, log?: (line: string) => void }} options
 *   file: a file operation with the person's rights (computer/operations.js)
 */
export function createAssets({ folder, filesAllowed = () => false, file = localFileOperation, request = ask, lookup = publicOnly, log = () => {} }) {
  let count = 0
  /** Bytes into the folder under what they are; → the path. */
  async function keep(from, extension, most) {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const part = join(folder, `.part-${process.pid}-${++count}`), hash = createHash('sha256')
    let size = 0
    const measured = new Transform({ transform(chunk, _, next) { size += chunk.length; if (size > most) return next(new Error(`超过 ${Math.round(most / 1024 / 1024)} MB`)); hash.update(chunk); next(null, chunk) } })
    try {
      await pipeline(from, measured, createWriteStream(part, { mode: 0o600 }))
      const path = join(folder, `${hash.digest('hex').slice(0, 40)}.${extension}`)
      if (existsSync(path)) { rmSync(part, { force: true }); const now = new Date(); utimesSync(path, now, now) } else renameSync(part, path)
      return { path, size }
    } catch (error) { rmSync(part, { force: true }); throw error }
  }
  const extensionOf = (name, type) => { const own = extname(name).slice(1).toLowerCase(); return KINDS[String(type ?? '').split(';')[0].trim().toLowerCase()] ?? (KNOWN.has(own) ? own : 'bin') }

  async function fetched(address, name, signal, hops = 0) {
    const url = new URL(address)
    if (url.protocol !== 'https:') throw new Error('网址要是 https 的')
    if (url.username || url.password) throw new Error('网址里不能带账号')
    if (isIP(url.hostname.replace(/^\[|\]$/g, '')) && !isPublic(url.hostname.replace(/^\[|\]$/g, ''))) throw new Error('只取公网上的')
    const answer = await new Promise((resolve, reject) => {
      const going = request(url, { lookup, signal, headers: { 'user-agent': 'Mozilla/5.0 (compatible; canvas)', accept: '*/*' }, timeout: TIME_MS }, resolve)
      going.on('timeout', () => going.destroy(new Error('太久没有回应')))
      going.on('error', reject)
      going.end()
    })
    if ([301, 302, 303, 307, 308].includes(answer.statusCode) && answer.headers.location) {
      answer.resume()
      if (hops >= REDIRECTS) throw new Error('跳转太多次')
      return fetched(new URL(answer.headers.location, url).href, name, signal, hops + 1)
    }
    if (answer.statusCode !== 200) { answer.resume(); throw new Error(`对方回答 ${answer.statusCode}`) }
    return keep(answer, extensionOf(extname(name) ? name : url.pathname, answer.headers['content-type']), ONE_MAX)
  }

  async function* pieces(path) {
    for (let offset = 0; ;) {
      const { data, bytes, eof } = await file({ action: 'read', path, encoding: 'base64', offset, length: FILE_PIECE_BYTES })
      yield Buffer.from(data, 'base64')
      offset += bytes
      if (eof || !bytes) return
    }
  }

  async function one(name, source, signal, files) {
    if (typeof source !== 'string' || !source) throw new Error('要一个 https 地址、这台电脑上的文件路径，或者 data:')
    if (/^data:/i.test(source)) {
      const found = /^data:([\w.+-]+\/[\w.+-]+)?[^,]*?(;base64)?,(.*)$/is.exec(source)
      if (!found) throw new Error('data: 写得不对')
      return keep([Buffer.from(found[2] ? found[3] : decodeURIComponent(found[3]), found[2] ? 'base64' : 'utf8')], extensionOf(name, found[1]), ONE_MAX)
    }
    if (/^[a-z][a-z\d+.-]+:\/\//i.test(source)) return fetched(source, name, AbortSignal.any([AbortSignal.timeout(TIME_MS), ...(signal ? [signal] : [])]))
    if (!isAbsolute(source)) throw new Error('文件路径要写全')
    // In an assistance it is the person's leave that counts, not the switch for their own Agents.
    if (files !== 'granted' && !filesAllowed()) throw new Error(`这台电脑没有开“允许远程读写文件”，读不了本机文件；换成 https 地址，或者请本人开启：${whereToTurnOn('files')}`)
    if (!files) throw new Error('你没有读这台电脑上文件的权限；换成 https 地址')
    const at = await file({ action: 'stat', path: source })
    if (at.directory) throw new Error('不是一个文件')
    if (at.bytes > ONE_MAX) throw new Error(`超过 ${ONE_MAX / 1024 / 1024} MB`)
    return keep(pieces(source), extensionOf(source), ONE_MAX)
  }

  return {
    /** files: whoever asks may read files here; 'granted': an assistance's permission, whatever the switch says. */
    async take(assets, signal, { files = false } = {}) {
      if (assets === undefined) return {}
      if (!assets || typeof assets !== 'object' || Array.isArray(assets)) throw new Error('assets: { "cover.png": "https://… 或文件路径" }')
      const list = Object.entries(assets)
      if (list.length > MOST) throw new Error(`assets: at most ${MOST}`)
      const taken = {}
      let all = 0
      for (const [name, source] of list) {
        if (!/^[\w.\-一-鿿]{1,80}$/.test(name)) throw new Error(`assets: “${name.slice(0, 40)}” — letters, digits, dots and dashes only`)
        try { const { path, size } = await one(name, source, signal, files); taken[name] = path; all += size } catch (error) { throw new Error(`assets: ${name} 没取到：${error.message}`) }
        if (all > ALL_MAX) throw new Error(`assets: 一共超过 ${ALL_MAX / 1024 / 1024} MB`)
      }
      return taken
    },
    /** Files nothing shows any more go after a week; used: the names (not paths) of those something still does. */
    sweep(used, now = Date.now()) {
      let names = []
      try { names = readdirSync(folder) } catch { return }
      for (const name of names) {
        const path = join(folder, name)
        try { if (!used.has(name) && now - statSync(path).mtimeMs > 7 * 24 * 60 * 60_000) rmSync(path, { force: true }) } catch (error) { log(`canvas: ${error.message}`) }
      }
    },
  }
}
