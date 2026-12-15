/**
 * A file copied to or from this computer by a controller (file-copy.js), piece by piece, as the person. What arrives is
 * kept beside its place under a name of its own and takes the place only when it is whole and its SHA-256 is right: a
 * copy that stops halfway never looks like the file.
 *
 *   put-begin { path, id, name, size, overwrite? }   → { path }   where it will be (a folder: `name` in it)
 *   put       { path, id, offset, data }             a piece, base64, anywhere in the file
 *   put-end   { path, id, size, sha256, overwrite? } → { path, bytes, sha256 }
 *   put-drop  { path, id }                           given up: nothing is left
 *   get       { path, offset, length }               → { data, bytes, size }
 *   sha256    { path }                               → { path, bytes, sha256 }
 *
 * Each may be asked twice (a link that broke under the answer) and does the same. A copy nobody goes on with is
 * removed after PATIENCE_MS.
 */
import { createHash } from 'node:crypto'
import { link, lstat, mkdir, open, readdir, rename, rm, stat, statfs, unlink } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { safeName } from './file-transfer.js'

export const PART_ACTIONS = new Set(['put-begin', 'put', 'put-end', 'put-drop', 'get', 'sha256'])
export const PIECE_BYTES = 1_048_576
const PATIENCE_MS = 10 * 60_000
const DAY_MS = 24 * 3_600_000
const PART = /^\..+\.[a-f0-9]{32}\.linxiq-part$/

/** Where a file waits until it is whole: in the same folder, so that taking its place is one step. */
export const partOf = (file, id) => join(dirname(file), `.${basename(file).slice(0, 120)}.${id}.linxiq-part`)

export async function sha256Of(file) {
  const handle = await open(file, 'r'), hash = createHash('sha256')
  try { for await (const chunk of handle.createReadStream({ autoClose: false, highWaterMark: PIECE_BYTES })) hash.update(chunk) } finally { await handle.close() }
  return hash.digest('hex')
}

