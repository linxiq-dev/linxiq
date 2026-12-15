/**
 * The browsers page of the device panel: the browsers on this computer and the linxiq extension in each, and the Agent
 * browsers (agent-browsers.js), which the person creates, opens (to sign in) and removes here.
 */

/**
 * @param {{ list: () => object, install: (request: object) => Promise<object>, log?: (line: string) => void,
 *   scripts?: { revoke: (agent: string, host: string) => void },
 *   agents?: { create: (request: object) => object, open: (request: object) => Promise<object>, remove: (request: object) => object } }} options
 *   list: what the page shows ({ browsers, shipped, agentBrowsers, scriptGrants }).
 */
export function createBrowsersPage({ list, install, agents, scripts, log = () => {} }) {
  let busy = null, notice, error

  function open(send) {
    let data
    async function publish() {
      send({ type: 'state', ...data, busy, notice, error })
    }
    async function refresh() {
      try {
        data = { ...list() }
        await publish()
      } catch (problem) {
        log(`browsers page: ${problem.message}`)
        send({ type: 'state', ...data, error: problem.message })
      }
    }
    /** An Agent browser: create one, open it (a window, to sign in), remove it (the person's confirmed second click). */
    async function agent(m) {
      busy = m.type === 'agent-open' ? '正在打开 Agent 浏览器…' : m.type === 'agent-remove' ? '正在删除…' : '正在新建…'
      notice = error = undefined
      void publish()
      try {
        if (m.type === 'agent-create') notice = `已新建 Agent·${agents.create({ name: m.name }).name}`
        else if (m.type === 'agent-open') notice = (await agents.open({ name: m.name })).connected === false ? '浏览器已打开，扩展还没连上' : undefined
        else notice = `已删除 Agent·${agents.remove({ name: m.name }).name}`
      } catch (problem) { error = problem.message }
      finally { busy = null; void publish(); void refresh() }
    }
    async function handle(m) {
      if (m?.type === 'refresh') { await refresh(); return }
      if (busy) return
      if (m?.type === 'agent-network' && typeof m.name === 'string' && agents?.network) {
        busy = '正在检查网络…'; notice = error = undefined
        await publish()
        try {
          const result = await agents.network(m.name, m.network)
          notice = result.restarted ? '已保存并重启这个浏览器' : '已保存网络设置'
        } catch (problem) { error = problem.message }
        finally { busy = null; await refresh() }
        return
      }
      if (m?.type === 'agent-revoke-signin' && typeof m.name === 'string' && typeof m.site === 'string' && agents?.revoke) {
        busy = '正在收回登录授权…'; notice = error = undefined
        await publish()
        try { await agents.revoke(m.name, m.site); notice = '已收回，Agent 浏览器里的登录已清除' }
        catch (problem) { error = problem.message }
        finally { busy = null; await refresh() }
        return
      }
      if (m?.type === 'script-revoke' && typeof m.agent === 'string' && typeof m.host === 'string' && scripts?.revoke) {
        notice = error = undefined
        try { scripts.revoke(m.agent, m.host); notice = `已收回：${m.agent} 在 ${m.host} 上再运行脚本会先问你` }
        catch (problem) { error = problem.message }
        await refresh()
        return
      }
      if (agents && ['agent-create', 'agent-open', 'agent-remove'].includes(m?.type) && typeof m.name === 'string') { await agent(m); return }
      if (m?.type !== 'install') return
      busy = `正在安装到 ${m.profileName || m.profile}…（请约半分钟内不要动鼠标键盘）`
      notice = error = undefined
      void publish()
      try {
        const done = await install({ brand: m.brand, profile: m.profile, profileName: m.profileName })
        notice = `已安装并接入（扩展 ${done.version ?? ''}）`
      } catch (problem) { error = problem.message }
      finally { busy = null; void publish(); void refresh() }
    }
    void refresh()
    return { handle, refresh }
  }

  return { open }
}
