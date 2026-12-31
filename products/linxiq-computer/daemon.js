import { spawn } from 'node:child_process'
import { cpSync, mkdirSync, openSync, closeSync, statSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync, existsSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { once } from 'node:events'
import { setTimeout } from 'node:timers/promises'
import { cleanQuitFlag } from './paths.js'

/** The variables a proxy is told by (Node reads them with NODE_USE_ENV_PROXY), each checked; anything else is dropped. */
const PROXY_NAMES = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy']
export function proxyVariables(input) {
  const out = {}
  for (const name of PROXY_NAMES) {
    const value = input?.[name]
    if (typeof value !== 'string' || !value || value.length > 2048 || /[\r\n\0]/.test(value)) continue
    if (!/no_proxy/i.test(name)) {
      let url
      try { url = new URL(value) } catch { continue }
      if (!['http:', 'https:'].includes(url.protocol)) continue
    }
    out[name] = value
  }
  return Object.keys(out).some(name => !/no_proxy/i.test(name)) ? out : undefined
}
/** Exit code of a runtime that was handed a proxy: started again at once, with it. */
export const RESTART_WITH_PROXY = 75

const ISO_PREFIX_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/
const ROUTINE_STDERR_WARN_RE = /direct WebRTC failed; trying TURN|TURN WebRTC failed; using relay|WebRTC attempt failed; trying the next transport|Cua SDK not found|not installed|agent scopes:|local mcp gateway:|browsers:|services:|runtime\] unhandled rejection/i
const DEFAULT_MAX_LOG_BYTES = 5 * 1024 * 1024
const DEFAULT_MAX_BACKUPS = 3
const DEFAULT_MAX_LINE_BYTES = 64 * 1024

function truncateUtf8Safe(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1
  return buf.subarray(0, end).toString('utf8') + '…[truncated]'
}

/**
 * Line-oriented rotating log writer with ISO-8601 UTC timestamps and real-time byte-size rotation.
 * Closes the active FD before renaming so rotation works reliably on Windows as well as POSIX.
 */
export function createRotatingLogWriter({
  file,
  maxBytes = DEFAULT_MAX_LOG_BYTES,
  maxBackups = DEFAULT_MAX_BACKUPS,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
  now = () => new Date(),
} = {}) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  let fd = null
  let currentSize = 0
  let closed = false

  function openCurrent() {
    if (fd !== null || closed) return
    try { currentSize = statSync(file).size } catch { currentSize = 0 }
    fd = openSync(file, 'a', 0o600)
  }

  function rotate() {
    if (fd !== null) {
      try { closeSync(fd) } catch {}
      fd = null
    }
    try {
      const oldest = `${file}.${maxBackups}`
      if (existsSync(oldest)) try { unlinkSync(oldest) } catch {}
      for (let i = maxBackups - 1; i >= 1; i--) {
        const src = `${file}.${i}`
        const dst = `${file}.${i + 1}`
        if (existsSync(src)) try { renameSync(src, dst) } catch {}
      }
      if (existsSync(file)) renameSync(file, `${file}.1`)
    } catch {
      // If rename fails (e.g. external lock), fall back to continuing on existing file.
    }
    currentSize = 0
    openCurrent()
  }

  function formatLine(tag, rawLine) {
    const original = String(rawLine ?? '').replace(/\r$/, '')
    const effectiveTag = tag === 'err' && ROUTINE_STDERR_WARN_RE.test(original) ? 'warn' : tag
    const text = Buffer.byteLength(original, 'utf8') > maxLineBytes
      ? truncateUtf8Safe(original, maxLineBytes)
      : original
    if (ISO_PREFIX_RE.test(text)) return text + '\n'
    const ts = now().toISOString()
    return effectiveTag ? `${ts} [${effectiveTag}] ${text}\n` : `${ts} ${text}\n`
  }

  function writeLine(tag, rawLine) {
    if (closed) return
    const formatted = formatLine(tag, rawLine)
    const buf = Buffer.from(formatted, 'utf8')
    if (fd === null) openCurrent()
    if (maxBytes > 0 && currentSize > 0 && currentSize + buf.length > maxBytes) {
      rotate()
    }
    if (fd === null) return
    try {
      writeSync(fd, buf)
      currentSize += buf.length
    } catch {
      // Best-effort logging: never crash the supervisor on transient disk errors.
    }
  }

  function pipeStream(stream, tag) {
    if (!stream) return Promise.resolve()
    let pending = ''
    return new Promise(resolve => {
      const flushBuffer = force => {
        for (;;) {
          const nl = pending.indexOf('\n')
          if (nl === -1) break
          const line = pending.slice(0, nl)
          pending = pending.slice(nl + 1)
          if (line.length > 0 || tag === 'out' || tag === 'err') writeLine(tag, line)
        }
        if (force && pending.length > 0) {
          writeLine(tag, pending)
          pending = ''
        } else if (Buffer.byteLength(pending, 'utf8') > maxLineBytes) {
          writeLine(tag, pending)
          pending = ''
        }
      }
      stream.setEncoding('utf8')
      stream.on('data', chunk => {
        pending += chunk
        flushBuffer(false)
      })
      const finish = () => {
        flushBuffer(true)
        resolve()
      }
      stream.once('end', finish)
      stream.once('error', finish)
    })
  }

  function close() {
    if (closed) return
    closed = true
    if (fd !== null) {
      try { closeSync(fd) } catch {}
      fd = null
    }
  }

  return { writeLine, pipeStream, close, get size() { return currentSize } }
}

