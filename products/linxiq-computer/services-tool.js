/**
 * The services tool of this computer's connector (link_services for an Agent): the Agent keeps this computer's web
 * services going through linxiq's service workbench (services.js) — publishes an app of its own on this computer,
 * changes its address, pauses, resumes, removes — and the person's workbench names it as the publisher.
 *
 * Only this computer's own addresses (127.0.0.1, localhost, ::1), at most 10 services per computer. Publishing a LAN
 * address and sharing a service with anyone stay with the person (their confirmation), so they are not here. A
 * connection of an organization or of a remote assistance never gets this tool (connectors.js: own tools).
 */

export const SERVICES_TOOL = {
  description: [
    "The web services this computer publishes through linxiq's service workbench: each makes an app running on this computer (127.0.0.1:<port>) an https address that only the account opens (and whoever the person shares it with).",
    'list: this computer\'s services, their https addresses and state. publish {name, url}: publish an app on this computer, or change one (the same name or key) — url like http://127.0.0.1:3000, this computer\'s own addresses only (127.0.0.1, localhost, ::1); the first publish here can take a minute (the tunnel). pause / resume / remove {key or name}.',
    'The services you publish show you as their publisher in the person\'s workbench; at most 10 per computer. Open one with the browser tool (open its https address, its page and parameters too): it goes in without a linxiq sign-in, passing linxiq\'s own page for a few seconds on the way — actions there are refused; wait a few seconds (or call tabs) until the tab shows the service, then go on.',
    "Sharing a service with other people, and publishing an address of another machine on the LAN, are the person's own: tell your user to do them in linxiq (服务).",
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'publish', 'pause', 'resume', 'remove'] },
      name: { type: 'string', description: 'publish: the service name (up to 64 characters); pause/resume/remove: which one' },
      url: { type: 'string', description: 'publish: the app\'s address on this computer, e.g. http://127.0.0.1:3000' },
      key: { type: 'string', description: 'Which service, by the key list gives (instead of its name)' },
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

/** @param {{ services: () => ReturnType<import('./services.js').createServices> | undefined }} options */
export function createServicesTool({ services }) {
  return async ({ args = {}, options = {} } = {}) => {
    const workbench = services()
    if (!workbench) throw new Error('这台电脑还没有登录灵栖账号，不能发布服务')
    const action = String(args.action ?? ''), which = String(args.key ?? args.name ?? '').trim()
    let result
    if (action === 'list') {
      const { items, tunnel } = workbench.list()
      result = { items, tunnel }
    } else if (action === 'publish') {
      result = await workbench.publish({ name: args.name, url: args.url, ...(typeof args.key === 'string' ? { key: args.key } : {}) },
        { localOnly: true, by: { kind: 'agent', name: agentName(options.caller) } })
    } else if (action === 'pause' || action === 'resume' || action === 'remove') {
      if (!which) throw new Error('要指明是哪个服务：key 或 name')
      result = action === 'remove' ? await workbench.remove(which) : await workbench.setPaused(which, action === 'pause')
    } else {
      throw new Error('action 只能是 list、publish、pause、resume 或 remove')
    }
    return { text: JSON.stringify(result) }
  }
}
