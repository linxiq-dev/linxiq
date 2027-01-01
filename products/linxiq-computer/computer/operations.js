import { asPerson, desktopSpawn } from '../../../core/sdk/desktop/spawn.js'
import { appendFile, mkdir, open, readdir, readFile, stat, writeFile, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { platform, hostname } from 'node:os'
import { randomUUID } from 'node:crypto'
import { desktopAction, closeDesktopWorkers } from '../../../core/sdk/desktop/index.js'
import { managedDeviceDrivers } from './drivers.js'
import { videoOperation, closeVideo } from './video-client.js'
import { commandEnvironment } from '../person-env.js'
import { PART_ACTIONS, partOperation } from './file-parts.js'

/** `env`: variables added to the person's environment for this command only (link_secrets run puts its secrets there). */
export function executeCommand({ command, cwd, timeoutMs = 30_000, shell = 'default', env } = {}, { signal } = {}) {
  if (typeof command !== 'string' || !command.trim() || command.includes('\0') || command.length > 262144) throw new Error('Supply a command')
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000) throw new Error('Invalid command timeout')
  if (cwd !== undefined && (typeof cwd !== 'string' || !cwd || cwd.includes('\0'))) throw new Error('Invalid command directory')
  if (!['default', 'powershell', 'sh'].includes(shell) || shell === 'powershell' && process.platform !== 'win32' || shell === 'sh' && process.platform === 'win32') throw new Error('Unsupported shell on this device')
  const win = process.platform === 'win32', exe = win ? 'powershell.exe' : '/bin/sh'
  // Progress records would reach stderr as CLIXML noise; commands that need them can turn them back on.
  const script = win ? "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding; $ProgressPreference = 'SilentlyContinue';\n" + command : command
  const args = win ? ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')] : ['-c', script]
  return new Promise((done, reject) => {
    // The person's environment, not linxiq's own (person-env.js); in a service install the session host makes it there.
    if (signal?.aborted) {
      reject(Object.assign(new Error('The command was cancelled before starting.'), { code: 'COMMAND_NOT_STARTED', requestNotStarted: true }))
      return
    }
    const child = desktopSpawn(exe, args, { cwd, windowsHide: true, detached: !win, stdio: ['ignore', 'pipe', 'pipe'], env: { ...commandEnvironment(), ...(env ?? {}) }, person: true })
    const output = { stdout: [], stderr: [] }; let bytes = 0, truncated = false, reason = null
    const cancel = value => {
      // A confirmed process exit wins over a later cancellation while its output
      // drains. If exit is not confirmed, preserve the interruption semantics.
      if (child.exitCode != null || child.signalCode != null) return
      reason ||= value; try { if (win) child.kill(); else process.kill(-child.pid, 'SIGTERM') } catch {} }
    const timer = setTimeout(() => cancel('timeout'), timeoutMs), abort = () => cancel(signal.reason?.code === 'CONNECTION_BROKE' ? 'connection-broke' : 'cancelled')
    signal?.addEventListener('abort', abort, { once: true }); const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort) }
    for (const name of ['stdout', 'stderr']) child[name].on('data', data => { const n = Math.min(data.length, Math.max(0, 1_048_576 - bytes)); if (n < data.length) truncated = true; bytes += n; output[name].push(data.subarray(0, n)) })
    child.once('error', e => { cleanup(); reject(e) }); child.once('close', (exitCode, signal) => { cleanup(); done({ exitCode, signal, reason, truncated, stdout: Buffer.concat(output.stdout).toString('utf8'), stderr: Buffer.concat(output.stderr).toString('utf8') }) })
    if (signal?.aborted) abort()
  })
}
/** A file operation with the person's rights: in their session in a service install (the runtime there is SYSTEM). */
export function fileOperation(request = {}) { return asPerson('files', request, localFileOperation) }

/** At most this much per read or write request; bigger files go in pieces (offset and length, append). */
export const FILE_PIECE_BYTES = 1_048_576