/** The whole file takes its place: never over another one unless `overwrite`, also when that one came meanwhile. */
export async function place(part, file, overwrite) {
  const taken = () => new Error(`${file} already exists; pass overwrite: true to replace it`)
  if (overwrite) { await rename(part, file); return }
  try { await link(part, file); await unlink(part); return }
  catch (error) { if (error?.code === 'EEXIST') throw taken(); if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL', 'EISDIR', 'UNKNOWN'].includes(error?.code)) throw error }
  // A disk without hard links (exFAT, some shares): the name is taken first, then the file put there.
  try { await (await open(file, 'wx', 0o600)).close() } catch (error) { throw error?.code === 'EEXIST' ? taken() : error }
  try { await rename(part, file) } catch (error) { await rm(file, { force: true }); throw error }
}

const waiting = new Map() // part → its timer
function keepFor(part) {
  clearTimeout(waiting.get(part))
  const timer = setTimeout(() => { waiting.delete(part); void rm(part, { force: true }).catch(() => {}) }, PATIENCE_MS)
  timer.unref?.()
  waiting.set(part, timer)
}
async function drop(part) {
  clearTimeout(waiting.get(part)); waiting.delete(part)
  await rm(part, { force: true })
}
/** Parts left in a folder by a linxiq that ended in the middle of a copy. */
export async function sweep(folder, now = Date.now()) {
  for (const name of await readdir(folder).catch(() => [])) {
    if (!PART.test(name) || waiting.has(join(folder, name))) continue
    const info = await lstat(join(folder, name)).catch(() => null)
    if (info?.isFile() && now - info.mtimeMs > DAY_MS) await rm(join(folder, name), { force: true }).catch(() => {})
  }
}

const whole = (value, what) => { if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${what} is a whole number of bytes`); return value }

export async function partOperation({ action, path, id, name, offset, length, data, size, sha256, overwrite = false } = {}) {
  if (typeof path !== 'string' || !path || path.includes('\0')) throw new Error('Supply a file operation and path')
  const file = resolve(path)
  if (action === 'get') {
    whole(offset, 'offset')
    if (!Number.isSafeInteger(length) || length < 1 || length > PIECE_BYTES) throw new Error('A piece is 1 to 1048576 bytes')
    const handle = await open(file, 'r')
    try {
      const { size: now } = await handle.stat(), buffer = Buffer.alloc(Math.max(0, Math.min(length, now - offset)))
      const { bytesRead } = buffer.length ? await handle.read(buffer, 0, buffer.length, offset) : { bytesRead: 0 }
      return { path: file, offset, bytes: bytesRead, size: now, data: buffer.subarray(0, bytesRead).toString('base64') }
    } finally { await handle.close() }
  }
  if (action === 'sha256') {
    const info = await stat(file)
    if (!info.isFile()) throw new Error(`${file} is not a file${info.isDirectory() ? ' but a folder: copy its files one by one, or pack them first' : ''}`)
    return { path: file, bytes: info.size, sha256: await sha256Of(file) }
  }
  if (!/^[a-f0-9]{32}$/.test(id ?? '')) throw new Error('A copy needs its id')
  if (action === 'put-begin') {
    whole(size, 'size')
    const folder = /[\\/]$/.test(path) || (await stat(file).catch(() => null))?.isDirectory()
    const target = folder ? join(file, safeName(name)) : file, there = await stat(target).catch(() => null)
    if (there?.isDirectory()) throw new Error(`${target} is a folder`)
    if (there && !overwrite) throw new Error(`${target} already exists; pass overwrite: true to replace it`)
    await mkdir(dirname(target), { recursive: true })
    const disk = await statfs(dirname(target)).catch(() => null)
    if (disk?.bsize && disk.bavail * disk.bsize < size) throw new Error(`Not enough room on that disk: the file has ${size} bytes, ${disk.bavail * disk.bsize} are free`)
    await sweep(dirname(target))
    const part = partOf(target, id)
    try { await (await open(part, 'wx', 0o600)).close() } catch (error) { if (error?.code !== 'EEXIST') throw error }
    keepFor(part)
    return { path: target }
  }
  const part = partOf(file, id)
  if (action === 'put-drop') { await drop(part); return { path: file, dropped: true } }
  if (action === 'put') {
    whole(offset, 'offset')
    const bytes = Buffer.from(String(data ?? ''), 'base64')
    if (bytes.length > PIECE_BYTES) throw new Error('A piece is at most 1048576 bytes')
    let handle
    try { handle = await open(part, 'r+') } catch (error) { throw error?.code === 'ENOENT' ? new Error('This copy is no longer waiting here (nothing came for ten minutes, or it was given up): start it again') : error }
    try { for (let at = 0; at < bytes.length;) at += (await handle.write(bytes, at, bytes.length - at, offset + at)).bytesWritten } finally { await handle.close() }
    keepFor(part)
    return { path: file, offset, bytes: bytes.length }
  }
  if (action !== 'put-end') throw new Error('Supply a file operation and path')
  whole(size, 'size')
  const came = await stat(part).catch(() => null)
  if (!came) {
    // Asked again after it took its place, the answer lost: the same answer.
    if ((await stat(file).catch(() => null))?.size === size && await sha256Of(file) === sha256) return { path: file, bytes: size, sha256 }
    throw new Error('This copy is no longer waiting here (nothing came for ten minutes, or it was given up): start it again')
  }
  try {
    const found = came.size === size ? await sha256Of(part) : undefined
    if (found !== sha256) throw new Error(`What arrived is not the file that was sent (${came.size} of ${size} bytes${found ? `, SHA-256 ${found}` : ''}); nothing was kept`)
    await place(part, file, overwrite)
    return { path: file, bytes: size, sha256 }
  } finally { await drop(part) }
}
