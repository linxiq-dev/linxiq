/**
 * Linxiq 1.0 System WebView Shell Host & Privilege Bridge (M3.7, §3.5).
 *
 * Manages the `linxiq-webview` (WebView2 / WKWebView / WebKitGTK) process and dispatches
 * the frozen 13-command local privilege bridge allowlist with defense-in-depth schema
 * validation matching `webview-shell/src/security.rs` and `src/contracts/webview-ipc.ts`.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { desktopSpawn } from '../../core/sdk/desktop/spawn.js'
import { eachLine } from './lines.js'
import {
  resolvePaths,
  migrateDirectory,
  validateTargetDirectory,
} from './paths.js'
import { getAutostart, setAutostart, requestCleanQuit } from './autostart.js'

export const ALLOWED_IPC_COMMANDS = Object.freeze([
  'paths.get',
  'paths.migrate',
  'autostart.get',
  'autostart.set',
  'app.cleanQuit',
  'context.getInjectPaths',
  'context.setInjectPaths',
  'plugins.listLocal',
  'plugins.action',
  'storage.getConflicts',
  'storage.resolveConflict',
  'daemon.status',
  'shell.openExternal',
])

const ALLOWED_SET = new Set(ALLOWED_IPC_COMMANDS)
const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{0,63}$/
const PLUGIN_ACTIONS = new Set(['install', 'enable', 'disable', 'uninstall', 'rollback'])
const CONFLICT_RESOLUTIONS = new Set(['local', 'cloud', 'agent'])

function ipcErr(code, message) {
  return Object.assign(new Error(message), { code })
}

function assertOnlyKeys(obj, allowed) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw ipcErr('INVALID_PAYLOAD', `Unexpected payload field: ${key}`)
  }
}

export function validateDriveRelPath(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 256 || /[\x00-\x1f\x7f]/.test(raw)) {
    throw ipcErr('INVALID_PAYLOAD', 'Drive path must be a non-empty relative path')
  }
  if (raw.trim() !== raw || raw.startsWith('/') || raw.endsWith('/') || raw.includes('\\') || raw.includes(':')) {
    throw ipcErr('INVALID_PAYLOAD', 'Drive path must use relative forward slashes')
  }
  const parts = raw.split('/')
  if (parts.some(seg => !seg || seg === '.' || seg === '..')) {
    throw ipcErr('INVALID_PAYLOAD', 'Drive path must not contain empty, ., or .. segments')
  }
  return raw
}

export function validateHttpsUrl(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 2048 || /[\x00-\x1f\x7f\s\\]/.test(raw)) {
    throw ipcErr('INVALID_PAYLOAD', 'Invalid URL')
  }
  let parsed
  try { parsed = new URL(raw) } catch { throw ipcErr('INVALID_PAYLOAD', 'Malformed URL') }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !parsed.hostname) {
    throw ipcErr('INVALID_PAYLOAD', 'Only https:// URLs without userinfo are permitted')
  }
  return raw
}

export function validateIpcCommandPayload(command, payload = {}) {
  if (typeof command !== 'string' || !ALLOWED_SET.has(command)) {
    throw ipcErr('IPC_COMMAND_FORBIDDEN', `Command is not allowlisted: ${String(command)}`)
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw ipcErr('INVALID_PAYLOAD', 'Payload must be an object')
  }
  switch (command) {
    case 'paths.get':
    case 'autostart.get':
    case 'app.cleanQuit':
    case 'context.getInjectPaths':
    case 'plugins.listLocal':
    case 'storage.getConflicts':
    case 'daemon.status':
      assertOnlyKeys(payload, [])
      return {}
    case 'paths.migrate': {
      assertOnlyKeys(payload, ['target', 'newPath'])
      if (payload.target !== 'dataDir' && payload.target !== 'driveDir') {
        throw ipcErr('INVALID_PAYLOAD', 'paths.migrate.target must be dataDir or driveDir')
      }
      let resolved
      try {
        resolved = validateTargetDirectory(payload.newPath)
      } catch (err) {
        throw ipcErr('INVALID_PAYLOAD', err?.message || 'Invalid migration path')
      }
      return { target: payload.target, newPath: resolved }
    }
    case 'autostart.set':
      assertOnlyKeys(payload, ['enabled'])
      if (typeof payload.enabled !== 'boolean') {
        throw ipcErr('INVALID_PAYLOAD', 'autostart.set.enabled must be boolean')
      }
      return { enabled: payload.enabled }
    case 'context.setInjectPaths': {
      assertOnlyKeys(payload, ['paths'])
      if (!Array.isArray(payload.paths) || payload.paths.length > 16) {
        throw ipcErr('INVALID_PAYLOAD', 'context.setInjectPaths.paths must be an array of at most 16 entries')
      }
      return { paths: payload.paths.map(validateDriveRelPath) }
    }
    case 'plugins.action': {
      assertOnlyKeys(payload, ['id', 'action', 'version', 'channel', 'packageUrl', 'clearData'])
      if (typeof payload.id !== 'string' || !PLUGIN_ID_RE.test(payload.id)) {
        throw ipcErr('INVALID_PAYLOAD', 'Invalid plugin id')
      }
      if (typeof payload.action !== 'string' || !PLUGIN_ACTIONS.has(payload.action)) {
        throw ipcErr('INVALID_PAYLOAD', 'Invalid plugin action')
      }
      const out = { id: payload.id, action: payload.action }
      if (payload.version !== undefined) {
        if (typeof payload.version !== 'string' || !payload.version.trim() || payload.version.length > 100 || /[\s\x00-\x1f\x7f]/.test(payload.version)) {
          throw ipcErr('INVALID_PAYLOAD', 'Invalid plugin version')
        }
        out.version = payload.version.trim()
      }
      if (payload.channel !== undefined) {
        if (payload.channel !== 'dev' && payload.channel !== 'prod') {
          throw ipcErr('INVALID_PAYLOAD', 'channel must be dev or prod')
        }
        out.channel = payload.channel
      }
      if (payload.packageUrl !== undefined) out.packageUrl = validateHttpsUrl(payload.packageUrl)
      if (payload.clearData !== undefined) {
        if (typeof payload.clearData !== 'boolean') throw ipcErr('INVALID_PAYLOAD', 'clearData must be boolean')
        out.clearData = payload.clearData
      }
      return out
    }
    case 'storage.resolveConflict': {
      assertOnlyKeys(payload, ['path', 'resolution'])
      const path = validateDriveRelPath(payload.path)
      if (typeof payload.resolution !== 'string' || !CONFLICT_RESOLUTIONS.has(payload.resolution)) {
        throw ipcErr('INVALID_PAYLOAD', 'resolution must be local, cloud, or agent')
      }
      return { path, resolution: payload.resolution }
    }
    case 'shell.openExternal': {
      assertOnlyKeys(payload, ['url'])
      return { url: validateHttpsUrl(payload.url) }
    }
    default:
      throw ipcErr('IPC_COMMAND_FORBIDDEN', `Command is not allowlisted: ${command}`)
  }
}

/**
 * Create the daemon-side dispatcher for the 13 frozen WebView privilege bridge commands.
 */
