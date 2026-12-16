/**
 * File transfer from the controlling side: the remote window's session (viewer.js) is one end of the "files"
 * data channel, computer/file-transfer.js on the controlled computer the other (protocol there).
 *
 *   upload(paths)     files and folders dropped onto the window go to the remote computer's desktop
 *   download(offer)   the files copied there (offered on the input channel) come into this computer's
 *                     Downloads; the window then puts them on this clipboard and the folder is shown
 *
 * One transfer at a time, in order; at most 4 MiB unacknowledged either way. The window hears about it as
 *   { type: "transfer", direction: "up" | "down", name, done, total, finished?, where?, error? }
 *   { type: "files-downloaded", paths }   (the downloaded items, for its clipboard)
 */
import { desktopSession, desktopSpawn } from '../../core/sdk/desktop/spawn.js'
import { createReadStream, createWriteStream, existsSync, mkdirSync } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { freeName, safeName, walk } from './computer/file-transfer.js'

const WINDOW = 4 * 1024 * 1024
const PIECE = 64 * 1024
const ACK_EVERY = 1024 * 1024

/** Show `path` in Finder, Explorer or the file manager. */
export function reveal(path) {
  const [command, args] = process.platform === 'darwin' ? ['open', ['-R', path]] : process.platform === 'win32' ? ['explorer.exe', [`/select,${path}`]] : ['xdg-open', [dirname(path)]]
  try { desktopSpawn(command, args, { detached: true, stdio: 'ignore', windowsHide: false }).unref() } catch { /* nothing to show it with */ }
}

export function createFileTransfer({ channel, toWindow, log = () => {} }) {
  const open = () => channel.readyState === 'open'
  const sendJson = message => channel.send(JSON.stringify(message))
  const puts = new Map()   // upload id → { acked, wake, settle }
  let incoming = null      // the download being received
  let queue = Promise.resolve()
  let shownAt = 0
  const progress = (message, force = false) => {
    const now = Date.now()
    if (force || now - shownAt > 250) { shownAt = now; toWindow({ type: 'transfer', ...message }) }
  }
  const enqueue = (direction, run) => {
    queue = queue.then(run).catch(error => { log(`transfer ${direction}: ${error.message}`); progress({ direction, error: error.message }, true) })
    return queue
  }

  async function upload(paths) {
    const files = await walk(paths)
    if (!files.length) throw new Error('没有可传的文件（文件夹是空的或读不了）')
    const total = files.reduce((sum, file) => sum + file.size, 0)
    const name = paths.length === 1 ? basename(paths[0]) : `${basename(paths[0])} 等 ${paths.length} 项`
    const group = randomUUID()
    let done = 0
    progress({ direction: 'up', name, done, total }, true)
    for (const file of files) {
      if (!open()) throw new Error('连接已断开')
      const id = randomUUID(), state = { acked: 0, wake: null }
      const finished = new Promise((resolve, reject) => { state.settle = { resolve, reject } })
      puts.set(id, state)
      try {
        sendJson({ t: 'put', id, group, path: file.rel, size: file.size })
        let sent = 0
        for await (const piece of createReadStream(file.abs, { highWaterMark: PIECE })) {
          while (sent - state.acked > WINDOW) {
            await new Promise(resolve => { state.wake = resolve; setTimeout(resolve, 5000) })
            if (!open()) throw new Error('连接已断开')
          }
          channel.send(piece); sent += piece.length; done += piece.length
          progress({ direction: 'up', name, done, total })
        }
        sendJson({ t: 'put-end', id })
        await finished
      } finally { puts.delete(id) }
    }
    progress({ direction: 'up', name, done: total, total, finished: true, where: '对方桌面' }, true)
  }

  function download(offer) {
    if (!offer?.offer) throw new Error('对方没有复制文件')
    const profile = desktopSession()?.profile || homedir()
    const folder = existsSync(join(profile, 'Downloads')) ? join(profile, 'Downloads') : profile
    const total = (offer.files ?? []).reduce((sum, file) => sum + (Number(file.size) || 0), 0)
    const name = offer.files?.length === 1 ? offer.files[0].name : `${offer.files?.[0]?.name ?? '文件'} 等 ${offer.files?.length ?? 0} 项`
    return new Promise((resolve, reject) => {
      incoming = { offer: offer.offer, folder, roots: new Map(), total, name, received: 0, acked: 0, file: null, pending: [], resolve, reject }
      progress({ direction: 'down', name, done: 0, total }, true)
      sendJson({ t: 'get', offer: offer.offer })
    })
  }

  // A file of the download starts: opened at once, its pieces follow right behind.
  function startFile({ path }) {
    const parts = String(path ?? '').split('/').map(safeName).filter(Boolean)
    if (!parts.length) { incoming.file = null; return }
    if (!incoming.roots.has(parts[0])) incoming.roots.set(parts[0], freeName(incoming.folder, parts[0]))
    parts[0] = incoming.roots.get(parts[0])
    const final = join(incoming.folder, ...parts)
    mkdirSync(dirname(final), { recursive: true })
    incoming.file = { final, part: `${final}.linxiqpart`, out: createWriteStream(`${final}.linxiqpart`) }
  }

  function endFile() {
    const file = incoming.file; incoming.file = null
    if (!file) return
    incoming.pending.push(new Promise(resolve => file.out.end(resolve)).then(() => rename(file.part, existsSync(file.final) ? join(dirname(file.final), freeName(dirname(file.final), basename(file.final))) : file.final)))
  }

  async function finishDownload() {
    const done = incoming; incoming = null
    await Promise.all(done.pending)
    const paths = [...done.roots.values()].map(name => join(done.folder, name))
    progress({ direction: 'down', name: done.name, done: done.total, total: done.total, finished: true, where: '本机「下载」，也已放到剪贴板' }, true)
    toWindow({ type: 'files-downloaded', paths })
    if (paths[0]) reveal(paths[0])
    done.resolve()
  }

  async function failDownload(message) {
    const failed = incoming; incoming = null
    failed.file?.out.destroy()
    if (failed.file) await rm(failed.file.part, { force: true })
    failed.reject(new Error(message))
  }

  channel.onMessage.subscribe(data => {
    if (typeof data !== 'string') {
      if (!incoming?.file) return
      const bytes = Buffer.from(data)
      incoming.file.out.write(bytes); incoming.received += bytes.length
      if (incoming.received - incoming.acked >= ACK_EVERY) { incoming.acked = incoming.received; sendJson({ t: 'ack', offer: incoming.offer, received: incoming.received }) }
      progress({ direction: 'down', name: incoming.name, done: incoming.received, total: incoming.total })
      return
    }
    let message; try { message = JSON.parse(data) } catch { return }
    if (message.t === 'ack') { const state = puts.get(message.id); if (state && Number.isSafeInteger(message.received)) { state.acked = message.received; state.wake?.() } }
    else if (message.t === 'put-done') puts.get(message.id)?.settle.resolve(message.path)
    else if (message.t === 'put-error') puts.get(message.id)?.settle.reject(new Error(message.message))
    else if (incoming && message.offer === incoming.offer) {
      if (message.t === 'file') startFile(message)
      else if (message.t === 'file-end') endFile()
      else if (message.t === 'get-done') void finishDownload().catch(error => progress({ direction: 'down', error: error.message }, true))
      else if (message.t === 'get-error') void failDownload(message.message || '下载失败')
    }
  })

  return {
    upload: paths => enqueue('up', () => upload(paths)),
    download: offer => enqueue('down', () => download(offer)),
  }
}
