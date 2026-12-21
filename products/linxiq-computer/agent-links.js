/**
 * Agents' links to the account's devices, kept by this computer's linxiq for its `linxiq mcp --as <name>` processes.
 *
 * An Agent app may run many sessions at once, each its own `linxiq mcp` (57 of one Agent seen on one computer, about
 * 3 GB): each kept a Remote runtime of its own (its Server connection, a link to every device it called, their
 * keepalives). linxiq running here as the same person (not the Windows service: it would act on the person's files)
 * keeps one link per Agent identity instead, and those processes call through its control pipe (agentLink). The
 * Agent's identity stays its own: the links sign in with the Agent's sign-in in <home>/agents/<name>. Without linxiq
 * here, or an older one, `linxiq mcp` keeps its own link as before.
 *
 * Previews, remote assistance and the computer "here" keep a link in the process: they hold state on the connection.
 */
import { noController, pluginWaitRequest } from './plugins/wait.js'
import { join, resolve } from 'node:path'
import { askPlugin, callDevice, reach } from './link-lost.js'
import { keepSubscriptions, TOOLS_CHANGED } from './resource-watch.js'

const NAME = /^[A-Za-z0-9_.-]{1,64}$/
/** The device RPCs an Agent's process may send through (link.conventions: read and propose in the account notebook; link.flows: the same for the 做法库; link.ssh: a computer's SSH public key; link.agents: the Agents linxiq runs there; link.company: an AI company on that computer; link.alive: whether it still answers; link.canvas: whether the person is there, what they said to it there; link.assist: asking the person at a computer it helps for more). */
const RPCS = new Set(['link.conventions', 'link.flows', 'link.secrets', 'link.proxies', 'link.ssh', 'link.events', 'link.agents', 'link.company', 'link.alive', 'link.canvas', 'link.assist'])

/** linxiq here does not pass this on: it is older than the Agent's process that asks. */
const notPassedOn = message => Object.assign(new Error(message), { code: 'NOT_PASSED_ON' })
/** Whether a shared link refused a request for that reason (0.10.23-rc.34 and before say it in words only): a link of the process's own takes it. */
export const isNotPassedOn = error => error?.code === 'NOT_PASSED_ON' || /^(?:Not a request an Agent sends through|Unknown Agent link request )/.test(error?.message ?? '')

const SESSION_ID = /^[A-Za-z0-9_.:-]{1,128}$/
const MAX_SUBS_PER_SESSION = 256
/** Told to a process on its watch: the Agent's sign-in stopped working while only its subscriptions needed it. */
export const SIGNED_OUT = 'linxiq/signed-out'

/**
 * The runtime's side: `handle({ agent, home, op, args, quiet }, signal)` for the control pipe's agentLink, and
 * `watch({ agent, home, sessionId }, signal, emit)` for what computers say by themselves (agentLinkWatch): the resources
 * this session subscribed to, and lists that changed. `quiet`: asked because of such an announcement, not by the Agent;
 * it neither opens a link nor keeps one open.
 * @param {{ baseHome: string, readSettings(file: string): any, createLink(options: { home: string, server: string, name: string, agent: string }): Promise<any>, serverRequest(link: any, method: string, path: string, body?: any): Promise<any>, idleMs?: number, retryMs?: number[] }} options
 */
