/**
 * A file copied between the computer an Agent runs on and another one of the account, from path to path: the Agent names
 * the two, linxiq moves the bytes (computer/file-parts.js at the other end, under that computer's files switch) and
 * compares the SHA-256 of both. Through the Agent, each MiB cost it 1.4 million characters.
 *
 * Who reads and writes the file here matters. linxiq's MCP server runs outside the sandbox an Agent may be in: asked for
 * ~/.ssh/id_ed25519, or to put a file into ~/Library/LaunchAgents, it would do what the Agent itself may not. So:
 *
 *   link_files send, fetch   only inside the folders the Agent's app opened (MCP roots), nothing hidden there (.env,
 *                            .git, settings of Agents), and no folder that holds the home folder
 *   linxiq files send, get   the same copy as a command the Agent runs in its own shell: anywhere that shell may go
 */
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, open, realpath, rm, stat } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { partOf, PIECE_BYTES, place, sha256Of } from './computer/file-parts.js'
import { safeName } from './computer/file-transfer.js'
import { createDirectTcpEndpoint, dialDirectTcpOffer, DIRECT_TCP_CHUNK } from './direct-tcp.js'
import { linkAway } from './link-lost.js'

/**
 * Pieces under way at once: over a relay/TURN link keep total in-flight bytes well inside Noise
 * resend windows and Hub queues (~1.33 MiB / 28 Noise frames for 256 KiB x 4 sends). Drops to 1
 * while slow or recovering from a link break so the link still answers in between (link-lost.js).
 */
export const SEND_PIECE_BYTES = 262_144
const WINDOW = 4
const SLOW_MS = 3_000
/** How long to wait before asking again while the link to that computer is away (about half a minute in all). */
const WAITS = [1_000, 2_000, 4_000, 8_000, 15_000]
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0

export const COPY_ACTIONS = new Set(['send', 'fetch'])

/** The files tool as an Agent sees it here: what that computer offers, and the copies this end makes. */
export function withCopies(tool) {
  const { properties = {} } = tool.inputSchema ?? {}
  return { ...tool,
    description: `${tool.description} To copy a file, do not pass its contents through yourself: send {local, path} copies one from this computer to that one, fetch {path, local} from that one to this one, of any size, with its SHA-256 compared; an existing file is kept unless overwrite is true, and a copy that fails leaves nothing. local is a full path inside your workspace; for a file elsewhere, or a big one to copy in the background, run \`linxiq files send|fetch\` (or \`get\`) in your own shell (the answer gives you the command).`,
    inputSchema: { ...tool.inputSchema, properties: { ...properties,
      ...(Array.isArray(properties.action?.enum) ? { action: { ...properties.action, enum: [...properties.action.enum, ...COPY_ACTIONS] } } : {}),
      local: { type: 'string', description: 'For send and fetch: the file on this computer, a full path; for fetch also a folder to put it in' } } } }
}

const inside = (folder, path) => { const way = relative(folder, path); return way === '' || way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way) }
const outside = message => Object.assign(new Error(message), { code: 'OUTSIDE_WORKSPACE' })

/**
 * Keeps a copy inside an Agent's workspace: `check(path)` takes a path without links in it, and throws for one that is
 * not in these folders or is hidden there.
 */
export async function onlyIn(folders, { home = homedir() } = {}) {
  const own = await realpath(home).catch(() => home), real = []
  for (const folder of folders) {
    const path = await realpath(folder).catch(() => undefined)
    // The home folder, or one around it, is no workspace: what starts with the person's session is in there.
    if (path && path !== parse(path).root && !inside(path, own)) real.push(path)
  }
  return path => {
    const folder = real.find(candidate => inside(candidate, path))
    if (!folder) throw outside(`${path} is not inside your workspace (${real.join(', ') || 'your app names none'})`)
    if (relative(folder, path).split(sep).some(part => part.startsWith('.') || part.includes(':'))) throw outside(`${path} is hidden, or inside a hidden folder`)
  }
}

