/** Company vault (s19, part 6). Only the two ends of link.company see the value, never the tool result. */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createAgentScopes } from '../agent-scopes.js'
import { createDevicePolicy } from '../device-policy.js'
import { mask, requestWithSecret, SecretUses } from '../vault-secrets.js'
import { companyError } from './service.js'
import { createWhere } from './where.js'

/** The company end. Use the same account, connection identity and run format as here.js. No caller-supplied actor. */
export async function giveSecret(here, { company, secret, for: purpose, host, run }, caller) {
  if (!caller.user || !here.list(caller).some(one => one.id === company)) throw companyError('NOT_FOUND', '这台电脑上没有这家公司')
  if (!here.runs(company)) throw companyError('OFFLINE', '公司现在不在线')
  const device = caller.identity
  if (!device || !caller.agent && run === undefined) throw companyError('NOT_ALLOWED', '只有员工能用公司保险箱')
  let actor = { kind: 'agent', identity: device, name: caller.name, device }
  if (run !== undefined) {
    const match = typeof run === 'string' && /^([\w-]{1,60})\.([\w-]{1,100})$/.exec(run)
    if (!match) throw companyError('INVALID', '派活钥匙的写法不对')
    actor = { kind: 'run', run: match[1], key: match[2], device }
  }
  return here.service(company).handle({ actor, action: 'secret.use', via: 'linxiq', params: { secret, for: purpose, ...(host ? { host } : {}) } })
}

// The command runs in this process, so check the local runtime's saved restrictions as well as its switch.
// A policy requiring interactive confirmation cannot be satisfied by a signed vault entry.
function mayRun(home, link) {
  const endpoint = link.runtime.identities.current().deviceId, server = () => link.status().serverUrl
  const service = process.platform === 'win32' && process.env.ProgramData && !process.env.LINXIQ_HOME && join(process.env.ProgramData, 'linxiq')
  const local = service && existsSync(join(service, 'install.json')) ? service : dirname(dirname(home))
  const scopes = createAgentScopes({ home: local, server }), policy = createDevicePolicy({ home: local, server })
  if (scopes.companyOnly(endpoint) || !scopes.allows(endpoint, 'command')) fail('这个 Agent 没有本机的命令权限')
  if (policy.value('command.each') === 'confirm') fail('这台电脑要求逐条确认命令，公司保险箱暂时不能在这里执行命令')
  if (policy.value('agent.new') === 'confirm') {
    const admitted = JSON.parse(readFileSync(join(local, 'admitted-agents.json'), 'utf8'))
    if (!admitted.includes(endpoint)) fail('请先让本人允许这个 Agent 在本机执行命令')
  }
}

// The Agent's ordinary request() only sends op=request and may queue writes. Keep this RPC off the outbox,
// using the Agent's own sign-in, never that of the person at the computer.
async function channel(controller, action) {
  const { home, agentName, feedback } = controller
  const { controller: role } = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'))
  if (!agentName || !role?.server) throw companyError('OFFLINE', '请先让这个 Agent 登录灵栖')
  const { LinkController } = await import('../../../core/sdk/remote-controller/index.js')
  const link = new LinkController({ home, server: role.server, name: role.name ?? agentName, connectionSource: 'linxiq-agent',
    logger: { debug() {}, info() {}, warn() {}, error() {} } })
  try {
    await link.start()
    if (action === 'run') mayRun(home, link)
    const where = createWhere({ here: { runs: () => false }, isHere: () => false, server: feedback,
      connect: async device => (await link.connect(device)).client, drop: device => link.drop(device) })
    return { send: where.send, close: () => link.close() }
  } catch (error) { await link.close(); throw error }
}

const fail = message => { throw companyError('NOT_ALLOWED', message) }
const match = (item, key) => item.id === key || item.name.toLowerCase() === key.toLowerCase()
const keyOf = ref => String(ref ?? '').trim()

// Ask as this Agent (or as the employee started for this run). The company filters membership and paused Agents.
// A closed vault or an unreachable company must not hide the entries from the others.
async function available({ companies, mine }, wanted, signal) {
  const work = await mine?.().catch(() => undefined)
  const all = await companies.list().catch(() => [])
  const selected = wanted ? all.filter(one => one.id === wanted || one.name === wanted) : all
  if (wanted && selected.length !== 1) fail(selected.length ? '有几家公司同名，请用公司编号（company）' : '找不到这家公司，请核对 company')
  const lists = await Promise.all(selected.map(async one => {
    const run = one.id === work?.company ? work.run : undefined
    if (one.online === false) {
      if (wanted) fail('放公司的电脑现在不在线')
      return []
    }
    try {
      const { secrets } = await companies.request(one.id, { action: 'secret.list', ...(run ? { run } : {}) }, signal)
      return secrets.map(({ id, name, kind, hosts, command }) => ({ id, name, kind, hosts, command, company: one, run }))
    } catch {
      if (wanted) fail('没能列出公司保险箱，请确认员工在岗、公司在线')
      return []
    }
  }))
  return lists.flat()
}

