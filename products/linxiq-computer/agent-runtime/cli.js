/**
 * `linxiq agent run | sessions | read | send | wait | stop | close | answer`: the Agents linxiq runs on this computer, from
 * a terminal, a script, or another Agent's background command (wait ends when there is something to hear, which is how
 * a commander that lives in its own app is woken).
 */
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { notKept, sessionAt, sessionName } from './remote.js'
import { transcript } from './transcript.js'

export const AGENT_RUNTIME_COMMANDS = ['run', 'sessions', 'read', 'send', 'wait', 'stop', 'close', 'answer', 'allowed', 'revoke']
export const AGENT_RUNTIME_USAGE = `  agent run <agent> "<任务>" [--cwd <目录>] [--access read|ask|folder|edit|full] [--model <名称>] [--effort <档位>] [--title <名称>]
            [--image <文件>]... [--resume <对话>] [--detach] [--on <电脑>]
            [--ref <编号>] [--max-minutes <分钟>] [--max-steps <步数>]
                                         让本机的另一个 Agent 干活，显示过程，直到做完；--detach：开工后马上返回会话编号；
                                         --on：在账号里的另一台电脑上（--cwd 是那台电脑上的目录），会话写成 <电脑>/<编号>；
                                         --access folder：只能改这个目录，越界一律拒绝，不联网（目前只有 Mac 上的 Codex）；
                                         --ref：为哪件任务，记进会话和那台电脑的操作记录；
                                         --max-minutes、--max-steps：一轮最多多久、多少步，到了就停下，可以再用 send 让它接着做
  agent wait <会话> [--after <信号>]      等到它做完、提问或失败，再显示结果（适合放在后台，结束时叫醒指挥者）
  agent send <会话> "<话>" [--queue]      插一句话；--queue：等这一轮做完再说
  agent read <会话> [--thoughts]          看它做了什么
  agent sessions [--agent <agent>] [--history] [--on <电脑>]   灵栖启动的会话；--history：那个 Agent 自己以前的对话（run --resume 可接着聊）
  agent stop | close <会话>               打断当前这一轮；关闭会话
  agent answer <会话> <请求> --reject [--reason <话>] | --values <json>    拒绝一步，或回答它的提问（允许只能由本人在网页上点）
  agent allowed                          你允许过哪些 Agent 在这台电脑上自己运行命令（每个只在第一次问你）
  agent revoke <agent>                   收回：它下次要运行命令时再问你`

const STR = { type: 'string' }, YES = { type: 'boolean' }
const OPTIONS = {
  run: { cwd: STR, access: STR, model: STR, effort: STR, title: STR, resume: STR, image: { ...STR, multiple: true }, detach: YES, on: STR, ref: STR, 'max-minutes': STR, 'max-steps': STR },
  sessions: { agent: STR, history: YES, on: STR }, read: { thoughts: YES, since: STR }, send: { queue: YES, image: { ...STR, multiple: true } },
  wait: { after: STR }, stop: {}, close: {}, answer: { reject: YES, reason: STR, values: STR }, allowed: {}, revoke: {},
}
const STATE = { starting: '正在启动', running: '正在干活', waiting: '等答复', idle: '这一轮做完了', failed: '启动失败', closed: '已关闭', limit: '到上限停下了' }
const SHOWN = { task: '▶ ', steer: '▶ (插话) ', text: '', thought: '· ', tool: '  ', plan: '计划\n', ask: '？请求：', answer: '  答复：', end: '■ ', note: '  ' }

