/**
 * The tray's 浏览器 window (linxiq-view browsers): the browsers on this computer and their profiles, the linxiq
 * extension in each (connected, installed, not installed) with 安装, and 登录同步: for each site the person cares about,
 * which browsers have its sign-in, and copying it to the ones they tick. The window only shows and asks; installing
 * (browser-install.js) and copying sign-ins (the extension's link.cookies) happen here.
 *
 *   runtime → window   { type: 'state', browsers, shipped, sites: [{ site, label, has: { [browser id]: cookies } }], connected: [{ id, name }], busy?, notice?, error? }
 *                      { type: 'focus' }
 *   window → runtime   { type: 'ready' } { type: 'refresh' } { type: 'install', brand, profile, profileName }
 *                      { type: 'sync', site, from, to: [browser id …] } { type: 'closed' }
 */
import { createInterface } from 'node:readline'
import { desktopSpawn } from '../../core/shared/desktop-spawn.js'
import { viewBinary, viewEnvironment } from './viewer.js'

/** The sites whose sign-ins the window lists by default (the person's own list replaces it: settings.browserSites). */
export const DEFAULT_SITES = [
  { site: 'douyin.com', label: '抖音' }, { site: 'xiaohongshu.com', label: '小红书' }, { site: 'bilibili.com', label: '哔哩哔哩' },
  { site: 'mp.weixin.qq.com', label: '微信公众平台' }, { site: 'x.com', label: 'X' }, { site: 'github.com', label: 'GitHub' },
  { site: 'google.com', label: 'Google' }, { site: 'modelscope.cn', label: '魔搭' },
]
const REFRESH_MS = 5_000

/**
 * @param {{ hub: import('./browsers.js').BrowserHub, list: () => object, install: (request: object) => Promise<object>,
 *           sites: () => Array<{ site: string, label: string }>, log?: (line: string) => void }} options
 */
export function createBrowsersWindow({ hub, list, install, sites = () => DEFAULT_SITES, log = () => {} }) {
  let current = null

  /** For each site, how many cookies each connected browser has for it. */
  async function signIns() {
    const connected = hub.list(), wanted = sites()
    const answers = await Promise.all(connected.map(async browser => [browser.id, await hub.call(browser.id, 'link.cookies', { action: 'summary', domains: wanted.map(item => item.site) }, null, { timeoutMs: 8_000 }).catch(() => ({}))]))
    return wanted.map(item => ({ ...item, has: Object.fromEntries(answers.map(([id, counts]) => [id, Number(counts?.[item.site] ?? 0)])) }))
  }

  /** Copy one site's cookies from a browser to others on this computer. */
  async function sync(site, from, to) {
    const { cookies } = await hub.call(from, 'link.cookies', { action: 'export', domain: site }, null, { timeoutMs: 15_000 })
    if (!cookies?.length) throw new Error('这个浏览器里没有该网站的登录信息')
    const results = await Promise.all(to.filter(id => id !== from).map(async id => [id, await hub.call(id, 'link.cookies', { action: 'import', cookies }, null, { timeoutMs: 30_000 })]))
    return results.map(([id, result]) => `${hub.list().find(item => item.id === id)?.name ?? id}：${result.set} 项${result.failed ? `（${result.failed} 项没能写入）` : ''}`).join('，')
  }

  async function open() {
    if (current && current.exitCode === null) { current.stdin.write(JSON.stringify({ type: 'focus' }) + '\n'); return { opened: false } }
    const binary = viewBinary()
    if (!binary) throw new Error('没有找到窗口程序 linxiq-view')
    const child = desktopSpawn(binary, ['browsers'], { stdio: ['pipe', 'pipe', 'pipe'], env: viewEnvironment(), windowsHide: false })
    current = child
    let ready, failed, busy = null, notice, error
    const started = new Promise((resolve, reject) => { ready = resolve; failed = reject })
    const slow = setTimeout(() => ready(), 10_000)
    const send = value => { if (child.exitCode === null && !child.stdin.destroyed) child.stdin.write(JSON.stringify(value) + '\n') }
    const push = async () => {
      try { send({ type: 'state', ...list(), sites: await signIns(), connected: hub.list().map(({ id, name }) => ({ id, name })), ...(busy ? { busy } : {}), ...(notice ? { notice } : {}), ...(error ? { error } : {}) }) }
      catch (problem) { log(`browsers window: ${problem.message}`) }
    }
    const timer = setInterval(push, REFRESH_MS)
    child.stdin.on('error', () => {})
    child.stderr.on('data', chunk => log(`browsers window: ${String(chunk).trim()}`))
    child.on('error', problem => { log(`browsers window: could not start: ${problem.message}`); failed(new Error(`浏览器窗口没能启动：${problem.message}`)) })
    child.on('exit', code => {
      clearInterval(timer)
      if (current === child) current = null
      if (code !== 0) failed(new Error(`浏览器窗口没能启动（退出码 ${code}）`))
    })
    started.finally(() => clearTimeout(slow)).catch(() => {})
    createInterface({ input: child.stdout }).on('line', async line => {
      let m
      try { m = JSON.parse(line) } catch { return }
      if (m.type === 'ready') { ready(); void push(); return }
      if (m.type === 'refresh') { void push(); return }
      if (busy || !['install', 'sync'].includes(m.type)) return
      busy = m.type === 'install' ? `正在安装到 ${m.profileName || m.profile}…（请约半分钟内不要动鼠标键盘）` : '正在同步登录信息…'
      notice = error = undefined
      void push()
      try {
        if (m.type === 'install') {
          const done = await install({ brand: m.brand, profile: m.profile, profileName: m.profileName })
          notice = `已安装并接入（扩展 ${done.version ?? ''}）`
        } else {
          notice = `已同步 ${m.site}：${await sync(m.site, m.from, Array.isArray(m.to) ? m.to : [])}`
        }
      } catch (problem) { error = problem.message }
      finally { busy = null; void push() }
    })
    await started
    return { opened: true }
  }

  return { open, close: () => current?.kill(), signIns, sync }
}
