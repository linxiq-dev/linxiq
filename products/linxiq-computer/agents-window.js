/**
 * The Agent 接入 page of the device panel (view/src/agents.rs): the Agents on this computer and linxiq's MCP server
 * and skill in each (agent-setup.js), the setup for an Agent not listed, the words that have an AI set itself up,
 * and Jev 增强 (agent-jev.js). Everything is done on the person's click.
 *
 *   state   { agents, shared, config, prompt, jev, allowed: [{ agent, name, at }], busy?, notice?, error? }
 *           welcome: the person has just signed in here for the first time, and is asked whether to set them up
 *   actions { type: 'refresh' } | { type: 'later' } | { type: 'setup', id? } | { type: 'remove', id } | { type: 'shared' } | { type: 'disallow', agent }
 *           | { type: 'jev', op: 'on' | 'off' | 'auto' | 'test' | 'key' | 'clearKey' | 'proxy', key?, mode?, url? }
 */
import { checkProblem } from './agent-jev.js'

/** The words to paste to an AI on this computer so that it sets itself up; `command` runs this linxiq. */
export function setupPrompt(command) {
  return [
    '请把你自己接入灵栖（linxiq），让你能操作我账号里的电脑和浏览器。要装好两样：MCP 服务（让你能用）和 linxiq 技能（教你怎么用），缺一样都不算接好。',
    `1. 在终端运行：${command} agent setup`,
    '   它会为这台电脑上认得的 Agent 把两样都写好，只改 linxiq 自己的条目。',
    `   结果里没有你：运行 ${command} agent config，把打印的 MCP 配置加进你自己的设置，再把它说的技能文件夹放到你读技能的地方（没有技能功能就跳过）。`,
    '2. 重新加载你的 MCP 配置（必要时重启你自己），然后调用 link_devices，确认能看到我的设备。',
    '3. 如果提示还没登录，把返回里的授权链接和确认码原样发给我，我在浏览器里登录并允许；不要向我要密码。',
    '4. Jev 增强是可选的：需要时提醒我设置环境变量 JEV_API_KEY，或在灵栖的 设置 → Agent 接入 里填写，不要向我要 key，也不要替我填写。',
  ].join('\n')
}

/**
 * @param {{ agents: (args: object) => Promise<object>, jev: (args: object) => Promise<object>, command: () => string,
 *   listPrograms?: () => Promise<object>,  verified company launch capabilities on this computer
 *   allowed?: { list(): object[], revoke(agent: string): void },   the Agents that work here without asking (agent-runtime/allowed.js)
 *   log?: (line: string) => void }} options
 */
