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

/**
 * The runtime's side: `handle({ agent, home, op, args }, signal)` for the control pipe's agentLink.
 * @param {{ baseHome: string, readSettings(file: string): any, createLink(options: { home: string, server: string, name: string, agent: string }): Promise<any>, serverRequest(link: any, method: string, path: string, body?: any): Promise<any>, idleMs?: number }} options
 */
export function createAgentLinks({ baseHome, readSettings, createLink, serverRequest, idleMs = 10 * 60_000 }) {
  const links = new Map() // agent → { link: Promise<LinkController>, used, calls }
  const close = agent => {
    const entry = links.get(agent)
    links.delete(agent)
    void entry?.link.then(link => link.close(), () => {})
  }
  // An Agent no session called for a while: its link closes (the next call opens it again).
  const sweep = setInterval(() => {
    for (const [agent, entry] of links) if (entry.calls === 0 && Date.now() - entry.used > idleMs) close(agent)
  }, Math.min(60_000, idleMs))
  sweep.unref?.()
  const open = (agent, home) => {
    let entry = links.get(agent)
    if (!entry) {
      const role = readSettings(join(home, 'settings.json'))?.controller
      if (!role?.server) throw Object.assign(new Error('This Agent is not signed in to linxiq yet'), { code: 'AGENT_NOT_SIGNED_IN' })
      entry = { link: createLink({ home, server: role.server, name: role.name, agent }), used: Date.now(), calls: 0 }
      links.set(agent, entry)
      entry.link.catch(() => { if (links.get(agent) === entry) links.delete(agent) })
    }
    entry.used = Date.now()
    return entry
  }
  async function handle({ agent, home, op, args = [] } = {}, signal) {
    if (typeof agent !== 'string' || !NAME.test(agent) || typeof home !== 'string' || resolve(home) !== resolve(join(baseHome, 'agents', agent))) {
      throw new Error('Not an Agent of this computer')
    }
    if (!Array.isArray(args) || args.length > 6) throw new Error('Invalid Agent link request')
    // The Agent signed in again (its old sign-in stopped working): the next call opens a link with the new one.
    if (op === 'reset') { close(agent); return { reset: true } }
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
  return { handle, close: () => { clearInterval(sweep); for (const agent of [...links.keys()]) close(agent) }, get size() { return links.size } }
}

/**
 * The process's side: a link to hand local-mcp.js in place of a LinkController, every call going to linxiq here.
 * @param {{ request(params: { op: string, args?: any[] }, signal?: AbortSignal): Promise<any>, serverUrl?: string }} options
 */
export function agentLinkProxy({ request, serverUrl }) {
  const op = (name, args = [], signal) => request({ op: name, args }, signal)
  return {
    shared: true,
    status: () => ({ serverUrl }),
    devices: (options = {}) => op('devices', [{ describe: options.describe === true, ...(Number.isFinite(options.describeTimeoutMs) ? { describeTimeoutMs: options.describeTimeoutMs } : {}) }]),
    resolve: name => op('resolve', [name]),
    resolveBrowser: name => op('resolveBrowser', [name]),
    tools: (deviceId, connector) => op('tools', [deviceId, connector]),
    call: (deviceId, connector, name, args, { signal, meta, requestId } = {}) => op('call', [deviceId, connector, name, args, { ...(meta ? { meta } : {}), ...(requestId ? { requestId } : {}) }], signal),
    endOperator: (deviceId, session) => op('endOperator', [deviceId, session]),
    browserOpen: (deviceId, browser) => op('browserOpen', [deviceId, browser]),
    browserProfiles: (deviceId, params) => op('browserProfiles', [deviceId, params]),
    connect: async deviceId => ({ client: { rpc: (method, params, signal, { timeoutMs } = {}) => op('rpc', [deviceId, method, params, timeoutMs], signal) } }),
    drop: deviceId => { void op('drop', [deviceId]).catch(() => {}) },
    server: (method, path, body) => op('server', [method, path, body]),
    close: () => op('reset').catch(() => {}),
  }
}
