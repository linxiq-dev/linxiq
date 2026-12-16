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
import { join, resolve } from 'node:path'
import { callDevice, reach } from './link-lost.js'

const NAME = /^[A-Za-z0-9_.-]{1,64}$/
/** The device RPCs an Agent's process may send through (link.conventions: read and propose in the account notebook; link.flows: the same for the 做法库; link.ssh: a computer's SSH public key; link.agents: the Agents linxiq runs there; link.alive: whether it still answers). */
const RPCS = new Set(['link.conventions', 'link.flows', 'link.secrets', 'link.ssh', 'link.events', 'link.agents', 'link.alive'])

/** linxiq here does not pass this on: it is older than the Agent's process that asks. */
const notPassedOn = message => Object.assign(new Error(message), { code: 'NOT_PASSED_ON' })
/** Whether a shared link refused a request for that reason (0.10.23-rc.34 and before say it in words only): a link of the process's own takes it. */
export const isNotPassedOn = error => error?.code === 'NOT_PASSED_ON' || /^(?:Not a request an Agent sends through|Unknown Agent link request )/.test(error?.message ?? '')

const SESSION_ID = /^[A-Za-z0-9_.:-]{1,128}$/
const MAX_SUBS_PER_SESSION = 256

/**
 * The runtime's side: `handle({ agent, home, op, args }, signal)` for the control pipe's agentLink,
 * and `watch({ agent, home, sessionId }, signal, emit)` for isolated MCP resource push fan-out.
 * @param {{ baseHome: string, readSettings(file: string): any, createLink(options: { home: string, server: string, name: string, agent: string }): Promise<any>, serverRequest(link: any, method: string, path: string, body?: any): Promise<any>, idleMs?: number }} options
 */
