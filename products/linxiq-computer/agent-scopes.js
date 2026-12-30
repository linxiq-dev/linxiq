/**
 * What the person narrowed an Agent to (权限范围; docs/design/identity-and-access.md 5.4), checked on this computer for
 * every call: the account's narrowed Agents and what each may do here (GET /api/v1/device/agent-scopes; nothing: it may
 * not use this computer at all). The Server keeps a narrowed Agent off the computers it may not reach; this computer
 * checks what it does on the ones it may.
 *
 *   control    the desktop: screenshots, input, windows, the canvas, taking the screen, speaking aloud
 *   command    remote commands, updating linxiq (it runs an installer), and the Agents linxiq runs here (what they may do
 *              on their own is bounded as well: agent-runtime/client.js)
 *   files      files
 *   browser    the browsers here (the linxiq extension), their profiles
 *   services   this computer's services (publish, call)
 *   plugins    plugin connectors on this computer (discovery, calls, events)
 *
 * One let in with the least, or running on a computer that was (limited),
 * gets nothing of the person's own here (the account notebook, the 做法库), whatever else it may.
 *
 * Asked every 30 seconds while signed in; the last answer is kept on disk, so a restart does not forget a narrowing
 * before the Server answers again. An Agent not in the answer keeps all it may (it was not narrowed).
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'

export const ABILITIES = ['control', 'command', 'files', 'browser', 'services', 'plugins']
const EVERY_MS = 30_000
const NAMES = { control: '操作桌面', command: '执行命令', files: '读写文件', browser: '操作浏览器', services: '管理和调用服务', plugins: '使用插件' }

/** The ability a controller's call needs here, or null for one that needs none (listing tools, ending a session). */
export function abilityOf(method, params) {
  if (method.startsWith('storage.')) return 'files'
  if (method === 'file.direct.tcp') return 'files'
  if (method === 'service.direct') return 'services'
  if (method === 'link.end' || method === 'link.flows') return null
  // Personal WeChat wake RPC is owner-desktop-only (verified inside wechat-wake.js) and requires plugins ability.
  if (method === 'link.wechat.wake') return 'plugins'
  // A secret in a command needs the command ability; a request with one is the person's to allow on first use.
  if (method === 'link.secrets') return params?.action === 'run' ? 'command' : null
  if (method === 'link.update' || method === 'link.agents' || method === 'link.terminal') return 'command'
  if (method === 'link.proxies') return ['status', 'sources', 'nodes'].includes(params?.action) ? null : 'browser'
  if (method === 'link.browserOpen' || method === 'link.browserProfiles' || method === 'link.reload') return 'browser'
  if (method === 'link.mcp') {
    const connector = typeof params?.connector === 'string' ? params.connector : ''
    if (connector.startsWith('plugin:')) return 'plugins'
    if (connector.startsWith('browser:')) return params?.message?.method === 'tools/call' ? 'browser' : null
    if (params?.message?.method !== 'tools/call') return null
    const tool = params.message.params?.name
    return tool === 'command' ? 'command' : ['files','storage'].includes(tool) ? 'files' : tool === 'services' ? 'services' : 'control'
  }
  return 'control'
}

/**
 * @param {{ home: string, server: () => string | undefined, token: () => Promise<string>, fetch?: typeof fetch,
 *   log?: (line: string) => void, every?: number }} options
 */
