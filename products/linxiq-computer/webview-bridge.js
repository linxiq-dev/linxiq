/**
 * Linxiq 1.0 System WebView Shell Host & Privilege Bridge (M3.7, §3.5).
 *
 * Manages the `linxiq-webview` (WebView2 / WKWebView / WebKitGTK) process and dispatches
 * the frozen 34-command local privilege bridge allowlist with defense-in-depth schema
 * validation matching `webview-shell/src/security.rs` and remote-server `contracts/webview-ipc.ts`.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { desktopSpawn } from '../../core/sdk/desktop/spawn.js'
import { eachLine } from './lines.js'
import { PACKAGE_BYTES } from './plugins/lxp.js'
import {
  resolvePaths,
  migrateDirectory,
  validateTargetDirectory,
  detectLegacyStorageDirs,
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
  'plugins.settingsGet',
  'plugins.settingsSet',
  'plugins.settingsPoll',
  'storage.getConflicts',
  'storage.resolveConflict',
  'daemon.status',
  'daemon.update',
  'auth.login',
  'auth.cancel',
  'auth.logout',
  'vault.init',
  'vault.read',
  'vault.put',
  'shell.openExternal',
  'system.openPrivacySettings',
  'system.setToolPermissions',
  'api.request',
  'native.openRemote',
  'native.openFolder',
  'browsers.list',
  'browsers.action',
  'agentSetup.get',
  'agentSetup.action',
  'canvas.get',
  'canvas.action',
])

const ALLOWED_SET = new Set(ALLOWED_IPC_COMMANDS)
const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{0,63}$/
const PLUGIN_ACTIONS = new Set(['install', 'enable', 'disable', 'uninstall', 'rollback'])
const CONFLICT_RESOLUTIONS = new Set(['local', 'cloud', 'agent'])

function ipcErr(code, message) {
  return Object.assign(new Error(message), { code })
}

function sanitizeUpdateStatus(raw) {
  if (!raw || typeof raw !== 'object') return null
  const out = { state: typeof raw.state === 'string' ? raw.state : 'idle' }
  if (typeof raw.version === 'string') out.version = raw.version
  if (typeof raw.published === 'string' || raw.published === null) out.published = raw.published
  if (typeof raw.at === 'string') out.at = raw.at
  if (typeof raw.error === 'string') out.error = raw.error
  if (typeof raw.reason === 'string') out.reason = raw.reason
  if (Number.isFinite(raw.received)) out.received = raw.received
  if (Number.isFinite(raw.total)) out.total = raw.total
  return out
}

async function downloadPluginPackage(packageUrl, fetchFn = globalThis.fetch) {
  const response = await fetchFn(packageUrl, {
    redirect: 'error',
    credentials: 'omit',
    signal: AbortSignal.timeout(5 * 60_000),
  })
  if (!response?.ok || !response.body) {
    await response?.body?.cancel?.().catch?.(() => {})
    throw ipcErr('PLUGIN_DOWNLOAD_FAILED', `插件包下载失败（HTTP ${response?.status ?? 0}）`)
  }
  const declared = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > PACKAGE_BYTES) {
    await response.body.cancel?.().catch?.(() => {})
    throw ipcErr('PLUGIN_TOO_LARGE', '插件包超过大小限制')
  }
  const chunks = []
  let total = 0
  for await (const chunk of response.body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > PACKAGE_BYTES) throw ipcErr('PLUGIN_TOO_LARGE', '插件包超过大小限制')
    chunks.push(buf)
  }
  if (total === 0) throw ipcErr('PLUGIN_DOWNLOAD_FAILED', '插件包为空')
  return Buffer.concat(chunks)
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

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const VAULT_KINDS = new Set(['api_key', 'token', 'password', 'db_password', 'private_key', 'other', 'web_login', 'payment_card', 'payment_pin', 'personal_info', 'proxy', 'env_var'])
const API_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
const MAX_API_BODY_BYTES = 6 * 1024 * 1024

export function validateApiPath(raw) {
  if (typeof raw !== 'string' || raw.length < 9 || raw.length > 4096 || !raw.startsWith('/api/v1/') || raw.includes('\\') || raw.includes('//') || /[\x00-\x20\x7f#]/.test(raw)) {
    throw ipcErr('INVALID_PAYLOAD', 'Only a safe /api/v1/ path is allowed')
  }
  try {
    const pathname = raw.split('?', 1)[0]
    for (const segment of pathname.split('/').slice(1)) {
      const decoded = decodeURIComponent(segment)
      if (!decoded || decoded === '.' || decoded === '..' || /[/\\:\x00-\x1f\x7f]/.test(decoded)) throw new Error('unsafe segment')
    }
    const query = raw.slice(pathname.length)
    if (query && !/^\?[A-Za-z0-9_./?=&%:+,;~!'()*-]*$/.test(query)) throw new Error('unsafe query')
    decodeURIComponent(query.replace(/[=&+]/g, ' '))
    return raw
  } catch {
    throw ipcErr('INVALID_PAYLOAD', 'API path contains traversal or invalid encoding')
  }
}

function validateVaultValue(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw ipcErr('INVALID_PAYLOAD', 'Vault value must be an object')
  assertOnlyKeys(raw, ['value', 'fields', 'note'])
  const out = {}
  if (raw.value !== undefined) {
    if (typeof raw.value !== 'string' || raw.value.length > 16384) throw ipcErr('INVALID_PAYLOAD', 'Vault value must be a string of at most 16384 characters')
    out.value = raw.value
  }
  if (raw.fields !== undefined) {
    if (!raw.fields || typeof raw.fields !== 'object' || Array.isArray(raw.fields)) throw ipcErr('INVALID_PAYLOAD', 'Vault fields must be an object')
    const entries = Object.entries(raw.fields)
    if (entries.length > 16) throw ipcErr('INVALID_PAYLOAD', 'Vault entry has too many fields')
    out.fields = Object.fromEntries(entries.map(([key, value]) => {
      if (!/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(key) || typeof value !== 'string' || value.length > 16384) throw ipcErr('INVALID_PAYLOAD', 'Invalid vault field')
      return [key, value]
    }))
  }
  if (raw.note !== undefined) {
    if (typeof raw.note !== 'string' || raw.note.length > 1000) throw ipcErr('INVALID_PAYLOAD', 'Vault note is too long')
    out.note = raw.note
  }
  if (!out.value && !Object.keys(out.fields ?? {}).length) throw ipcErr('INVALID_PAYLOAD', 'Vault secret cannot be empty')
  return out
}

function validateVaultGrants(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw ipcErr('INVALID_PAYLOAD', 'Vault grants must be an object')
  const entries = Object.entries(raw)
  if (entries.length > 64) throw ipcErr('INVALID_PAYLOAD', 'Vault entry has too many Agent grants')
  return Object.fromEntries(entries.map(([key, grant]) => {
    if (!key || key.length > 160 || !grant || typeof grant !== 'object' || Array.isArray(grant)) throw ipcErr('INVALID_PAYLOAD', 'Invalid vault Agent grant')
    assertOnlyKeys(grant, ['secret', 'agent', 'at', 'by', 'label', 'revoked'])
    if (typeof grant.secret !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(grant.secret) || grant.agent !== key ||
      !Number.isSafeInteger(grant.at) || grant.at < 0 || typeof grant.by !== 'string' || grant.by.length > 64 ||
      grant.label !== undefined && (typeof grant.label !== 'string' || grant.label.length > 160) ||
      grant.revoked !== undefined && typeof grant.revoked !== 'boolean') throw ipcErr('INVALID_PAYLOAD', 'Invalid vault Agent grant')
    return [key, { ...grant }]
  }))
}

function validateVaultMeta(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw ipcErr('INVALID_PAYLOAD', 'Vault metadata must be an object')
  assertOnlyKeys(raw, ['domains', 'allowCommand', 'autoFill', 'allowedAgents', 'grants', 'unattended'])
  const out = {}
  if (raw.domains !== undefined) {
    if (!Array.isArray(raw.domains) || raw.domains.length > 10 || raw.domains.some(domain => typeof domain !== 'string' || !domain || domain.length > 253 || /[\s\x00-\x1f\x7f/\\]/.test(domain))) {
      throw ipcErr('INVALID_PAYLOAD', 'Invalid vault domain list')
    }
    out.domains = [...new Set(raw.domains)]
  }
  for (const key of ['allowCommand', 'autoFill', 'unattended']) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== 'boolean') throw ipcErr('INVALID_PAYLOAD', `${key} must be boolean`)
      out[key] = raw[key]
    }
  }
  if (raw.allowedAgents !== undefined) {
    if (!Array.isArray(raw.allowedAgents) || raw.allowedAgents.length > 32 || raw.allowedAgents.some(label => typeof label !== 'string' || !label.trim() || label.length > 64)) {
      throw ipcErr('INVALID_PAYLOAD', 'Invalid vault Agent allowlist')
    }
    out.allowedAgents = [...new Set(raw.allowedAgents.map(label => label.trim()))]
  }
  if (raw.grants !== undefined) out.grants = validateVaultGrants(raw.grants)
  return out
}

function isSettingsToken(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 256
    && !/[\s\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\ufeff]/u.test(value)
}

/** Full plugin settings change (host `linxiq:` items and the plugin's own keys alike). */
export function validatePluginSettingsChange(change) {
  if (!change || typeof change !== 'object' || Array.isArray(change)) {
    throw ipcErr('INVALID_PAYLOAD', 'settingsSet.change must be an object')
  }
  assertOnlyKeys(change, ['key', 'value', 'action'])
  if (change.key !== undefined && !isSettingsToken(change.key)) {
    throw ipcErr('INVALID_PAYLOAD', 'settingsSet.change.key must be a non-whitespace string of 1..256 characters')
  }
  if (change.action !== undefined && !isSettingsToken(change.action)) {
    throw ipcErr('INVALID_PAYLOAD', 'settingsSet.change.action must be a non-whitespace string of 1..256 characters')
  }
  if (change.key === undefined && change.action === undefined) {
    throw ipcErr('INVALID_PAYLOAD', 'settingsSet.change requires key or action')
  }
  const out = {}
  if (change.key !== undefined) out.key = change.key
  if (change.action !== undefined) out.action = change.action
  if (change.value !== undefined) {
    const v = change.value
    if (!['boolean', 'string', 'number'].includes(typeof v) || (typeof v === 'number' && !Number.isFinite(v)) || (typeof v === 'string' && v.length > 512)) {
      throw ipcErr('INVALID_PAYLOAD', 'settingsSet.change.value must be a boolean, finite number, or string of at most 512 characters')
    }
    out.value = v
  }
  return out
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
    case 'auth.login':
    case 'auth.cancel':
    case 'auth.logout':
    case 'vault.init':
      assertOnlyKeys(payload, [])
      return {}
    case 'daemon.update': {
      assertOnlyKeys(payload, ['look', 'interrupt'])
      const out = {}
      if (payload.look !== undefined) {
        if (typeof payload.look !== 'boolean') throw ipcErr('INVALID_PAYLOAD', 'look must be boolean')
        out.look = payload.look
      }
      if (payload.interrupt !== undefined) {
        if (typeof payload.interrupt !== 'boolean') throw ipcErr('INVALID_PAYLOAD', 'interrupt must be boolean')
        out.interrupt = payload.interrupt
      }
      return out
    }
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
    case 'plugins.settingsGet':
    case 'plugins.settingsPoll': {
      assertOnlyKeys(payload, ['id'])
      if (typeof payload.id !== 'string' || !PLUGIN_ID_RE.test(payload.id)) {
        throw ipcErr('INVALID_PAYLOAD', 'Invalid plugin id')
      }
      return { id: payload.id }
    }
    case 'plugins.settingsSet': {
      assertOnlyKeys(payload, ['id', 'change'])
      if (typeof payload.id !== 'string' || !PLUGIN_ID_RE.test(payload.id)) {
        throw ipcErr('INVALID_PAYLOAD', 'Invalid plugin id')
      }
      return { id: payload.id, change: validatePluginSettingsChange(payload.change) }
    }
    case 'storage.resolveConflict': {
      assertOnlyKeys(payload, ['path', 'resolution'])
      const path = validateDriveRelPath(payload.path)
      if (typeof payload.resolution !== 'string' || !CONFLICT_RESOLUTIONS.has(payload.resolution)) {
        throw ipcErr('INVALID_PAYLOAD', 'resolution must be local, cloud, or agent')
      }
      return { path, resolution: payload.resolution }
    }
    case 'vault.read': {
      assertOnlyKeys(payload, ['id'])
      if (typeof payload.id !== 'string' || !DEVICE_ID_RE.test(payload.id)) throw ipcErr('INVALID_PAYLOAD', 'Invalid vault item id')
      return { id: payload.id }
    }
    case 'vault.put': {
      assertOnlyKeys(payload, ['id', 'baseRev', 'value', 'kind', 'name', 'meta'])
      if (typeof payload.id !== 'string' || !DEVICE_ID_RE.test(payload.id)) throw ipcErr('INVALID_PAYLOAD', 'Invalid vault item id')
      if (!Number.isSafeInteger(payload.baseRev) || payload.baseRev < 0) throw ipcErr('INVALID_PAYLOAD', 'Invalid vault base revision')
      if (typeof payload.kind !== 'string' || !VAULT_KINDS.has(payload.kind)) throw ipcErr('INVALID_PAYLOAD', 'Invalid vault item kind')
      if (typeof payload.name !== 'string' || !payload.name.trim() || [...payload.name.trim()].length > 64) throw ipcErr('INVALID_PAYLOAD', 'Vault item name must be 1–64 characters')
      return { id: payload.id, baseRev: payload.baseRev, value: validateVaultValue(payload.value), kind: payload.kind, name: payload.name.trim(), meta: validateVaultMeta(payload.meta) }
    }
    case 'shell.openExternal': {
      assertOnlyKeys(payload, ['url'])
      return { url: validateHttpsUrl(payload.url) }
    }
    case 'system.setToolPermissions': {
      assertOnlyKeys(payload, ['exec', 'files'])
      if (payload.exec === undefined && payload.files === undefined) throw ipcErr('INVALID_PAYLOAD', 'At least one tool permission is required')
      if (payload.exec !== undefined && typeof payload.exec !== 'boolean') throw ipcErr('INVALID_PAYLOAD', 'exec must be boolean')
      if (payload.files !== undefined && typeof payload.files !== 'boolean') throw ipcErr('INVALID_PAYLOAD', 'files must be boolean')
      return { ...(payload.exec !== undefined ? { exec: payload.exec } : {}), ...(payload.files !== undefined ? { files: payload.files } : {}) }
    }
    case 'api.request': {
      assertOnlyKeys(payload, ['method', 'path', 'body'])
      if (typeof payload.method !== 'string' || !API_METHODS.has(payload.method)) throw ipcErr('INVALID_PAYLOAD', 'Unsupported API method')
      if (payload.body !== undefined && Buffer.byteLength(JSON.stringify(payload.body) ?? '', 'utf8') > MAX_API_BODY_BYTES) {
        throw ipcErr('INVALID_PAYLOAD', 'API request body is too large')
      }
      return { method: payload.method, path: validateApiPath(payload.path), ...(payload.body !== undefined ? { body: payload.body } : {}) }
    }
    case 'native.openRemote': {
      assertOnlyKeys(payload, ['deviceId', 'mode'])
      if (typeof payload.deviceId !== 'string' || !DEVICE_ID_RE.test(payload.deviceId)) throw ipcErr('INVALID_PAYLOAD', 'Invalid device id')
      if (!['desktop', 'screen', 'terminal', 'assist'].includes(payload.mode)) throw ipcErr('INVALID_PAYLOAD', 'Invalid native remote mode')
      return { deviceId: payload.deviceId, mode: payload.mode }
    }
    case 'native.openFolder': {
      assertOnlyKeys(payload, ['target'])
      if (payload.target !== 'driveDir' && payload.target !== 'dataDir') throw ipcErr('INVALID_PAYLOAD', 'Invalid local folder target')
      return { target: payload.target }
    }
    case 'system.openPrivacySettings': {
      assertOnlyKeys(payload, ['pane'])
      if (!['screen-recording', 'accessibility'].includes(payload.pane)) throw ipcErr('INVALID_PAYLOAD', 'Invalid macOS privacy pane')
      return { pane: payload.pane }
    }
    case 'browsers.list':
      assertOnlyKeys(payload, [])
      return {}
    case 'browsers.action': {
      assertOnlyKeys(payload, ['op', 'brand', 'profile', 'folder', 'name', 'network'])
      const ops = new Set(['installExtension', 'adopt', 'agentCreate', 'agentOpen', 'agentStop', 'agentSwitchIp', 'agentKeepalive', 'agentRemove'])
      if (typeof payload.op !== 'string' || !ops.has(payload.op)) throw ipcErr('INVALID_PAYLOAD', 'Invalid browsers.action op')
      const out = { op: payload.op }
      if (payload.brand !== undefined) {
        if (typeof payload.brand !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(payload.brand)) throw ipcErr('INVALID_PAYLOAD', 'Invalid browser brand')
        out.brand = payload.brand
      }
      if (payload.profile !== undefined) {
        if (typeof payload.profile !== 'string' || !payload.profile || payload.profile.length > 128 || /[\x00-\x1f\x7f]/.test(payload.profile)) throw ipcErr('INVALID_PAYLOAD', 'Invalid profile')
        out.profile = payload.profile
      }
      if (payload.folder !== undefined) {
        if (typeof payload.folder !== 'string' || !payload.folder || payload.folder.length > 1024 || /[\x00\r\n]/.test(payload.folder)) throw ipcErr('INVALID_PAYLOAD', 'Invalid folder')
        out.folder = payload.folder
      }
      if (payload.name !== undefined) {
        if (typeof payload.name !== 'string' || !payload.name.trim() || payload.name.length > 64 || /[\x00-\x1f\x7f]/.test(payload.name)) throw ipcErr('INVALID_PAYLOAD', 'Invalid name')
        out.name = payload.name
      }
      if (payload.network !== undefined) {
        if (!payload.network || typeof payload.network !== 'object' || Array.isArray(payload.network) || Buffer.byteLength(JSON.stringify(payload.network) ?? '', 'utf8') > 4096) throw ipcErr('INVALID_PAYLOAD', 'Invalid network')
        out.network = payload.network
      }
      if (payload.op === 'installExtension' && !out.brand) throw ipcErr('INVALID_PAYLOAD', 'brand is required for installExtension')
      if (payload.op === 'adopt' && (!out.brand || !out.profile || !out.folder)) throw ipcErr('INVALID_PAYLOAD', 'brand, profile and folder are required for adopt')
      if (['agentCreate', 'agentOpen', 'agentStop', 'agentSwitchIp', 'agentKeepalive', 'agentRemove'].includes(payload.op) && !out.name) throw ipcErr('INVALID_PAYLOAD', 'name is required')
      return out
    }
    case 'agentSetup.get':
      assertOnlyKeys(payload, [])
      return {}
    case 'agentSetup.action': {
      assertOnlyKeys(payload, ['op', 'agents', 'mcpOnly', 'skillsOnly', 'enabled'])
      if (!['list', 'setup', 'remove', 'setAuto', 'autoNow'].includes(payload.op)) throw ipcErr('INVALID_PAYLOAD', 'Invalid agentSetup.action op')
      const out = { op: payload.op }
      if (payload.agents !== undefined) {
        if (!Array.isArray(payload.agents) || payload.agents.length > 32 || payload.agents.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(id))) throw ipcErr('INVALID_PAYLOAD', 'Invalid agents list')
        out.agents = [...new Set(payload.agents)]
      }
      for (const key of ['mcpOnly', 'skillsOnly', 'enabled']) {
        if (payload[key] !== undefined) {
          if (typeof payload[key] !== 'boolean') throw ipcErr('INVALID_PAYLOAD', `${key} must be boolean`)
          out[key] = payload[key]
        }
      }
      if (out.op === 'setAuto' && out.enabled === undefined) throw ipcErr('INVALID_PAYLOAD', 'enabled is required for setAuto')
      return out
    }
    case 'canvas.get':
      assertOnlyKeys(payload, [])
      return {}
    case 'canvas.action': {
      assertOnlyKeys(payload, ['op', 'enabled', 'owner', 'name', 'gadget', 'id'])
      if (!['setEnabled', 'closeUnpinned', 'closeAll', 'allowAgent', 'refuse', 'restore'].includes(payload.op)) throw ipcErr('INVALID_PAYLOAD', 'Invalid canvas.action op')
      const out = { op: payload.op }
      if (payload.enabled !== undefined) {
        if (typeof payload.enabled !== 'boolean') throw ipcErr('INVALID_PAYLOAD', 'enabled must be boolean')
        out.enabled = payload.enabled
      }
      if (out.op === 'setEnabled' && out.enabled === undefined) throw ipcErr('INVALID_PAYLOAD', 'enabled is required for setEnabled')
      for (const [key, max] of [['owner', 128], ['name', 64], ['gadget', 64], ['id', 64]]) {
        if (payload[key] !== undefined) {
          if (typeof payload[key] !== 'string' || !payload[key] || payload[key].length > max || /[\x00-\x1f\x7f]/.test(payload[key])) throw ipcErr('INVALID_PAYLOAD', `Invalid ${key}`)
          out[key] = payload[key]
        }
      }
      if ((out.op === 'allowAgent' || out.op === 'refuse') && !out.owner) throw ipcErr('INVALID_PAYLOAD', 'owner is required')
      return out
    }
    default:
      throw ipcErr('IPC_COMMAND_FORBIDDEN', `Command is not allowlisted: ${command}`)
  }
}