// Windows can launch this through its startup entry independently of the tray.
// On Linux systemd supervises start directly and owns the journal.
//
// A proxy the computer must go out through (a sandbox's egress proxy, with credentials) may be handed to the runtime
// over its local control pipe (`proxy`, from an Agent whose environment has it): it reaches this supervisor over the
// IPC channel and is kept here in memory only, for the runtime started again with it (never written to disk, so a
// service manager such as systemd can keep linxiq running without holding the credentials).
const RESTART_FOR_UPDATE = 76
const HEALTHY_UPDATE_UPTIME_MS = 15_000
const RAPID_CRASH_UPTIME_MS = 10_000
const ROLLBACK_AFTER_CRASHES = 3
export const SUPERVISOR_STATE_FILE = 'supervisor-state.json'
const SUPERVISOR_HEARTBEAT_MS = 60_000

function supervisorStatePath(home) {
  return join(home, 'logs', SUPERVISOR_STATE_FILE)
}

function writeSupervisorState(home, state) {
  try {
    mkdirSync(join(home, 'logs'), { recursive: true, mode: 0o700 })
    writeFileSync(supervisorStatePath(home), JSON.stringify(state, null, 2) + '\n', { mode: 0o600 })
  } catch { /* best-effort diagnostic state */ }
}

/**
 * Inspects the previous supervisor state on startup; if the previous run did not exit cleanly
 * (no clean-quit flag and `clean !== true`), records an explicit unexpected-exit diagnostic line
 * in `runtime.log` (e.g. SIGKILL, OOM, host reboot, or ephemeral cloud VM replacement).
 */
export function recordSupervisorBoot(home, writer, { pid = process.pid, now = () => new Date() } = {}) {
  const file = supervisorStatePath(home)
  let prev = null
  try {
    if (existsSync(file)) prev = JSON.parse(readFileSync(file, 'utf8'))
  } catch { prev = null }
  const cleanQuitPresent = existsSync(cleanQuitFlag(home))
  let unexpected = null
  if (prev && prev.clean !== true && !cleanQuitPresent) {
    unexpected = {
      pid: prev.pid ?? null,
      startedAt: prev.startedAt ?? null,
      lastAliveAt: prev.lastAliveAt ?? null,
    }
    writer?.writeLine(
      'sup',
      `previous supervisor run (pid=${prev.pid ?? 'unknown'}) ended unexpectedly (likely SIGKILL / host reboot / VM replacement; started=${prev.startedAt ?? 'unknown'}, lastAlive=${prev.lastAliveAt ?? 'unknown'})`,
    )
  }
  const ts = now().toISOString()
  const state = { pid, startedAt: ts, lastAliveAt: ts, clean: false }
  writeSupervisorState(home, state)
  return { state, unexpected }
}

