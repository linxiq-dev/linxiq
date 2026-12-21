/**
 * The Agents linxiq can run on this computer (agent-runtime/): how each starts speaking ACP (Agent Client Protocol) on
 * its standard input and output, with the person's own sign-in, settings, skills and MCP servers.
 *
 *   command   the Agent's own program, as installed here; without it the Agent is not offered
 *   apps      where its desktop app keeps one, for a computer that has only the app
 *   args      what makes it speak ACP
 *   adapter   for one that does not speak it: the program between (adapters.js), given the command in `commandEnv`
 *   modes     its own mode for each access level; a level it has no mode for is kept by the keeper alone (ACCESS)
 *   folder    for one whose own sandbox holds the level "folder": { mode, platforms: where that was proven, ready(place):
 *             readies it for one start, or throws }. Without it the level is not available for the Agent
 *   steers    it takes another session/prompt while one runs as a word into the running turn (from this version on);
 *             the others say so themselves (`_meta.steering`), or a message waits for the turn to end
 */
import { accessSync, constants, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { codexFolder, codexGiveBack, FOLDER_MODE } from './codex-folder.js'
import { PLUGIN_ACP_SPECS, resolvePluginAgent } from './plugin-agents.js'

export const AGENTS = [
  { id: 'claude-code', name: 'Claude Code', command: 'claude', adapter: 'claude-agent-acp', commandEnv: 'CLAUDE_CODE_EXECUTABLE',
    modes: { read: 'default', ask: 'default', edit: 'acceptEdits', full: 'bypassPermissions' } },
  { id: 'codex', name: 'Codex', command: 'codex', adapter: 'codex-acp', commandEnv: 'CODEX_PATH',
    apps: { win32: '%LOCALAPPDATA%\\OpenAI\\Codex\\bin\\*\\codex.exe', darwin: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex' },
    modes: { read: 'read-only', ask: 'read-only', edit: 'workspace-write', full: 'agent-full-access' },
    // Windows and Linux have sandboxes of their own in Codex: add them once tests/codex-folder.test.mjs passed there.
    folder: { mode: FOLDER_MODE, platforms: ['darwin'], ready: codexFolder, giveBack: codexGiveBack } },
  { id: 'antigravity', name: 'Antigravity', command: 'agy', args: ['acp'], steers: [1, 5, 0],
    modes: { read: 'default', ask: 'default', edit: 'accept-edits' } },
  { id: 'gemini', name: 'Gemini CLI', command: 'gemini', args: ['--acp'], modes: {} },
  { id: 'opencode', name: 'OpenCode', command: 'opencode', args: ['acp'], modes: {} },
  { id: 'cursor', name: 'Cursor', command: 'cursor-agent', args: ['acp'], modes: {} },
  { id: 'codebuddy', name: 'CodeBuddy', command: 'codebuddy', args: ['--acp'], modes: {} },
  { id: 'grok', name: 'Grok', command: 'grok', args: ['agent', 'stdio'], modes: {} },
  { id: 'muse', name: 'Muse', command: 'muse-acp', args: [],
    modes: { read: 'read-only', ask: 'ask', edit: 'auto-l1', full: 'auto-l1' } },
]

/**
 * What an Agent run by linxiq may do on its own, least first. `request` is what becomes of a step it asks about: refused,
 * asked of the person (once for each Agent on a computer; each step with `ask`), or allowed. Steps that only look are
 * never asked about, except with `folder`, where whatever is asked for is refused: nobody is there to ask, and what holds
 * the Agent is the sandbox it runs its commands in.
 */
export const ACCESS = {
  read: { name: '只看', request: 'reject' },
  ask: { name: '每次改动都问', request: 'person' },
  folder: { name: '只在文件夹里，越界一律拒绝，不联网', request: 'reject' },
  edit: { name: '可以改指定目录，其余要问', request: 'person' },
  full: { name: '全部放行', request: 'allow' },
}
const ORDER = Object.keys(ACCESS)
export const accessWithin = (access, limit) => ORDER.indexOf(access) <= ORDER.indexOf(limit)

/** Whether an Agent can work at the level "folder" on this computer. */
export const keepsToFolder = (agent, platform = process.platform) => !!agent.folder?.platforms.includes(platform)

/** Where programs are installed that a desktop app's own PATH does not have. */
const usual = home => [join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', join(home, '.bun', 'bin'), join(home, '.npm-global', 'bin')]

function runnable(file, platform) {
  try {
    if (!statSync(file).isFile()) return false
    if (platform !== 'win32') accessSync(file, constants.X_OK)
    return true
  } catch { return false }
}

/** The newest program a desktop app keeps for itself: `*` is a folder named after its version. */
function inApp(pattern, { env, platform }) {
  const path = pattern.replace(/%(\w+)%/g, (_, name) => env[name] ?? '')
  const [before, after] = path.split('*')
  if (!isAbsolute(before)) return undefined
  if (after === undefined) return runnable(path, platform) ? path : undefined
  let versions
  try { versions = readdirSync(before) } catch { return undefined }
  return versions.map(name => before + name + after).filter(file => runnable(file, platform))
    .map(file => ({ file, at: statSync(file).mtimeMs })).sort((a, b) => b.at - a.at)[0]?.file
}

/** A program's full path, from the environment its Agent will have; else the one its desktop app keeps. */
export function findCommand(command, { env = process.env, platform = process.platform, home = homedir(), apps } = {}) {
  const path = env.PATH ?? env.Path ?? ''
  const folders = [...path.split(platform === 'win32' ? ';' : delimiter).filter(isAbsolute), ...(platform === 'win32' ? [] : usual(home))]
  const names = platform === 'win32' ? ['.exe', '.cmd'].map(extension => command + extension) : [command]
  for (const folder of new Set(folders)) for (const name of names) if (runnable(join(folder, name), platform)) return join(folder, name)
  return apps?.[platform] ? inApp(apps[platform], { env, platform }) : undefined
}

/**
 * Inspect all Agents here: both launchable (`installed`) and plugin-backed diagnostics (`diagnostics`),
 * preserving standalone PATH installations alongside verified enabled plugin entrypoints.
 */
export function inspectAgents(options = {}) {
  const installed = []
  const diagnostics = []
  for (const agent of options.agents ?? AGENTS) {
    const standalone = findCommand(agent.command, { ...options, apps: agent.apps })
    if (Object.hasOwn(PLUGIN_ACP_SPECS, agent.id)) {
      const resolved = resolvePluginAgent(agent, {
        home: options.linxiqHome,
        pluginScope: options.pluginScope,
        builtinKeys: options.builtinKeys,
        env: options.env,
        platform: options.platform,
        userHome: options.home || options.env?.USERPROFILE || options.env?.HOME || homedir(),
        execPath: options.execPath,
        standaloneCommand: standalone,
        cwd: options.cwd,
      })
      if (resolved) {
        diagnostics.push({
          id: agent.id,
          name: agent.name,
          available: resolved.available,
          ready: resolved.available && resolved.ready !== false,
          source: resolved.source,
          pluginState: resolved.pluginState,
          ...(resolved.pluginVersion ? { pluginVersion: resolved.pluginVersion } : {}),
          ...(resolved.code ? { code: resolved.code } : {}),
          ...(resolved.reason ? { reason: resolved.reason } : {}),
        })
        if (resolved.available) {
          installed.push({
            ...agent,
            command: resolved.command,
            args: resolved.args ?? agent.args ?? [],
            ...(resolved.extraEnv ? { extraEnv: resolved.extraEnv } : {}),
            source: resolved.source,
            pluginState: resolved.pluginState,
            ...(resolved.pluginVersion ? { pluginVersion: resolved.pluginVersion } : {}),
            ready: resolved.ready !== false,
            ...(resolved.code ? { code: resolved.code } : {}),
            ...(resolved.reason ? { reason: resolved.reason } : {}),
          })
        }
        continue
      }
    }
    if (standalone) installed.push({ ...agent, command: standalone, source: 'standalone', ready: true })
  }
  return { installed, diagnostics }
}

/** The Agents installed here: [{ id, name, command }]. */
export function installedAgents(options = {}) {
  return inspectAgents(options).installed
}

const versionOf = text => /(\d+)\.(\d+)\.(\d+)/.exec(text ?? '')?.slice(1).map(Number)
/** Whether a running turn takes another session/prompt as a word into it. */
export function steersByPrompt(agent, version) {
  const have = versionOf(version), need = agent.steers
  if (!have || !need) return false
  const at = have.findIndex((part, i) => part !== need[i])
  return at === -1 || have[at] > need[at]
}