/** A path without links in it: the nearest part of it that is there, resolved, and what is missing below that. */
async function realPlace(path) {
  const missing = []
  for (let there = resolve(path); ; there = dirname(there)) {
    const real = await realpath(there).catch(() => undefined)
    if (real !== undefined || there === dirname(there)) return { path: join(real ?? there, ...missing), missing: missing.length }
    missing.unshift(basename(there))
  }
}

/** The file to send, opened: what was checked is what is read, though the Agent may move links about meanwhile. */
async function source(path, check) {
  const { path: real, missing } = await realPlace(path)
  check?.(real)
  if (missing) throw new Error(`There is no file ${resolve(path)} here`)
  const handle = await open(real, constants.O_RDONLY | NO_FOLLOW)
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile()) throw new Error(`${path} is not a file${info.isDirectory() ? ' but a folder: send its files one by one, or pack them first' : ''}`)
    if (check) {
      const now = await realpath(real), seen = await stat(now, { bigint: true })
      check(now)
      if (seen.ino !== info.ino || seen.dev !== info.dev) throw outside(`${path} changed while it was opened`)
    }
    return { handle, size: Number(info.size), name: basename(resolve(path)) }
  } catch (error) { await handle.close(); throw error }
}

/** Where a fetched file goes: { file, part, handle }, the part open for writing. */
async function destination(path, name, { id, overwrite, check }) {
  let file = resolve(path)
  if (/[\\/]$/.test(path) || (await stat(file).catch(() => null))?.isDirectory()) file = join(file, safeName(name))
  check?.(join((await realPlace(dirname(file))).path, basename(file)))
  await mkdir(dirname(file), { recursive: true })
  const folder = await realpath(dirname(file))
  file = join(folder, basename(file))
  check?.(file)
  const taken = await lstat(file).catch(() => null)
  if (taken?.isDirectory()) throw new Error(`${file} is a folder`)
  if (taken && !overwrite) throw new Error(`${file} already exists here; pass overwrite: true to replace it`)
  const part = partOf(file, id), handle = await open(part, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, 0o600)
  try { if (check) check(dirname(await realpath(part))) } catch (error) { await handle.close(); await rm(part, { force: true }); throw error }
  return { file, part, handle }
}

/** `work(offset, length, await before(offset, length))` for every piece, `maxWindow` at a time; the first failure ends it. */
async function pieces(size, signal, before, work, { pieceBytes = PIECE_BYTES, maxWindow = WINDOW, isThrottled = () => false, onSerialSuccess = () => {} } = {}) {
  const under = new Set()
  let failed, slow = false
  for (let offset = 0; offset < size && !failed; offset += pieceBytes) {
    signal?.throwIfAborted()
    const length = Math.min(pieceBytes, size - offset), got = await before(offset, length)
    while (under.size >= (slow || isThrottled() ? 1 : maxWindow)) await Promise.race(under)
    const serial = slow || isThrottled()
    const began = Date.now()
    const run = work(offset, length, got).then(() => { if (serial) onSerialSuccess() }).catch(error => { failed ??= error }).finally(() => { slow = Date.now() - began > SLOW_MS; under.delete(run) })
    under.add(run)
  }
  await Promise.all(under)
  if (failed) throw failed
}

const tooOld = error => /Supply a file operation and path/.test(String(error?.message))
  ? new Error('linxiq on that computer is too old to copy files: update it there (it needs 0.10.23-rc.39 or later), or read and write the file in pieces') : error
/** Asked again while the link is away: every request of a copy does the same when it comes twice. */
const patient = (ask, signal, waits, onRetry = () => {}) => async args => {
  for (let tries = 0; ; tries++) {
    try { return await ask(args) }
    catch (error) {
      if (signal?.aborted || tries >= waits.length || !linkAway(error)) throw error
      onRetry(error, tries)
      await new Promise(resolve => { const timer = setTimeout(done, waits[tries]); function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() } signal?.addEventListener('abort', done, { once: true }) })
    }
  }
}
/** How far it got goes with what stopped it. */
const stopped = (error, done, size, left = 'no part of the file was left') => Object.assign(new Error(`${String(error?.message ?? error).replace(/\.$/, '')}. It stopped after ${megabytes(done)} of ${megabytes(size)}; ${left}.`), { code: error?.code })

