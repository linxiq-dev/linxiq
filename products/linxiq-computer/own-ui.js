/**
 * linxiq's own windows are the person's (2026-12-07): the device window and its pages, the remote view, the banners,
 * cards and the tray take no input from a remote controller. Otherwise an Agent with the desktop tool could switch
 * commands on in the tray, allow its own sign-in or approve what only the person may approve.
 *
 *   ownUiGuard(listAll)   blocked(callArguments): true when a desktop input action would reach one of those windows
 *     - an action naming a window (pid): that window's program is linxiq's;
 *     - an action naming none (whole-screen coordinates, keys to the window in front): one of linxiq's windows is on
 *       screen (whole-screen input cannot be placed exactly, so it waits until those windows are closed or minimized).
 * Reads (list_windows, get_window_state, screenshots) are not input and are never refused.
 */
import { argsObject } from '../../core/sdk/device/desktop.js'

/** linxiq's programs: linxiq-view (device window, remote view, banners), linxiq-tray, linxiq-card, the macOS app. */
const OWN = /^(?:linxiq|灵栖)(?:-view|-tray|-card|-app)?(?:\.exe)?$/i
export const isOwnApp = name => OWN.test(String(name ?? '').trim())

export const OWN_UI_CODE = 'LINXIQ_OWN_UI'
export const OWN_UI_TEXT = '这是灵栖自己的界面（设备窗口、托盘、确认卡、远程画面），只能由本人在这台电脑上操作；没有执行。This is linxiq\'s own window: only the person at this computer operates it; nothing was done.'
const OWN_UI_SCREEN = '灵栖自己的窗口（设备窗口、确认卡等）正显示在这台电脑的屏幕上：不指定窗口的整屏输入要等它关闭或最小化后才执行；没有执行。Whole-screen input waits while one of linxiq\'s own windows is on screen; name the window (pid, window_id) of the app you mean.'

/** Desktop tools that send input (keyboard, mouse, values) to a window. */
const INPUT = new Set(['click', 'double_click', 'right_click', 'type_text', 'set_value', 'press_key', 'hotkey', 'scroll', 'drag', 'run_steps', 'invoke_menu', 'goals'])

/** The windows of a list_windows answer: { pid, own (linxiq's), onScreen }. */
export function listedWindows(result) {
  let value = result
  if (typeof result?.text === 'string') { try { value = JSON.parse(result.text) } catch { value = result } }
  const rows = Array.isArray(value?.data?.windows) ? value.data.windows : []
  return rows.filter(row => Number.isSafeInteger(row?.pid)).map(row => ({ pid: row.pid, own: isOwnApp(row.app_name), onScreen: row.is_on_screen !== false && row.minimized !== true }))
}

/**
 * @param {() => Promise<object>} listAll  the desktop driver's list_windows for every window
 * @returns {(callArguments: object) => Promise<false | { code: string, text: string }>}
 */
export function ownUiGuard(listAll, { ttlMs = 1500, clock = Date.now } = {}) {
  let windows = [], at = -Infinity
  const look = async (fresh = false) => {
    if (fresh || clock() - at > ttlMs) {
      try { windows = listedWindows(await listAll()); at = clock() } catch { /* the driver did not answer: what was known */ }
    }
    return windows
  }
  return async function blocked(callArguments) {
    let action = callArguments?.action, args
    try { args = argsObject(callArguments?.args) } catch { return false }
    if (action === 'call') { action = args?.tool; try { args = argsObject(args?.args) } catch { return false } }
    if (!INPUT.has(action)) return false
    if (Number.isSafeInteger(args?.pid)) {
      // A program not in the last list (a card that just opened) is looked up again before deciding.
      let row = (await look()).find(item => item.pid === args.pid)
      if (!row) row = (await look(true)).find(item => item.pid === args.pid)
      return row?.own ? { code: OWN_UI_CODE, text: OWN_UI_TEXT } : false
    }
    return (await look(true)).some(row => row.own && row.onScreen) ? { code: OWN_UI_CODE, text: OWN_UI_SCREEN } : false
  }
}