export function createAgentLinks({ baseHome, readSettings, createLink, serverRequest, idleMs = 10 * 60_000 }) {
  const links = new Map() // agent → { link: Promise<LinkController>, used, calls, subs: Map<subKey, Set<sessionId>>, attached: WeakSet<object> }
  const sessions = new Map() // sessionId → { agent, emit, subs: Set<subKey> }
  const subKeyOf = (deviceId, connector, uri) => JSON.stringify([deviceId, connector, uri])
  const close = agent => {
    const entry = links.get(agent)
    links.delete(agent)
    for (const [sid, session] of [...sessions]) {
      if (session.agent === agent) sessions.delete(sid)
    }
    void entry?.link.then(link => link.close(), () => {})
  }
  // An Agent no session called for a while (and holding no active resource subscriptions): its link closes.
  const sweep = setInterval(() => {
    for (const [agent, entry] of links) {
      if (entry.calls === 0 && entry.subs.size === 0 && Date.now() - entry.used > idleMs) close(agent)
    }
  }, Math.min(60_000, idleMs))
  sweep.unref?.()
  const validateAgent = (agent, home) => {
    if (typeof agent !== 'string' || !NAME.test(agent) || typeof home !== 'string' || resolve(home) !== resolve(join(baseHome, 'agents', agent))) {
      throw new Error('Not an Agent of this computer')
    }
  }
  const open = (agent, home) => {
    let entry = links.get(agent)
    if (!entry) {
      const role = readSettings(join(home, 'settings.json'))?.controller
      if (!role?.server) throw Object.assign(new Error('This Agent is not signed in to linxiq yet'), { code: 'AGENT_NOT_SIGNED_IN' })
      entry = { link: createLink({ home, server: role.server, name: role.name, agent }), used: Date.now(), calls: 0, subs: new Map(), attached: new WeakSet() }
      links.set(agent, entry)
      entry.link.catch(() => { if (links.get(agent) === entry) links.delete(agent) })
    }
    entry.used = Date.now()
    return entry
  }
  const fanOut = (agent, entry, deviceId, payload) => {
    if (payload?.event !== 'plugin.resource' || !payload.data || typeof payload.data.method !== 'string') return
    const { connector, method, uri } = payload.data
    if (typeof connector !== 'string' || !connector.startsWith('plugin:')) return
    if (method === 'notifications/resources/updated' && typeof uri === 'string') {
      const targets = entry.subs.get(subKeyOf(deviceId, connector, uri))
      if (!targets?.size) return
      for (const sid of targets) {
        const session = sessions.get(sid)
        if (session?.agent === agent) {
          try { session.emit({ deviceId, connector, method, uri }) } catch {}
        }
      }
      return
    }
    if (method === 'notifications/resources/list_changed') {
      for (const session of sessions.values()) {
        if (session.agent === agent) {
          try { session.emit({ deviceId, connector, method }) } catch {}
        }
      }
    }
  }
  const ensureEventsAttached = async (agent, entry, link, deviceId) => {
    if (typeof link.connect !== 'function') return
    const remote = await link.connect(deviceId).catch(() => null)
    const client = remote?.client
    if (!client || typeof client.onEvent !== 'function' || entry.attached.has(client)) return
    entry.attached.add(client)
    client.onEvent(payload => fanOut(agent, entry, deviceId, payload))
  }
  const dropSession = async sessionId => {
    const session = sessions.get(sessionId)
    if (!session) return
    sessions.delete(sessionId)
    const entry = links.get(session.agent)
    if (!entry) return
    const released = []
    for (const sKey of session.subs) {
      const set = entry.subs.get(sKey)
      if (!set?.delete(sessionId)) continue
      if (!set.size) {
        entry.subs.delete(sKey)
        released.push(JSON.parse(sKey))
      }
    }
    if (!released.length) return
    const link = await entry.link.catch(() => null)
    if (!link) return
    await Promise.all(released.map(([deviceId, connector, uri]) =>
      link.mcp(deviceId, connector, 'resources/unsubscribe', { uri }).catch(() => {})))
  }
  async function watch({ agent, home, sessionId } = {}, signal, emit) {
    validateAgent(agent, home)
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId) || typeof emit !== 'function') {
      throw new Error('Invalid Agent watch session')
    }
    if (signal?.aborted) return { watching: false }
    const existing = sessions.get(sessionId)
    if (existing) {
      if (existing.agent !== agent) throw new Error('Session belongs to another Agent')
      existing.emit = emit
    } else {
      sessions.set(sessionId, { agent, emit, subs: new Set() })
    }
    signal?.addEventListener('abort', () => { void dropSession(sessionId).catch(() => {}) }, { once: true })
    return { watching: true }
  }
  async function handle({ agent, home, op, args = [] } = {}, signal) {
    validateAgent(agent, home)
    if (!Array.isArray(args) || args.length > 6) throw new Error('Invalid Agent link request')
    // The Agent signed in again (its old sign-in stopped working): the next call opens a link with the new one.
    if (op === 'reset') { close(agent); return { reset: true } }
    if (op === 'unwatch') {
      if (typeof args[0] === 'string' && sessions.get(args[0])?.agent === agent) await dropSession(args[0])
      return { ok: true }
    }
    const entry = open(agent, home)
    entry.calls++
    try {
      const link = await entry.link
      switch (op) {
        case 'status': return { serverUrl: link.status()?.serverUrl }
        case 'devices': return link.devices({ describe: args[0]?.describe === true, ...(Number.isFinite(args[0]?.describeTimeoutMs) ? { describeTimeoutMs: args[0].describeTimeoutMs } : {}) })
        case 'resolve': return link.resolve(args[0])
        case 'resolveBrowser': return link.resolveBrowser(args[0])
        case 'tools': return link.tools(args[0], args[1])
        case 'call': return await callDevice(link, args[0], args[1], args[2], args[3], { ...(args[4] ?? {}), signal })
        case 'mcp': {
          if (typeof args[1] !== 'string' || !args[1].startsWith('plugin:')) throw new Error('Not a plugin request an Agent sends through')
          return link.mcp(args[0], args[1], args[2], args[3], { signal })
        }
        case 'subscribe': {
          const [deviceId, connector, uri, sessionId] = args
          if (typeof deviceId !== 'string' || typeof connector !== 'string' || !connector.startsWith('plugin:') ||
              typeof uri !== 'string' || typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
            throw new Error('Invalid plugin resource subscription request')
          }
          let session = sessions.get(sessionId)
          if (!session) {
            session = { agent, emit: () => {}, subs: new Set() }
            sessions.set(sessionId, session)
          } else if (session.agent !== agent) throw new Error('Session belongs to another Agent')
          const sKey = subKeyOf(deviceId, connector, uri)
          if (session.subs.has(sKey)) return {}
          if (session.subs.size >= MAX_SUBS_PER_SESSION) throw new Error('Too many resource subscriptions in this session')
          let set = entry.subs.get(sKey)
          const isFirst = !set || set.size === 0
          if (!set) { set = new Set(); entry.subs.set(sKey, set) }
          set.add(sessionId)
          session.subs.add(sKey)
          try {
            await ensureEventsAttached(agent, entry, link, deviceId)
            if (isFirst) await link.mcp(deviceId, connector, 'resources/subscribe', { uri }, { signal })
          } catch (error) {
            set.delete(sessionId)
            if (!set.size) entry.subs.delete(sKey)
            session.subs.delete(sKey)
            throw error
          }
          return {}
        }
        case 'unsubscribe': {
          const [deviceId, connector, uri, sessionId] = args
          if (typeof deviceId !== 'string' || typeof connector !== 'string' || !connector.startsWith('plugin:') ||
              typeof uri !== 'string' || typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
            throw new Error('Invalid plugin resource unsubscribe request')
          }
          const session = sessions.get(sessionId)
          if (!session || session.agent !== agent) return {}
          const sKey = subKeyOf(deviceId, connector, uri)
          if (!session.subs.delete(sKey)) return {}
          const set = entry.subs.get(sKey)
          set?.delete(sessionId)
          if (set && !set.size) {
            entry.subs.delete(sKey)
            await link.mcp(deviceId, connector, 'resources/unsubscribe', { uri }, { signal }).catch(() => {})
          }
          return {}
        }
        case 'endOperator': return link.endOperator(args[0], args[1])
        case 'browserOpen': return link.browserOpen(args[0], args[1])
        case 'browserProfiles': return link.browserProfiles(args[0], args[1])
        case 'rpc': {
          if (!RPCS.has(args[1])) throw notPassedOn('Not a request an Agent sends through')
          return (await reach(link, args[0])).client.rpc(args[1], args[2], signal, { timeoutMs: Math.min(Number(args[3]) || 30_000, args[1] === 'link.secrets' ? 300_000 : 120_000) })
        }
        case 'drop': link.drop(args[0]); return { dropped: true }
        case 'server': return serverRequest(link, args[0], args[1], args[2])
        default: throw notPassedOn(`Unknown Agent link request ${String(op).slice(0, 40)}`)
      }
    } finally { entry.calls--; entry.used = Date.now() }
  }
  return { handle, watch, close: () => { clearInterval(sweep); sessions.clear(); for (const agent of [...links.keys()]) close(agent) },
    get size() { return links.size }, subscriptionCount: agent => agent ? (links.get(agent)?.subs.size ?? 0) : [...links.values()].reduce((n, e) => n + e.subs.size, 0) }
}

