/**
 * Agent 接入编排（供 WebUI「Agent 接入」与后台自动接入调用）：
 * 在 agentsOperation（main.mjs 的 agentsOperation / control.agentSetup.agentSetup）之上维护
 * 「自动接入开关 autoEnabled」与「用户手动移除名单 removedIds」，持久化在 stateFile（JSON）中。
 *
 *   createAgentOnboarding({ agentsOperation, stateFile, log }) → { getStatus, action, autoSetupNewAgents }
 *
 * 纪律：
 * - 只调 agentsOperation 读写 Agent 配置，不直接碰任何 Agent 的配置文件。
 * - 逐个用 { op: 'setup', id, mcp, skills } / { op: 'remove', id } 调用（agentsOperation 的 setup 不传 id 会装所有
 *   检测到的 Agent，会绕过 removedIds；remove 则要求单个 id）。
 * - 移除与 foreign 保护依赖 agent-setup.js 自身的语义（只删/改灵栖自己的 MCP 条目与带 .linxiq.json 标记的 skill），
 *   这里额外保证自动接入从不碰 foreign / invalid，也绝不把用户手动移除过的 Agent 装回来。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const defaultState = () => ({ autoEnabled: true, removedIds: [] })

const errorText = error => (error && typeof error.message === 'string' ? error.message : String(error))

/** 从 params.agents 提取去重后的非空字符串 id；兼容单个字符串写法。 */
function idList(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? [value] : []
  return [...new Set(list.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()))]
}

/** 精简 mcp 状态：只留状态与解析错误信息，不带配置文件路径与命令内容。 */
function summarizeMcp(mcp) {
  const obj = typeof mcp === 'string' ? { state: mcp } : (mcp && typeof mcp === 'object' ? mcp : {})
  return {
    state: typeof obj.state === 'string' ? obj.state : 'unknown',
    ...(obj.error ? { error: String(obj.error) } : {}),
  }
}

/** 精简 skills 状态：只留各状态数量统计，不带目录路径。 */
function summarizeSkills(skills) {
  const list = Array.isArray(skills) ? skills : []
  const count = state => list.filter(item => (typeof item === 'string' ? item : item?.state) === state).length
  return { total: list.length, ours: count('ours'), stale: count('stale'), missing: count('missing'), foreign: count('foreign') }
}

function summarizeAgent(agent) {
  const state = typeof agent?.state === 'string' ? agent.state : agent?.ready === true ? 'ready' : 'unknown'
  return {
    id: String(agent?.id ?? ''),
    name: String(agent?.name ?? agent?.id ?? ''),
    detected: agent?.detected === true,
    state,
    ready: agent?.ready === true || state === 'ready',
    stale: agent?.stale === true || state === 'stale',
    lacks: Array.isArray(agent?.lacks) ? agent.lacks.filter(item => typeof item === 'string') : [],
    mcp: summarizeMcp(agent?.mcp),
    skills: summarizeSkills(agent?.skills),
    problems: Array.isArray(agent?.problems) ? agent.problems.map(String) : [],
  }
}

const isForeignLike = agent =>
  agent.state.includes('foreign') || agent.mcp.state === 'foreign' || agent.skills.foreign > 0
const isInvalidLike = agent =>
  agent.state.includes('invalid') || agent.mcp.state === 'invalid'

/** agentsOperation({op:'setup'}) 返回 { ...scan, results }；兼容直接返回单个 row 的封装。 */
function problemsOf(result, id) {
  if (Array.isArray(result?.results)) {
    const own = result.results.find(row => row?.id === id) ?? (result.results.length === 1 ? result.results[0] : undefined)
    if (own && Array.isArray(own.problems)) return own.problems.map(String)
  }
  if (Array.isArray(result?.problems) && (!result.id || result.id === id)) return result.problems.map(String)
  return []
}

