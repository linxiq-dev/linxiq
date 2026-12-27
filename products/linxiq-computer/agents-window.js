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
import { ACCESS } from './agent-runtime/catalog.js'
const checkProblem = () => ({ label: '已停用', hint: '' })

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
 *   listPrograms?: () => Promise<object>,  verified local Agent launch capabilities on this computer
 *   allowed?: { list(): object[], revoke(agent: string): void },   the Agents that work here without asking (agent-runtime/allowed.js)
 *   log?: (line: string) => void }} options
 */
export function createAgentsPage({ agents, jev, command, allowed, listPrograms, devicePolicy, selectRoot, refreshPrograms, log = () => {} }) {
  let busy = null, notice, error, welcome = false, shown

  function open(send) {
    let data = {}
    // Called only by the desktop window. Never promote a CLI or MCP request to a window action.
    async function savePolicy(sharing, policy) {
      if (!sharing || !devicePolicy) throw new Error('请登录灵栖后刷新本页。')
      const saved = await devicePolicy({ device: sharing.device, revision: sharing.revision, policy })
      if (!saved?.revision || saved.device !== sharing.device || saved.approvalRequired) {
        throw new Error('还未保存，请刷新并核对这台电脑的 Agent 设置。')
      }
      data.sharing = saved
    }
    const publish = () => send({ type: 'state', ...data, busy, notice, error, ...(welcome ? { welcome } : {}) })
    shown = publish
    async function refresh() {
      try {
        const [list, config, jevState, programs, sharing] = await Promise.all([agents({ op: 'list' }), agents({ op: 'config' }), jev({ op: 'status' }),
          listPrograms ? Promise.resolve().then(listPrograms).catch(() => null) : undefined,
          devicePolicy ? devicePolicy().catch(() => null) : undefined])
        const limit = programs?.limit
        const diagnostics = Array.isArray(programs?.diagnostics) ? programs.diagnostics : []
        const diagById = new Map(diagnostics.map(item => [item.id, item]))
        const limitLabel = limit && ACCESS[limit] ? ACCESS[limit].name : limit
        const dispatch = Array.isArray(programs?.agents) ? programs.agents.map(item => {
          const full = limit === 'full' && item.full === true
          const folder = ['edit', 'folder', 'full'].includes(limit) && item.folder === true
          const diag = diagById.get(item.id)
          const permissionReason = item.id === 'muse' && limit && limit !== 'full'
            ? `可按需启动 · 当前电脑权限上限为「${limitLabel}」，如需完全访问请在本页调高权限`
            : undefined
          return {
            id: item.id, name: item.name, full, folder,
            ...(item.source ? { source: item.source } : {}),
            ...(item.pluginVersion ? { pluginVersion: item.pluginVersion } : {}),
            ...(diag?.pluginState ? { pluginState: diag.pluginState } : {}),
            ...(permissionReason ? { reason: permissionReason } : {}),
          }
        }) : null
        const dispatchIds = new Set((dispatch ?? []).map(item => item.id))
        const pluginAgentRows = []
        for (const diag of diagnostics) {
          if (dispatchIds.has(diag.id)) {
            if (!list.agents.some(agent => agent.id === diag.id)) {
              pluginAgentRows.push({
                id: diag.id, name: diag.name, detected: true, plugin: true,
                state: 'ready', lacks: [], mcp: { state: 'ours' }, skills: [],
                source: diag.source, pluginState: diag.pluginState,
                ...(diag.pluginVersion ? { pluginVersion: diag.pluginVersion } : {}),
              })
            }
            continue
          }
          // Surface installed-but-not-ready plugin agents (disabled, account unconfigured, integrity failed, needs upgrade).
          if (diag.pluginState && diag.pluginState !== 'uninstalled') {
            if (dispatch) {
              dispatch.push({
                id: diag.id, name: diag.name, full: false, folder: false,
                source: diag.source, pluginState: diag.pluginState,
                ...(diag.pluginVersion ? { pluginVersion: diag.pluginVersion } : {}),
                ...(diag.reason ? { reason: diag.reason } : {}),
              })
            }
            if (!list.agents.some(agent => agent.id === diag.id)) {
              pluginAgentRows.push({
                id: diag.id, name: diag.name, detected: true, plugin: true,
                state: diag.pluginState === 'disabled' ? 'disabled' : 'partial',
                lacks: [], mcp: { state: 'missing' }, skills: [],
                source: diag.source, pluginState: diag.pluginState,
                ...(diag.pluginVersion ? { pluginVersion: diag.pluginVersion } : {}),
                ...(diag.reason ? { reason: diag.reason } : {}),
              })
            }
          }
        }
        const mergedAgents = [...list.agents, ...pluginAgentRows]
        data = { dispatch, sharing, workspace: programs?.root, agents: mergedAgents, shared: list.shared, skill: Boolean(list.skill), config, prompt: setupPrompt(command()), jev: jevState, allowed: allowed?.list() ?? [] }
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
      if (m?.type === 'sharing' && m.policy) {
        return run('正在保存设置…', () => savePolicy(data.sharing, m.policy), () => '这台电脑上的 Agent 设置已生效。')
      }
      if (m?.type === 'agentRoot' && selectRoot) return run('请选择文件夹…', selectRoot,
        changed => changed ? '新会话将使用所选工作目录，原有文件保留在原位置。' : '没有选择新的目录。')
      if (m?.type === 'setup') {
        return run(m.id ? `正在接入 ${nameOf(m.id)}…` : '正在接入这台电脑上的 Agent…', async () => {
          const sharing = data.sharing
          const result = await agents({ op: 'setup', ...(m.id ? { id: m.id } : {}) })
          const rows = result.results ?? (result.id ? [result] : [])
          refreshPrograms?.()
          if (m.policy && rows.some(row => row.state === 'ready')) {
            try { await savePolicy(sharing, m.policy) }
            catch { throw new Error('程序已接入，但设备设置未保存。请刷新本页，核对后再保存，无需重新接入。') }
          }
          return rows
        }, rows => {
          const problems = rows.flatMap(row => (row.problems ?? []).map(problem => `${row.name}：${problem}`))
          if (problems.length) throw new Error(problems.join('；'))
          // Where linxiq does not know an Agent's settings, the person puts the MCP server in by hand.
          const names = list => list.map(row => row.name).join('、'), done = rows.filter(row => row.state === 'ready'), left = rows.filter(row => row.state !== 'ready')
          if (rows.length && done.length) welcome = false
          return [...(done.length ? [`${names(done)} 已接入`] : []), ...(left.length ? [`${names(left)} 的技能装好了，还差 MCP：点它旁边的“复制 MCP 配置”，粘贴到它的设置里`] : []),
            ...(rows.length ? [] : ['技能已装好']), ...(done.length && m.policy ? ['设备设置已生效'] : [])].join('。') + '。'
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
