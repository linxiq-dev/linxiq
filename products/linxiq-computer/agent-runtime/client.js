/**
 * linxiq's side of the Agents it runs here (keeper.js): it starts the keeper's process, passes on what a commander asks,
 * and keeps the rules of this computer:
 *
 *   limit      how far an Agent run here may go on its own at most (settings.agentRuntime.limit, the access levels of
 *              catalog.js; 'edit' until the person sets another)
 *   approvals  a step an Agent asks about is the person's to allow, asked on the account, by email (confirm.js): once for
 *              each Agent on this computer, at its first step beyond what it may do; from then on it is not asked again
 *              (allowed.js). Each step is asked about only where the person wants every command confirmed (`each`) or the
 *              session was started with access "ask"; none at all where the person lets Agents run commands
 *              (`trusting`). A no holds for the session, no answer for its turn: one task does
 *              not send one email after another. A commander can refuse a step, never allow it: `person` never comes
 *              from a request
 *   record     what the sessions started for a task (`ref`) did goes into this computer's operation record, also what
 *              they did while linxiq was not running
 */
import { spawn } from 'node:child_process'
import { hostname } from 'node:os'
import { ACCESS, AGENTS, accessWithin } from './catalog.js'
import { failure } from './connection.js'
import { askKeeper } from './pipe.js'
import { deniedText, peerGrant } from '../peer-grant.js'
import { askSharedPermissionHere, resumeShares, sharedAgent } from '../company/shares.js'

const ACTIONS = new Set(['agents', 'sessions', 'start', 'send', 'read', 'wait', 'stop', 'close', 'answer'])
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
/** Allowances that last as long as this process (allowed.js keeps them). */
const memory = () => { const agents = new Set(); return { has: agent => agents.has(agent), add: agent => { agents.add(agent) } } }

/**
 * @param {{ home: string | (() => string), keeperFile?: string, version: string, limit?: () => string | undefined, confirm?(step: object): Promise<any>,
 *   allowed?: { has(agent: string): boolean, add(agent: string, how: object): void }, each?: () => boolean, device?: string,
 *   log?(line: string): void, record?(line: object): void, ask?: typeof askKeeper, launch?(home: string): void }} options
 *   home: whose Agents they are: in a Windows service install the person's signed in now, and it throws while nobody is
 */