function choose(items, personal, refs, wanted) {
  const chosen = refs.map(keyOf).map(key => {
    const found = items.filter(item => match(item, key))
    if (found.length > 1 || !wanted && found.length && personal.some(item => match(item, key))) fail('有同名的条目，请用 company 写明公司名或公司编号，也可以用条目编号')
    return found[0]
  })
  if (!wanted && !chosen.some(Boolean)) return
  if (!chosen.length || chosen.some(item => !item)) fail('没有找到给你的公司条目，个人和公司的条目不能在同一条命令里混用')
  if (chosen.some(item => item.company.id !== chosen[0].company.id)) fail('一次只能用一家公司的条目，请写明 company')
  if (chosen[0].company.hosted) fail('托管的公司暂时不能取用保险箱条目')
  return chosen
}

async function perform(controller, args, chosen, uses, signal) {
  const { action, command, cwd, timeoutMs, url, headers, body, method } = args
  const keys = Object.keys(args.env ?? {})
  let host
  if (action === 'request') {
    try { host = new URL(url).hostname } catch { fail('请填写完整的请求网址') }
  } else if (!keys.length || keys.length > 8 || keys.some(key => !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key))) {
    fail('env 要写 1 到 8 个环境变量名和对应的条目名')
  }
  const unique = [...new Set(chosen)], found = new Map()
  const record = ok => unique.forEach(item => uses.record({ agent: controller.agentName, secret: item.id, name: item.name, mode: action, host, ok }))
  try {
    const port = await channel(controller, action)
    try {
      for (const { company, id, run } of unique) {
        const one = await port.send(company.id, 'secret', { secret: id, for: action, ...(host ? { host } : {}), ...(run ? { run } : {}) }, signal)
        if (!one?.value || typeof one.value !== 'string' || action === 'run' && one.command !== true) fail('公司没有允许这次使用')
        found.set(id, one)
      }
    } finally { await port.close().catch(() => {}) }
    signal?.throwIfAborted()
    let result
    if (action === 'request') {
      result = await requestWithSecret(found.get(chosen[0].id), { url, method: String(method ?? 'GET').toUpperCase(), headers, body })
    } else {
      const { executeCommand } = await import('../computer/operations.js')
      const secrets = [...found.values()], env = Object.fromEntries(keys.map((key, i) => [key, found.get(chosen[i].id).value]))
      const out = await executeCommand({ command, cwd, timeoutMs, env }, { signal })
      result = { ...out, stdout: mask(out.stdout, secrets), stderr: mask(out.stderr, secrets) }
    }
    record(true)
    return result
  } catch {
    // A network or process error can quote a header, an environment value, or a whole request.
    record(false)
    fail(action === 'request' ? '公司保险箱请求未完成，请检查授权、网址和连接' : '未能用公司保险箱执行命令，请检查授权和命令')
  }
}

/** The MCP process keeps only recent use metadata in memory. The company keeps the permanent audit. */
export function companySecrets(controller, masterId, masterName) {
  const uses = new SecretUses({ device: () => masterName })
  return async (args, target, devices, signal) => {
    const { action, company, device, env, secret } = args
    const items = await available(controller.membership, company, signal)
    if (!items.length && !company) return
    const personal = !company && target ? await controller.secrets(target.deviceId, { action: 'list' }).catch(() => undefined) : undefined
    if (action === 'list') {
      const lines = [...(personal?.secrets ?? []), ...items].map(item => {
        const source = item.company ? `公司的：${item.company.name}（${item.company.id}）` : `个人的：${personal.device ?? target.name}`
        return `- ${item.name}（${source}，${item.id}，${item.kind}）能发往：${item.hosts.join('、') || '无'}，${item.command && (item.company || personal.commands) ? '能' : '不能'}用于命令${item.note ? '，' + item.note : ''}`
      })
      return lines.join('\n') || '没有给你的公司保险箱条目'
    }
    const chosen = choose(items, personal?.secrets ?? [], action === 'run' ? Object.values(env ?? {}) : [secret], company)
    if (!chosen) return
    if (!company && target && !personal) fail('没能核对个人保险箱是否有同名条目，请写明公司（company）')
    const local = devices.find(one => !one.browser && one.online !== false && masterId && one.describe?.machineId === masterId)
    if (device && (!local || target?.deviceId !== local.deviceId)) fail('公司的条目只能在这个 Agent 所在的电脑上用')
    if (action === 'run') {
      const description = local && (controller.describe ? await controller.describe(local.deviceId).catch(() => undefined) : local.describe)
      if (!description?.connectors?.some(one => one.type === 'computer' && one.tools.includes('command'))) fail('这台电脑没有打开执行命令')
    }
    return perform(controller, args, chosen, uses, signal)
  }
}
