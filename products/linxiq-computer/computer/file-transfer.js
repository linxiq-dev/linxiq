/**
 * Files between a viewer and this computer while that viewer controls it (a person with the remote desktop,
 * the way UU and RDP move files), on the "files" data channel of the viewer's input connection. The other end
 * is products/linxiq-computer/viewer.js. Messages are JSON text; file contents go as binary messages in order.
 *
 *   viewer → here   { t: "put", id, group, path, size }  binary pieces  { t: "put-end", id }
 *                   onto this computer's desktop; `path` is relative ("photo.jpg", "folder/a/b.txt"), its first
 *                   part named anew when the desktop has one already ("photo (1).jpg")
 *   here → viewer   { t: "ack", id, received } every MiB · { t: "put-done", id, path } · { t: "put-error", id, message }
 *
 *   viewer → here   { t: "get", offer }   the files copied here that `offer` names (filesOffer)
 *   here → viewer   { t: "file", offer, path, size }  binary pieces  { t: "file-end", offer } … { t: "get-done", offer }
 *                   | { t: "get-error", offer, message }
 *   viewer → here   { t: "ack", offer, received }  (the sender keeps at most 4 MiB unacknowledged)
 *
 * Nothing moves unless `allowed()` (the viewer holds control of this screen). Directories are walked; links
 * are not followed. Only files the person signed in here may read are offered and sent: a service install's runtime
 * is SYSTEM, so the person's session host lists them with the person's rights (readableFiles).
 */
import { execFile } from 'node:child_process'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, sep } from 'node:path'
import { promisify } from 'node:util'
import { asPerson, desktopSession } from '../../../core/shared/desktop-spawn.js'
import { randomUUID } from 'node:crypto'

const ACK_EVERY = 1024 * 1024
const WINDOW = 4 * 1024 * 1024
const PIECE = 64 * 1024

/** This computer's desktop folder (Windows: where the shell keeps it, OneDrive or another drive included). */
let desktopFolder = null
export async function desktop() {
  // A service install: the person's desktop, as their session host found it (the runtime itself is SYSTEM).
  const session = desktopSession()
  if (session) return session.desktop || (session.profile ? join(session.profile, 'Desktop') : homedir())
  if (desktopFolder) return desktopFolder
  if (process.platform === 'win32') {
    try {
      const { stdout } = await promisify(execFile)('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders', '/v', 'Desktop'], { windowsHide: true })
      const found = stdout.match(/Desktop\s+REG_\w+\s+(.+)/)?.[1]?.trim().replace(/%([^%]+)%/g, (all, name) => process.env[name] ?? all)
      if (found && existsSync(found)) return (desktopFolder = found)
    } catch { /* the usual place */ }
  }
  const usual = join(homedir(), 'Desktop')
  return (desktopFolder = existsSync(usual) ? usual : homedir())
}

/** A file name safe on every system, without folders. */
export function safeName(name) {
  const cleaned = String(name ?? '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').trim().slice(0, 200)
  return cleaned && !/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(cleaned) ? cleaned : '_'
}

/** `name` in `folder`, or "name (1).ext" and on when it is taken. */
export function freeName(folder, name) {
  if (!existsSync(join(folder, name))) return name
  const ext = extname(name), stem = name.slice(0, name.length - ext.length)
  for (let n = 1; ; n++) { const next = `${stem} (${n})${ext}`; if (!existsSync(join(folder, next))) return next }
}

/** Every file under `paths` (directories walked, links skipped): { abs, rel, size }, rel with "/". */
export async function walk(paths) {
  const files = []
  const visit = async (abs, rel) => {
    const info = await lstat(abs).catch(() => null)
    if (!info || info.isSymbolicLink()) return
    if (info.isDirectory()) { for (const entry of await readdir(abs).catch(() => [])) await visit(join(abs, entry), `${rel}/${entry}`) }
    else if (info.isFile()) files.push({ abs, rel, size: info.size })
  }
  for (const path of paths) await visit(path, basename(path))
  return files
}

const MAX_FILES = 10_000

/**
 * What of `paths` this process may read, walked like walk(): { files: [{ abs, rel, size }], tops: [{ name, directory,
 * size }] }. Run as the person (the session host's "readable" handler): a file they may not open is left out.
 */
export async function readableFiles(paths) {
  if (!Array.isArray(paths) || paths.some(path => typeof path !== 'string' || !path || path.includes('\0'))) throw new Error('Supply the copied paths')
  const files = []
  for (const file of await walk(paths.slice(0, 500))) {
    if (files.length >= MAX_FILES) break
    try { await (await open(file.abs, 'r')).close(); files.push(file) } catch { /* not theirs to read */ }
  }
  const tops = await Promise.all(paths.slice(0, 500).map(async path => {
    const info = await lstat(path).catch(() => null), name = basename(path)
    const inside = files.filter(file => file.rel === name || file.rel.startsWith(`${name}/`))
    return { name, directory: info?.isDirectory() === true, size: inside.reduce((sum, file) => sum + file.size, 0) }
  }))
  return { files, tops: tops.filter((top, i) => top.directory || files.some(file => file.abs === paths[i])) }
}