/**
 * @param {{ ask(args: object): Promise<any>, directRpc?: (args: object) => Promise<any>, local: string, path: string, overwrite?: boolean, check?: (path: string) => void,
 *   signal?: AbortSignal, onProgress?: (done: number, size: number) => void, waits?: number[], allowLoopback?: boolean }} options
 *   ask: one request to that computer's files tool; directRpc: optional LAN encrypted TCP fast-path RPC; check: onlyIn's
 * @returns {Promise<{ from: string, to: string, bytes: number, sha256: string, ms: number }>}
 */
export async function sendFile({ ask, directRpc, local, path, overwrite = false, check, signal, onProgress = () => {}, waits = WAITS, allowLoopback = false }) {
  const started = Date.now(), { handle, size, name } = await source(local, check)
  // Layer 2 LAN/Tailscale Encrypted TCP fast-path: skips Base64 & per-piece RPC (300–1000+ Mbps).
  // Any connect/negotiation failure BEFORE transfer starts falls back cleanly to chunked RPC below.
  if (typeof directRpc === 'function' && size >= 64 * 1024) {
    let tcpSession
    try {
      const offerReply = await directRpc({ op: 'send_offer', path, name, size, overwrite }).catch(() => null)
      if (offerReply?.tcp && offerReply.targetPath) {
        tcpSession = await dialDirectTcpOffer(offerReply.tcp, { timeoutMs: 300, allowLoopback })
        const stream = await tcpSession.openStream({ op: 'send', transferId: offerReply.transferId }, { timeoutMs: 3_000 })
        const hash = createHash('sha256')
        let done = 0
        try {
          const buf = Buffer.allocUnsafe(DIRECT_TCP_CHUNK)
          for (let offset = 0; offset < size;) {
            signal?.throwIfAborted()
            const want = Math.min(DIRECT_TCP_CHUNK, size - offset)
            const { bytesRead } = await handle.read(buf, 0, want, offset)
            if (!bytesRead) throw new Error(`${local} became shorter while it was read`)
            const slice = Buffer.from(buf.subarray(0, bytesRead))
            hash.update(slice)
            if (!stream.write(slice)) await new Promise((res, rej) => { stream.once('drain', res); stream.once('error', rej); stream.once('close', () => rej(new Error('Direct TCP closed'))) })
            offset += bytesRead
            onProgress(done = offset, size)
          }
          stream.end()
          // Wait for host SHA-256 commit confirmation frame over the same stream
          const ackChunks = []
          for await (const c of stream) ackChunks.push(c)
          const ack = JSON.parse(Buffer.concat(ackChunks).toString('utf8'))
          const sha256 = hash.digest('hex')
          if (!ack?.ok || ack.sha256 !== sha256) throw new Error(ack?.error || 'Direct TCP file verification failed')
          await handle.close()
          tcpSession.close()
          return { from: resolve(local), to: ack.path || offerReply.targetPath, bytes: size, sha256, ms: Date.now() - started, transport: 'lan-tcp' }
        } catch (transferErr) {
          tcpSession.close()
          // Only fall back if zero bytes were committed and error was a transport drop? Throw if aborted or policy error.
          if (signal?.aborted || transferErr?.code === 'EEXIST' || /already exists|is a folder/i.test(String(transferErr?.message))) {
            await handle.close()
            throw transferErr
          }
          // Otherwise fall through to reliable chunked RPC below!
        }
      }
    } catch (offerErr) {
      tcpSession?.close()
      if (signal?.aborted || /already exists|is a folder/i.test(String(offerErr?.message))) {
        await handle.close()
        throw offerErr
      }
    }
  }
  let recoverySerialLeft = 0
  const id = randomBytes(16).toString('hex'), again = patient(ask, signal, waits, () => { recoverySerialLeft = 2 }), hash = createHash('sha256')
  let target, done = 0
  try {
    target = (await ask({ action: 'put-begin', path, id, name, size, overwrite }).catch(error => { throw tooOld(error) })).path
    await pieces(size, signal, async (offset, length) => {
      const piece = Buffer.alloc(length)
      for (let at = 0; at < length;) {
        const { bytesRead } = await handle.read(piece, at, length - at, offset + at)
        if (!bytesRead) throw new Error(`${local} became shorter while it was read`)
        at += bytesRead
      }
      hash.update(piece)
      return piece
    }, async (offset, length, piece) => {
      await again({ action: 'put', path: target, id, offset, size, data: piece.toString('base64') })
      onProgress(done += length, size)
    }, { pieceBytes: SEND_PIECE_BYTES, maxWindow: WINDOW, isThrottled: () => recoverySerialLeft > 0, onSerialSuccess: () => { if (recoverySerialLeft > 0) recoverySerialLeft-- } })
    signal?.throwIfAborted()
    const sha256 = hash.digest('hex')
    await again({ action: 'put-end', path: target, id, size, sha256, overwrite })
    return { from: resolve(local), to: target, bytes: size, sha256, ms: Date.now() - started }
  } catch (error) {
    if (!target) throw error
    // Not waited for long: that computer drops by itself what nobody goes on with.
    const dropped = await Promise.race([ask({ action: 'put-drop', path: target, id }).then(() => true, () => false), new Promise(resolve => setTimeout(resolve, 3_000, false))])
    throw stopped(error, done, size, dropped ? undefined : `${target} was not made, but that computer could not be told to remove what it has so far, a hidden file beside it that ends in .linxiq-part`)
  } finally { await handle.close() }
}

