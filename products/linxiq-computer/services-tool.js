/**
 * The services tool of this computer's connector (link_services for an Agent): the Agent keeps this computer's web
 * services going through linxiq's service workbench (services.js) — publishes an app of its own on this computer,
 * changes its address, pauses, resumes, removes — and the person's workbench names it as the publisher.
 *
 * Only this computer's own addresses (127.0.0.1, localhost, ::1), or a command for an MCP server that speaks only stdio
 * (service-stdio.js; it runs commands here, so only where the person turned remote commands on, like link_command),
 * at most 10 services per computer. Publishing a LAN
 * address and sharing a service with anyone stay with the person (their confirmation), so they are not here. A
 * connection of an organization or of a remote assistance never gets this tool (connectors.js: own tools).
 *
 * The Agent also calls the account's services from this computer (service-access.js): one request (call), or a local
 * entry http://127.0.0.1:<port> for an MCP client or a program (connect / disconnect / connections). The token stays
 * with linxiq; the Agent never sees it.
 */

import { linxiqCommand, whereToTurnOn } from './where-to.js'

export const SERVICES_TOOL = {
  description: [
    "The HTTP/WS web services this computer publishes through linxiq's shared services workbench: each exposes a local app (127.0.0.1:<port>) at https://<slug>.app.linxiq.com/ with isolated subdomain session cookies and signed Linxiq-Assertion headers (MCP stdio publish is removed in 1.0).",
    'list: this computer\'s services, their canonical https addresses, and state. publish {name, url, slug?}: publish a local HTTP/WS app (127.0.0.1, localhost, ::1). pause / resume / remove {key or name}.',
    'call / connect / disconnect / connections: invoke or open a local entry for an existing HTTP/WS shared service.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'publish', 'pause', 'resume', 'remove', 'call', 'connect', 'disconnect', 'connections'] },
      name: { type: 'string', description: 'publish: the service name (up to 64 characters); pause/resume/remove: which one' },
      url: { type: 'string', description: 'publish: the local HTTP/WS app address, e.g. http://127.0.0.1:3000' },
      slug: { type: 'string', description: 'publish (optional): preferred subdomain label for https://<slug>.app.linxiq.com/' },
      authorization: { type: 'string', description: 'publish (optional): local upstream Authorization header kept on this computer only' },
      key: { type: 'string', description: 'Which service, by the key list gives (instead of its name)' },
      target: { type: 'string', description: 'call/connect/disconnect: the service https address or name' },
      method: { type: 'string', description: 'call: GET (default), POST, PUT, PATCH or DELETE' },
      path: { type: 'string', description: 'call: path and query' },
      headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'call: request headers' },
      body: { description: 'call: request body' },
      port: { type: 'integer', description: 'connect: local port' },
    },
    required: ['action'],
    additionalProperties: false,
  },
}

/** The Agent's name for the workbench: what its plugin says it is (Claude Code, Codex…), else its controller's name. */
export function agentName(caller) {
  const name = typeof caller?.assistant === 'string' && caller.assistant.trim() ? caller.assistant : caller?.name
  return String(name ?? '').trim().slice(0, 64) || 'Agent'
}

/**
 * @param {{ services: () => ReturnType<import('./services.js').createServices> | undefined,
 *   commands?: () => boolean }} options  commands: remote commands are on here (the owner's switch link_command needs)
 */
export function createServicesTool({ services, access = () => undefined, commands = () => false }) {
  return async ({ args = {}, options = {} } = {}) => {
    const workbench = services()
    if (!workbench) throw new Error('这台电脑还没有登录灵栖账号，不能发布服务')
    const action = String(args.action ?? ''), which = String(args.key ?? args.name ?? '').trim()
    let result
    if (['call', 'connect', 'disconnect', 'connections'].includes(action)) {
      const calls = access()
      if (!calls) throw new Error('这台电脑的灵栖还不支持调用服务，请先升级')
      const target = String(args.target ?? args.name ?? '').trim()
      if (action !== 'connections' && !target) throw new Error('要指明是哪个服务：target 填它的 https 地址或名称')
      // The Agent calling here (its controller's device): the service's computer records the call as that Agent's.
      const actor = typeof options.caller?.deviceId === 'string' ? options.caller.deviceId : undefined
      result = action === 'call' ? await calls.call({ target, method: args.method, path: args.path, headers: args.headers ?? {}, body: args.body, actor })
        : action === 'connect' ? await calls.connect(target, args.port, actor)
        : action === 'disconnect' ? await calls.disconnect(target) : calls.connections()
      return { text: JSON.stringify(result) }
    }
    if (action === 'list') {
      const { items, reach, channel } = workbench.list()
      result = { items, reach, ...(channel ? { channel } : {}) }
    } else if (action === 'publish') {
      if (Object.hasOwn(args, 'command')) throw new Error('灵栖 1.0 已删除 stdio-MCP 发布；请先把服务作为本机 HTTP 应用运行，再用 url: http://127.0.0.1:<端口> 发布')
      result = await workbench.publish({ name: args.name, url: args.url,
        ...(typeof args.slug === 'string' && args.slug.trim() ? { slug: args.slug } : {}),
        ...(typeof args.authorization === 'string' ? { authorization: args.authorization } : {}),
        ...(typeof args.key === 'string' ? { key: args.key } : {}) },
        { localOnly: true, by: { kind: 'agent', name: agentName(options.caller) } })
    } else if (action === 'pause' || action === 'resume' || action === 'remove') {
      if (!which) throw new Error('要指明是哪个服务：key 或 name')
      result = action === 'remove' ? await workbench.remove(which, { by: { kind: 'agent', name: agentName(options.caller) } }) : await workbench.setPaused(which, action === 'pause')
    } else {
      throw new Error('action 只能是 list、publish、pause、resume、remove、call、connect、disconnect 或 connections')
    }
    return { text: JSON.stringify(result) }
  }
}
