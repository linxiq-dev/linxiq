/** Browser extensions and login sync for the device panel. */
/** The sites whose sign-ins the window lists by default (the person's own list replaces it: settings.browserSites). */
export const DEFAULT_SITES = [
  { site: 'douyin.com', label: '抖音' }, { site: 'xiaohongshu.com', label: '小红书' }, { site: 'bilibili.com', label: '哔哩哔哩' },
  { site: 'mp.weixin.qq.com', label: '微信公众平台' }, { site: 'x.com', label: 'X' }, { site: 'github.com', label: 'GitHub' },
  { site: 'google.com', label: 'Google' }, { site: 'modelscope.cn', label: '魔搭' },
]

/**
 * @param {{ hub: import('./browsers.js').BrowserHub, list: () => object, install: (request: object) => Promise<object>,
 *           sites: () => Array<{ site: string, label: string }>, log?: (line: string) => void }} options
 */
export function createBrowsersPage({ hub, list, install, sites = () => DEFAULT_SITES, log = () => {} }) {
  let busy = null, notice, error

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

  function open(send) {
    let refreshing = false, data
    async function publish() {
      send({ type: 'state', ...data, busy, notice, error })
    }
    async function refresh() {
      if (refreshing) return
      refreshing = true
      try {
        data = { ...list(), sites: await signIns(), connected: hub.list().map(({ id, name }) => ({ id, name })) }
        await publish()
      } catch (problem) {
        log(`browsers page: ${problem.message}`)
        send({ type: 'state', ...data, error: problem.message })
      } finally { refreshing = false }
    }
    async function handle(m) {
      if (m?.type === 'refresh') { await refresh(); return }
      if (busy || !['install', 'sync'].includes(m?.type)) return
      busy = m.type === 'install' ? `正在安装到 ${m.profileName || m.profile}…（请约半分钟内不要动鼠标键盘）` : '正在同步登录信息…'
      notice = error = undefined
      void publish()
      try {
        if (m.type === 'install') {
          const done = await install({ brand: m.brand, profile: m.profile, profileName: m.profileName })
          notice = `已安装并接入（扩展 ${done.version ?? ''}）`
        } else {
          notice = `已同步 ${m.site}：${await sync(m.site, m.from, Array.isArray(m.to) ? m.to : [])}`
        }
      } catch (problem) { error = problem.message }
      finally { busy = null; void publish(); void refresh() }
    }
    void refresh()
    return { handle, refresh }
  }

  return { open, signIns, sync }
}