export function createAgentRuntime({ home: where, keeperFile, version, limit = () => undefined, pluginContext = () => undefined, confirm, allowed = memory(), each = () => false, trusting = () => false, device = hostname(), log = () => {}, record, ask = askKeeper,
  launch = home => spawn(process.execPath, [keeperFile, home], { detached: true, stdio: 'ignore', windowsHide: true }).unref() }) {
  const homeNow = typeof where === 'function' ? where : () => where
  let starting, watching, closed = false

  async function start(home) {
    // One left by an earlier version of linxiq goes as soon as none of its Agents is at work.
    const there = await ask(home, 'hello').catch(() => undefined)
    if (there && (there.version === version || there.busy)) return
    if (there) { await ask(home, 'quit').catch(() => {}); await pause(500) }
    launch(home)
    for (let i = 0; i < 50; i++) {
      await pause(100)
      if (await ask(home, 'hello').catch(() => undefined)) return
    }
    throw failure('The Agent keeper did not start', 'KEEPER_START')
  }

  async function call(method, params, signal) {
    const home = homeNow()
    try { return await ask(home, method, params, signal) } catch (error) {
      if (error.code !== 'KEEPER_GONE') throw error
      await (starting ??= start(home).finally(() => { starting = undefined }))
      return ask(home, method, params, signal)
    }
  }

  let noting, more
  /** Takes down what the sessions with a `ref` did; the keeper gives each line again until it hears that it was
   *  (one left by an earlier version knows of no such thing). */
  function note(home) {
    if (!record) return undefined
    more = true // also while it is being done: the answer on its way may be from before
    return noting ??= (async () => {
      try {
        for (let taken; more || taken;) {
          more = false
          const { lines, next } = await ask(home, 'records', taken ? { taken } : {})
          for (const line of lines) record(line)
          taken = lines.length ? next : undefined
        }
      } catch (error) { if (!['KEEPER_GONE', 'INVALID'].includes(error.code)) log(`agents: ${error.message}`) } finally { noting = undefined }
    })()
  }

  /** While an Agent is at work: what it asks goes to the person, each step once. */
  function watch() {
    if (watching || closed || !confirm) return
    const home = homeNow(), held = new Map() // ask id → AbortController of its confirmation
    watching = (async () => {
      try {
        for (;;) {
          const { asks, busy, sharedPermissions } = await ask(home, 'asks', { known: [...held.keys()], waitMs: 25_000 })
          if (closed) return
          await note(home)
          const there = new Set(asks.map(item => item.id))
          for (const [id, lifetime] of held) if (!there.has(id)) { lifetime.abort(); held.delete(id) }
          for (const item of asks) if (!held.has(item.id)) {
            const lifetime = new AbortController()
            held.set(item.id, lifetime)
            void decide(home, item, lifetime.signal, sharedPermissions).catch(error => log(`agents: ${error.code ?? error.message}`))
          }
          if (!busy) return
        }
      } catch (error) { log(`agents: ${error.message}`) } finally {
        for (const lifetime of held.values()) lifetime.abort()
        watching = undefined
      }
    })()
  }
  const asking = new Map()   // agent → { answer, stop, waiting }: the one question about it that is open
  const declined = new Map() // session → the turn the person gave no answer in, or Infinity once they said no
  /** May this Agent go on by itself on this computer? One question for all of its steps that wait. */
  function askOnce({ agent, agentName, title, details, cwd, sessionTitle }, signal) {
    let open = asking.get(agent)
    if (!open) {
      const stop = new AbortController()
      open = { stop, waiting: 0 }
      open.answer = confirm({ kind: 'command.each', title: `让 ${device} 上的 ${agentName} 自己动手干活`.slice(0, 120), signal: stop.signal,
        details: [...(sessionTitle ? [`正在做的事：${sessionTitle}`] : []), '它要运行命令、改文件才能往下做。同意以后，它在这台电脑上干活不再一步步问你。', `在哪个文件夹：${cwd}`, '只问这一次。想收回，在灵栖的 设置 → Agent 接入'],
        technical: [title, ...details.filter(item => item !== title)].join('\n') })
        .then(answer => allowed.add(agent, { name: agentName, by: answer?.by })).finally(() => { if (asking.get(agent) === open) asking.delete(agent) })
      asking.set(agent, open)
    }
    open.waiting++
    // Every step that waits for it is gone (its turn was stopped): nothing is asked any more.
    signal.addEventListener('abort', () => { if (!--open.waiting) { open.stop.abort(); if (asking.get(agent) === open) asking.delete(agent) } }, { once: true })
    return open.answer
  }
  async function decide(home, item, signal, sharedPermissions) {
    const { id, session, agent, agentName, title, details, cwd, sessionTitle, access, turn = 0 } = item, every = access === 'ask' || each()
    if (item.share) {
      await askSharedPermissionHere(item, (decision, challenge) =>
        ask(home, 'answer', { session, ask: id, decision, challenge, by: '电脑主人在本机确认', person: true }, signal), signal)
      return
    }
    if (!sharedPermissions) {
      // A keeper left running by an older client has no way to bind its shared asks to a signed answer.
      const { session: info } = await ask(home, 'wait', { session, waitMs: 0 }, signal)
      if (!info || signal.aborted || info.requests?.at(-1)?.id.startsWith('company/')) return
    }
    let refusal, reason
    // Where the person lets their Agents run commands, one working here may too: recorded, not asked.
    const free = !every && trusting()
    if (!free && !every && !allowed.has(agent) && turn <= (declined.get(session) ?? -1)) refusal = 'asked already'
    else if (!free && (every || !allowed.has(agent))) {
      try {
        await (every ? confirm({ kind: 'command.each', title: `${device} 上的 ${agentName} 要做下一步`.slice(0, 120), signal,
          details: [...(sessionTitle ? [`正在做的事：${sessionTitle}`] : []), `这一步：${title}`.slice(0, 400), `在哪个文件夹：${cwd}`, '你设了每一步都问你，所以来问你。同意只管这一步。'], technical: details.join('\n') || title }) : askOnce(item, signal))
      } catch (error) {
        if (signal.aborted) return
        refusal = error.message
        if (!every) declined.set(session, error.refused ? Infinity : turn)
        else if (!error.refused) reason = `The person did not allow "${title}" (${error.message}). Carry on without it, or say what you need.`
      }
    }
    if (refusal) {
      log(`agents: ${agentName} may not: ${refusal}`)
      // Told once, with the question they said no to.
      if (!every && refusal !== 'asked already') reason = `The person has not let ${agentName} run commands or use tools by itself on this computer. Do what you can without them, then say what is left.`
    }
    await ask(home, 'answer', { session, ask: id, decision: refusal ? 'reject' : 'allow', ...(reason ? { reason } : {}), by: free ? 'commands are on here' : allowed.has(agent) && !every ? 'allowed before' : 'person', person: true }).catch(error => log(`agents: ${error.message}`))
  }

  // Only local requests, the account's own peers, and operations prepared by the share guard reach the keeper.
  async function execute({ action, person, challenge: ignored, caller, pluginScope: _ignoredScope, builtinKeys: _ignoredKeys, ...params } = {}, signal, elsewhere = false, challenge, company = false, ceiling) {
    if (!elsewhere) params.caller = caller
    if (action === 'depth') return ask(homeNow(), 'depth', params).catch(() => ({ depth: 0 }))
    if (!ACTIONS.has(action)) throw failure(`Unknown action ${String(action).slice(0, 40)}`, 'INVALID')
    // Only the trusted host process can supply the signed-in account's plugin scope & builtin keys.
    if (['agents', 'start', 'sessions'].includes(action)) {
      const ctx = pluginContext?.()
      if (ctx?.pluginScope) params.pluginScope = ctx.pluginScope
      if (ctx?.builtinKeys && typeof ctx.builtinKeys === 'object') params.builtinKeys = ctx.builtinKeys
    }
    // Only the in-process executor that verifies a target-owner grant can enter
    // this branch. No RPC field can opt a normal command into a company grant.
    const configured = limit()
    const max = Object.hasOwn(ACCESS, configured) ? configured : (company || ceiling) && configured === undefined ? 'full' : 'edit'
    const most = ceiling && Object.hasOwn(ACCESS, ceiling) && accessWithin(ceiling, max) ? ceiling : max
    if (!company || action !== 'start' || params.resume || !params.requestId?.startsWith('company-run:')) delete params.diskAccess
    if (action === 'start') {
      if (company && params.access === 'full') {
        if (!AGENTS.find(agent => agent.id === params.agent)?.modes?.full || params.resume || !params.requestId?.startsWith('company-run:'))
          throw failure('这个程序不支持公司完全访问模式', 'ACCESS_UNAVAILABLE')
        params.companyGrant = true
      } else delete params.companyGrant
      params.access ??= accessWithin('edit', most) ? 'edit' : most
      if (!ACCESS[params.access]) throw failure(`access: ${Object.keys(ACCESS).join(', ')}`, 'INVALID')
      if (!accessWithin(params.access, most)) throw failure(`当前电脑对 Agent 的权限上限为「${ACCESS[most].name}」(at most "${most}")，不足以执行「${ACCESS[params.access].name}」。请前往灵栖「设置 → Agent 接入」调整权限，不会绕过你的权限设置。`, 'ACCESS_LIMIT')
    }
    let result
    try { result = await call(action, challenge ? { ...params, person: true, challenge } : params, signal) } finally {
      // What watch() does not come by: a session closed, or one that did not start.
      if (['start', 'send', 'close'].includes(action)) void Promise.resolve().then(() => note(homeNow())).catch(() => {})
    }
    if (action === 'start' || action === 'send') watch()
    if (action !== 'agents') return result
    if (!company) return { ...result, limit: most }
    return { ...result, limit: most, agents: result.agents.map(agent => ({ ...agent,
      full: most === 'full' && !!AGENTS.find(entry => entry.id === agent.id)?.modes?.full })) }
  }
  async function scoped(request, signal, challenge) {
    if (['start', 'send'].includes(request.action) && !(await call('hello', {}, signal)).sharedPermissions) {
      throw failure('共享电脑上运行 Agent 的组件需要更新，请等正在做的活停下后重试', 'AGENTS_UNSUPPORTED')
    }
    return execute(request, signal, true, challenge)
  }

  return {
    // The connection supplies the peer. A missing peer never proves that a remote call is from this account.
    async handle(request, signal, { elsewhere = false, peer, ceiling } = {}) {
      const grant = peerGrant(peer)
      if (grant || elsewhere && !peer?.deviceId) throw failure(deniedText(grant), 'PERMISSION_DENIED')
      return execute(request, signal, elsewhere, undefined, false, ceiling)
    },
    // Local function reference, never exposed on the control pipe.
    company: (request, signal) => execute(request, signal, false, undefined, true),
    async shared(source, request, signal) {
      return sharedAgent(source, request, scoped, signal)
    },
    /** linxiq started again: the Agents went on meanwhile, and what they asked is taken up. */
    async resume() {
      const busy = await Promise.resolve().then(() => ask(homeNow(), 'hello')).then(there => there.busy, () => undefined)
      if (busy) { watch(); resumeShares(scoped) }
      else if (busy === 0) await note(homeNow())
    },
    /** Whether an Agent is at work (linxiq then does not update where that would end it). */
    get working() { return !!watching },
    close() { closed = true },
  }
}