export function createAgentLinks({ baseHome, readSettings, createLink, serverRequest, serviceCall = async () => { throw Object.assign(new Error('共享连接不支持公司服务调用'), { code: 'NOT_PASSED_ON' }) }, idleMs = 10 * 60_000, retryMs }) {
  const links = new Map() // agent → { link: Promise<LinkController>, used, calls }
  const watched = new Map() // agent → its subscriptions (resource-watch.js), also while its link is replaced
  const sessions = new Map() // sessionId → { agent, emit, stream }
  const asking = new Map() // quiet requests under way ({ agent, deviceId, answer }), shared by the sessions that heard the same announcement
  const close = agent => {
    const entry = links.get(agent)
    links.delete(agent)
    void entry?.link.then(link => link.close(), () => {})
  }
  const subscriptionsOf = (agent, home) => {
    let kept = watched.get(agent)
    if (!kept) {
      const tell = (event, ids) => {
        for (const id of ids) {
          const session = sessions.get(id)
          if (session?.agent === agent) { try { session.emit(event) } catch { /* its process is going */ } }
        }
      }
      watched.set(agent, kept = keepSubscriptions({ open: () => open(agent, home, true).link, retryMs,
        onEvent: (event, holders) => {
          // What is being answered now may be from before this change.
          if (event.method === TOOLS_CHANGED) for (const [key, asked] of asking) if (asked.agent === agent && asked.deviceId === event.deviceId) asking.delete(key)
          tell(event, holders ?? sessions.keys())
        },
        // The next try uses whatever sign-in there is then. When no process is renewing it already, one is asked to.
        onSignedOut: (holders, tries) => { close(agent); if (tries > 1) tell({ method: SIGNED_OUT }, [...holders].slice(0, 1)) } }))
    }
    return kept
  }
  // An Agent no session called for a while (and holding no active resource subscriptions): its link closes.
  const sweep = setInterval(() => {
    for (const [agent, entry] of links) {
      if (entry.calls === 0 && !watched.get(agent)?.size && Date.now() - entry.used > idleMs) close(agent)
    }
  }, Math.min(60_000, idleMs))
  sweep.unref?.()
  const validateAgent = (agent, home) => {
    if (typeof agent !== 'string' || !NAME.test(agent) || typeof home !== 'string' || resolve(home) !== resolve(join(baseHome, 'agents', agent))) {
      throw new Error('Not an Agent of this computer')
    }
  }
  const open = (agent, home, quiet) => {
    let entry = links.get(agent)
    if (!entry) {
      const role = readSettings(join(home, 'settings.json'))?.controller
      if (!role?.server) throw Object.assign(new Error('This Agent is not signed in to linxiq yet'), { code: 'AGENT_NOT_SIGNED_IN' })
      const link = createLink({ home, server: role.server, name: role.name, agent }).then(link => { subscriptionsOf(agent, home).follow(link); return link })
      entry = { link, used: Date.now(), calls: 0 }
      links.set(agent, entry)
      entry.link.catch(() => { if (links.get(agent) === entry) links.delete(agent) })
    }
    if (!quiet) entry.used = Date.now()
    return entry
  }
  const dropSession = async sessionId => {
    const session = sessions.get(sessionId)
    if (!session) return
    sessions.delete(sessionId)
    await watched.get(session.agent)?.release(sessionId)
  }
  async function watch({ agent, home, sessionId } = {}, signal, emit) {
    validateAgent(agent, home)
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId) || typeof emit !== 'function') {
      throw new Error('Invalid Agent watch session')
    }
    if (signal?.aborted) return { watching: false }
    if (sessions.has(sessionId) && sessions.get(sessionId).agent !== agent) throw new Error('Session belongs to another Agent')
    // The process may be back on a new stream before the old one is seen to end.
    const session = { agent, emit }
    sessions.set(sessionId, session)
    signal?.addEventListener('abort', () => { if (sessions.get(sessionId) === session) void dropSession(sessionId).catch(() => {}) }, { once: true })
    return { watching: true }
  }
  function resourceOf(args, agent) {
    const [deviceId, connector, uri, sessionId] = args
    if (typeof deviceId !== 'string' || typeof connector !== 'string' || !connector.startsWith('plugin:') ||
        typeof uri !== 'string' || typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
      throw new Error('Invalid plugin resource subscription request')
    }
    const session = sessions.get(sessionId)
    if (session && session.agent !== agent) throw new Error('Session belongs to another Agent')
    return { deviceId, connector, uri, sessionId, session }
  }
  async function handle({ agent, home, op, args = [], quiet = false } = {}, signal) {
    validateAgent(agent, home)
    if (!Array.isArray(args) || args.length > 6) throw new Error('Invalid Agent link request')
    // A background waiter is a guest of an existing link. In particular it must
    // never enter open() when that would create another controller for --as.
    if (op === 'pluginWait' && (quiet || !links.has(agent))) throw noController()
    // The Agent signed in again (its old sign-in stopped working): the next call opens a link with the new one. Its
    // sessions and what they subscribed to stay.
    if (op === 'reset') { close(agent); return { reset: true } }
    if (op === 'unwatch') {
      if (typeof args[0] === 'string' && sessions.get(args[0])?.agent === agent) await dropSession(args[0])
      return { ok: true }
    }
    if (quiet) {
      if (!links.has(agent)) throw new Error('No link is open')
      const key = JSON.stringify([agent, op, args])
      let asked = asking.get(key)
      if (!asked) {
        asking.set(key, asked = { agent, deviceId: args[0] })
        asked.answer = answerTo(agent, home, op, args, undefined, true).finally(() => { if (asking.get(key) === asked) asking.delete(key) })
        asked.answer.catch(() => {})
      }
      return asked.answer
    }
    return answerTo(agent, home, op, args, signal, false)
  }
  async function answerTo(agent, home, op, args, signal, quiet) {
    const entry = open(agent, home, quiet)
    entry.calls++
    try {
      const link = await entry.link
      switch (op) {
        case 'pluginWait': {
          const expected = readSettings(join(home, 'settings.json'))?.controller?.server
          if (!expected || new URL(expected).origin !== new URL(link.status()?.serverUrl).origin) throw noController()
          return await pluginWaitRequest(link, args[0], signal)
        }
        case 'status': return { serverUrl: link.status()?.serverUrl }
        case 'devices': return await link.devices({ describe: args[0]?.describe === true, ...(Number.isFinite(args[0]?.describeTimeoutMs) ? { describeTimeoutMs: args[0].describeTimeoutMs } : {}) })
        case 'describe': return await link.describe(args[0])
        case 'resolve': return await link.resolve(args[0])
        case 'resolveBrowser': return await link.resolveBrowser(args[0])
        case 'tools': return await link.tools(args[0], args[1])
        case 'call': return await callDevice(link, args[0], args[1], args[2], args[3], { ...(args[4] ?? {}), signal })
        case 'mcp': {
          if (typeof args[1] !== 'string' || !args[1].startsWith('plugin:')) throw new Error('Not a plugin request an Agent sends through')
          return await askPlugin(link, args[0], args[1], args[2], args[3], { signal })
        }
        case 'subscribe': {
          const { deviceId, connector, uri, sessionId, session } = resourceOf(args, agent)
          if (!session) throw new Error('This session does not watch')
          const kept = subscriptionsOf(agent, home)
          if (!kept.has(sessionId, deviceId, connector, uri) && kept.held(sessionId) >= MAX_SUBS_PER_SESSION) throw new Error('Too many resource subscriptions in this session')
          await kept.subscribe(sessionId, deviceId, connector, uri, { signal })
          // Its process went meanwhile: nobody else would give this up.
          if (!sessions.has(sessionId)) await kept.release(sessionId)
          return {}
        }
        case 'unsubscribe': {
          const { deviceId, connector, uri, sessionId } = resourceOf(args, agent)
          await subscriptionsOf(agent, home).unsubscribe(sessionId, deviceId, connector, uri)
          return {}
        }
        case 'endOperator': return await link.endOperator(args[0], args[1])
        case 'browserOpen': return await link.browserOpen(args[0], args[1])
        case 'browserProfiles': return await link.browserProfiles(args[0], args[1])
        case 'rpc': {
          if (!RPCS.has(args[1])) throw notPassedOn('Not a request an Agent sends through')
          return await (await reach(link, args[0])).client.rpc(args[1], args[2], signal, { timeoutMs: Math.min(Number(args[3]) || 30_000, args[1] === 'link.secrets' ? 300_000 : 120_000) })
        }
        case 'drop': link.drop(args[0]); return { dropped: true }
        case 'server': return await serverRequest(link, args[0], args[1], args[2], { signal })
        case 'serviceCall': return await serviceCall(link, args[0], args[1], { signal })
        default: throw notPassedOn(`Unknown Agent link request ${String(op).slice(0, 40)}`)
      }
    } finally { entry.calls--; if (!quiet) entry.used = Date.now() }
  }
  return { handle, watch, close: () => { clearInterval(sweep); sessions.clear(); for (const kept of watched.values()) kept.close(); for (const agent of [...links.keys()]) close(agent) },
    get size() { return links.size }, subscriptionCount: agent => agent ? (watched.get(agent)?.size ?? 0) : [...watched.values()].reduce((n, kept) => n + kept.size, 0) }
}

