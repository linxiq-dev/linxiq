import { ACCESS, AGENTS, accessWithin } from './catalog.js'
import { failure } from './connection.js'

const denied = message => { throw failure(message, 'PERMISSION_DENIED') }
export function levelFor(program, policy) {
  const level = Object.hasOwn(policy.programs, program.id) ? policy.programs[program.id] : policy.access
  if (level === 'off') return undefined
  if (level === 'full' && program.full) return 'full'
  if (level !== 'read' && program.folder) return 'folder'
  return 'read'
}

// Only the authenticated, same-owner controller path may call this. A terminal
// permission never overrides a disabled Agent or a more restrictive program setting.
export async function runOwnedAgent({ params, peer, signal, runtime, policy, programs, by }) {
  if (!policy?.remote) denied('这台电脑已关闭跨设备使用 Agent。请在设备的 Agent 设置中开启。')
  const allowed = new Map()
  for (const item of programs) {
    const level = levelFor(item, policy)
    if (level && item.connected && AGENTS.some(a => a.id === item.id)) allowed.set(item.id, level)
  }
  const request = { ...params, by }
  const context = { elsewhere: true, peer }
  const run = (data, ceiling) => runtime.handle(data, signal, { ...context, ceiling })
  if (params.action === 'agents') {
    const found = await run(request)
    const agents = found.agents.filter(item => allowed.has(item.id)).map(item => ({ ...item, limit: allowed.get(item.id) }))
    const limit = [...allowed.values()].reduce((a, b) => accessWithin(a, b) ? b : a, 'read')
    return { ...found, agents, limit }
  }
  if (params.action === 'sessions' && !params.history) {
    const result = await run(request)
    return { ...result, sessions: result.sessions.filter(session => allowed.has(session.agent) && !session.ref?.startsWith('company-run:')) }
  }
  let agent = params.agent
  if (params.action !== 'start' && params.action !== 'sessions') {
    const { sessions } = await run({ action: 'sessions' })
    const found = sessions.find(row => row.id === params.session)
    if (!found || found.ref?.startsWith('company-run:')) denied('此会话不能由当前设备操作。')
    agent = found.agent
    const ceiling = allowed.get(agent)
    if (!ceiling || !Object.hasOwn(ACCESS, found.access) || !accessWithin(found.access, ceiling)) denied('权限已调整，请按当前权限新建会话。')
  }
  const ceiling = allowed.get(agent)
  if (!ceiling) denied('这台电脑未接入或已停用所选 Agent。')
  if (params.action === 'start') {
    request.access ??= ceiling
    if (!Object.hasOwn(ACCESS, request.access) || !accessWithin(request.access, ceiling))
      denied('所选权限超过这台电脑允许的范围。')
    if (request.resume && ceiling !== 'full') denied('当前权限只允许新建会话。')
  }
  return run(request, ceiling)
}

// The host router only sends RpcError messages to a peer. Keep the same boundary
// for policy-limited runs, shared runs and the owner's original command path.
export async function agentRpc(RpcError, invoke) {
  try { return await invoke() }
  catch (error) {
    if (error instanceof RpcError) throw error
    throw new RpcError(error?.code ?? 'AGENT_FAILED', error?.message ?? String(error))
  }
}
