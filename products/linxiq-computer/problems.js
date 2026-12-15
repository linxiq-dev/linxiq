/**
 * What keeps this computer from being viewed or operated, said where it can be fixed: the tray marks it for the person
 * here (with a way to fix it), link_devices tells Agents, and a viewer whose picture the system refused is told why.
 *
 *   screen-recording   macOS: linxiq may not record the screen (the remote picture cannot open)
 *   accessibility      macOS: linxiq may not use Accessibility (remote keyboard and mouse, desktop operation)
 *   desktop-driver     the desktop driver (Cua) is not installed (Agents cannot operate the desktop)
 *   restart-needed     macOS: the app on disk was updated and the one running is the older one, so the system's checks
 *                      of Screen Recording and Accessibility (they go by the program on disk) fail for it: restarting
 *                      linxiq is the fix, not allowing it again (seen 12-12: TCC said missing auth_value, Disallow)
 *
 * macOS permissions are read by the tray (it runs as linxiq, the app the system asks about) and sent with its status
 * reads; a capture the system refused counts as screen-recording until a capture works again.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { managedDeviceDrivers } from './computer/drivers.js'
import { linxiqCommand } from './where-to.js'

export const PROBLEMS = Object.freeze({
  'screen-recording': { text: '没有允许灵栖录制屏幕，远程画面打不开', fix: '在这台 Mac 上打开“系统设置 → 隐私与安全性 → 屏幕录制”，允许“灵栖”' },
  accessibility: { text: '没有允许灵栖使用辅助功能，远程键盘鼠标和桌面操作用不了', fix: '在这台 Mac 上打开“系统设置 → 隐私与安全性 → 辅助功能”，允许“灵栖”' },
  'desktop-driver': { text: '桌面驱动没有安装，Agent 不能操作这台电脑的桌面', fix: '在这台电脑的灵栖托盘菜单里点“安装桌面驱动”' },
  'restart-needed': { text: '灵栖已经更新，但正在运行的还是更新前的程序，系统的录屏和辅助功能授权对不上它', fix: '在这台 Mac 上重启灵栖（菜单栏的灵栖 → 需要处理：重启灵栖，或退出后再打开），不用重新授权' },
})

/** macOS: the version of the app on disk around this runtime (<app>/Contents/Resources/linxiq.mjs), if it is one. */
export function installedAppVersion(script = process.argv[1]) {
  if (process.platform !== 'darwin' || !script) return undefined
  try {
    const plist = readFileSync(join(dirname(dirname(script)), 'Info.plist'), 'utf8')
    return /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1]
  } catch { return undefined }
}

/** The system refused the capture: macOS ScreenCaptureKit/TCC (dsh-screen passes its words on). */
export const CAPTURE_REFUSED = /declined TCC|TCCs?\b|not authorized to capture|screen recording (?:permission|is not allowed)|未允许.*录制|不允许录制/i

/** How long a permission the tray reported stands without a newer read (the tray reads every few seconds). */
const REPORT_MS = 60_000
const DRIVER_CHECK_MS = 5_000

/** `desktop`: there is one to operate (a Linux server has none, and needs no driver for it). */
export function createProblems({ platform = process.platform, desktop = platform !== 'linux' || !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY), driverInstalled = () => !!(process.env.DSH_CUA_SDK || managedDeviceDrivers().desktop), now = Date.now, running, installed = () => undefined } = {}) {
  let reported = null // { screen, input, at } from the tray (macOS)
  let refused = false // a capture the system refused, until one works
  let driver = { at: -Infinity, installed: true }
  let installing = null // { state: 'running' | 'failed', error? }
  let versions = { running, installed }
  let disk = { at: -Infinity, version: undefined }
  // The app replaced on disk under this running one (an update not restarted yet).
  const stale = () => {
    if (!versions.running) return false
    if (now() - disk.at > DRIVER_CHECK_MS) { try { disk = { at: now(), version: versions.installed() } } catch { disk = { at: now(), version: undefined } } }
    return !!disk.version && disk.version !== versions.running
  }
  const driverNow = () => {
    if (now() - driver.at > DRIVER_CHECK_MS) { try { driver = { at: now(), installed: driverInstalled() } } catch { driver = { at: now(), installed: true } } }
    return driver.installed
  }
  return {
    /** The tray's read of the macOS permissions: { screen, input } (booleans). */
    report(permissions) {
      if (!permissions || typeof permissions !== 'object') return
      reported = { screen: permissions.screen !== false, input: permissions.input !== false, at: now() }
      if (reported.screen) refused = false
    },
    captureRefused() { refused = true },
    /** This runtime's version and how to read the app's on disk (main.mjs). */
    versions(running, installed) { versions = { running, installed: installed ?? (() => undefined) }; disk.at = -Infinity },
    captureWorked() { refused = false },
    /** The driver installation the tray started (main.mjs installDrivers): running, failed, or null when done. */
    installing(state) { installing = state ?? null; driver.at = -Infinity },
    get installState() { return installing },
    /** [{ id, text, fix }]: what needs the person here now. */
    list() {
      const ids = []
      if (platform === 'darwin') {
        const fresh = reported && now() - reported.at < REPORT_MS ? reported : null
        const screen = refused || fresh?.screen === false, input = fresh?.input === false
        // Refused while the app on disk is a newer one: the old program running is why, a restart the fix.
        if ((screen || input) && stale()) ids.push('restart-needed')
        else {
          if (screen) ids.push('screen-recording')
          if (input) ids.push('accessibility')
        }
      }
      if (desktop && !driverNow()) ids.push('desktop-driver')
      return ids.map(id => ({ id, ...PROBLEMS[id], ...(id === 'desktop-driver' && platform === 'linux' ? { fix: `在这台电脑的终端里运行 ${linxiqCommand()} drivers` } : {}) }))
    },
  }
}

/** This runtime's own (main.mjs, the control pipe, the screen video). */
export const localProblems = createProblems()

/** One line for an Agent (link_devices): what to tell the person, from a computer's describe. */
export function problemsLine(problems) {
  const known = (Array.isArray(problems) ? problems : []).filter(problem => typeof problem?.text === 'string')
  return known.length ? `  需要本人处理：${known.map(problem => `${problem.text}（${problem.fix}）`).join('；')}` : ''
}

/** What a viewer is told when this Mac's system refused the capture: a restart after an update, or the permission. */
export const CAPTURE_REFUSED_MESSAGE = `这台 Mac ${PROBLEMS['screen-recording'].text}：请${PROBLEMS['screen-recording'].fix}`
export const RESTART_NEEDED_MESSAGE = `这台 Mac 上${PROBLEMS['restart-needed'].text}：请${PROBLEMS['restart-needed'].fix}`
export const captureRefusedMessage = (problems = localProblems) => problems.list().some(problem => problem.id === 'restart-needed') ? RESTART_NEEDED_MESSAGE : CAPTURE_REFUSED_MESSAGE
