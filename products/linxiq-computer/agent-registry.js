/**
 * The Agents `linxiq agent setup` and the Agent 接入 page know: where each keeps its user-level MCP servers and
 * skills, and how to tell it is installed. Paths start at the person's home folder (~). An Agent without an `mcp`
 * entry gets the skill only; its MCP server is added by hand from `linxiq agent config` (the page shows it too).
 *
 *   mcp.file + mcp.key   a JSON file and the object of servers in it ({ <key>: { linxiq: { command, args } } })
 *   mcp.toml             a TOML file with [mcp_servers.<name>] tables (Codex)
 *   mcp.type             "stdio" written in the entry, for the Agents that ask for it
 *
 * Sources: the Agents' own documentation, the vercel-labs/skills table of skills folders, and their folders on
 * the developers' computers. The open Agent Skills folder ~/.agents/skills is read by Codex, Gemini CLI and others.
 */
import { join } from 'node:path'

/** VS Code's user settings folder, where its mcp.json is. */
function vscodeUser(home, platform, env) {
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Code', 'User')
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Code', 'User')
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'Code', 'User')
}

/** The folder of skills that many Agents read besides their own. */
export const SHARED_SKILLS = '.agents/skills'

/** The known Agents for a home folder: { id, name, detect: [paths], mcp?, skills: [folders] } with absolute paths. */
export function knownAgents({ home, platform = process.platform, env = process.env }) {
  const at = path => join(home, ...path.split('/'))
  const vscode = vscodeUser(home, platform, env)
  return [
    { id: 'claude-code', name: 'Claude Code', detect: [at('.claude'), at('.claude.json')],
      mcp: { file: at('.claude.json'), key: 'mcpServers', type: 'stdio' }, skills: [at('.claude/skills')] },
    { id: 'codex', name: 'Codex', detect: [at('.codex')],
      mcp: { toml: at('.codex/config.toml') }, skills: [at(SHARED_SKILLS)] },
    { id: 'cursor', name: 'Cursor', detect: [at('.cursor')],
      mcp: { file: at('.cursor/mcp.json'), key: 'mcpServers' }, skills: [at('.cursor/skills')] },
    { id: 'antigravity', name: 'Antigravity', detect: [at('.gemini/antigravity'), at('.gemini/config/mcp_config.json')],
      mcp: { file: at('.gemini/config/mcp_config.json'), key: 'mcpServers' }, skills: [at('.gemini/config/skills'), at(SHARED_SKILLS)] },
    { id: 'gemini', name: 'Gemini CLI', detect: [at('.gemini/settings.json')],
      mcp: { file: at('.gemini/settings.json'), key: 'mcpServers' }, skills: [at('.gemini/skills')] },
    { id: 'windsurf', name: 'Windsurf', detect: [at('.codeium/windsurf')],
      mcp: { file: at('.codeium/windsurf/mcp_config.json'), key: 'mcpServers' }, skills: [at('.codeium/windsurf/skills')] },
    { id: 'vscode', name: 'VS Code', detect: [vscode],
      mcp: { file: join(vscode, 'mcp.json'), key: 'servers', type: 'stdio' }, skills: [at('.copilot/skills')] },
    { id: 'codebuddy', name: 'CodeBuddy', detect: [at('.codebuddy')],
      mcp: { file: at('.codebuddy/mcp.json'), key: 'mcpServers' }, skills: [at('.codebuddy/skills')] },
    { id: 'workbuddy', name: 'WorkBuddy', detect: [at('.workbuddy')], skills: [at('.workbuddy/skills')] },
    { id: 'kiro', name: 'Kiro', detect: [at('.kiro')],
      mcp: { file: at('.kiro/settings/mcp.json'), key: 'mcpServers' }, skills: [at('.kiro/skills')] },
    { id: 'trae', name: 'Trae', detect: [at('.trae')], skills: [at('.trae/skills')] },
    { id: 'trae-cn', name: 'Trae CN', detect: [at('.trae-cn')], skills: [at('.trae-cn/skills')] },
    { id: 'qoder', name: 'Qoder', detect: [at('.qoder')], skills: [at('.qoder/skills')] },
    { id: 'copilot', name: 'GitHub Copilot', detect: [at('.copilot')], skills: [at('.copilot/skills')] },
  ]
}