/**
 * The process's side: a link to hand local-mcp.js in place of a LinkController, every call going to linxiq here.
 * @param {{ request(params: { op: string, args?: any[], quiet?: boolean }, signal?: AbortSignal): Promise<any>,
 *   watch?: (sessionId: string, onEvent: (event: any) => void, onGone: () => void) => Promise<() => void>, onGone?: () => void, sessionId?: string, serverUrl?: string }} options
 *   onGone: the watch ended by itself (linxiq here stopped or started again), and with it what this session subscribed to
 */
export function agentLinkProxy({ request, watch, onGone = () => {}, sessionId, serverUrl }) {
  let watching, stopWatch, watches = !!watch && !!sessionId
  const listeners = new Set()
  const ensureWatch = async () => {
    if (!watches || stopWatch) return
    if (!watching) {
      let over = false
      const started = watching = watch(sessionId, event => {
        for (const listener of listeners) {
          try { listener(event) } catch {}
        }
      }, () => {
        over = true
        if (watching !== started) return
        stopWatch = watching = undefined
        onGone()
      }).then(stop => { if (watching === started && !over) stopWatch = stop; else stop() },
        error => { if (watching === started) watching = undefined; throw error })
    }
    await watching
  }
  const op = (name, args = [], signal, quiet) => {
    // Listening from the first use on. linxiq here may be older than the watch: then it only does without.
    if (watches && !stopWatch && !watching) void ensureWatch().catch(error => { if (error?.code !== 'LINXIQ_HERE_GONE') watches = false })
    return request({ op: name, args, ...(quiet ? { quiet: true } : {}) }, signal)
  }
  const closeWatch = () => {
    const stop = stopWatch, pending = watching
    watches = false
    stopWatch = watching = undefined
    if (stop) stop(); else void pending?.catch(() => {})
  }
  return {
    shared: true,
    status: () => ({ serverUrl }),
    devices: (options = {}) => op('devices', [{ describe: options.describe === true, ...(Number.isFinite(options.describeTimeoutMs) ? { describeTimeoutMs: options.describeTimeoutMs } : {}) }]),
    describe: (deviceId, { quiet } = {}) => op('describe', [deviceId], undefined, quiet),
    resolve: name => op('resolve', [name]),
    resolveBrowser: name => op('resolveBrowser', [name]),
    tools: (deviceId, connector, { quiet } = {}) => op('tools', [deviceId, connector], undefined, quiet),
    call: (deviceId, connector, name, args, { signal, meta, requestId } = {}) => op('call', [deviceId, connector, name, args, { ...(meta ? { meta } : {}), ...(requestId ? { requestId } : {}) }], signal),
    mcp: (deviceId, connector, method, params, { signal } = {}) => op('mcp', [deviceId, connector, method, params], signal),
    subscribeResource: async (deviceId, connector, uri, { signal } = {}) => {
      await ensureWatch()
      return op('subscribe', [deviceId, connector, uri, sessionId], signal)
    },
    unsubscribeResource: (deviceId, connector, uri, { signal } = {}) => op('unsubscribe', [deviceId, connector, uri, sessionId], signal),
    onResourceNotification: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    endOperator: (deviceId, session) => op('endOperator', [deviceId, session]),
    browserOpen: (deviceId, browser) => op('browserOpen', [deviceId, browser]),
    browserProfiles: (deviceId, params) => op('browserProfiles', [deviceId, params]),
    connect: async deviceId => ({ client: { rpc: (method, params, signal, { timeoutMs } = {}) => op('rpc', [deviceId, method, params, timeoutMs], signal) } }),
    drop: deviceId => { void op('drop', [deviceId]).catch(() => {}) },
    server: (method, path, body, { signal } = {}) => op('server', [method, path, body], signal),
    serviceCall: (target, body, { signal } = {}) => op('serviceCall', [target, body], signal),
    closeWatch,
    close: async () => {
      closeWatch()
      if (sessionId) await op('unwatch', [sessionId]).catch(() => {})
      await op('reset').catch(() => {})
    },
  }
}
