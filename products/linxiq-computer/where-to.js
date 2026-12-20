/**
 * Where the person does what only they may do on a computer, as an Agent tells them: in linxiq's window on Windows and
 * macOS; on Linux there is no window and no tray, only the terminal.
 */

/** How linxiq is called in a terminal of this computer: a server set up by host.sh runs it as an account of its own. */
export const linxiqCommand = (script = process.argv[1]) => String(script ?? '').startsWith('/opt/linxiq/') ? 'sudo linxiq-host' : 'linxiq'

/**
 * @param {string} page  the page of linxiq's settings, and what is on it
 * @param {string} command  the same as a command, without the program
 */
export const whereTo = (page, command, { platform = process.platform, program = linxiqCommand() } = {}) => platform === 'linux'
  ? `在终端运行 ${program} ${command}（Linux 上没有灵栖窗口和托盘）` : `灵栖窗口的 设置 → ${page}`

const SWITCHES = { exec: '允许终端', files: '允许远程读写文件' }
/** Where remote commands (exec) or files are switched on. */
export const whereToTurnOn = (key, { platform = process.platform, program = linxiqCommand() } = {}) => platform === 'linux'
  ? whereTo('', `control switches '{"${key}":true}'`, { platform, program })
  : `用同一账号登录灵栖网页「权限」，选择这台电脑并开启「${SWITCHES[key]}」`
/** The same for another computer of the account, whose way of calling linxiq is not known here. */
export const whereToTurnOnAt = (key, platform) => whereToTurnOn(key, { platform, program: 'linxiq' }) +
  (platform === 'linux' ? '；用安装脚本装成服务的服务器上，把 linxiq 换成 sudo linxiq-host' : '')