/**
 * Create the daemon-side dispatcher for the 34 WebView privilege bridge commands.
 */
export function createWebViewIpcDispatcher({
  settings,
  writeSettings,
  getStatus,
  askUpdate,
  getMcpPort = () => null,
  getPluginHost = () => null,
  getDriveEngine = () => null,
  browsers = null,
  agentSetup = null,
  canvas = null,
  openExternalUrl,
  apiRequest,
  openRemote,
  openFolder,
  openPrivacySettings,
  setToolPermissions,
  loginAccount,
  logoutAccount,
  initVault,
  readVaultItem,
  writeVaultItem,
  onCleanQuit,
  fetchPluginPackage = globalThis.fetch,
  pathsApi = { resolvePaths, migrateDirectory, detectLegacyStorageDirs },
  autostartApi = { getAutostart, setAutostart, requestCleanQuit },
} = {}) {
  let pairing = null
  const activePairing = () => pairing && ['starting', 'waiting'].includes(pairing.state)
  const pairingSnapshot = () => pairing ? {
    state: pairing.state,
    code: pairing.code || null,
    error: pairing.error || null,
  } : null

  return async function dispatch(command, rawPayload = {}) {
    const payload = validateIpcCommandPayload(command, rawPayload)
    switch (command) {
      case 'paths.get': {
        const p = pathsApi.resolvePaths()
        const activeDriveDir = settings?.driveDir || p.driveDir
        const legacyStorageCandidates = typeof pathsApi.detectLegacyStorageDirs === 'function'
          ? pathsApi.detectLegacyStorageDirs({ driveDir: activeDriveDir, dataDir: p.dataDir })
          : []
        return {
          installDir: p.installDir,
          dataDir: p.dataDir,
          driveDir: activeDriveDir,
          mode: p.mode,
          source: p.source,
          pointerPath: p.pointerPath ?? null,
          canMigrate: p.canMigrate !== false,
          legacyStorageCandidates,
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
        const st = typeof host.status === 'function'
          ? await host.status()
          : await host.owner({ action: 'status' })
        return { plugins: st.installed ?? st.plugins ?? [] }
      }
      case 'plugins.action': {
        const host = getPluginHost?.()
        if (!host) throw ipcErr('UNAVAILABLE', 'Plugin host unavailable')
        if (payload.action === 'install') {
          if (!payload.packageUrl) {
            return host.owner({ action: 'installCatalog', params: { id: payload.id } })
          }
          const bytes = await downloadPluginPackage(payload.packageUrl, fetchPluginPackage)
          let stagingBase
          try {
            const dataDir = pathsApi?.resolvePaths?.()?.dataDir
            stagingBase = dataDir ? join(dataDir, 'plugins', '.webview-staging') : join(tmpdir(), 'linxiq-webview-staging')
            mkdirSync(stagingBase, { recursive: true, mode: 0o700 })
          } catch {
            stagingBase = join(tmpdir(), 'linxiq-webview-staging')
            mkdirSync(stagingBase, { recursive: true, mode: 0o700 })
          }
          const staging = mkdtempSync(join(stagingBase, 'pkg-'))
          try {
            const sourceDir = join(staging, 'plugin.lxp')
            writeFileSync(sourceDir, bytes, { flag: 'wx', mode: 0o600 })
            const installed = await host.owner({ action: 'install', params: { sourceDir } })
            if (installed?.ok && installed.kept !== true) {
              await host.owner({ action: 'enable', params: { id: installed.id || payload.id } }).catch(() => {})
            }
            return installed
          } finally {
            rmSync(staging, { recursive: true, force: true })
          }
        }
        if (payload.action === 'uninstall') {
          return host.owner({ action: 'remove', params: { id: payload.id } })
        }
        return host.owner({
          action: payload.action,
          params: {
            id: payload.id,
            ...(payload.version ? { version: payload.version } : {}),
            ...(payload.channel ? { channel: payload.channel } : {}),
            ...(payload.clearData !== undefined ? { clearData: payload.clearData } : {}),
          },
        })
      }
      case 'plugins.settingsGet':
      case 'plugins.settingsPoll':
      case 'plugins.settingsSet': {
        const host = getPluginHost?.()
        if (!host || typeof host.owner !== 'function') throw ipcErr('UNAVAILABLE', 'Plugin settings host unavailable')
        // Event receivers shown on the page come from the daemon's real peer list, never from the page payload.
        const peersResult = await host.owner({ action: 'peers' }).catch(() => null)
        const peers = (Array.isArray(peersResult) ? peersResult : (Array.isArray(peersResult?.items) ? peersResult.items : []))
          .filter(item => item && typeof item.id === 'string' && item.id.length > 0)
          .slice(0, 256)
          .map(item => ({ id: item.id, name: typeof item.name === 'string' ? item.name : item.id }))
        const action = command === 'plugins.settingsSet' ? 'settingsSet' : 'settingsGet'
        return host.owner({
          action,
          params: action === 'settingsSet'
            ? { id: payload.id, change: payload.change, context: { peers } }
            : { id: payload.id, context: { peers } },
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
          deviceId: st.deviceId ?? null,
          server: st.server ?? null,
          mcpPort: getMcpPort?.() ?? null,
          platform: process.platform,
          problems: Array.isArray(st.problems) ? st.problems.filter(problem =>
            problem && typeof problem.id === 'string' && typeof problem.text === 'string' && typeof problem.fix === 'string'
          ).slice(0, 8).map(problem => ({ id: problem.id, text: problem.text, fix: problem.fix })) : [],
          update: sanitizeUpdateStatus(st.update),
          pairing: pairingSnapshot(),
        }
      }
      case 'daemon.update': {
        if (typeof askUpdate !== 'function') throw ipcErr('UNAVAILABLE', 'Update manager unavailable')
        return sanitizeUpdateStatus(await askUpdate(payload))
      }
      case 'auth.login': {
        if (typeof loginAccount !== 'function') throw ipcErr('UNAVAILABLE', 'Device authorization unavailable')
        const account = getStatus?.()?.account
        if (account) return { started: false, account }
        if (activePairing()) return { started: true, code: pairing.code || null }
        const current = { state: 'starting', code: '', error: '', controller: new AbortController() }
        pairing = current
        void Promise.resolve().then(() => loginAccount({
          signal: current.controller.signal,
          onCode: code => {
            if (pairing === current && !current.controller.signal.aborted) {
              current.code = code
              current.state = 'waiting'
            }
          },
        })).then(result => {
          if (pairing === current) {
            current.state = 'done'
            current.account = result?.account ?? null
          }
        }).catch(error => {
          if (pairing !== current) return
          current.state = current.controller.signal.aborted ? 'cancelled' : 'error'
          current.error = current.controller.signal.aborted ? '' : error?.message ?? String(error)
        })
        return { started: true }
      }
      case 'auth.cancel': {
        if (!activePairing()) return { cancelled: false }
        pairing.state = 'cancelled'
        pairing.controller.abort(new Error('已取消设备授权'))
        return { cancelled: true }
      }
      case 'auth.logout': {
        if (typeof logoutAccount !== 'function') throw ipcErr('UNAVAILABLE', 'Device logout unavailable')
        if (activePairing()) pairing.controller.abort(new Error('已取消设备授权'))
        await logoutAccount()
        pairing = null
        return { ok: true }
      }
      case 'vault.init': {
        if (typeof initVault !== 'function') throw ipcErr('UNAVAILABLE', 'Local vault unavailable')
        return initVault()
      }
      case 'vault.read': {
        if (typeof readVaultItem !== 'function') throw ipcErr('UNAVAILABLE', 'Local vault unavailable')
        return readVaultItem(payload.id)
      }
      case 'vault.put': {
        if (typeof writeVaultItem !== 'function') throw ipcErr('UNAVAILABLE', 'Local vault unavailable')
        // Plaintext is accepted only by this isolated local command. AccountVault encrypts it
        // before its API client can send anything to the server.
        return writeVaultItem(payload)
      }
      case 'shell.openExternal': {
        if (typeof openExternalUrl !== 'function') throw ipcErr('UNAVAILABLE', 'External opener unavailable')
        await openExternalUrl(payload.url)
        return { opened: true, url: payload.url }
      }
      case 'system.openPrivacySettings': {
        if (typeof openPrivacySettings !== 'function') throw ipcErr('UNAVAILABLE', 'Privacy settings opener unavailable')
        await openPrivacySettings(payload.pane)
        return { opened: true }
      }
      case 'system.setToolPermissions': {
        if (typeof setToolPermissions !== 'function') throw ipcErr('UNAVAILABLE', 'Tool permission manager unavailable')
        return setToolPermissions(payload)
      }
      case 'api.request': {
        if (typeof apiRequest !== 'function') throw ipcErr('UNAVAILABLE', 'Device API bridge unavailable')
        return apiRequest(payload)
      }
      case 'native.openRemote': {
        if (typeof openRemote !== 'function') throw ipcErr('UNAVAILABLE', 'Native remote opener unavailable')
        await openRemote(payload)
        return { launched: true }
      }
      case 'native.openFolder': {
        if (typeof openFolder !== 'function') throw ipcErr('UNAVAILABLE', 'Local folder opener unavailable')
        await openFolder(payload.target)
        return { opened: true }
      }
      case 'browsers.list':
        if (!browsers?.list) throw ipcErr('UNAVAILABLE', 'Browser service unavailable')
        return browsers.list()
      case 'browsers.action':
        if (!browsers?.action) throw ipcErr('UNAVAILABLE', 'Browser service unavailable')
        return browsers.action(payload)
      case 'agentSetup.get':
        if (!agentSetup?.get) throw ipcErr('UNAVAILABLE', 'Agent onboarding unavailable')
        return agentSetup.get()
      case 'agentSetup.action':
        if (!agentSetup?.action) throw ipcErr('UNAVAILABLE', 'Agent onboarding unavailable')
        return agentSetup.action(payload)
      case 'canvas.get':
        if (!canvas?.get) throw ipcErr('UNAVAILABLE', 'Canvas unavailable')
        return canvas.get()
      case 'canvas.action':
        if (!canvas?.action) throw ipcErr('UNAVAILABLE', 'Canvas unavailable')
        return canvas.action(payload)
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
    candidates.push(join(installDir, exe))
    if (process.platform === 'darwin') {
      // The bundled runtime and WebUI live in Contents/Resources; native executables live in Contents/MacOS.
      candidates.push(join(installDir, '..', 'MacOS', exe))
    }
    candidates.push(join(import.meta.dirname, exe))
    if (process.platform === 'darwin') candidates.push(join(import.meta.dirname, '..', 'MacOS', exe))
    candidates.push(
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
      send({ type: 'focus', path: safePath })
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
          ...(Number.isInteger(err?.status) ? { status: err.status } : {}),
          ...(err?.details && typeof err.details === 'object' ? { details: err.details } : {}),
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