const stateOf = info => info.state === 'idle' && info.last?.error ? '这一轮出错了' : info.state === 'idle' && info.last?.stopReason === 'cancelled' ? '这一轮停下了' : STATE[info.state] ?? info.state
const line = (info, on) => `${sessionName(on, info.id)}  ${info.agentName}  ${stateOf(info)}  ${info.ref ? `[${info.ref}] ` : ''}${info.title ?? ''}\n    ${info.cwd}  第 ${info.turns} 轮${info.last?.error ? `  ${info.last.error}` : info.last?.refused ? `  被拒绝的一步：${info.last.refused}` : ''}`
function outcome(info, on) {
  const asks = info.asks.map(ask => `${ask.kind === 'question' ? `提问 ${ask.id}` : `等本人允许 ${ask.id}`}：${[ask.title, ...ask.details.filter(item => item !== ask.title)].join('\n')}${ask.fields ? `\n要填：${JSON.stringify(ask.fields)}` : ''}`)
  return [line(info, on), ...asks, ...(info.state !== 'waiting' && info.last?.reply ? ['', info.last.reply] : [])].join('\n')
}
/** Not done: it failed, or was stopped at its limit. */
const failed = info => ['failed', 'limit'].includes(info.state) || !!info.last?.error

/** Waits while it works, and while only the person can answer what it asks (they hear of it by email). */
async function settle(call, session, { after, onAsk = () => {} } = {}) {
  let info, seen = after
  const told = new Set()
  for (;;) {
    info = (await call({ action: 'wait', session, after: seen, waitMs: 50_000 })).session
    for (const ask of info.asks) if (!told.has(ask.id)) { told.add(ask.id); if (ask.kind === 'permission') onAsk(ask) }
    if (!['starting', 'running', 'waiting'].includes(info.state) || info.asks.some(ask => ask.kind === 'question')) return info
    if (after !== undefined && info.signal > after && info.state !== 'waiting') return info
    seen = info.signal
  }
}

/** Prints what happens as it happens, each thing once it is whole. */
async function follow(call, session, output, since = 0) {
  const entries = [], shown = new Set()
  let next = since
  for (;;) {
    const reply = await call({ action: 'read', session, since: next, raw: true, waitMs: 25_000 })
    entries.push(...reply.entries)
    next = reply.next
    const over = !['starting', 'running', 'waiting'].includes(reply.session.state)
    const items = transcript(entries)
    items.forEach((item, at) => {
      const key = `${at}`
      if (shown.has(key) || (!over && (at === items.length - 1 && item.kind === 'text' || item.kind === 'tool' && item.text.startsWith('…')))) return
      shown.add(key)
      output(`${SHOWN[item.kind]}${item.text}`)
    })
    if (over && next >= reply.session.seq) return reply.session
    if (reply.session.asks.some(ask => ask.kind === 'question')) return reply.session
  }
}

/**
 * @returns the exit code. `here(params)` is one request to linxiq on this computer; `elsewhere(computer)` resolves the same
 * for another one, asked as the Agent `as`. `allowances({ revoke? })`: who works here without asking (allowed.js).
 */
