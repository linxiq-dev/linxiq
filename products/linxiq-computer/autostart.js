/**
 * Cross-platform autostart toggle & clean-quit coordination (M3.2, cures P0-2).
 *
 * - Windows service mode: `off` switches service startup type to `demand` (Manual) and removes HKCU Run key;
 *   `on` switches service startup type back to `auto`. Clean quit writes `clean-quit.flag` and issues graceful
 *   stop so Windows SCM failure recovery NEVER auto-restarts it.
 * - Windows user mode: manages HKCU\Software\Microsoft\Windows\CurrentVersion\Run\Linxiq.
 * - macOS: manages ~/Library/LaunchAgents/com.linxiq.agent.plist via launchctl.
 * - Linux: manages systemd user/system unit `linxiq.service` via systemctl.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { cleanQuitFlag, trayQuitFlag, resolvePaths } from './paths.js'

export const WINDOWS_SERVICE_NAME = 'Linxiq'
export const WINDOWS_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
export const WINDOWS_RUN_VALUE = 'Linxiq'
export const MACOS_LAUNCH_LABEL = 'com.linxiq.agent'
export const LINUX_SYSTEMD_UNIT = 'linxiq.service'

function defaultExec(command, args) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: 15_000,
  })
}

function readSettingsJson(dataDir) {
  try {
    return JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'))
  } catch {
    return {}
  }
}

function writeAutostartSetting(dataDir, enabled) {
  if (!dataDir) return
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const current = readSettingsJson(dataDir)
  writeFileAtomic(
    join(dataDir, 'settings.json'),
    JSON.stringify({ ...current, autostart: Boolean(enabled) }, null, 2) + '\n',
    0o600,
  )
}

function macPlistPath(home) {
  return join(home, 'Library', 'LaunchAgents', `${MACOS_LAUNCH_LABEL}.plist`)
}

function renderMacPlist({ installDir, dataDir, enabled }) {
  const program = join(installDir, 'linxiq-tray')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MACOS_LAUNCH_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${program}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>LINXIQ_HOME</key>
    <string>${dataDir}</string>
  </dict>
  <key>RunAtLoad</key>
  <${enabled ? 'true' : 'false'}/>
  <key>KeepAlive</key>
  <false/>
</dict>
</plist>
`
}

export function getAutostart({
  platform = process.platform,
  mode,
  dataDir,
  home = homedir(),
  exec = defaultExec,
} = {}) {
  const paths = dataDir && mode ? { dataDir, mode } : resolvePaths({ platform, home })
  const effectiveMode = mode ?? paths.mode
  const effectiveDataDir = dataDir ?? paths.dataDir

  if (platform === 'win32') {
    if (effectiveMode === 'service') {
      try {
        const out = String(exec('sc.exe', ['qc', WINDOWS_SERVICE_NAME]) ?? '')
        const isAuto = /START_TYPE\s*:\s*2\b|AUTO_START/i.test(out)
        return { enabled: isAuto, supported: true, mode: 'service' }
      } catch {
        const saved = readSettingsJson(effectiveDataDir)
        return { enabled: saved.autostart === true, supported: true, mode: 'service' }
      }
    }
    try {
      const out = String(exec('reg.exe', ['query', WINDOWS_RUN_KEY, '/v', WINDOWS_RUN_VALUE]) ?? '')
      return { enabled: out.includes(WINDOWS_RUN_VALUE), supported: true, mode: 'user' }
    } catch {
      return { enabled: false, supported: true, mode: 'user' }
    }
  }

  if (platform === 'darwin') {
    const plist = macPlistPath(home)
    if (existsSync(plist)) {
      const content = readFileSync(plist, 'utf8')
      const enabled = /<key>RunAtLoad<\/key>\s*<true\/>/i.test(content)
      return { enabled, supported: true, mode: 'launchd' }
    }
    return { enabled: false, supported: true, mode: 'launchd' }
  }

  if (platform === 'linux') {
    const unavailablePattern = /System has not been booted with systemd|Failed to connect to bus|System is offline|Failed to get unit file state.*Transport endpoint|No medium found|\boffline\b/i
    const probeSystemdScope = (flags, modeLabel) => {
      // `systemctl is-enabled` reads unit symlinks from disk without contacting the bus, so probe
      // `is-system-running` first to detect containers/VMs where systemd (or user systemd) is offline.
      try {
        const state = String(exec('systemctl', [...flags, 'is-system-running']) ?? '').trim()
        if (/^offline$/i.test(state)) return { available: false }
      } catch (err) {
        const stateOut = String(err?.stdout ?? '').trim()
        const detail = `${stateOut}\n${err?.stderr ?? ''}\n${err?.message ?? ''}`
        // `degraded` / `starting` / `initializing` / `maintenance` exit non-zero yet systemd IS live.
        const liveState = /^(running|degraded|starting|initializing|maintenance)$/i.test(stateOut)
        if (!liveState && (err?.code === 'ENOENT' || unavailablePattern.test(detail))) {
          return { available: false }
        }
      }
      try {
        const out = String(exec('systemctl', [...flags, 'is-enabled', LINUX_SYSTEMD_UNIT]) ?? '').trim()
        return { available: true, result: { enabled: out === 'enabled', supported: true, mode: modeLabel } }
      } catch (err) {
        const detail = `${err?.stdout ?? ''}\n${err?.stderr ?? ''}\n${err?.message ?? ''}`
        if (err?.code === 'ENOENT' || unavailablePattern.test(detail)) return { available: false }
        const notFound = /No such file or directory|not-found|could not be found/i.test(detail)
        return { available: true, notFound, result: { enabled: false, supported: true, mode: modeLabel } }
      }
    }

    if (effectiveMode === 'service') {
      const sys = probeSystemdScope([], 'systemd')
      return sys.available ? sys.result : { enabled: false, supported: false, mode: 'systemd', reason: 'systemd unavailable' }
    }

    const userScope = probeSystemdScope(['--user'], 'systemd')
    if (userScope.available) return userScope.result

    // Headless Linux servers often run a system-level /etc/systemd/system/linxiq.service without user D-Bus.
    const sysFallback = probeSystemdScope([], 'systemd-system')
    if (sysFallback.available && !sysFallback.notFound) return sysFallback.result
    return { enabled: false, supported: false, mode: 'systemd', reason: 'systemd unavailable' }
  }

  return { enabled: false, supported: false, mode: effectiveMode }
}

export function setAutostart(enabled, {
  platform = process.platform,
  mode,
  installDir,
  dataDir,
  home = homedir(),
  exec = defaultExec,
} = {}) {
  const flag = Boolean(enabled)
  const resolved = resolvePaths({ platform, home })
  const effectiveMode = mode ?? resolved.mode
  const effectiveInstallDir = installDir ?? resolved.installDir
  const effectiveDataDir = dataDir ?? resolved.dataDir

  if (platform === 'win32') {
    if (effectiveMode === 'service') {
      exec('sc.exe', ['config', WINDOWS_SERVICE_NAME, 'start=', flag ? 'auto' : 'demand'])
      // Always clear legacy HKCU Run entry when disabling (or to avoid double launch in service mode)
      if (!flag) {
        try { exec('reg.exe', ['delete', WINDOWS_RUN_KEY, '/v', WINDOWS_RUN_VALUE, '/f']) } catch { /* may not exist */ }
      }
      writeAutostartSetting(effectiveDataDir, flag)
      return { enabled: flag, supported: true, mode: 'service' }
    }

    if (flag) {
      const launcher = `"${join(effectiveInstallDir, 'linxiq-tray.exe')}"`
      exec('reg.exe', ['add', WINDOWS_RUN_KEY, '/v', WINDOWS_RUN_VALUE, '/t', 'REG_SZ', '/d', launcher, '/f'])
    } else {
      try { exec('reg.exe', ['delete', WINDOWS_RUN_KEY, '/v', WINDOWS_RUN_VALUE, '/f']) } catch { /* not set */ }
    }
    writeAutostartSetting(effectiveDataDir, flag)
    return { enabled: flag, supported: true, mode: 'user' }
  }

  if (platform === 'darwin') {
    const plist = macPlistPath(home)
    if (flag) {
      mkdirSync(dirname(plist), { recursive: true, mode: 0o755 })
      writeFileAtomic(plist, renderMacPlist({ installDir: effectiveInstallDir, dataDir: effectiveDataDir, enabled: true }), 0o644)
      try { exec('launchctl', ['load', '-w', plist]) } catch { /* may already be loaded */ }
    } else {
      if (existsSync(plist)) {
        try { exec('launchctl', ['unload', '-w', plist]) } catch { /* ignore */ }
        rmSync(plist, { force: true })
      }
    }
    writeAutostartSetting(effectiveDataDir, flag)
    return { enabled: flag, supported: true, mode: 'launchd' }
  }

  if (platform === 'linux') {
    const baseArgs = effectiveMode === 'service' ? [] : ['--user']
    exec('systemctl', [...baseArgs, flag ? 'enable' : 'disable', LINUX_SYSTEMD_UNIT])
    writeAutostartSetting(effectiveDataDir, flag)
    return { enabled: flag, supported: true, mode: 'systemd' }
  }

  return { enabled: false, supported: false, mode: effectiveMode }
}

