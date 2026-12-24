/**
 * Plugin-backed ACP agent resolution (e.g. signed, enabled Muse plugin shipping `acp/bin/muse-acp.mjs`).
 *
 * Security invariants:
 * - Always verifies the active plugin revision's Ed25519 signature and file inventory via createPluginStore.
 * - Never starts a disabled, uninstalled, untrusted, or integrity-failed plugin.
 * - Launches verified JS entrypoints with the client's bundled Node (`process.execPath`), never relying on PATH or npm link.
 * - Preserves standalone PATH installations as a fallback when no verified enabled plugin entry is active.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { pluginStorage, resolveAccountFolder } from '../plugins/paths.js'
import { checkPluginPolicy, migratePersistedPolicy } from '../plugins/policy.js'
import { createPluginStore } from '../plugins/runner.js'

const SCOPE_RE = /^[0-9a-f]{64}$/

export const PLUGIN_ACP_SPECS = Object.freeze({
  muse: Object.freeze({
    pluginId: 'muse',
    acpRelativePath: ['acp', 'bin', 'muse-acp.mjs'],
    minVersion: '1.3.0',
  }),
})

function insideDir(root, target) {
  const rel = relative(root, target)
  return Boolean(rel) && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)
}

function readJsonSafe(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function discoverAccountDirectory(home, pluginScope) {
  if (!home || typeof home !== 'string') return { dir: null, ambiguous: false }
  if (typeof pluginScope === 'string' && SCOPE_RE.test(pluginScope)) {
    const dir = resolveAccountFolder(home, pluginScope)
    return { dir: existsSync(dir) ? dir : null, ambiguous: false }
  }
  const pluginsRoot = join(home, 'plugins')
  if (!existsSync(pluginsRoot)) return { dir: null, ambiguous: false }
  let entries = []
  try {
    entries = readdirSync(pluginsRoot, { withFileTypes: true })
  } catch {
    return { dir: null, ambiguous: false }
  }
  const candidates = entries
    .filter(entry => entry.isDirectory() && existsSync(join(pluginsRoot, entry.name, 'policy.json')))
    .map(entry => join(pluginsRoot, entry.name))
  if (candidates.length === 1) return { dir: candidates[0], ambiguous: false }
  return { dir: null, ambiguous: candidates.length > 1 }
}

function hasInstalledPluginState(installedDir, pluginId) {
  const file = join(installedDir, 'state', `${pluginId}.json`)
  if (!existsSync(file)) return false
  const parsed = readJsonSafe(file)
  return Boolean(parsed && typeof parsed === 'object' && typeof parsed.current === 'string' && parsed.current.length > 0)
}

/**
 * Inspect whether Muse has at least one configured account (in plugin data home, standalone config,
 * per-workspace `.muse-acp.json`, or environment variables).
 */
export function inspectMuseAccountReadiness({ pluginDataHome, env = process.env, userHome = homedir(), cwd } = {}) {
  if (typeof env.MUSE_COOKIE === 'string' && env.MUSE_COOKIE.trim()) {
    return { configured: true, ready: true, source: 'env' }
  }
  if (typeof cwd === 'string' && cwd && existsSync(join(cwd, '.muse-acp.json'))) {
    const localCfg = readJsonSafe(join(cwd, '.muse-acp.json'))
    if (localCfg && typeof localCfg === 'object' && !Array.isArray(localCfg) && (localCfg.accountId || localCfg.profileDir || localCfg.devtoolsHttpUrl)) {
      return { configured: true, ready: true, source: 'workspace' }
    }
  }
  const stateDir = env.MUSE_ACP_STATE_DIR || join(userHome, '.linxiq-muse-acp')
  const globalCfg = readJsonSafe(join(stateDir, 'config.json'))
  if (globalCfg && typeof globalCfg === 'object' && !Array.isArray(globalCfg)) {
    const accounts = globalCfg.accounts && typeof globalCfg.accounts === 'object' ? Object.values(globalCfg.accounts) : []
    if (accounts.some(acc => acc && acc.enabled !== false)) {
      return { configured: true, ready: true, source: 'acp-config' }
    }
    if (typeof globalCfg.defaultAccountId === 'string' && globalCfg.defaultAccountId.trim()) {
      return { configured: true, ready: true, source: 'acp-config' }
    }
  }
  if (pluginDataHome) {
    const state = readJsonSafe(join(pluginDataHome, 'muse-state.json'))
    const accounts = Array.isArray(state?.accounts) ? state.accounts : []
    const enabled = accounts.filter(acc => acc && acc.enabled !== false)
    const connected = enabled.filter(acc => acc.loginState !== 'disconnected')
    if (connected.length > 0) {
      const hasCookieVault = connected.some(acc => typeof acc.id === 'string' && existsSync(join(stateDir, 'cookies', `${acc.id}.json`)))
      const allExpired = connected.every(acc => acc.loginState === 'needs_login' || acc.loginState === 'expired')
      if (allExpired && !hasCookieVault) {
        return {
          configured: true,
          ready: false,
          source: 'plugin',
          code: 'AGENT_ACCOUNT_NEEDS_LOGIN',
          reason: 'Muse 插件已启用，但账号尚未登录或登录已过期。请前往灵栖「设置 → 插件中心 → Muse」完成账号登录后重试。',
        }
      }
      return { configured: true, ready: true, source: 'plugin' }
    }
  }
  return {
    configured: false,
    ready: false,
    source: 'none',
    code: 'AGENT_ACCOUNT_UNCONFIGURED',
    reason: 'Muse 插件已启用，但尚未配置可用账号。请前往灵栖「设置 → 插件中心 → Muse」添加并登录至少一个 Muse 账号。',
  }
}