export async function localFileOperation(request = {}) {
  if (PART_ACTIONS.has(request.action)) return partOperation(request)
  const { action, path, data, encoding = 'utf8', overwrite = false, offset, length, limit, append = false } = request
  if (!['list', 'read', 'write', 'stat', 'mkdir'].includes(action)) throw new Error(`Invalid file action "${action ?? ''}". Use list, stat, read, write, or mkdir (or send/fetch via link_files).`)
  if (typeof path !== 'string' || !path || path.includes('\0')) throw new Error(`path is required for file action "${action}".`)
  const file = resolve(path)
  if (action === 'list') {
    const entries = await readdir(file, { withFileTypes: true })
    const total = entries.length
    const start = Number.isInteger(offset) && offset >= 0 ? offset : 0
    const pageLimit = Number.isInteger(limit) ? Math.max(1, Math.min(1000, limit)) : 200
    const page = entries.slice(start, start + pageLimit).map(e => ({ name: e.name, directory: e.isDirectory(), symlink: e.isSymbolicLink() }))
    const hasMore = start + page.length < total
    return { path: file, entries: page, total, offset: start, limit: pageLimit, hasMore, truncated: hasMore }
  }
  if (action === 'stat') { const s = await stat(file); return { path: file, directory: s.isDirectory(), bytes: s.size, modifiedAt: s.mtimeMs } }
  if (action === 'mkdir') { await mkdir(file, { recursive: true }); return { path: file, created: true } }
  if (!['utf8', 'base64'].includes(encoding)) throw new Error('Use utf8 or base64 encoding')
  if (action === 'read') {
    const s = await stat(file)
    if (!s.isFile()) throw new Error('Read requires a regular file')
    // A piece: offset and length (at most 1 MiB); eof says whether the file ends with it.
    if (offset !== undefined || length !== undefined) {
      const from = offset ?? 0, want = length ?? FILE_PIECE_BYTES
      if (!Number.isSafeInteger(from) || from < 0 || !Number.isSafeInteger(want) || want < 1 || want > FILE_PIECE_BYTES) throw new Error('Read a piece with offset >= 0 and length from 1 to 1048576 bytes')
      const handle = await open(file, 'r')
      try {
        const buffer = Buffer.alloc(Math.max(0, Math.min(want, s.size - from)))
        const { bytesRead } = buffer.length ? await handle.read(buffer, 0, buffer.length, from) : { bytesRead: 0 }
        return { path: file, encoding, offset: from, bytes: bytesRead, size: s.size, eof: from + bytesRead >= s.size, data: buffer.subarray(0, bytesRead).toString(encoding) }
      } finally { await handle.close() }
    }
    if (s.size > FILE_PIECE_BYTES) throw new Error(`The file is ${s.size} bytes, more than 1 MiB: read it in pieces with offset and length (at most 1048576 bytes each)`)
    return { path: file, encoding, data: (await readFile(file)).toString(encoding) }
  }
  if (typeof data !== 'string' || Buffer.byteLength(data) > 1_400_000) throw new Error('Write requires at most 1 MiB of data per request: write a bigger file in pieces, append: true after the first')
  const bytes = Buffer.from(data, encoding); if (bytes.length > FILE_PIECE_BYTES) throw new Error('Write requires at most 1 MiB of data per request: write a bigger file in pieces, append: true after the first')
  // A piece after the first: added at the end (the file is made if it is not there).
  if (append) {
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, bytes, { mode: 0o600 })
    return { path: file, bytes: bytes.length, size: (await stat(file)).size }
  }
  // A new file in a folder that is not there yet: make the folders, as a person saving it would.
  await mkdir(dirname(file), { recursive: true })
  if (!overwrite) {
    try { await writeFile(file, bytes, { flag: 'wx', mode: 0o600 }) }
    catch (error) { if (error?.code === 'EEXIST') throw new Error(`${file} already exists; pass overwrite: true to replace it`); throw error }
    return { path: file, bytes: bytes.length }
  }
  const temporary = join(dirname(file), `.dsh-write-${randomUUID()}`)
  try { await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 }); await rename(temporary, file) } finally { await rm(temporary, { force: true }) }
  return { path: file, bytes: bytes.length }
}
export async function deviceOperation(op, args = {}, { signal } = {}) {
  if (!args || Array.isArray(args) || typeof args !== 'object') throw new Error('Invalid device arguments')
  const drivers = managedDeviceDrivers()
  if (op === 'health') return { version: 1, name: process.env.LINXIQ_DEVICE_NAME || hostname(), platform: platform(), capabilities: { exec: true, files: true, desktop: !!drivers.desktop }, drivers: { desktop: drivers.desktopVersion ?? null } }
  if (op === 'exec') return executeCommand(args, { signal })
  if (op === 'files') return fileOperation(args)
  if (op === 'video') return videoOperation(args, { signal })
  if (op === 'desktop') return desktopAction({ ...args, sdk: args.sdk || process.env.DSH_CUA_SDK || drivers.desktop, signal })
  throw new Error('Unknown device capability')
}
export const closeOperations = () => { closeVideo(); closeDesktopWorkers() }