export async function runAgentRuntimeCli({ args, here, elsewhere, allowances, as, output = console.log, cwd = process.cwd() }) {
  const [command, ...rest] = args
  const { values: flags, positionals } = parseArgs({ args: rest, options: { ...OPTIONS[command], json: YES, as: STR }, allowPositionals: true })
  const [given, ...others] = positionals, words = others.join(' ')
  const named = !['run', 'sessions'].includes(command), place = named ? sessionAt(given) : { session: given }
  const first = place.session, on = flags.on ?? place.device
  const call = on ? await elsewhere(on) : here
  const path = file => on ? file : resolve(cwd, file) // a path there is taken as it is
  const usage = text => { throw new Error(`用法：linxiq agent ${text}`) }
  const show = info => output(flags.json ? JSON.stringify(info, null, 2) : outcome(info, on))

  if (command === 'allowed' || command === 'revoke') {
    if (command === 'revoke' && !given) usage('revoke <agent>')
    const { agents } = await allowances(command === 'revoke' ? { revoke: given } : {})
    if (flags.json) output(JSON.stringify(agents, null, 2))
    else output([...(command === 'revoke' ? [`已收回 ${given}：它下次要运行命令时会再问你`] : []),
      agents.map(item => `${item.agent}  ${item.name ?? ''}  ${item.at} 起${item.by ? `，${item.by} 同意的` : ''}`).join('\n') || '没有 Agent 可以自己运行命令；第一次要运行时会发邮件问你'].join('\n'))
    return 0
  }
  if (command === 'sessions') {
    const { sessions, history } = await call({ action: 'sessions', agent: flags.agent, history: flags.history })
    if (flags.json) output(JSON.stringify(sessions ?? history, null, 2))
    else if (history) output(history.map(item => `${item.resume}  ${item.title ?? ''}\n    ${item.cwd ?? ''}  ${item.updatedAt ?? ''}`).join('\n') || '没有以前的对话')
    else output(sessions.map(info => line(info, on)).join('\n') || '还没有会话')
    return 0
  }
  if (command === 'run') {
    if (!first || !words) usage('run <agent> "<任务>"')
    if (on && !flags.cwd) usage(`run <agent> "<任务>" --on ${on} --cwd <那台电脑上的目录>（~ 是那边的主目录）`)
    const behind = on ? await here({ action: 'depth' }).catch(() => undefined) : undefined, ref = flags.ref ?? behind?.ref
    const limits = { ...(flags['max-minutes'] !== undefined ? { maxMs: Math.round(Number(flags['max-minutes']) * 60_000) } : {}), ...(flags['max-steps'] !== undefined ? { maxSteps: Number(flags['max-steps']) } : {}) }
    const { session } = await call({ action: 'start', agent: first, task: words, depth: behind?.depth, cwd: path(flags.cwd ?? '.'), access: flags.access, model: flags.model, effort: flags.effort,
      title: flags.title, resume: flags.resume, images: flags.image?.map(path), by: 'linxiq agent run', ref, ...limits })
    const missed = notKept({ ref, ...limits }, session)
    if (missed.length && !flags.json) output(`那台电脑上的灵栖版本较旧，没有理会 ${missed.join('、')}${missed.some(name => name !== 'ref') ? '：它会一直做下去，要停就用 stop' : ''}`)
    const passed = flags.json && missed.length ? { passedOver: missed } : {}
    if (flags.detach) { show({ ...session, ...passed }); return 0 }
    const name = sessionName(on, session.id)
    if (!flags.json) output(`会话 ${name}（linxiq agent stop ${name}${on && as ? ` --as ${as}` : ''} 可以打断）`)
    const info = flags.json ? await settle(call, session.id) : await follow(call, session.id, output)
    if (flags.json) show({ ...info, ...passed })
    else if (info.asks.length || info.last?.refused) output(outcome(info, on))
    return failed(info) ? 1 : 0
  }
  if (!first) usage(`${command} <会话>`)
  if (command === 'wait') {
    const info = await settle(call, first, { after: flags.after === undefined ? undefined : Number(flags.after), onAsk: ask => { if (!flags.json) output(`等本人允许：${ask.title}`) } })
    show(info)
    return failed(info) ? 1 : 0
  }
  if (command === 'read') {
    const reply = await call({ action: 'read', session: first, since: Number(flags.since) || 0, thoughts: flags.thoughts, raw: flags.json, limit: 100_000 })
    output(flags.json ? JSON.stringify(reply, null, 2) : reply.text || '（还没有内容）')
    return 0
  }
  if (command === 'send') {
    if (!words) usage('send <会话> "<话>"')
    const { delivered, session } = await call({ action: 'send', session: first, text: words, queue: flags.queue, images: flags.image?.map(path) })
    output(flags.json ? JSON.stringify({ delivered, session }, null, 2) : { started: '已开始新的一轮', steered: '已插进正在做的这一轮', queued: '排在这一轮之后' }[delivered])
    return 0
  }
  if (command === 'answer') {
    if (!others[0] || (!flags.reject && !flags.values)) usage('answer <会话> <请求> --reject [--reason <话>] | --values <json>')
    show((await call({ action: 'answer', session: first, ask: others[0], by: 'linxiq agent', ...(flags.reject ? { decision: 'reject', reason: flags.reason } : { values: JSON.parse(flags.values) }) })).session)
    return 0
  }
  show((await call({ action: command, session: first })).session)
  return 0
}
