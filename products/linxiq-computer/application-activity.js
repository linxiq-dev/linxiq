const APP_LABELS = new Map([
  ['explorer', '文件资源管理器'], ['msedge', 'Edge 浏览器'], ['microsoft edge', 'Edge 浏览器'],
  ['chrome', 'Chrome 浏览器'], ['google chrome', 'Chrome 浏览器'], ['notepad', '记事本'],
  ['wechat', '微信'], ['weixin', '微信'], ['wps', 'WPS Office'], ['et', 'WPS 表格'],
  ['jianyingpro', '剪映'], ['capcut', 'CapCut'],
])

export function appLabel(value) {
  if (typeof value !== 'string' || /[\\/\r\n]/.test(value)) return undefined
  const name = value.trim().replace(/\.exe$/i, '')
  return APP_LABELS.get(name.toLowerCase()) ?? (name.slice(0, 42) || undefined)
}

/** Resolve names from the target's own window list. Never turn a window title or path into an app label. */
export function createApplicationLookup(listWindows, clock = Date.now) {
  let windows = [], timestamp = -Infinity, pending
  return async (tool, args) => {
    const app = appLabel(args.app ?? args.target?.app ?? (tool === 'launch_app' ? args.name : undefined))
    if (app) return app
    const pid = args.pid ?? args.target?.pid
    const id = args.window_id ?? args.target?.window_id
    if (!Number.isSafeInteger(pid)) return
    if (clock() - timestamp > 4_000) {
      pending ??= Promise.resolve().then(listWindows).then(rows => { windows = Array.isArray(rows) ? rows : [] })
        .catch(() => { windows = [] }).finally(() => { timestamp = clock(); pending = undefined })
      await pending
    }
    const window = windows.find(row => row.pid === pid && row.window_id === id) ?? windows.find(row => row.pid === pid)
    return appLabel(window?.app_name)
  }
}