export function createWebViewIpcDispatcher({
  settings,
  writeSettings,
  getStatus,
  getMcpPort = () => null,
  getPluginHost = () => null,
  getDriveEngine = () => null,
  openExternalUrl,
  onCleanQuit,
  pathsApi = { resolvePaths, migrateDirectory },
  autostartApi = { getAutostart, setAutostart, requestCleanQuit },
} = {}) {
  return async function dispatch(command, rawPayload = {}) {
    const payload = validateIpcCommandPayload(command, rawPayload)
    switch (command) {
      case 'paths.get': {
        const p = pathsApi.resolvePaths()
        return {
          installDir: p.installDir,
          dataDir: p.dataDir,
          driveDir: settings?.driveDir || p.driveDir,
          mode: p.mode,
          source: p.source,
        }
      }
      case 'paths.migrate': {
        const res = pathsApi.migrateDirectory({ target: payload.target, newPath: payload.newPath })
        if (payload.target === 'driveDir' && settings && writeSettings) {
          settings.driveDir = res.migratedTo
          writeSettings(settings)
        }
        return res
      }
      case 'autostart.get':
        return autostartApi.getAutostart()
      case 'autostart.set':
        return autostartApi.setAutostart(payload.enabled)
      case 'app.cleanQuit': {
        const res = autostartApi.requestCleanQuit()
        if (typeof onCleanQuit === 'function') setImmediate(() => { void onCleanQuit() })
        return { ok: true, ...res }
      }
      case 'context.getInjectPaths':
        return {
          paths: Array.isArray(settings?.contextInjectPaths) && settings.contextInjectPaths.length
            ? settings.contextInjectPaths
            : ['AGENTS.md'],
        }
      case 'context.setInjectPaths': {
        if (!settings || !writeSettings) throw ipcErr('UNAVAILABLE', 'Settings store unavailable')
        settings.contextInjectPaths = payload.paths
        writeSettings(settings)
        return { paths: payload.paths }
      }
      case 'plugins.listLocal': {
        const host = getPluginHost?.()
        if (!host) return { plugins: [] }
        const st = await host.status()
        return { plugins: st.installed ?? [] }
      }
      case 'plugins.action': {
        const host = getPluginHost?.()
        if (!host) throw ipcErr('UNAVAILABLE', 'Plugin host unavailable')
        return host.owner({
          op: payload.action,
          id: payload.id,
          ...(payload.version ? { version: payload.version } : {}),
          ...(payload.channel ? { channel: payload.channel } : {}),
          ...(payload.packageUrl ? { packageUrl: payload.packageUrl } : {}),
          ...(payload.clearData !== undefined ? { clearData: payload.clearData } : {}),
        })
      }
      case 'storage.getConflicts': {
        const engine = getDriveEngine?.()
        return { conflicts: engine?.listConflicts ? engine.listConflicts() : [] }
      }
      case 'storage.resolveConflict': {
        const engine = getDriveEngine?.()
        if (!engine?.resolveConflict) throw ipcErr('UNAVAILABLE', 'Drive sync engine unavailable')
        return engine.resolveConflict(payload.path, payload.resolution)
      }
      case 'daemon.status': {
        const st = typeof getStatus === 'function' ? getStatus() : {}
        return {
          version: st.version ?? '1.0.0',
          online: st.online === true,
          reconnecting: st.reconnecting === true,
          paused: st.paused === true,
          account: st.account ?? null,
          server: st.server ?? null,
          mcpPort: getMcpPort?.() ?? null,
        }
      }
      case 'shell.openExternal': {
        if (typeof openExternalUrl !== 'function') throw ipcErr('UNAVAILABLE', 'External opener unavailable')
        await openExternalUrl(payload.url)
        return { opened: true, url: payload.url }
      }
      default:
        throw ipcErr('IPC_COMMAND_FORBIDDEN', `Command is not allowlisted: ${command}`)
    }
  }
}