export function createAgentsPage({ agents, jev, command, allowed, listPrograms, devicePolicy, selectRoot, refreshPrograms, log = () => {} }) {
  let busy = null, notice, error, welcome = false, shown

  function open(send) {
    let data = {}, waitingUntil = 0, timer
    function watchPolicy() {
      waitingUntil = Date.now() + 600_000
      clearTimeout(timer)
      const check = async () => {
        if (shown !== publish || Date.now() >= waitingUntil) return
        const saved = await devicePolicy().catch(() => undefined)
        if (shown !== publish) return
        if (saved && saved.revision !== data.sharing?.revision && saved.device === data.sharing?.device) {
          notice = '已加载本机最新 Agent 设置。'
          await refresh()
          return
        }
        timer = setTimeout(check, 5000)
        timer.unref?.()
      }
      timer = setTimeout(check, 3000)
      timer.unref?.()
    }
    const publish = () => send({ type: 'state', ...data, busy, notice, error, ...(welcome ? { welcome } : {}) })
    shown = publish
    async function refresh() {
      try {
        const [list, config, jevState, programs, sharing] = await Promise.all([agents({ op: 'list' }), agents({ op: 'config' }), jev({ op: 'status' }),
          listPrograms ? Promise.resolve().then(listPrograms).catch(() => null) : undefined,
          devicePolicy ? devicePolicy().catch(() => null) : undefined])
        const limit = programs?.limit
        const dispatch = Array.isArray(programs?.agents) ? programs.agents.map(item => ({
          id: item.id, name: item.name, full: limit === 'full' && item.full === true,
          folder: ['edit', 'folder', 'full'].includes(limit) && item.folder === true,
        })) : null
        data = { dispatch, sharing, workspace: programs?.root, agents: list.agents, shared: list.shared, skill: Boolean(list.skill), config, prompt: setupPrompt(command()), jev: jevState, allowed: allowed?.list() ?? [] }
        publish()
      } catch (problem) {
        log(`agents page: ${problem.message}`)
        send({ type: 'state', ...data, busy, notice, error: problem.message })
      }
    }
    async function run(label, work, done) {
      if (busy) return
      busy = label; notice = error = undefined
      publish()
      try { notice = done(await work()) } catch (problem) { error = problem.message }
      finally { busy = null; await refresh() }
    }
    async function handle(m) {
      const nameOf = id => data.agents?.find(agent => agent.id === id)?.name ?? id
      if (m?.type === 'refresh') return refresh()
      if (m?.type === 'sharing' && devicePolicy && data.sharing) {
        return run('正在保存设备设置…', () => devicePolicy({ revision: data.sharing.revision, policy: m.policy }),
          result => {
            if (result.approvalRequired) watchPolicy()
            return result.approvalRequired ? '请在账号邮箱确认本机使用范围，批准后自动生效。' : '已更新这台电脑上的 Agent 设置。'
          })
      }
      if (m?.type === 'companyRoot' && selectRoot) return run('请选择文件夹…', selectRoot,
        changed => changed ? '新员工将使用所选目录，原有员工的工作文件保留在原位置。' : '没有选择新的目录。')
      if (m?.type === 'setup') {
        return run(m.id ? `正在接入 ${nameOf(m.id)}…` : '正在接入这台电脑上的 Agent…', async () => {
          const result = await agents({ op: 'setup', ...(m.id ? { id: m.id } : {}) })
          if (m.policy && devicePolicy && data.sharing && !data.sharing.policy && result.results?.some(row => row.state === 'ready')) {
            const answer = await devicePolicy({ revision: null, policy: m.policy })
            if (answer.approvalRequired) { result.pendingPolicy = true; watchPolicy() }
          }
          return result
        }, result => {
          refreshPrograms?.()
          const rows = result.results ?? (result.id ? [result] : [])
          const problems = rows.flatMap(row => (row.problems ?? []).map(problem => `${row.name}：${problem}`))
          if (problems.length) throw new Error(problems.join('；'))
          // Where linxiq does not know an Agent's settings, the person puts the MCP server in by hand.
          const names = list => list.map(row => row.name).join('、'), done = rows.filter(row => row.state === 'ready'), left = rows.filter(row => row.state !== 'ready')
          if (rows.length && done.length) welcome = false
          return [...(done.length ? [`${names(done)} 已接入，重启它以后就能用`] : []), ...(left.length ? [`${names(left)} 的技能装好了，还差 MCP：点它旁边的“复制 MCP 配置”，粘贴到它的设置里`] : []),
            ...(rows.length ? [] : ['技能已装好']), ...(result.pendingPolicy ? ['请在邮箱确认一次设备设置，之后新增的程序自动继承'] : [])].join('。') + '。'
        })
      }
      if (m?.type === 'later') { welcome = false; return publish() }
      if (m?.type === 'remove' && m.id) return run(`正在移除 ${nameOf(m.id)} 里的灵栖…`, () => agents({ op: 'remove', id: m.id }), () => { refreshPrograms?.(); return '已从 ' + nameOf(m.id) + ' 移除灵栖。' })
      if (m?.type === 'disallow' && m.agent) {
        const name = data.allowed?.find(item => item.agent === m.agent)?.name ?? m.agent
        return run('正在收回…', async () => allowed.revoke(m.agent), () => `已收回。${name} 下次要运行命令时会再问你。`)
      }
      if (m?.type === 'shared') return run('正在安装通用 skill…', () => agents({ op: 'shared' }), () => '通用 skill 已装到 ~/.agents/skills/linxiq。')
      if (m?.type === 'jev') {
        const op = m.op
        const labels = { on: '已开启 Jev 增强。', off: '已关闭 Jev 增强。', auto: '已恢复默认：有可用的 key 就开启。', test: null, key: null, clearKey: '已删除保存的 key。', proxy: null }
        if (!Object.hasOwn(labels, op)) return
        const args = op === 'key' ? { key: m.key } : op === 'proxy' ? { mode: m.mode, url: m.url } : {}
        return run(op === 'key' ? '正在保存并检查 key…' : op === 'test' ? '正在检查 key…' : '正在保存…', () => jev({ op, ...args }), state => {
          if (op === 'proxy') {
            const how = { system: '跟随系统代理', none: '不使用代理', custom: `经 ${state.proxy?.url} 连接` }[state.proxy?.mode] ?? ''
            if (!state.key) return `代理已保存：${how}。`
            if (state.check?.ok) return `代理已保存：${how}，key 检查通过${state.check.latencyMs ? `（${state.check.latencyMs} ms）` : ''}。`
            throw new Error(`代理已保存（${how}），但检查没有通过：${checkProblem(state.check).label}。${checkProblem(state.check).hint}`)
          }
          if (op === 'key' || op === 'test') {
            if (state.check?.ok) return `key 可用${state.check.latencyMs ? `（${state.check.latencyMs} ms）` : ''}。${state.enabled ? 'Jev 增强已开启。' : ''}`
            if (!state.check) throw new Error('没有找到 key')
            throw new Error(`检查没有通过：${checkProblem(state.check).label}。${checkProblem(state.check).hint}`)
          }
          return labels[op]
        })
      }
    }
    void refresh()
    return { handle, refresh }
  }

  return { open,
    /** The page is opened for someone who has just signed in. */
    greet() { welcome = true; shown?.() },
  }
}