/**
 * The process's side: a link to hand local-mcp.js in place of a LinkController, every call going to linxiq here.
 * @param {{ request(params: { op: string, args?: any[] }, signal?: AbortSignal): Promise<any>, watch?: (sessionId: string, onEvent: (event: any) => void) => Promise<() => void>, sessionId?: string, serverUrl?: string }} options
 */
export function agentLinkProxy({ request, watch, sessionId, serverUrl }) {
  const op = (name, args = [], signal) => request({ op: name, args }, signal)
  let watching, stopWatch
  const listeners = new Set()
  const ensureWatch = async () => {
    if (!watch || !sessionId || stopWatch) return
    watching ??= watch(sessionId, event => {
      for (const listener of listeners) {
        try { listener(event) } catch {}
      }
    }).then(stop => { stopWatch = stop }).catch(error => { watching = undefined; throw error })
    await watching
  }
  return {
    shared: true,
    status: () => ({ serverUrl }),
    devices: (options = {}) => op('devices', [{ describe: options.describe === true, ...(Number.isFinite(options.describeTimeoutMs) ? { describeTimeoutMs: options.describeTimeoutMs } : {}) }]),
    resolve: name => op('resolve', [name]),
    resolveBrowser: name => op('resolveBrowser', [name]),
    tools: (deviceId, connector) => op('tools', [deviceId, connector]),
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
    server: (method, path, body) => op('server', [method, path, body]),
    closeWatch: () => {
      stopWatch?.()
      stopWatch = undefined
      watching = undefined
    },
    close: async () => {
      stopWatch?.()
      stopWatch = undefined
      watching = undefined
      if (sessionId) await op('unwatch', [sessionId]).catch(() => {})
      await op('reset').catch(() => {})
    },
  }
}