/** The other way: options and result as for sendFile. */
export async function fetchFile({ ask, directRpc, path, local, overwrite = false, check, signal, onProgress = () => {}, waits = WAITS, allowLoopback = false }) {
  let recoverySerialLeft = 0
  const started = Date.now(), id = randomBytes(16).toString('hex'), again = patient(ask, signal, waits, () => { recoverySerialLeft = 2 })
  // Layer 2 LAN/Tailscale Encrypted TCP fast-path for fetch
  if (typeof directRpc === 'function') {
    let tcpSession
    try {
      const offerReply = await directRpc({ op: 'fetch_offer', path }).catch(() => null)
      if (offerReply?.tcp && offerReply.bytes >= 64 * 1024 && offerReply.path) {
        const name = String(offerReply.path).split(/[\\/]/).pop()
        const dest = await destination(local, name, { id, overwrite, check })
        let closed = false
        const closeHandle = async () => { if (!closed) { closed = true; await dest.handle.close() } }
        try {
          tcpSession = await dialDirectTcpOffer(offerReply.tcp, { timeoutMs: 300, allowLoopback })
          const stream = await tcpSession.openStream({ op: 'fetch', transferId: offerReply.transferId }, { timeoutMs: 3_000 })
          const hash = createHash('sha256')
          let done = 0
          for await (const chunk of stream) {
            signal?.throwIfAborted()
            hash.update(chunk)
            for (let at = 0; at < chunk.length;) {
              at += (await dest.handle.write(chunk, at, chunk.length - at, done + at)).bytesWritten
            }
            done += chunk.length
            onProgress(done, offerReply.bytes)
          }
          await closeHandle()
          tcpSession.close()
          const sha256 = hash.digest('hex')
          if (done !== offerReply.bytes || (offerReply.sha256 && sha256 !== offerReply.sha256)) {
            throw new Error('Direct TCP fetched file size/hash mismatch')
          }
          await place(dest.part, dest.file, overwrite)
          return { from: offerReply.path, to: dest.file, bytes: offerReply.bytes, sha256, ms: Date.now() - started, transport: 'lan-tcp' }
        } catch (err) {
          tcpSession?.close()
          await closeHandle()
          await rm(dest.part, { force: true })
          if (signal?.aborted) throw err
          // Fall back cleanly to chunked RPC below!
        }
      }
    } catch (err) {
      tcpSession?.close()
      if (signal?.aborted || /already exists|is a folder|not inside your workspace|hidden/i.test(String(err?.message))) throw err
    }
  }
  const there = await ask({ action: 'sha256', path }).catch(error => { throw tooOld(error) })
  const name = String(there.path).split(/[\\/]/).pop()
  const { file, part, handle } = await destination(local, name, { id, overwrite, check })
  let done = 0, open = true
  const close = async () => { if (open) { open = false; await handle.close() } }
  try {
    await pieces(there.bytes, signal, async () => {}, async (offset, length) => {
      const piece = Buffer.from((await again({ action: 'get', path: there.path, offset, length, size: there.bytes })).data, 'base64')
      if (piece.length !== length) throw new Error(`${there.path} changed there while it was read`)
      for (let at = 0; at < length;) at += (await handle.write(piece, at, length - at, offset + at)).bytesWritten
      onProgress(done += length, there.bytes)
    }, { pieceBytes: PIECE_BYTES, maxWindow: WINDOW, isThrottled: () => recoverySerialLeft > 0, onSerialSuccess: () => { if (recoverySerialLeft > 0) recoverySerialLeft-- } })
    signal?.throwIfAborted()
    await close()
    if (await sha256Of(part) !== there.sha256) throw new Error('What arrived is not what that computer has (it changed there meanwhile, or was damaged on the way)')
    await place(part, file, overwrite)
    return { from: there.path, to: file, bytes: there.bytes, sha256: there.sha256, ms: Date.now() - started }
  } catch (error) { throw stopped(error, done, there.bytes) } finally { await close(); await rm(part, { force: true }) }
}

