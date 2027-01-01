/**
 * Unified path & lightweight install-pointer discovery for Linxiq 1.0 (M3.2, cures P0-2).
 *
 * Discovery priority (shared by linxiqd, CLI, MCP bridge, tray, service, WebView shell):
 *   1. Explicit env var LINXIQ_HOME
 *   2. System lightweight install pointer:
 *      - Windows: HKLM\SOFTWARE\Linxiq -> HKCU\SOFTWARE\Linxiq -> <installDir>\install.json
 *      - macOS / Linux: /etc/linxiq/install.json -> ~/.config/linxiq/install.json -> <installDir>/install.json
 *   3. Platform default data directory:
 *      - Windows: %LOCALAPPDATA%\linxiq
 *      - macOS / Linux: $XDG_STATE_HOME/linxiq or ~/.local/share/linxiq
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, parse as parsePath, resolve } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'

export const DEFAULT_DRIVE_DIR_NAME = 'LinxiqDrive'
export const LEGACY_STORAGE_DIR_NAME = 'LinxiqStorage'
export const POINTER_REG_KEY_HKLM = 'HKLM\\SOFTWARE\\Linxiq'
export const POINTER_REG_KEY_HKCU = 'HKCU\\SOFTWARE\\Linxiq'
export const UNIX_SYSTEM_POINTER = '/etc/linxiq/install.json'
export const INSTALL_MODES = Object.freeze(['service', 'user', 'headless'])

const VALID_PATH_CTRL = /[\u0000-\u001f\u007f]/

function normalizePathValue(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed || VALID_PATH_CTRL.test(trimmed)) return ''
  return trimmed
}

export function defaultDataDir({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (platform === 'win32') {
    const base = normalizePathValue(env.LOCALAPPDATA) || join(home, 'AppData', 'Local')
    return join(base, 'linxiq')
  }
  const base = normalizePathValue(env.XDG_STATE_HOME) || join(home, '.local', 'share')
  return join(base, 'linxiq')
}

export function defaultInstallDir({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (platform === 'win32') {
    const pf = normalizePathValue(env.ProgramFiles) || 'C:\\Program Files'
    return join(pf, 'linxiq')
  }
  if (platform === 'darwin') return '/Applications/Linxiq.app/Contents/Resources'
  return join(home, '.local', 'lib', 'linxiq')
}

export function defaultDriveDir({ home = homedir() } = {}) {
  return join(home, DEFAULT_DRIVE_DIR_NAME)
}

export function unixUserPointerPath({ env = process.env, home = homedir() } = {}) {
  const base = normalizePathValue(env.XDG_CONFIG_HOME) || join(home, '.config')
  return join(base, 'linxiq', 'install.json')
}

function parseRegQueryOutput(stdout) {
  const result = {}
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const match = /^\s+([A-Za-z0-9_]+)\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/.exec(rawLine)
    if (match) result[match[1]] = match[2].trim()
  }
  return Object.keys(result).length ? result : null
}

/** Default Windows registry reader using reg.exe (zero native addons). */
export function defaultReadRegistry(keyPath) {
  if (process.platform !== 'win32') return null
  try {
    const stdout = execFileSync('reg.exe', ['query', keyPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 5_000,
    })
    return parseRegQueryOutput(stdout)
  } catch {
    return null
  }
}

/** Default Windows registry writer using reg.exe (zero native addons). */
export function defaultWriteRegistry(keyPath, values) {
  if (process.platform !== 'win32') return false
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined || value === null || value === '') continue
    execFileSync('reg.exe', ['add', keyPath, '/v', name, '/t', 'REG_SZ', '/d', String(value), '/f'], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      timeout: 5_000,
    })
  }
  return true
}