export function markSupervisorCleanExit(home, state, reason = 'normal', { now = () => new Date() } = {}) {
  const ts = now().toISOString()
  writeSupervisorState(home, {
    ...(state ?? { pid: process.pid }),
    lastAliveAt: ts,
    endedAt: ts,
    clean: true,
    reason,
  })
}

function readPendingUpdate(home) {
  try {
    const file = join(home, 'updates', 'pending-update.json')
    if (!existsSync(file)) return null
    const info = JSON.parse(readFileSync(file, 'utf8'))
    if (!info || typeof info.runtime !== 'string' || typeof info.backup !== 'string') return null
    return { file, ...info }
  } catch { return null }
}

function confirmPendingUpdate(home, writer) {
  const pending = readPendingUpdate(home)
  if (!pending) return
  try { rmSync(pending.file, { force: true }) } catch {}
  try { rmSync(pending.backup, { recursive: true, force: true }) } catch {}
  writer?.writeLine('sup', `confirmed update ${pending.version ?? '(unknown)'}; cleaned rollback backup`)
}

function rollbackPendingUpdate(home, writer) {
  const pending = readPendingUpdate(home)
  if (!pending || !existsSync(join(pending.backup, 'linxiq.mjs'))) return false
  const { runtime, backup, version, file } = pending
  const failedDir = join(home, 'updates', `failed-${(version || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_')}`)
  try {
    rmSync(failedDir, { recursive: true, force: true })
    try { renameSync(runtime, failedDir) } catch { cpSync(runtime, failedDir, { recursive: true }); rmSync(runtime, { recursive: true, force: true }) }
    try { renameSync(backup, runtime) } catch { cpSync(backup, runtime, { recursive: true }); rmSync(backup, { recursive: true, force: true }) }
    rmSync(file, { force: true })
    if (version) {
      const badFile = join(home, 'updates', 'bad-versions.json')
      let list = []
      try { list = JSON.parse(readFileSync(badFile, 'utf8')); if (!Array.isArray(list)) list = [] } catch { list = [] }
      if (!list.some(e => (typeof e === 'string' ? e : e?.version) === version)) {
        list.push({ version, rolledBackAt: new Date().toISOString() })
        writeFileSync(badFile, JSON.stringify(list.slice(-20), null, 2) + '\n', { mode: 0o600 })
      }
    }
    writer?.writeLine('sup', `new version ${version ?? '(unknown)'} crashed repeatedly on startup; rolled back to previous version`)
    return true
  } catch (error) {
    writer?.writeLine('err', `rollback failed: ${error?.message ?? error}`)
    return false
  }
}