export function createAgentOnboarding({ agentsOperation, stateFile, log } = {}) {
  if (typeof agentsOperation !== 'function') throw new TypeError('createAgentOnboarding 需要传入 agentsOperation 函数')
  const file = stateFile || join(process.env.LINXIQ_HOME || join(homedir(), '.linxiq'), 'agent-onboarding.json')

  const writeLog = message => {
    try {
      if (typeof log === 'function') log(message)
      else if (log && typeof log.warn === 'function') log.warn(message)
    } catch {}
  }

  const normalizeState = raw => ({
    autoEnabled: typeof raw?.autoEnabled === 'boolean' ? raw.autoEnabled : true,
    removedIds: Array.isArray(raw?.removedIds)
      ? [...new Set(raw.removedIds.filter(id => typeof id === 'string' && id))]
      : [],
  })

  /** 每次从磁盘读取，保证同进程多实例与重启后读到同一份持久化状态；文件不存在或损坏时回退默认。 */
  const readState = () => {
    try {
      return normalizeState(JSON.parse(readFileSync(file, 'utf8')))
    } catch {
      return defaultState()
    }
  }

  /** 原子写：确保目录 0700，写 .tmp 后 renameSync 覆盖。 */
  const writeState = next => {
    const clean = normalizeState(next)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const temporary = `${file}.tmp`
    writeFileSync(temporary, JSON.stringify(clean, null, 2) + '\n', { mode: 0o600 })
    renameSync(temporary, file)
    return clean
  }

  async function getStatus() {
    const result = await agentsOperation({ op: 'list' })
    const list = Array.isArray(result) ? result : Array.isArray(result?.agents) ? result.agents : []
    const { autoEnabled } = readState()
    return {
      ok: true,
      autoEnabled,
      agents: list.filter(agent => agent && agent.id !== undefined && agent.id !== null).map(summarizeAgent),
    }
  }

  async function runAutoSetup({ force = false } = {}) {
    const state = readState()
    if (!force && !state.autoEnabled) return { skipped: true, reason: 'disabled', setup: [], failed: [] }
    const { agents } = await getStatus()
    const removed = new Set(state.removedIds)
    const targets = agents.filter(agent =>
      agent.detected === true &&
      agent.ready !== true && agent.state !== 'ready' &&
      !isForeignLike(agent) && !isInvalidLike(agent) &&
      !removed.has(agent.id))

    const setup = [], failed = []
    for (const agent of targets) {
      try {
        const result = await agentsOperation({ op: 'setup', id: agent.id, mcp: true, skills: true })
        const problems = problemsOf(result, agent.id)
        if (problems.length) failed.push({ id: agent.id, error: problems.join('；') })
        else setup.push(agent.id)
      } catch (error) {
        failed.push({ id: agent.id, error: errorText(error) })
        writeLog(`agents-onboarding: 自动接入 ${agent.id} 失败：${errorText(error)}`)
      }
    }
    return { setup, failed, skippedCount: Math.max(0, agents.length - targets.length) }
  }

  let inFlight = null
  /** 自动接入新 Agent（或补齐未接全的 Agent）：防重入，并发调用共享同一个 Promise。 */
  function autoSetupNewAgents({ force = false } = {}) {
    if (inFlight) return inFlight
    inFlight = runAutoSetup({ force }).finally(() => { inFlight = null })
    return inFlight
  }

  async function setupMany(ids, { mcp = true, skills = true } = {}) {
    const setup = [], failed = []
    for (const id of ids) {
      try {
        const result = await agentsOperation({ op: 'setup', id, mcp, skills })
        const problems = problemsOf(result, id)
        if (problems.length) failed.push({ id, error: problems.join('；') })
        else setup.push(id)
      } catch (error) {
        failed.push({ id, error: errorText(error) })
      }
    }
    // 用户显式接入成功的 Agent 视为撤销了之前的「移除」意愿，从 removedIds 移除。
    if (setup.length) {
      const state = readState()
      const done = new Set(setup)
      const kept = state.removedIds.filter(id => !done.has(id))
      if (kept.length !== state.removedIds.length) writeState({ ...state, removedIds: kept })
    }
    return { setup, failed }
  }

  async function action(params = {}) {
    const op = params?.op ?? 'list'

    if (op === 'list') return getStatus()

    if (op === 'setup') {
      const mcp = params.skillsOnly === true ? false : true
      const skills = params.mcpOnly === true ? false : true
      let ids = idList(params.agents)
      if (!ids.length) {
        const { agents } = await getStatus()
        ids = agents.filter(agent => agent.detected && !isForeignLike(agent) && !isInvalidLike(agent)).map(agent => agent.id)
      }
      const outcome = await setupMany(ids, { mcp, skills })
      return { ...(await getStatus()), ...outcome }
    }

    if (op === 'remove') {
      let ids = idList(params.agents)
      if (!ids.length) {
        const { agents } = await getStatus()
        // 未指定 agents 时只移除当前有灵栖接入痕迹的 Agent，避免把从未接入过的也写进 removedIds。
        ids = agents.filter(agent => agent.state === 'ready' || agent.state === 'partial' || agent.state === 'stale').map(agent => agent.id)
      }
      const removed = [], failed = []
      for (const id of ids) {
        try {
          await agentsOperation({ op: 'remove', id })
          removed.push(id)
        } catch (error) {
          failed.push({ id, error: errorText(error) })
        }
      }
      if (removed.length) {
        const state = readState()
        writeState({ ...state, removedIds: [...new Set([...state.removedIds, ...removed])] })
      }
      return { ...(await getStatus()), removed, failed }
    }

    if (op === 'setAuto') {
      const enabled = params.enabled === true
      writeState({ ...readState(), autoEnabled: enabled })
      const autoResult = enabled ? await autoSetupNewAgents() : undefined
      return { ...(await getStatus()), ...(autoResult ? { autoResult } : {}) }
    }

    if (op === 'autoNow') return autoSetupNewAgents({ force: true })

    throw new Error(`不支持的 Agent 接入操作：${String(op)}`)
  }

  return { getStatus, action, autoSetupNewAgents }
}