/**
 * Clean quit: stops daemon (and service on Windows/Linux) gracefully without triggering failure auto-restart.
 */
export async function requestCleanQuit({
  dataDir,
  mode,
  platform = process.platform,
  home = homedir(),
  exec = defaultExec,
  stopDaemon,
} = {}) {
  const resolved = dataDir && mode ? { dataDir, mode } : resolvePaths({ platform, home })
  const effectiveDataDir = dataDir ?? resolved.dataDir
  const effectiveMode = mode ?? resolved.mode
  const flagPath = cleanQuitFlag(effectiveDataDir)

  mkdirSync(effectiveDataDir, { recursive: true, mode: 0o700 })
  const payload = JSON.stringify({ requestedAt: Date.now(), pid: process.pid, reason: 'clean-quit' }) + '\n'
  writeFileAtomic(flagPath, payload, 0o600)
  writeFileAtomic(trayQuitFlag(effectiveDataDir), payload, 0o600)

  if (typeof stopDaemon === 'function') {
    await Promise.resolve(stopDaemon()).catch(() => {})
  }

  if (platform === 'win32' && effectiveMode === 'service') {
    try { exec('sc.exe', ['stop', WINDOWS_SERVICE_NAME]) } catch { /* already stopped or non-admin */ }
  } else if (platform === 'linux' && effectiveMode === 'service') {
    try { exec('systemctl', ['stop', LINUX_SYSTEMD_UNIT]) } catch { /* ignore */ }
  } else if (platform === 'darwin') {
    const plist = macPlistPath(home)
    if (existsSync(plist)) {
      try { exec('launchctl', ['stop', MACOS_LAUNCH_LABEL]) } catch { /* ignore */ }
    }
  }

  return { quitting: true, mode: effectiveMode, cleanQuitFlag: flagPath }
}
