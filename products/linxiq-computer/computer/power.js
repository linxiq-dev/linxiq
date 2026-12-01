/**
 * Lock, sign out, restart, shut down or put this computer to sleep: the remote window's 电脑 menu, for the person who
 * controls this screen from it (screen-host.js checks that). Locking and signing out act on the person's own session
 * (a service install starts them there); restarting, shutting down and sleep are the computer's (a service install
 * does them itself, as SYSTEM). Restart and shut down let the open programs ask to save their work, as when the
 * person does it here.
 */
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { desktopSpawn } from '../../../core/shared/desktop-spawn.js'

/** What this computer can do, in the order the menu shows them. */
export function powerActions(platform = process.platform) {
  if (platform === 'win32') return ['lock', 'logoff', 'restart', 'shutdown', 'sleep']
  if (platform === 'darwin') return ['lock', 'sleep']
  if (platform === 'linux') return ['lock', 'restart', 'shutdown', 'sleep']
  return []
}

const system32 = file => join(process.env.SystemRoot || 'C:\\Windows', 'System32', file)

function commandFor(action, platform) {
  if (platform === 'win32') {
    return {
      lock: { file: system32('rundll32.exe'), args: ['user32.dll,LockWorkStation'], desktop: true },
      logoff: { file: system32('shutdown.exe'), args: ['/l'], desktop: true },
      restart: { file: system32('shutdown.exe'), args: ['/r', '/t', '0'] },
      shutdown: { file: system32('shutdown.exe'), args: ['/s', '/t', '0'] },
      sleep: { file: system32(join('WindowsPowerShell', 'v1.0', 'powershell.exe')), args: ['-NoProfile', '-NonInteractive', '-Command', 'Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.Application]::SetSuspendState([System.Windows.Forms.PowerState]::Suspend, $false, $false)'] },
    }[action]
  }
  // macOS: turning the display off locks it (when the password is asked right after sleep, the default).
  if (platform === 'darwin') return { lock: { file: '/usr/bin/pmset', args: ['displaysleepnow'] }, sleep: { file: '/usr/bin/pmset', args: ['sleepnow'] } }[action]
  if (platform === 'linux') return { lock: { file: 'loginctl', args: ['lock-session'] }, restart: { file: 'systemctl', args: ['reboot'] }, shutdown: { file: 'systemctl', args: ['poweroff'] }, sleep: { file: 'systemctl', args: ['suspend'] } }[action]
  return undefined
}

/**
 * Do it shortly after answering (`delayMs`), so the reply reaches the remote window before the connection goes. Throws
 * at once for an action this computer does not have.
 */
export function runPower(action, { platform = process.platform, delayMs = 800, log = () => {} } = {}) {
  if (!powerActions(platform).includes(action)) throw new Error('这台电脑不支持这个操作')
  const command = commandFor(action, platform)
  setTimeout(() => {
    try {
      const child = command.desktop ? desktopSpawn(command.file, command.args, { stdio: 'ignore', windowsHide: true }) : spawn(command.file, command.args, { stdio: 'ignore', windowsHide: true, detached: platform !== 'win32' })
      child.on('error', error => log(`power ${action}: ${error.message}`))
      child.on('exit', code => { if (code) log(`power ${action}: exit code ${code}`) })
      child.unref?.()
    } catch (error) { log(`power ${action}: ${error.message}`) }
  }, delayMs).unref?.()
  return { action, accepted: true }
}
