/**
 * The Agents linxiq can run on this computer (agent-runtime/): how each starts speaking ACP (Agent Client Protocol) on
 * its standard input and output, with the person's own sign-in, settings, skills and MCP servers.
 *
 *   command   the Agent's own program, as installed here; without it the Agent is not offered
 *   args      what makes it speak ACP
 *   adapter   for one that does not speak it: the program between (adapters.js), given the command in `commandEnv`
 *   modes     its own mode for each access level; a level it has no mode for is kept by the keeper alone (ACCESS)
 *   steers    it takes another session/prompt while one runs as a word into the running turn (from this version on);
 *             the others say so themselves (`_meta.steering`), or a message waits for the turn to end
 */
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'

export const AGENTS = [
  { id: 'claude-code', name: 'Claude Code', command: 'claude', adapter: 'claude-agent-acp', commandEnv: 'CLAUDE_CODE_EXECUTABLE',
    modes: { read: 'default', ask: 'default', edit: 'acceptEdits', full: 'bypassPermissions' } },
  { id: 'codex', name: 'Codex', command: 'codex', adapter: 'codex-acp', commandEnv: 'CODEX_PATH',
    modes: { read: 'read-only', ask: 'read-only', edit: 'workspace-write', full: 'agent-full-access' } },
  { id: 'antigravity', name: 'Antigravity', command: 'agy', args: ['acp'], steers: [1, 5, 0],
    modes: { read: 'default', ask: 'default', edit: 'accept-edits' } },
  { id: 'gemini', name: 'Gemini CLI', command: 'gemini', args: ['--acp'], modes: {} },
  { id: 'opencode', name: 'OpenCode', command: 'opencode', args: ['acp'], modes: {} },
  { id: 'cursor', name: 'Cursor', command: 'cursor-agent', args: ['acp'], modes: {} },
  { id: 'codebuddy', name: 'CodeBuddy', command: 'codebuddy', args: ['--acp'], modes: {} },
  { id: 'grok', name: 'Grok', command: 'grok', args: ['agent', 'stdio'], modes: {} },
]

/**
 * What an Agent run by linxiq may do on its own, least first. `request` is what becomes of a step it asks about: refused,
 * asked of the person, or allowed.
 */
export const ACCESS = {
  read: { name: '只看', request: 'reject' },
  ask: { name: '每次改动都问', request: 'person' },
  edit: { name: '可以改指定目录，其余要问', request: 'person' },
  full: { name: '全部放行', request: 'allow' },
}
const ORDER = Object.keys(ACCESS)
export const accessWithin = (access, limit) => ORDER.indexOf(access) <= ORDER.indexOf(limit)

/** Where programs are installed that a desktop app's own PATH does not have. */
const usual = home => [join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', join(home, '.bun', 'bin'), join(home, '.npm-global', 'bin')]

function runnable(file, platform) {
  try {
    if (!statSync(file).isFile()) return false
    if (platform !== 'win32') accessSync(file, constants.X_OK)
    return true
  } catch { return false }
}

/** A program's full path, from the environment its Agent will have. */
export function findCommand(command, { env = process.env, platform = process.platform, home = homedir() } = {}) {
  const path = env.PATH ?? env.Path ?? ''
  const folders = [...path.split(platform === 'win32' ? ';' : delimiter).filter(isAbsolute), ...(platform === 'win32' ? [] : usual(home))]
  const names = platform === 'win32' ? ['.exe', '.cmd'].map(extension => command + extension) : [command]
  for (const folder of new Set(folders)) for (const name of names) if (runnable(join(folder, name), platform)) return join(folder, name)
  return undefined
}

/** The Agents installed here: [{ id, name, command }]. */
export function installedAgents(options = {}) {
  return (options.agents ?? AGENTS).flatMap(agent => {
    const command = findCommand(agent.command, options)
    return command ? [{ ...agent, command }] : []
  })
}

const versionOf = text => /(\d+)\.(\d+)\.(\d+)/.exec(text ?? '')?.slice(1).map(Number)
/** Whether a running turn takes another session/prompt as a word into it. */
export function steersByPrompt(agent, version) {
  const have = versionOf(version), need = agent.steers
  if (!have || !need) return false
  const at = have.findIndex((part, i) => part !== need[i])
  return at === -1 || have[at] > need[at]
}