/** readableFiles as the person signed in here (in a service install, through their session host). */
const personReadable = paths => asPerson('readable', paths, readableFiles)

/** Serve one viewer's "files" channel; offer(paths) makes the files copied here downloadable. */
export function serveFiles(channel, { allowed }) {
  const send = message => { try { if (channel.readyState === 'open') channel.send(typeof message === 'string' || Buffer.isBuffer(message) ? message : JSON.stringify(message)) } catch { /* closing */ } }
  const offers = new Map()
  const roots = new Map()   // group → the name its first part got on the desktop
  let put = null            // the upload being received: { id, ready, out, chunks, part, final, received, acked, failed }
  let getting = null        // the download being sent: { offer, acked, wake }

  /** An upload starts at once: its pieces, arriving right behind, wait in memory until the file is open. */
  function startPut({ id, group, path, size }) {
    const current = put = { id, out: null, chunks: [], part: null, final: null, received: 0, acked: 0, failed: false }
    const fail = message => { current.failed = true; current.chunks = []; send({ t: 'put-error', id, message }) }
    current.ready = (async () => {
      if (!allowed()) return fail('没有在控制这台电脑')
      const parts = String(path ?? '').split('/').map(safeName).filter(Boolean)
      if (!parts.length || !Number.isSafeInteger(size) || size < 0) return fail('无效的文件')
      const folder = await desktop()
      const key = `${group}:${parts[0]}`
      if (!roots.has(key)) roots.set(key, freeName(folder, parts[0]))
      parts[0] = roots.get(key)
      current.final = join(folder, ...parts)
      if (!current.final.startsWith(folder + sep)) return fail('无效的路径')
      await mkdir(dirname(current.final), { recursive: true })
      current.part = `${current.final}.linxiqpart`
      current.out = createWriteStream(current.part)
      current.out.on('error', error => { if (!current.failed) fail(error.message) })
      for (const chunk of current.chunks.splice(0)) current.out.write(chunk)
    })().catch(error => fail(error.message))
  }

  async function endPut({ id }) {
    const done = put; put = null
    if (!done || done.id !== id) return
    await done.ready
    if (done.failed || !done.out) { if (done.part) await rm(done.part, { force: true }); return }
    await new Promise(resolve => done.out.end(resolve))
    if (done.failed) { await rm(done.part, { force: true }); return }
    const final = existsSync(done.final) ? join(dirname(done.final), freeName(dirname(done.final), basename(done.final))) : done.final
    await rename(done.part, final)
    send({ t: 'put-done', id, path: final })
  }

  async function get({ offer }) {
    const paths = offers.get(offer)
    if (!allowed() || !paths) return send({ t: 'get-error', offer, message: !paths ? '这些文件已不在剪贴板上' : '没有在控制这台电脑' })
    let sent = 0
    getting = { offer, acked: 0, wake: null }
    try {
      for (const file of (await personReadable(paths)).files) {
        send({ t: 'file', offer, path: file.rel, size: file.size })
        for await (const piece of createReadStream(file.abs, { highWaterMark: PIECE })) {
          if (!allowed() || channel.readyState !== 'open') throw new Error('传输被中止')
          while (sent - getting.acked > WINDOW) await new Promise(resolve => { getting.wake = resolve; setTimeout(resolve, 5000) })
          send(piece); sent += piece.length
        }
        send({ t: 'file-end', offer })
      }
      send({ t: 'get-done', offer })
    } catch (error) { send({ t: 'get-error', offer, message: error.message }) }
    finally { getting = null }
  }

  channel.onMessage.subscribe(data => {
    if (typeof data !== 'string') {
      if (!put || put.failed) return
      const bytes = Buffer.from(data)
      if (put.out) put.out.write(bytes); else put.chunks.push(bytes)
      put.received += bytes.length
      if (put.received - put.acked >= ACK_EVERY) { put.acked = put.received; send({ t: 'ack', id: put.id, received: put.received }) }
      return
    }
    let message; try { message = JSON.parse(data) } catch { return }
    if (message.t === 'put') startPut(message)
    else if (message.t === 'put-end') void endPut(message).catch(error => send({ t: 'put-error', id: message.id, message: error.message }))
    else if (message.t === 'get') void get(message)
    else if (message.t === 'ack' && getting && message.offer === getting.offer && Number.isSafeInteger(message.received)) { getting.acked = message.received; getting.wake?.() }
  })

  return {
    /** Files copied here (while the viewer controls): their summary for the viewer, kept for its "get". */
    async offer(paths) {
      const offer = randomUUID()
      offers.clear(); offers.set(offer, paths)
      const { tops: files } = await personReadable(paths)
      return { t: 'files', offer, files }
    },
  }
}
