/**
 * What the person narrowed an Agent to (权限范围; docs/design/identity-and-access.md 5.4), checked on this computer for
 * every call: the account's narrowed Agents and what each may do here (GET /api/v1/device/agent-scopes; nothing: it may
 * not use this computer at all). The Server keeps a narrowed Agent off the computers it may not reach; this computer
 * checks what it does on the ones it may.
 *
 *   control    the desktop: screenshots, input, windows, cards, taking the screen, speaking aloud
 *   command    remote commands, updating linxiq (it runs an installer), and the Agents linxiq runs here (what they may do
 *              on their own is bounded as well: agent-runtime/client.js)
 *   files      files
 *   browser    the browsers here (the linxiq extension), their profiles
 *   services   this computer's services (publish, call)
 *
 * Asked every 30 seconds while signed in; the last answer is kept on disk, so a restart does not forget a narrowing
 * before the Server answers again. An Agent not in the answer keeps all it may (it was not narrowed).
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'

export const ABILITIES = ['control', 'command', 'files', 'browser', 'services']
const EVERY_MS = 30_000
const NAMES = { control: '操作桌面', command: '执行命令', files: '读写文件', browser: '操作浏览器', services: '管理和调用服务' }

/** The ability a controller's call needs here, or null for one that needs none (listing tools, ending a session). */
export function abilityOf(method, params) {
  if (method === 'link.end' || method === 'link.conventions' || method === 'link.flows') return null
  // A secret in a command needs the command ability; a request with one is the person's to allow on first use.
  if (method === 'link.secrets') return params?.action === 'run' ? 'command' : null
  if (method === 'link.update' || method === 'link.agents') return 'command'
  if (method === 'link.browserOpen' || method === 'link.browserProfiles' || method === 'link.reload') return 'browser'
  if (method === 'link.mcp') {
    const connector = typeof params?.connector === 'string' ? params.connector : ''
    if (connector.startsWith('browser:')) return params?.message?.method === 'tools/call' ? 'browser' : null
    if (params?.message?.method !== 'tools/call') return null
    const tool = params.message.params?.name
    return tool === 'command' ? 'command' : tool === 'files' ? 'files' : tool === 'services' ? 'services' : 'control'
  }
  return 'control'
}

/**
 * @param {{ home: string, server: () => string | undefined, token: () => Promise<string>, fetch?: typeof fetch,
 *   log?: (line: string) => void, every?: number }} options
 */
export function createAgentScopes({ home, server, token, fetch: request = globalThis.fetch, log = () => {}, every = EVERY_MS }) {
  const file = join(home, 'agent-scopes.json')
  /** { server, items: { [agentDeviceId]: abilities } } */
  let known = { server: undefined, items: {} }
  try { const saved = JSON.parse(readFileSync(file, 'utf8')); if (saved && typeof saved.items === 'object') known = saved } catch { /* none yet */ }
  let timer, asking

  async function refresh() {
    const base = server()
    if (!base) return known
    return asking ??= (async () => {
      try {
        const response = await request(new URL('/api/v1/device/agent-scopes', base), { headers: { authorization: `Bearer ${await token()}` }, signal: AbortSignal.timeout(15_000) })
        // A Server without narrowing: nobody is narrowed.
        if (response.status === 404) { await response.body?.cancel(); set(base, {}); return known }
        if (!response.ok) { await response.body?.cancel(); return known }
        const { items } = await response.json()
        const clean = {}
        for (const [id, abilities] of Object.entries(items ?? {})) if (Array.isArray(abilities)) clean[id] = abilities.filter(name => ABILITIES.includes(name))
        set(base, clean)
      } catch (error) { log(`agent scopes: ${error.cause?.code ?? error.message}`) }
      return known
    })().finally(() => { asking = undefined })
  }
  function set(base, items) {
    const origin = new URL(base).origin
    if (JSON.stringify(known) === JSON.stringify({ server: origin, items })) return
    known = { server: origin, items }
    try { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); writeFileAtomic(file, JSON.stringify(known) + '\n', 0o600) } catch (error) { log(`agent scopes: not saved (${error.message})`) }
  }

  return {
    start() { if (!timer) { timer = setInterval(() => void refresh(), every); timer.unref?.() } return refresh() },
    refresh,
    /** Whether `deviceId` (a controller) may do `ability` here: true unless it was narrowed and that is not in it. */
    allows(deviceId, ability) {
      if (!ability) return true
      const base = server()
      const items = !base || !known.server || known.server === new URL(base).origin ? known.items : {}
      const abilities = Object.hasOwn(items, deviceId) ? items[deviceId] : undefined
      return abilities === undefined || abilities.includes(ability)
    },
    /** Why a call was refused, in the person's words for the Agent to pass on. */
    refusal(ability) {
      return `本人给这个 Agent 的权限范围不包括在这台电脑上${NAMES[ability] ?? ability}。需要的话，请本人在灵栖的「权限」里放开。`
    },
    exists: () => existsSync(file),
    close() { clearInterval(timer); timer = undefined },
  }
}