export function createAgentScopes({ home, server, token, fetch: request = globalThis.fetch, log = () => {}, every = EVERY_MS }) {
  const file = join(home, 'agent-scopes.json')
  /** { server, items: { [agentDeviceId]: abilities }, limited: [agentDeviceId] } */
  let known = { server: undefined, items: {}, limited: [] }
  try { const saved = JSON.parse(readFileSync(file, 'utf8')); if (saved && typeof saved.items === 'object') known = saved } catch { /* none yet */ }
  let timer, asking, lastFetchedAt = 0

  async function ask({ fresh = false } = {}) {
    const base = server()
    if (!base) return null
    return asking ??= (async () => {
      try {
        const response = await request(new URL('/api/v1/device/agent-scopes', base), { headers: { authorization: `Bearer ${await token()}` }, signal: AbortSignal.timeout(15_000) })
        const current = server()
        if (!current || new URL(current).origin !== new URL(base).origin) { await response.body?.cancel(); return null }
        // A Server without narrowing: nobody is narrowed.
        if (!response.ok) {
          await response.body?.cancel()
          if (response.status === 404) { lastFetchedAt = Date.now(); set(base, {}); return known }
          return null
        }
        const { items, limited = [] } = await response.json()
        if (!items || typeof items !== 'object' || Array.isArray(items)) return null
        const entries = Object.entries(items)
        if (entries.some(([, abilities]) => !Array.isArray(abilities) || abilities.some(name => typeof name !== 'string'))) return null
        if (!Array.isArray(limited) || limited.some(id => typeof id !== 'string')) return null
        lastFetchedAt = Date.now()
        set(base, Object.fromEntries(entries.map(([id, abilities]) => [id, abilities.filter(name => ABILITIES.includes(name))])), limited)
        return known
      } catch (error) { log(`agent scopes: ${error.cause?.code ?? error.message}`) }
      return null
    })().finally(() => { asking = undefined })
  }
  async function refresh() { await ask(); return known }

  function allows(items, deviceId, ability) {
    const abilities = Object.hasOwn(items, deviceId) ? items[deviceId] : undefined
    return abilities === undefined || abilities.includes(ability)
  }
  function set(base, items, limited = []) {
    const origin = new URL(base).origin
    if (JSON.stringify(known) === JSON.stringify({ server: origin, items, limited })) return
    known = { server: origin, items, limited }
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
      return allows(items, deviceId, ability)
    },
    /** Whether `deviceId` came in by authorized access (or runs where one did): nothing of the person's own for it. */
    limited(deviceId) {
      const base = server()
      return Boolean(base && known.server === new URL(base).origin && known.limited?.includes(deviceId))
    },
    /** Check a current policy for a privileged transition. An unavailable policy cannot authorize it. */
    async freshAllows(deviceId, ability) { return await this.freshVerdict(deviceId, ability) === true },
    /** The same, telling "no" (false) from "the Server did not say" (undefined). */
    async freshVerdict(deviceId, ability) {
      // A background poll may have started before this transition was requested.
      await asking
      const policy = await ask({ fresh: true })
      const base = server()
      return policy && base && policy.server === new URL(base).origin ? allows(policy.items, deviceId, ability) : undefined
    },
    /**
     * Fast read-only verdict for plugin discovery (`describe` / `tools/list`): reuses a recently
     * synced scope snapshot (within `maxAgeMs`, default 15 s) without blocking every discovery RPC on
     * a synchronous WAN round-trip, and tolerates transient control-plane blips if a recent snapshot exists.
     */
    async recentVerdict(deviceId, ability, maxAgeMs = 15_000) {
      const base = server()
      if (!base) return undefined
      const origin = new URL(base).origin
      const age = Date.now() - lastFetchedAt
      if (lastFetchedAt > 0 && known.server === origin && age <= maxAgeMs) {
        return allows(known.items, deviceId, ability)
      }
      const verdict = await this.freshVerdict(deviceId, ability)
      if (verdict !== undefined) return verdict
      if (lastFetchedAt > 0 && known.server === origin && Date.now() - lastFetchedAt <= 60_000) {
        return allows(known.items, deviceId, ability)
      }
      return undefined
    },
    /** Why a call was refused, in the person's words for the Agent to pass on. */
    refusal(ability) {
      return `本人给这个 Agent 的权限范围不包括在这台电脑上${NAMES[ability] ?? ability}。需要的话，请本人在灵栖的「权限」里放开。`
    },
    exists: () => existsSync(file),
    close() { clearInterval(timer); timer = undefined },
  }
}
