/**
 * linxiq's side of the Agents it runs here (keeper.js): it starts the keeper's process, passes on what a commander asks,
 * and keeps the rules of this computer:
 *
 *   limit      how far an Agent run here may go on its own at most (settings.agentRuntime.limit, the access levels of
 *              catalog.js; 'edit' until the person sets another)
 *   approvals  a step an Agent asks about is the person's to allow: asked on the account, by email, like every step held
 *              for them (confirm.js). A commander can refuse it, never allow it: `person` never comes from a request
 */
import { spawn } from 'node:child_process'
import { hostname } from 'node:os'
import { ACCESS, accessWithin } from './catalog.js'
import { failure } from './connection.js'
import { askKeeper } from './pipe.js'

const ACTIONS = new Set(['agents', 'sessions', 'start', 'send', 'read', 'wait', 'stop', 'close', 'answer'])
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * @param {{ home: string | (() => string), keeperFile?: string, version: string, limit?: () => string | undefined, confirm?(step: object): Promise<any>, device?: string,
 *   log?(line: string): void, ask?: typeof askKeeper, launch?(home: string): void }} options
 *   home: whose Agents they are: in a Windows service install the person's signed in now, and it throws while nobody is
 */
export function createAgentRuntime({ home: where, keeperFile, version, limit = () => undefined, confirm, device = hostname(), log = () => {}, ask = askKeeper,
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

  /** While an Agent is at work: what it asks goes to the person, each step once. */
  function watch() {
    if (watching || closed || !confirm) return
    const home = homeNow(), held = new Map() // ask id → AbortController of its confirmation
    watching = (async () => {
      try {
        for (;;) {
          const { asks, busy } = await ask(home, 'asks', { known: [...held.keys()], waitMs: 25_000 })
          if (closed) return
          const there = new Set(asks.map(item => item.id))
          for (const [id, lifetime] of held) if (!there.has(id)) { lifetime.abort(); held.delete(id) }
          for (const item of asks) if (!held.has(item.id)) {
            const lifetime = new AbortController()
            held.set(item.id, lifetime)
            void decide(home, item, lifetime.signal)
          }
          if (!busy) return
        }
      } catch (error) { log(`agents: ${error.message}`) } finally {
        for (const lifetime of held.values()) lifetime.abort()
        watching = undefined
      }
    })()
  }
  async function decide(home, { id, session, agentName, title, details, cwd, sessionTitle }, signal) {
    let decision = 'allow', reason
    try {
      await confirm({ kind: 'command.each', title: `${agentName} 在 ${device} 请求：${title}`.slice(0, 120), signal,
        details: [...details, `目录：${cwd}`, ...(sessionTitle ? [`任务：${sessionTitle}`] : [])] })
    } catch (error) {
      if (signal.aborted) return
      decision = 'reject'
      log(`agents: ${agentName} may not: ${error.message}`)
      reason = error.refused ? undefined : `The person did not allow "${title}" (${error.message}). Carry on without it, or say what you need.`
    }
    await ask(home, 'answer', { session, ask: id, decision, ...(reason ? { reason } : {}), by: 'person', person: true }).catch(error => log(`agents: ${error.message}`))
  }

  return {
    /**
     * One request: { action, … }. `elsewhere`: from another computer of the account, whose processes are not this one's;
     * it says itself how many Agents stand behind it (`depth`).
     */
    async handle({ action, person, caller, ...params } = {}, signal, { elsewhere = false } = {}) {
      if (!elsewhere) params.caller = caller
      if (action === 'depth') return ask(homeNow(), 'depth', params).catch(() => ({ depth: 0 }))
      if (!ACTIONS.has(action)) throw failure(`Unknown action ${String(action).slice(0, 40)}`, 'INVALID')
      if (action === 'start') {
        const most = ACCESS[limit()] ? limit() : 'edit'
        params.access ??= accessWithin('edit', most) ? 'edit' : most
        if (!ACCESS[params.access]) throw failure(`access: ${Object.keys(ACCESS).join(', ')}`, 'INVALID')
        if (!accessWithin(params.access, most)) throw failure(`On this computer an Agent run by linxiq may have at most "${most}" (${ACCESS[most].name}); the person can change it`, 'ACCESS_LIMIT')
      }
      const result = await call(action, params, signal)
      if (action === 'start' || action === 'send') watch()
      return action === 'agents' ? { ...result, limit: ACCESS[limit()] ? limit() : 'edit' } : result
    },
    /** linxiq started again: the Agents went on meanwhile, and what they asked is taken up. */
    async resume() { if (await Promise.resolve().then(() => ask(homeNow(), 'hello')).then(({ busy }) => busy > 0, () => false)) watch() },
    /** Whether an Agent is at work (linxiq then does not update where that would end it). */
    get working() { return !!watching },
    close() { closed = true },
  }
}