export function webviewBinary(installDir = resolvePaths().installDir) {
  const names = process.platform === 'win32'
    ? ['linxiq-webview-shell.exe', 'linxiq-webview.exe']
    : ['linxiq-webview-shell', 'linxiq-webview']
  const candidates = []
  for (const exe of names) {
    candidates.push(
      join(installDir, exe),
      join(import.meta.dirname, exe),
      join(import.meta.dirname, 'webview-shell', 'target', 'release', exe),
      join(import.meta.dirname, 'webview-shell', 'target', 'debug', exe),
    )
  }
  return candidates.find(p => existsSync(p)) ?? null
}

/**
 * Host the `linxiq-webview` native process, routing validated stdin/stdout IPC messages
 * through `dispatch`. Falls back to opening the cloud WebUI URL if `linxiq-webview` binary
 * or local WebUI bundle is not installed (e.g. headless environments).
 */
export function createWebViewHost({
  installDir,
  dataDir,
  uiDir,
  dispatch,
  fallbackOpen,
  log = () => {},
}) {
  let child = null

  const send = msg => {
    if (child && !child.stdin.destroyed && child.exitCode === null) {
      child.stdin.write(JSON.stringify(msg) + '\n')
    }
  }

  async function open({ page = 'settings' } = {}) {
    const safePath = String(page || 'settings').startsWith('/')
      ? String(page)
      : `/app/${String(page || 'settings').replace(/^\/+/, '')}`

    if (child && child.exitCode === null) {
      send({ type: 'navigate', path: safePath })
      send({ type: 'focus' })
      return { opened: true, reused: true, path: safePath }
    }

    const bin = webviewBinary(installDir)
    const root = uiDir || join(installDir || resolvePaths().installDir, 'webui')
    if (!bin || !existsSync(join(root, 'index.html'))) {
      if (typeof fallbackOpen === 'function') {
        await fallbackOpen(safePath)
        return { opened: true, fallback: 'browser', path: safePath }
      }
      throw new Error('找不到系统 WebView 程序或本地 WebUI 资源')
    }

    const args = ['--root', root, '--path', safePath]
    if (dataDir) args.push('--data', join(dataDir, 'webview-data'))
    child = desktopSpawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: false })
    child.stdin.on('error', () => {})
    child.stderr.on('data', chunk => log(`webview-shell: ${String(chunk).trim()}`))
    child.once('close', () => { child = null })

    eachLine(child.stdout, async line => {
      let msg
      try { msg = JSON.parse(line) } catch { return }
      if (msg?.type !== 'ipc' || typeof msg.id !== 'string') return
      try {
        const result = await dispatch(msg.command, msg.payload ?? {})
        send({ type: 'ipc-result', id: msg.id, ok: true, result })
      } catch (err) {
        send({
          type: 'ipc-result',
          id: msg.id,
          ok: false,
          code: err?.code || 'INTERNAL_ERROR',
          message: String(err?.message || err),
        })
      }
    })

    return { opened: true, reused: false, path: safePath }
  }

  return {
    open,
    close() {
      if (child && child.exitCode === null) {
        try { send({ type: 'close' }) } catch { /* ignore */ }
        child.kill()
      }
      child = null
    },
  }
}