/**
 * Resolve a plugin-backed ACP agent (currently Muse) from the signed plugin store,
 * with fallback to standalone PATH installation.
 */
export function resolvePluginAgent(agent, {
  home,
  pluginScope,
  builtinKeys = {},
  env = process.env,
  platform = process.platform,
  userHome = homedir(),
  execPath = process.execPath,
  standaloneCommand,
  cwd,
} = {}) {
  const spec = PLUGIN_ACP_SPECS[agent?.id]
  if (!spec) return null

  const fallback = (pluginState, extra = {}) => {
    if (standaloneCommand) {
      return {
        id: agent.id,
        name: agent.name,
        available: true,
        source: 'standalone',
        pluginState,
        command: standaloneCommand,
        args: agent.args ?? [],
        extraEnv: {},
        ...extra,
      }
    }
    return {
      id: agent.id,
      name: agent.name,
      available: false,
      source: 'plugin',
      pluginState,
      ...extra,
    }
  }

  const { dir: accountDir, ambiguous } = discoverAccountDirectory(home, pluginScope)
  if (!accountDir) {
    return fallback(ambiguous ? 'ambiguous' : 'uninstalled', {
      code: ambiguous ? 'AGENT_PLUGIN_SCOPE_REQUIRED' : 'AGENT_PLUGIN_UNINSTALLED',
      reason: ambiguous
        ? '检测到多个账号的插件目录，请登录灵栖后重试以定位当前账号的 Muse 插件。'
        : '尚未安装 Muse 插件。请前往灵栖「设置 → 插件中心」安装并启用 Muse 插件。',
    })
  }

  const policyFile = join(accountDir, 'policy.json')
  const installedDir = join(accountDir, 'installed')
  const installed = hasInstalledPluginState(installedDir, spec.pluginId)

  if (!existsSync(policyFile)) {
    return fallback(installed ? 'disabled' : 'uninstalled', {
      code: installed ? 'AGENT_PLUGIN_DISABLED' : 'AGENT_PLUGIN_UNINSTALLED',
      reason: installed
        ? 'Muse 插件已安装但尚未启用。请前往灵栖「设置 → 插件中心」启用 Muse 插件后刷新。'
        : '尚未安装 Muse 插件。请前往灵栖「设置 → 插件中心」安装并启用 Muse 插件。',
    })
  }

  let policy
  try {
    policy = checkPluginPolicy(migratePersistedPolicy(JSON.parse(readFileSync(policyFile, 'utf8'))))
  } catch {
    return fallback('invalid_policy', {
      code: 'AGENT_PLUGIN_POLICY_INVALID',
      reason: '插件配置文件无效或已损坏，无法验证 Muse 插件状态。请在「设置 → 插件中心」检查或重新安装 Muse 插件。',
    })
  }

  if (!installed) {
    return fallback('uninstalled', {
      code: 'AGENT_PLUGIN_UNINSTALLED',
      reason: 'Muse 插件尚未安装或已卸载。请前往灵栖「设置 → 插件中心」安装并启用 Muse 插件。',
    })
  }

  if (!policy.enabled.includes(spec.pluginId)) {
    return fallback('disabled', {
      code: 'AGENT_PLUGIN_DISABLED',
      reason: 'Muse 插件已安装但当前处于停用状态。请前往灵栖「设置 → 插件中心」启用 Muse 插件后重试。',
    })
  }

  let verified
  try {
    const trustedKeys = { ...policy.trustedKeys, ...builtinKeys }
    const store = createPluginStore({ directory: installedDir, trustedKeys })
    verified = store.resolve(spec.pluginId)
  } catch (error) {
    const code = error?.code
    if (code === 'PLUGIN_UNTRUSTED_SIGNER') {
      return fallback('untrusted', {
        code: 'AGENT_PLUGIN_UNTRUSTED',
        reason: 'Muse 插件签名不再受信，已拒绝启动。请前往灵栖「设置 → 插件中心」重新安装官方签名的 Muse 插件。',
      })
    }
    if (code === 'PLUGIN_PLATFORM_UNSUPPORTED') {
      return fallback('unsupported_platform', {
        code: 'AGENT_PLUGIN_PLATFORM_UNSUPPORTED',
        reason: `当前已安装的 Muse 插件不支持此系统（${platform}）。请在「设置 → 插件中心」安装匹配当前系统的版本。`,
      })
    }
    return fallback('integrity_failed', {
      code: 'AGENT_PLUGIN_INTEGRITY',
      reason: 'Muse 插件文件未通过签名或完整性校验，已拒绝启动。请前往灵栖「设置 → 插件中心」重新安装 Muse 插件。',
    })
  }

  if (!verified?.root || !verified?.manifest) {
    return fallback('uninstalled', {
      code: 'AGENT_PLUGIN_UNINSTALLED',
      reason: 'Muse 插件当前没有激活版本。请前往灵栖「设置 → 插件中心」重新安装并启用 Muse 插件。',
    })
  }

  const verifiedRoot = realpathSync(verified.root)
  const acpEntry = join(verifiedRoot, ...spec.acpRelativePath)
  let acpStat
  try {
    acpStat = lstatSync(acpEntry)
  } catch {
    acpStat = null
  }
  if (!acpStat || !acpStat.isFile() || acpStat.nlink !== 1 || !insideDir(verifiedRoot, realpathSync(acpEntry))) {
    return fallback('upgrade_required', {
      pluginVersion: verified.manifest.version,
      code: 'AGENT_PLUGIN_ACP_MISSING',
      reason: `当前 Muse 插件版本（v${verified.manifest.version}）不包含 ACP 启动入口。请前往灵栖「设置 → 插件中心」将 Muse 插件升级至 ${spec.minVersion} 或更高版本。`,
    })
  }

  let storage
  try {
    const explicitConfig = Object.hasOwn(policy.configs, spec.pluginId) ? policy.configs[spec.pluginId] : undefined
    storage = pluginStorage(accountDir, spec.pluginId, verified, explicitConfig, { create: false })
  } catch {
    return fallback('integrity_failed', {
      pluginVersion: verified.manifest.version,
      code: 'AGENT_PLUGIN_STORAGE_INVALID',
      reason: 'Muse 插件数据目录校验失败，已拒绝启动。请在「设置 → 插件中心」重新安装 Muse 插件。',
    })
  }

  const extraEnv = {
    LINXIQ_PLUGIN_HOME: storage.home,
    LINXIQ_PLUGIN_CONFIG: storage.configFile,
  }
  const account = inspectMuseAccountReadiness({ pluginDataHome: storage.home, env, userHome, cwd })
  if (!account.ready) {
    return {
      id: agent.id,
      name: agent.name,
      available: true,
      ready: false,
      source: 'plugin',
      pluginState: account.configured ? 'account_needs_login' : 'account_unconfigured',
      pluginVersion: verified.manifest.version,
      command: execPath,
      args: [acpEntry],
      extraEnv,
      code: account.code,
      reason: account.reason,
    }
  }

  return {
    id: agent.id,
    name: agent.name,
    available: true,
    ready: true,
    source: 'plugin',
    pluginState: 'ready',
    pluginVersion: verified.manifest.version,
    command: execPath,
    args: [acpEntry],
    extraEnv,
  }
}
