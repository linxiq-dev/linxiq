/**
 * The services tool of this computer's connector (link_services for an Agent): the Agent keeps this computer's web
 * services going through linxiq's service workbench (services.js) — publishes an app of its own on this computer,
 * changes its address, pauses, resumes, deletes — and calls shared services on this computer's behalf.
 *
 * 1.0 only: HTTP/WS local apps at 127.0.0.1 / localhost / ::1 (or localPort), published as `POST /api/v1/services`
 * and served over publisher.app.linxiq.com through the local gateway (`services.js`).
 * stdio-MCP publish (`command`), `connect`/`disconnect` local port entries and organization/assistance access are not
 * part of this tool; `connect`/`disconnect` remain callable via their dedicated RPC/control paths only.
 *
 * inputSchema matches `mcp-manifest.ts` `link_services` 1:1 (`additionalProperties: false`).
 */

import { SERVICES_TOOL_SCHEMA } from './mcp-core-tools.js'

export const SERVICES_TOOL = {
  description: [
    "The HTTP/WS web services this computer publishes through linxiq's shared services workbench (https://<slug>.app.linxiq.com/ with isolated subdomain cookies and signed Linxiq-Assertion headers; stdio-MCP publish is removed in 1.0).",
    'action="list": services on this computer. action="publish" {name, localPort or url, slug?, entry?}: publish a local HTTP app (127.0.0.1/localhost/::1). action="pause" / "resume" / "delete" ("remove"): manage by serviceId, slug or name. action="call" {target/serviceId/slug, method?, path?, headers?, body?, saveToPath?, timeoutMs?}: make one authenticated request to a shared service (responses >64 KiB or binary payloads are spooled losslessly to savedPath with responseId, up to 100 MiB). action="read_response" {responseId, offset?, maxBytes?, encoding?}: read chunks of a spooled response.',
  ].join(' '),
  inputSchema: SERVICES_TOOL_SCHEMA,
}

/** The Agent's name for the workbench: what its plugin says it is (Claude Code, Codex…), else its controller's name. */
export function agentName(caller) {
  const name = typeof caller?.assistant === 'string' && caller.assistant.trim() ? caller.assistant : caller?.name
  return String(name ?? '').trim().slice(0, 64) || 'Agent'
}

/**
 * @param {{ services: () => ReturnType<import('./services.js').createServices> | undefined,
 *   access?: () => any, commands?: () => boolean }} options
 */
export function createServicesTool({ services, access = () => undefined, commands: _commands = () => false }) {
  return async ({ args = {}, options = {} } = {}) => {
    const workbench = services()
    if (!workbench) throw new Error('这台电脑还没有登录灵栖账号，不能发布服务')
    const action = String(args.action ?? args.op ?? '').trim()
    if (!action) throw new Error('请传 action（list/publish/pause/resume/delete/call）或 op: "list"')
    const which = String(args.serviceId ?? args.key ?? args.name ?? args.slug ?? '').trim()
    let result
    if (action === 'call') {
      const calls = access()
      if (!calls) throw new Error('这台电脑的灵栖还不支持调用服务，请先升级')
      const target = String(args.target ?? args.url ?? (args.serviceId || args.slug ? (args.slug ?? args.serviceId) : args.name) ?? '').trim()
      if (!target) throw new Error('要指明是哪个服务：target/serviceId/slug 填它的地址、serviceId 或名称')
      result = await calls.call({
        target,
        method: args.method,
        ...(options.signal ? { signal: options.signal } : {}),
        path: args.path,
        headers: args.headers ?? {},
        body: args.body,
        ...(args.saveToPath !== undefined ? { saveToPath: args.saveToPath } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
      })
      return { text: JSON.stringify(result) }
    }
    if (action === 'read_response') {
      const calls = access()
      if (!calls?.readResponse) throw new Error('这台电脑的灵栖当前版本不支持分片读取共享服务大响应，请先升级')
      result = calls.readResponse({
        responseId: args.responseId,
        offset: args.offset,
        maxBytes: args.maxBytes,
        encoding: args.encoding,
      })
      return { text: JSON.stringify(result) }
    }
    if (action === 'list') {
      const { items, reach, channel } = workbench.list()
      result = { items, reach, ...(channel ? { channel } : {}) }
    } else if (action === 'publish') {
      if (Object.hasOwn(args, 'command')) throw new Error('灵栖 1.0 已删除 stdio-MCP 发布；请先把服务作为本机 HTTP 应用运行，再用 localPort 或 url: http://127.0.0.1:<端口> 发布')
      result = await workbench.publish({ name: args.name,
        ...(args.localPort !== undefined ? { localPort: args.localPort } : {}),
        ...(args.url !== undefined ? { url: args.url } : {}),
        ...(typeof args.slug === 'string' && args.slug.trim() ? { slug: args.slug } : {}),
        ...(args.entry !== undefined ? { entry: args.entry } : {}),
      }, { localOnly: true, by: { kind: 'agent', name: agentName(options.caller) } })
    } else if (action === 'pause' || action === 'resume' || action === 'remove' || action === 'delete') {
      if (!which) throw new Error('要指明是哪个服务：serviceId、slug、key 或 name')
      result = action === 'remove' || action === 'delete'
        ? await workbench.remove(which, { by: { kind: 'agent', name: agentName(options.caller) } })
        : await workbench.setPaused(which, action === 'pause')
    } else {
      throw new Error('action 只能是 list、publish、pause、resume、delete/remove、call 或 read_response')
    }
    return { text: JSON.stringify(result) }
  }
}