export async function supervise({
  home,
  args,
  script = process.argv[1],
  healthyMs = HEALTHY_UPDATE_UPTIME_MS,
  rapidCrashMs = RAPID_CRASH_UPTIME_MS,
  rollbackThreshold = ROLLBACK_AFTER_CRASHES,
  selfRestartSupervisor = process.platform === 'linux' && !process.env.INVOCATION_ID,
}) {
  const dir = join(home, 'logs')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const log = join(dir, 'runtime.log')
  const writer = createRotatingLogWriter({ file: log })
  const { state: supState } = recordSupervisorBoot(home, writer)
  const heartbeat = globalThis.setInterval(() => {
    supState.lastAliveAt = new Date().toISOString()
    writeSupervisorState(home, supState)
  }, SUPERVISOR_HEARTBEAT_MS)
  heartbeat.unref?.()
  let cleanExitReason = 'stopped'
  const lifetime = new AbortController()
  const onSignal = sig => {
    cleanExitReason = `signal:${sig}`
    writer.writeLine('sup', `supervisor received ${sig}; stopping runtime`)
    lifetime.abort()
  }
  const onSigint = () => onSignal('SIGINT')
  const onSigterm = () => onSignal('SIGTERM')
  const onSighup = () => onSignal('SIGHUP')
  process.once('SIGINT', onSigint); process.once('SIGTERM', onSigterm)
  if (process.platform !== 'win32') process.once('SIGHUP', onSighup)
  let retry = 1000, proxy, rapidPendingCrashes = 0
  const useEnvProxy = process.platform === 'linux' && process.env.NODE_USE_ENV_PROXY === undefined && proxyVariables(process.env)
  try {
    while (!lifetime.signal.aborted) {
      const started = Date.now()
      const hasPendingUpdate = Boolean(readPendingUpdate(home))
      let confirmTimer = null
      writer.writeLine('sup', `starting runtime (${script})`)
      const child = spawn(process.execPath, [script, 'start', ...args], {
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
        env: {
          ...process.env,
          LINXIQ_LOG_TIMESTAMPED: '1',
          ...(useEnvProxy ? { NODE_USE_ENV_PROXY: '1' } : {}),
          ...(proxy ? { ...proxy, NODE_USE_ENV_PROXY: '1', LINXIQ_PROXY_HANDED: '1' } : {}),
        },
      })
      if (hasPendingUpdate && healthyMs > 0) {
        confirmTimer = globalThis.setTimeout(() => {
          confirmTimer = null
          rapidPendingCrashes = 0
          confirmPendingUpdate(home, writer)
        }, healthyMs)
        confirmTimer.unref?.()
      }
      const drained = Promise.all([
        writer.pipeStream(child.stdout, 'out'),
        writer.pipeStream(child.stderr, 'err'),
      ])
      child.on('message', message => { if (message?.type === 'proxy') proxy = proxyVariables(message.env) ?? proxy })
      const kill = () => child.kill()
      lifetime.signal.addEventListener('abort', kill, { once: true })
      const [code, signal] = await once(child, 'exit').catch(() => [-1, null])
      if (confirmTimer) { globalThis.clearTimeout(confirmTimer); confirmTimer = null }
      lifetime.signal.removeEventListener('abort', kill)
      await drained.catch(() => {})
      const uptimeMs = Date.now() - started
      writer.writeLine('sup', `runtime exited code=${code ?? 'null'}${signal ? ` signal=${signal}` : ''} uptimeMs=${uptimeMs}`)
      if (code === RESTART_WITH_PROXY && proxy) continue
      if (code === RESTART_FOR_UPDATE) {
        if (selfRestartSupervisor) {
          cleanExitReason = 'update_reexec'
          writer.writeLine('sup', `re-execing supervisor from upgraded runtime (${script})`)
          try {
            const upgraded = spawn(process.execPath, [script, 'daemon', ...args], {
              detached: true,
              stdio: 'ignore',
              windowsHide: true,
              env: {
                ...process.env,
                ...(useEnvProxy ? { NODE_USE_ENV_PROXY: '1' } : {}),
                ...(proxy ? { ...proxy, NODE_USE_ENV_PROXY: '1', LINXIQ_PROXY_HANDED: '1' } : {}),
              },
            })
            upgraded.unref()
            writer.close()
            break
          } catch (error) {
            // Fall back to restarting the child under the current supervisor if re-exec failed.
            writer.writeLine('err', `supervisor re-exec failed: ${error?.message ?? error}; falling back to child restart`)
          }
        }
        retry = 1000; rapidPendingCrashes = 0; continue
      }
      if (uptimeMs >= healthyMs && hasPendingUpdate) { rapidPendingCrashes = 0; confirmPendingUpdate(home, writer) }
      if (hasPendingUpdate && code !== 0 && code !== 73 && uptimeMs < rapidCrashMs) {
        rapidPendingCrashes++
        if (rapidPendingCrashes >= rollbackThreshold && rollbackPendingUpdate(home, writer)) {
          rapidPendingCrashes = 0
          retry = 1000
          continue
        }
      } else {
        rapidPendingCrashes = 0
      }
      if (code === 0 || code === 73 || (code === 1 && uptimeMs < 500 && retry >= 30_000)) {
        cleanExitReason = `child_exit:${code}`
        break
      }
      if (uptimeMs > 60_000) retry = 1000
      writer.writeLine('sup', `restarting runtime in ${retry}ms`)
      await setTimeout(retry, undefined, { signal: lifetime.signal }).catch(() => {})
      retry = Math.min(retry * 2, 30_000)
    }
  } finally {
    globalThis.clearInterval(heartbeat)
    markSupervisorCleanExit(home, supState, cleanExitReason)
    writer.close()
    process.removeListener('SIGINT', onSigint); process.removeListener('SIGTERM', onSigterm)
    if (process.platform !== 'win32') process.removeListener('SIGHUP', onSighup)
  }
}
