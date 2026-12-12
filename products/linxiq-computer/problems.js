/**
 * What keeps this computer from being viewed or operated, said where it can be fixed: the tray marks it for the person
 * here (with a way to fix it), link_devices tells Agents, and a viewer whose picture the system refused is told why.
 *
 *   screen-recording   macOS: linxiq may not record the screen (the remote picture cannot open)
 *   accessibility      macOS: linxiq may not use Accessibility (remote keyboard and mouse, desktop operation)
 *   desktop-driver     the desktop driver (Cua) is not installed (Agents cannot operate the desktop)
 *
 * macOS permissions are read by the tray (it runs as linxiq, the app the system asks about) and sent with its status
 * reads; a capture the system refused counts as screen-recording until a capture works again.
 */
import { managedDeviceDrivers } from './computer/drivers.js'

export const PROBLEMS = Object.freeze({
  'screen-recording': { text: '没有允许灵栖录制屏幕，远程画面打不开', fix: '在这台 Mac 上打开“系统设置 → 隐私与安全性 → 屏幕录制”，允许“灵栖”' },
  accessibility: { text: '没有允许灵栖使用辅助功能，远程键盘鼠标和桌面操作用不了', fix: '在这台 Mac 上打开“系统设置 → 隐私与安全性 → 辅助功能”，允许“灵栖”' },
  'desktop-driver': { text: '桌面驱动没有安装，Agent 不能操作这台电脑的桌面', fix: '在这台电脑的灵栖托盘菜单里点“安装桌面驱动”' },
})

/** The system refused the capture: macOS ScreenCaptureKit/TCC (dsh-screen passes its words on). */
export const CAPTURE_REFUSED = /declined TCC|TCCs?\b|not authorized to capture|screen recording (?:permission|is not allowed)|未允许.*录制|不允许录制/i

/** How long a permission the tray reported stands without a newer read (the tray reads every few seconds). */
const REPORT_MS = 60_000
const DRIVER_CHECK_MS = 5_000

export function createProblems({ platform = process.platform, driverInstalled = () => !!(process.env.DSH_CUA_SDK || managedDeviceDrivers().desktop), now = Date.now } = {}) {
  let reported = null // { screen, input, at } from the tray (macOS)
  let refused = false // a capture the system refused, until one works
  let driver = { at: -Infinity, installed: true }
  let installing = null // { state: 'running' | 'failed', error? }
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
    captureWorked() { refused = false },
    /** The driver installation the tray started (main.mjs installDrivers): running, failed, or null when done. */
    installing(state) { installing = state ?? null; driver.at = -Infinity },
    get installState() { return installing },
    /** [{ id, text, fix }]: what needs the person here now. */
    list() {
      const ids = []
      if (platform === 'darwin') {
        const fresh = reported && now() - reported.at < REPORT_MS ? reported : null
        if (refused || fresh?.screen === false) ids.push('screen-recording')
        if (fresh?.input === false) ids.push('accessibility')
      }
      if (!driverNow()) ids.push('desktop-driver')
      return ids.map(id => ({ id, ...PROBLEMS[id] }))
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

/** What a viewer is told when this Mac's system refused the capture. */
export const CAPTURE_REFUSED_MESSAGE = `这台 Mac ${PROBLEMS['screen-recording'].text}：请${PROBLEMS['screen-recording'].fix}`