/**
 * Host-side RPC handler for `file.direct.tcp` (gated by the computer's `files` switch & peer permission).
 * Streams raw AES-256-GCM encrypted 64 KiB chunks directly to/from disk with SHA-256 verification and atomic rename.
 */
export function createDirectFileHost({ allowed, tcpEndpoint = createDirectTcpEndpoint(), allowLoopback = false } = {}) {
  const transfers = new Map() // transferId -> { op, file, part, size, overwrite, sha256, expiresAt }
  const prune = () => {
    const now = Date.now()
    for (const [k, v] of transfers) if (v.expiresAt <= now) transfers.delete(k)
  }

  const handleStream = async (meta, stream) => {
    prune()
    const entry = transfers.get(meta?.transferId)
    if (!entry || entry.op !== meta?.op) return false
    transfers.delete(meta.transferId)

    if (entry.op === 'send') {
      void (async () => {
        const hash = createHash('sha256')
        let received = 0
        const ws = createWriteStream(entry.part, { flags: 'wx', mode: 0o600 })
        const waitDrain = () => new Promise((res, rej) => {
          const onDrain = () => { ws.off('error', onErr); res() }
          const onErr = err => { ws.off('drain', onDrain); rej(err) }
          ws.once('drain', onDrain)
          ws.once('error', onErr)
        })
        const closeWs = () => new Promise((res, rej) => {
          if (ws.closed) { res(); return }
          const onClose = () => { ws.off('error', onErr); res() }
          const onErr = err => { ws.off('close', onClose); rej(err) }
          ws.once('close', onClose)
          ws.once('error', onErr)
          ws.end()
        })
        try {
          // Use stream.iterator({ destroyOnReturn: false }) so EOF on the readable half
          // does NOT destroy the Duplex's writable half before we send the JSON SHA-256 ack!
          for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
            received += chunk.length
            if (received > entry.size) throw new Error('Incoming file exceeded declared size')
            hash.update(chunk)
            if (!ws.write(chunk)) await waitDrain()
          }
          // Wait for 'close' so the file descriptor is fully released before rename on Windows.
          await closeWs()
          if (received !== entry.size) throw new Error('Incomplete direct TCP file upload')
          const sha256 = hash.digest('hex')
          await place(entry.part, entry.file, entry.overwrite)
          stream.end(JSON.stringify({ ok: true, path: entry.file, bytes: received, sha256 }))
        } catch (err) {
          try { ws.destroy() } catch {}
          await rm(entry.part, { force: true }).catch(() => {})
          try { stream.end(JSON.stringify({ ok: false, error: err?.message || 'Upload failed' })) } catch {}
        }
      })()
      return true
    }

    if (entry.op === 'fetch') {
      const rs = createReadStream(entry.file, { highWaterMark: DIRECT_TCP_CHUNK })
      rs.on('error', () => stream.destroy())
      rs.pipe(stream)
      return true
    }
    return false
  }

  const handle = async (data, peer) => {
    if (!allowed?.(peer)) throw new Error('Remote file access (files) is turned off on this computer')
    prune()
    const op = data?.op
    if (op === 'send_offer') {
      const size = Number(data.size)
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid file size')
      let file = resolve(String(data.path ?? ''))
      if (/[\\/]$/.test(String(data.path ?? '')) || (await stat(file).catch(() => null))?.isDirectory()) {
        file = join(file, safeName(String(data.name ?? 'file')))
      }
      await mkdir(dirname(file), { recursive: true })
      const taken = await lstat(file).catch(() => null)
      if (taken?.isDirectory()) throw new Error(`${file} is a folder`)
      if (taken && !data.overwrite) throw new Error(`${file} already exists; pass overwrite: true to replace it`)
      const transferId = randomBytes(16).toString('hex')
      const part = partOf(file, transferId)
      const offer = await tcpEndpoint.createOffer({ context: `file:${transferId}`, ttlMs: 8_000, onStream: handleStream })
      if (!offer) return { unavailable: true }
      transfers.set(transferId, { op: 'send', file, part, size, overwrite: data.overwrite === true, expiresAt: Date.now() + 15_000 })
      return { tcp: offer, transferId, targetPath: file }
    }
    if (op === 'fetch_offer') {
      const file = resolve(String(data.path ?? ''))
      const info = await stat(file)
      if (!info.isFile()) throw new Error(`${file} is not a file`)
      const sha256 = await sha256Of(file)
      const transferId = randomBytes(16).toString('hex')
      const offer = await tcpEndpoint.createOffer({ context: `file:${transferId}`, ttlMs: 8_000, onStream: handleStream })
      if (!offer) return { unavailable: true }
      transfers.set(transferId, { op: 'fetch', file, bytes: Number(info.size), sha256, expiresAt: Date.now() + 15_000 })
      return { tcp: offer, transferId, path: file, bytes: Number(info.size), sha256 }
    }
    throw new Error('Unknown file.direct.tcp op')
  }
  handle.close = () => { transfers.clear(); tcpEndpoint.close() }
  return handle
}

