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
    "The web services this computer publishes through linxiq's service workbench: each makes an app running on this computer (127.0.0.1:<port>) an https address that only the account opens (and whoever the person shares it with).",
    'list: this computer\'s services, their https addresses and state (online: visitors reach it; connecting: neither way connects yet; app-down: the app does not answer; pending, paused, disabled), and reach: how visitors reach this computer now, tunnel (Cloudflare Tunnel) or channel (where no tunnel connects, e.g. a sandbox: a connection it holds at linxiq\'s edge) or none. publish {name, url}: publish an app on this computer, or change one (the same name or key) — url like http://127.0.0.1:3000, this computer\'s own addresses only (127.0.0.1, localhost, ::1); the first publish here can take a minute (the tunnel). pause / resume / remove {key or name}.',
    'An MCP server that speaks only stdio: publish {name, command, cwd?} instead of url — command as typed in a terminal here (e.g. npx -y @modelcontextprotocol/server-filesystem ~/Documents); linxiq checks it answers MCP\'s initialize, then serves it over Streamable HTTP at the service\'s https address (any path), each MCP session running its own copy of the command as the person. It runs commands on this computer, so it needs remote commands turned on here (as link_command does).',
    'The services you publish show you as their publisher in the person\'s workbench; at most 10 per computer. Open one with the browser tool (open its https address, its page and parameters too): it goes in without a linxiq sign-in, passing linxiq\'s own page for a few seconds on the way — actions there are refused; wait a few seconds (or call tabs) until the tab shows the service, then go on.',
    "Sharing a service with other people, and publishing an address of another machine on the LAN, are the person's own: tell your user to do them in linxiq (服务).",
    'Calling the account\'s services (its own and those shared with it) from this computer, without a browser: call {target, method?, path?, headers?, body?} makes one request and gives its status and body (target: the service\'s https address or its name); connect {target, port?} opens a local entry http://127.0.0.1:<port> this computer keeps for programs and MCP clients (put that address, with the MCP path such as /mcp, in the client\'s config: no token needed); disconnect {target}; connections lists them.',
    'companyDisk: a company member transfers directly between this device and the company disk. Give company, service, task, run, transfer and path. Upload uses workspaceFile inside the owner-approved workspace. The tool returns receipts, never storage credentials or URLs.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'publish', 'pause', 'resume', 'remove', 'call', 'connect', 'disconnect', 'connections', 'companyDisk'] },
      name: { type: 'string', description: 'publish: the service name (up to 64 characters); pause/resume/remove: which one' },
      url: { type: 'string', description: 'publish: the app\'s address on this computer, e.g. http://127.0.0.1:3000' },
      command: { type: 'string', description: 'publish, instead of url: the command of an MCP server that speaks stdio, one line as typed in a terminal here' },
      cwd: { type: 'string', description: 'publish with command: the folder it runs in (default: the person\'s home folder)' },
      authorization: { type: 'string', description: 'publish (optional): the app\'s own Authorization header value (e.g. "Bearer sk-…"), which linxiq adds on this computer for every visitor — a cloud connector cannot send it, its header carrying linxiq\'s token; kept on this computer only; "" takes it away' },
      key: { type: 'string', description: 'Which service, by the key list gives (instead of its name)' },
      target: { type: 'string', description: 'call/connect/disconnect: the service, by its https address (with a page or path) or its name in the account\'s workbench' },
      method: { type: 'string', description: 'call: GET (default), POST, PUT, PATCH or DELETE' },
      path: { type: 'string', description: 'call: the path and query, e.g. /mcp or /api/items?limit=5 (default: the target\'s own)' },
      headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'call: request headers (the service\'s own Authorization goes through)' },
      body: { description: 'call: the request body, a string or JSON' },
      company: { type: 'string', description: 'companyDisk：已获准的公司编号' },
      service: { type: 'string', description: 'companyDisk：该公司的私有服务编号' },
      task: { type: 'string', description: 'companyDisk：本次任务号' },
      run: { type: 'string', description: 'companyDisk：该任务的领活回执；不要向别人转发' },
      transfer: { type: 'string', enum: ['put', 'get'], description: 'companyDisk：上传或下载文件' },
      workspaceFile: { type: 'string', description: 'companyDisk 上传：机主指定工作区内的相对文件名' },
      port: { type: 'integer', description: 'connect: the local port (default: one fixed for the service)' },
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
export function createServicesTool({ services, access = () => undefined, commands = () => false, companyDisk }) {
  return async ({ args = {}, options = {} } = {}) => {
    const workbench = services()
    if (!workbench) throw new Error('这台电脑还没有登录灵栖账号，不能发布服务')
    const action = String(args.action ?? ''), which = String(args.key ?? args.name ?? '').trim()
    let result
    if (action === 'companyDisk') {
      if (typeof companyDisk !== 'function' || !options.caller?.deviceId) throw new Error('当前员工设备不支持本机直传')
      return { text: JSON.stringify(await companyDisk(args, options.caller, options.signal)) }
    }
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
      const { items, reach, tunnel, channel } = workbench.list()
      result = { items, reach, tunnel, ...(channel ? { channel } : {}) }
    } else if (action === 'publish') {
      const command = typeof args.command === 'string' && args.command.trim() ? args.command : undefined
      if (command && !commands()) {
        throw new Error(`这台电脑没有打开远程命令，不能经 link_services 发布命令。请本人按以下方式开启：${whereToTurnOn('exec')}；或在它的终端里运行 ${linxiqCommand()} service publish <名称> --command "<命令>"。`)
      }
      result = await workbench.publish({ name: args.name, ...(command ? { command, ...(typeof args.cwd === 'string' ? { cwd: args.cwd } : {}) } : { url: args.url }),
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
