/**
 * What the person reads about a plugin: fixed texts by code. A plugin names a code (diagnostics APP_*), never a text of
 * its own, so nothing it says is shown as linxiq's. Errors of the plugin host carry the same codes.
 */
const ownerHints = Object.freeze({
  PLUGIN_SIGN_IN: '请先登录灵栖，再打开插件设置。',
  PERMISSION_CENTER_REQUIRED: '请到 Remote 的权限中心 → 插件授权，启用插件或开放具体账号与资源。',
  PLUGIN_PAUSED: '插件当前不可用。请恢复灵栖接入、网络连接或结束本人接管，然后重试。',
  PLUGIN_SCOPE_CHANGED: '账号或插件设置已变更，请刷新后重试。',
  PLUGIN_ENABLE_FIRST: '请先启用插件，再检测账号和会话。',
  PLUGIN_STARTING: '插件正在启动。请稍候，再次检测账号和会话。',
  PLUGIN_BACKOFF: '插件进程中断，灵栖正在重试。持续失败时请看「更多管理」里的运行日志。',
  PLUGIN_UNAVAILABLE: '插件未能启动。请看「更多管理」里的运行日志，或更新、重新安装插件。',
  PLUGIN_TIMEOUT: '插件应答超时。请确认目标应用可见，稍后重试。',
  PLUGIN_PLATFORM_UNSUPPORTED: '此插件不支持当前系统。请在支持的设备上安装。',
  PLUGIN_PATH_TOO_LONG: '插件安装路径超过 Windows 最大长度限制（260 字符），请将灵栖数据目录移至较短路径后重试。',
  PLUGIN_RESIDENT: '这个插件要随灵栖一直运行。只有灵栖自己签名发布的才能这样安装。',
  PLUGIN_NOT_RESIDENT: '这个插件不是随灵栖一直运行的插件。',
  PLUGIN_RETIRED: '该插件已下线，不再支持安装、更新、恢复或运行。',
  PLUGIN_MEMORY: '插件占用的内存超过了它的上限，灵栖已让它重新启动。',
  PLUGIN_PROTOCOL: '插件返回的格式不受支持，请更新插件后重试。',
  PLUGIN_INTEGRITY: '插件文件未通过完整性校验，请从插件中心重新安装。',
  PLUGIN_UNTRUSTED_SIGNER: '旧版插件签名不再受信。请从插件中心重新安装，然后重新设置。',
  PLUGIN_INVALID_REVISION: '已安装的插件未通过校验。请从插件中心重新安装，然后重新设置。',
  PLUGIN_RESOURCE_BIND: '插件拒绝了所选的内容。请打开对应应用，重新检测后保存。',
  PLUGIN_RESOURCE_UNAVAILABLE: '暂时无法读取插件的账号和内容，请打开对应应用后重新检测。',
  PLUGIN_SETTINGS_UNAVAILABLE: '插件设置当前不可用，请等插件就绪后重试。',
  PLUGIN_SETTINGS_INVALID: '这项设置已经变化，请重新检测后再改。',
  PLUGIN_RESOURCE_STALE: '只能选择插件刚检测到的内容。请在对应应用里打开它，重新检测后保存。',
  PLUGIN_RECEIVE_FIRST: '请先允许使用这项内容并选择接收事件，再保存转发规则。',
  PLUGIN_NO_ROLLBACK: '没有受信的历史版本可供回滚。请安装所需的已签名版本。',
  PLUGIN_SOURCE_CHANGED: '插件包在安装过程中发生变化。请重新选择并安装已签名的插件包。',
  PLUGIN_CATALOG_UNAVAILABLE: '没能读取在线插件目录，只显示随客户端提供的插件。',
  APP_NOT_VISIBLE: '未检测到目标应用。请打开它的主窗口，再重新检测。',
  APP_HIDDEN: '目标应用正在运行，但窗口不可见。请从托盘打开或还原主窗口，再重新检测。',
  APP_WINDOW_RESTORED: '已恢复最小化的主窗口，请核对当前内容。',
  APP_SIGN_IN: '目标应用尚未登录。请在这台电脑本人登录，再重新检测。',
  APP_IDENTITY_UNAVAILABLE: '目标应用未提供可核验的账号身份。请确认已登录，打开本人资料后重新检测。',
  APP_NO_VERIFIABLE_RESOURCE: '当前没有可以使用的内容。请在目标应用里打开要用的内容，再重新检测。',
  APP_SIGNATURE_INVALID: '目标应用未通过签名验证。请启动官方客户端，再重新检测。',
  APP_MULTIPLE_WINDOWS: '发现同一账号的多个主窗口。请关闭多余窗口，再重新检测。',
  APP_WINDOW_CHANGED: '目标窗口在检测时发生变化。请保持主窗口可见，稍后重新检测。',
  APP_DESKTOP_UNAVAILABLE: '无法读取当前桌面。请解锁系统，在实际运行目标应用的桌面打开灵栖后重试。',
  APP_ACCESSIBILITY_UNAVAILABLE: '目标应用的可访问性信息不可用。请使用受支持的桌面客户端，在主窗口重新检测。',
  APP_WINDOW_READ_ONLY: '只检测到临时只读的内容：只能查询，不能接收事件或执行写操作，窗口关闭后失效。',
  APP_CAPTURE_UNAVAILABLE: '当前桌面无法读取画面。请解锁系统并还原目标应用主窗口，再重新检测。',
  APP_CHAT_NOT_SELECTED: '尚未选中会话。请在目标应用打开要使用的会话，再重新检测。',
})
const texts = new Set(Object.values(ownerHints))

export const pluginOwnerHint = code => typeof code === 'string' && Object.hasOwn(ownerHints, code) ? ownerHints[code] : undefined
export const pluginOwnerError = code => Object.assign(new Error(pluginOwnerHint(code) ?? ownerHints.PLUGIN_UNAVAILABLE), { code })

/** A plugin's diagnostics as the texts above, each once: only APP_* codes of the list. */
export function pluginResourceDiagnostics(value) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.slice(0, 32).flatMap(entry => {
    if (texts.has(entry)) return [entry]
    const hint = typeof entry === 'string' && entry.startsWith('APP_') ? pluginOwnerHint(entry) : undefined
    return hint ? [hint] : []
  }))]
}