const megabytes = bytes => bytes < 10_000 ? `${bytes} bytes` : `${(bytes / 1e6).toFixed(bytes < 1e6 ? 2 : 1)} MB`

/** What was copied, in a line. */
export const copiedText = ({ from, to, bytes, sha256, ms }, way) =>
  `${way}: ${from} → ${to}, ${bytes} bytes${bytes >= 10_000 ? ` (${megabytes(bytes)})` : ''} in ${(ms / 1000).toFixed(1)} s${ms > 300 && bytes > 1e5 ? `, ${(bytes / 1e3 / ms).toFixed(1)} MB/s` : ''}. SHA-256 ${sha256}, the same on both computers.`

const quoted = text => process.platform === 'win32' ? `"${text}"` : `'${String(text).replace(/'/g, `'\\''`)}'`
/** The same copy as a 1.0 CLI command for the Agent's own shell (no retired --as flag). */
export const copyCommand = ({ action, local, path, overwrite, device, command = 'linxiq' }) => {
  const remote = `${device}:${path}`
  return [
    command,
    'files',
    ...(action === 'send' ? ['send', quoted(local), quoted(remote)] : ['fetch', quoted(remote), quoted(local)]),
    ...(overwrite ? ['--overwrite'] : []),
  ].join(' ')
}