function readJsonFile(filePath) {
  try {
    if (!filePath || !existsSync(filePath)) return null
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function parsePointerRecord(raw, pointerPath, scope) {
  if (!raw || typeof raw !== 'object') return null
  const installDir = normalizePathValue(raw.installDir ?? raw.InstallDir)
  const dataDir = normalizePathValue(raw.dataDir ?? raw.DataDir)
  const driveDir = normalizePathValue(raw.driveDir ?? raw.DriveDir)
  const rawMode = String(raw.mode ?? raw.Mode ?? '').trim().toLowerCase()
  const mode = INSTALL_MODES.includes(rawMode) ? rawMode : (scope === 'machine' ? 'service' : 'user')
  if (!installDir && !dataDir && !driveDir) return null
  return {
    installDir: installDir || undefined,
    dataDir: dataDir || undefined,
    driveDir: driveDir || undefined,
    mode,
    pointerPath,
    scope,
  }
}

/**
 * Reads the lightweight install pointer according to platform rules.
 * Never falls back to hardcoded %ProgramData%\linxiq unless explicitly recorded in the pointer.
 */
export function readInstallPointer({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  exeDir,
  readRegistry = defaultReadRegistry,
  systemPointerPath = UNIX_SYSTEM_POINTER,
  userPointerPath,
} = {}) {
  const candidates = []
  if (platform === 'win32') {
    const hklm = readRegistry(POINTER_REG_KEY_HKLM)
    const parsedHklm = parsePointerRecord(hklm, POINTER_REG_KEY_HKLM, 'machine')
    if (parsedHklm) return parsedHklm

    const hkcu = readRegistry(POINTER_REG_KEY_HKCU)
    const parsedHkcu = parsePointerRecord(hkcu, POINTER_REG_KEY_HKCU, 'user')
    if (parsedHkcu) return parsedHkcu

    if (exeDir) candidates.push([join(exeDir, 'install.json'), 'install-mirror'])
  } else {
    candidates.push([systemPointerPath, 'machine'])
    candidates.push([userPointerPath ?? unixUserPointerPath({ env, home }), 'user'])
    if (exeDir) candidates.push([join(exeDir, 'install.json'), 'install-mirror'])
  }

  for (const [filePath, scope] of candidates) {
    const parsed = parsePointerRecord(readJsonFile(filePath), filePath, scope)
    if (parsed) return parsed
  }
  return null
}

/**
 * Resolves the single authoritative installDir, dataDir, driveDir and mode for this machine.
 */
export function resolvePaths({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  exeDir = process.argv[1] ? dirname(resolve(process.argv[1])) : undefined,
  readRegistry = defaultReadRegistry,
  systemPointerPath = UNIX_SYSTEM_POINTER,
  userPointerPath,
} = {}) {
  const pointer = readInstallPointer({
    platform,
    env,
    home,
    exeDir,
    readRegistry,
    systemPointerPath,
    userPointerPath,
  })

  const envHome = normalizePathValue(env.LINXIQ_HOME)
  const envInstall = normalizePathValue(env.LINXIQ_INSTALL_DIR)
  const envDrive = normalizePathValue(env.LINXIQ_DRIVE_DIR)
  const envMode = String(env.LINXIQ_MODE ?? '').trim().toLowerCase()

  let dataDir
  let source
  if (envHome) {
    dataDir = resolve(envHome)
    source = 'env'
  } else if (pointer?.dataDir) {
    dataDir = resolve(pointer.dataDir)
    source = 'pointer'
  } else {
    dataDir = defaultDataDir({ platform, env, home })
    source = 'default'
  }

  const installDir = envInstall
    ? resolve(envInstall)
    : pointer?.installDir
      ? resolve(pointer.installDir)
      : exeDir || defaultInstallDir({ platform, env, home })

  const settings = readJsonFile(join(dataDir, 'settings.json'))
  const settingsDrive = normalizePathValue(settings?.driveDir)
  const driveDir = envDrive
    ? resolve(envDrive)
    : settingsDrive
      ? resolve(settingsDrive)
      : pointer?.driveDir
        ? resolve(pointer.driveDir)
        : defaultDriveDir({ home })

  const mode = INSTALL_MODES.includes(envMode)
    ? envMode
    : envMode === 'service-user'
      ? 'service'
      : pointer?.mode ?? 'user'

  return {
    installDir,
    dataDir,
    driveDir,
    mode,
    source,
    pointerPath: pointer?.pointerPath ?? null,
    scope: pointer?.scope ?? null,
    canMigrate: !envHome,
  }
}

/**
 * Validates that a candidate custom directory path is safe (absolute, non-root, no control chars, not a symlink).
 */
export function validateTargetDirectory(candidate, { platform = process.platform } = {}) {
  const raw = normalizePathValue(candidate)
  if (!raw) throw Object.assign(new Error('目录路径不能为空'), { code: 'INVALID_PATH' })
  if (raw.startsWith('\\\\') || raw.startsWith('//')) {
    throw Object.assign(new Error('不允许使用网络共享或设备命名空间路径'), { code: 'INVALID_PATH' })
  }
  const winDrive = /^[A-Za-z]:[\\/]/.test(raw)
  const abs = platform === 'win32' ? winDrive : (winDrive || isAbsolute(raw))
  if (!abs) throw Object.assign(new Error('请选择本机绝对路径'), { code: 'INVALID_PATH' })
  if (raw.split(/[\\/]/).some(seg => seg === '..' || seg === '.')) {
    throw Object.assign(new Error('目录路径不能包含相对跳转 (. 或 ..)'), { code: 'INVALID_PATH' })
  }
  if (/^[A-Za-z]:[\\/]*$/.test(raw) || raw === '/') {
    throw Object.assign(new Error('不能直接使用磁盘根目录'), { code: 'INVALID_PATH' })
  }
  const normalized = resolve(raw)
  const parsed = parsePath(normalized)
  if (parsed.root === normalized) {
    throw Object.assign(new Error('不能直接使用磁盘根目录'), { code: 'INVALID_PATH' })
  }
  if (existsSync(normalized)) {
    const stat = lstatSync(normalized)
    if (stat.isSymbolicLink()) {
      throw Object.assign(new Error('目标路径不能是符号链接'), { code: 'INVALID_PATH' })
    }
    if (!stat.isDirectory()) {
      throw Object.assign(new Error('目标路径已存在且不是目录'), { code: 'INVALID_PATH' })
    }
  }
  return normalized
}

const LEGACY_IGNORE_NAMES = new Set(['.linxiq', '.git', '.DS_Store', 'Thumbs.db', 'desktop.ini', '.linxiq-objects'])

function sameResolvedPath(a, b, platform = process.platform) {
  const pa = resolve(String(a ?? ''))
  const pb = resolve(String(b ?? ''))
  return platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb
}

function summarizeDirectoryBounded(dirPath, { maxEntries = 400, maxDepth = 2 } = {}) {
  let itemCount = 0
  let fileCount = 0
  let estimatedBytes = 0
  let hasLargeFiles = false
  let truncatedScan = false
  const sampleNames = []

  function scan(current, depth) {
    let entries
    try { entries = readdirSync(current, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      if (LEGACY_IGNORE_NAMES.has(ent.name)) continue
      if (depth === 0) {
        itemCount += 1
        if (sampleNames.length < 6) sampleNames.push(ent.name)
      }
      if (fileCount >= maxEntries) {
        truncatedScan = true
        continue
      }
      const full = join(current, ent.name)
      if (ent.isSymbolicLink()) continue
      if (ent.isFile()) {
        fileCount += 1
        try {
          const size = statSync(full).size
          estimatedBytes += size
          if (size >= 50 * 1024 * 1024) hasLargeFiles = true
        } catch { /* ignore */ }
      } else if (ent.isDirectory() && depth < maxDepth) {
        scan(full, depth + 1)
      }
    }
  }

  scan(dirPath, 0)
  return { itemCount, fileCount, estimatedBytes, hasLargeFiles, truncatedScan, sampleNames }
}

/**
 * Detects legacy 0.10.x shared storage directories (e.g. `D:\LinxiqStorage` or `~/LinxiqStorage`)
 * that are distinct from the active 1.0 `driveDir` so desktop UI can offer one-click unification
 * instead of silently stranding the user in a split dual-drive workspace.
 */
export function detectLegacyStorageDirs({
  driveDir,
  dataDir,
  home = homedir(),
  platform = process.platform,
  extraCandidates = [],
} = {}) {
  const settings = dataDir ? readJsonFile(join(dataDir, 'settings.json')) : null
  const dismissed = new Set(
    (Array.isArray(settings?.dismissedLegacyStorageDirs) ? settings.dismissedLegacyStorageDirs : [])
      .map(p => (platform === 'win32' ? resolve(String(p)).toLowerCase() : resolve(String(p)))),
  )

  const rawCandidates = []
  const pushCandidate = p => {
    const clean = normalizePathValue(p)
    if (clean) rawCandidates.push(resolve(clean))
  }

  // Recorded legacy settings pointers (0.10.x)
  pushCandidate(settings?.storageDir)
  pushCandidate(settings?.storage?.dir)
  pushCandidate(settings?.workspaceDir)
  if (dataDir) {
    const legacyStorageJson = readJsonFile(join(dataDir, 'storage.json'))
    pushCandidate(legacyStorageJson?.dir)
    pushCandidate(legacyStorageJson?.root)
  }

  // Well-known default 0.10.x paths
  pushCandidate(join(home, LEGACY_STORAGE_DIR_NAME))
  if (platform === 'win32') {
    for (const anchor of [driveDir, dataDir]) {
      if (typeof anchor === 'string' && /^[A-Za-z]:[\\/]/.test(anchor)) {
        pushCandidate(`${anchor.slice(0, 2)}\\${LEGACY_STORAGE_DIR_NAME}`)
      }
    }
    pushCandidate(`D:\\${LEGACY_STORAGE_DIR_NAME}`)
    pushCandidate(`C:\\${LEGACY_STORAGE_DIR_NAME}`)
  }
  for (const extra of extraCandidates ?? []) pushCandidate(extra)

  const seen = new Set()
  const found = []
  for (const candidate of rawCandidates) {
    const dedupeKey = platform === 'win32' ? candidate.toLowerCase() : candidate
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    if (driveDir && sameResolvedPath(candidate, driveDir, platform)) continue
    if (dataDir && sameResolvedPath(candidate, dataDir, platform)) continue
    if (dismissed.has(dedupeKey)) continue
    try {
      if (!existsSync(candidate)) continue
      const st = lstatSync(candidate)
      if (!st.isDirectory() || st.isSymbolicLink()) continue
      const summary = summarizeDirectoryBounded(candidate)
      if (summary.itemCount === 0 && summary.fileCount === 0) continue
      found.push({ path: candidate, ...summary })
    } catch { /* ignore unreadable path */ }
  }
  return found
}

export function dismissLegacyStorageDir({ dataDir, legacyPath, platform = process.platform } = {}) {
  if (!dataDir || !legacyPath) return { ok: false }
  const normalized = validateTargetDirectory(legacyPath, { platform })
  const settingsPath = join(dataDir, 'settings.json')
  const settings = readJsonFile(settingsPath) ?? {}
  const prev = Array.isArray(settings.dismissedLegacyStorageDirs) ? settings.dismissedLegacyStorageDirs : []
  const exists = prev.some(p => sameResolvedPath(p, normalized, platform))
  if (!exists) {
    settings.dismissedLegacyStorageDirs = [...prev, normalized]
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    writeFileAtomic(settingsPath, JSON.stringify(settings, null, 2) + '\n', 0o600)
  }
  return { ok: true, dismissed: normalized }
}

/**
 * Writes the lightweight install pointer (registry on Windows + install.json mirror, or install.json on Unix).
 */
export function writeInstallPointer({
  installDir,
  dataDir,
  driveDir,
  mode = 'user',
  scope = mode === 'service' ? 'machine' : 'user',
  platform = process.platform,
  env = process.env,
  home = homedir(),
  writeRegistry = defaultWriteRegistry,
  systemPointerPath = UNIX_SYSTEM_POINTER,
  userPointerPath,
} = {}) {
  const checkedInstall = validateTargetDirectory(installDir, { platform })
  const checkedData = validateTargetDirectory(dataDir, { platform })
  const checkedDrive = driveDir ? validateTargetDirectory(driveDir, { platform }) : undefined
  const normalizedMode = INSTALL_MODES.includes(mode) ? mode : 'user'
  const payload = {
    version: 1,
    installDir: checkedInstall,
    dataDir: checkedData,
    ...(checkedDrive ? { driveDir: checkedDrive } : {}),
    mode: normalizedMode,
    updatedAt: new Date().toISOString(),
  }

  let pointerPath
  if (platform === 'win32') {
    const regKey = scope === 'machine' ? POINTER_REG_KEY_HKLM : POINTER_REG_KEY_HKCU
    writeRegistry(regKey, {
      InstallDir: checkedInstall,
      DataDir: checkedData,
      ...(checkedDrive ? { DriveDir: checkedDrive } : {}),
      Mode: normalizedMode,
    })
    pointerPath = regKey
  } else {
    pointerPath = scope === 'machine' ? systemPointerPath : (userPointerPath ?? unixUserPointerPath({ env, home }))
    mkdirSync(dirname(pointerPath), { recursive: true, mode: 0o755 })
    writeFileAtomic(pointerPath, JSON.stringify(payload, null, 2) + '\n', scope === 'machine' ? 0o644 : 0o600)
  }

  // Always write read-only mirror beside installDir when writable.
  try {
    mkdirSync(checkedInstall, { recursive: true })
    writeFileAtomic(join(checkedInstall, 'install.json'), JSON.stringify(payload, null, 2) + '\n', 0o644)
  } catch {
    // Non-fatal if installDir is read-only under non-elevated user.
  }
  return { pointerPath, payload }
}

/**
 * Safely migrates dataDir or driveDir to a new absolute path, preserving existing data and updating pointer/settings.
 */
export function migrateDirectory({
  target,
  newPath,
  mode = 'copy',
  currentPaths = resolvePaths(),
  platform = process.platform,
  env = process.env,
  home = homedir(),
  writeRegistry = defaultWriteRegistry,
  systemPointerPath = UNIX_SYSTEM_POINTER,
  userPointerPath,
} = {}) {
  if (!['dataDir', 'driveDir'].includes(target)) {
    throw Object.assign(new Error('迁移目标仅支持 dataDir 或 driveDir'), { code: 'INVALID_TARGET' })
  }
  const migrateMode = mode === 'switch' ? 'switch' : 'copy'
  const destination = validateTargetDirectory(newPath, { platform })
  const source = currentPaths[target]
  if (sameResolvedPath(source, destination, platform)) {
    return { ok: true, target, mode: migrateMode, migratedFrom: source, migratedTo: destination, requiresRestart: false }
  }
  const sourceNorm = resolve(source)
  if (destination.startsWith(sourceNorm + (platform === 'win32' ? '\\' : '/'))) {
    throw Object.assign(new Error('目标目录不能位于原目录内部'), { code: 'INVALID_PATH' })
  }

  mkdirSync(destination, { recursive: true, mode: 0o700 })
  if (migrateMode === 'copy' && existsSync(sourceNorm)) {
    cpSync(sourceNorm, destination, { recursive: true, force: false, errorOnExist: false })
  }

  const nextDataDir = target === 'dataDir' ? destination : currentPaths.dataDir
  const nextDriveDir = target === 'driveDir' ? destination : currentPaths.driveDir

  // Persist driveDir inside settings.json of the active dataDir
  const settingsPath = join(nextDataDir, 'settings.json')
  const settings = readJsonFile(settingsPath) ?? {}
  if (target === 'driveDir') settings.driveDir = nextDriveDir
  mkdirSync(nextDataDir, { recursive: true, mode: 0o700 })
  writeFileAtomic(settingsPath, JSON.stringify(settings, null, 2) + '\n', 0o600)

  // Update lightweight install pointer
  writeInstallPointer({
    installDir: currentPaths.installDir,
    dataDir: nextDataDir,
    driveDir: nextDriveDir,
    mode: currentPaths.mode,
    scope: currentPaths.scope === 'machine' ? 'machine' : 'user',
    platform,
    env,
    home,
    writeRegistry,
    systemPointerPath,
    userPointerPath,
  })

  return {
    ok: true,
    target,
    mode: migrateMode,
    migratedFrom: sourceNorm,
    migratedTo: destination,
    requiresRestart: true,
  }
}

export const gatewayFile = dataDir => join(dataDir, 'gateway.json')
export const cleanQuitFlag = dataDir => join(dataDir, 'clean-quit.flag')
// Separate from the service's flag: the service may clear its own marker before
// the interactive tray polls again. Only the tray consumes this one.
export const trayQuitFlag = dataDir => join(dataDir, 'tray-quit.flag')
export const controlFile = dataDir => join(dataDir, 'control.json')

export function clearCleanQuitFlag(dataDir) {
  try { rmSync(cleanQuitFlag(dataDir), { force: true }) } catch { /* ignore */ }
}
