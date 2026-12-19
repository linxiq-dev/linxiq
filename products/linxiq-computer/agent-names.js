/**
 * Which Agent is on the other end of `linxiq mcp`, from the clientInfo of its MCP initialize: the name of its own
 * controller sign-in (<home>/agents/<name>, the device "<computer>-<name>") and a label for people.
 *
 * Any MCP client gets a sign-in of its own; the names below only keep the sign-ins Agents already have
 * (claude-code, codex, antigravity) and give well-known Agents a readable label. Anything else is named after
 * what it reports. `--as <name>` / LINXIQ_AS still choose the name by hand.
 */

/** A sign-in name: <home>/agents/<name> and the end of the device name. */
export const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/

// Checked in order on the lowercased clientInfo name and title: the specific before the general (Claude Code
// before Claude, Cursor's VS Code fork before VS Code).
const KNOWN = [
  [/claude[\s_-]*code/, 'claude-code', 'Claude Code'],
  [/^claude/, 'claude', 'Claude'],
  [/codex/, 'codex', 'Codex'],
  [/antigravity/, 'antigravity', 'Antigravity'],
  [/cursor/, 'cursor', 'Cursor'],
  [/windsurf|codeium/, 'windsurf', 'Windsurf'],
  [/gemini/, 'gemini', 'Gemini CLI'],
  [/workbuddy/, 'workbuddy', 'WorkBuddy'],
  [/codebuddy/, 'codebuddy', 'CodeBuddy'],
  [/trae/, 'trae', 'Trae'],
  [/qoder/, 'qoder', 'Qoder'],
  [/kiro/, 'kiro', 'Kiro'],
  [/cline/, 'cline', 'Cline'],
  [/opencode/, 'opencode', 'OpenCode'],
  [/goose/, 'goose', 'Goose'],
  [/\bzed\b/, 'zed', 'Zed'],
  [/visual studio code|vs ?code|copilot/, 'vscode', 'VS Code'],
]

/** A text as a sign-in name: lowercase letters, digits and dashes, at most 32; undefined when nothing is left. */
export function agentSlug(text) {
  const slug = String(text ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '')
  return AGENT_NAME.test(slug) ? slug : undefined
}

/** { name, label } for an MCP clientInfo ({ name, title?, version }); { name: 'agent', label: 'Agent' } without one. */
export function agentFromClient(clientInfo) {
  const name = typeof clientInfo?.name === 'string' ? clientInfo.name.trim().slice(0, 80) : ''
  const title = typeof clientInfo?.title === 'string' ? clientInfo.title.trim().slice(0, 80) : ''
  const said = `${name} ${title}`.toLowerCase()
  for (const [pattern, known, label] of KNOWN) if (pattern.test(said)) return { name: known, label }
  return { name: agentSlug(name) ?? agentSlug(title) ?? 'agent', label: title || name || 'Agent' }
}

/** The label of a sign-in name (a device "<computer>-<name>" or --as <name>): the known Agent's, else the name itself. */
export function agentLabel(name) {
  const known = KNOWN.find(([, value]) => value === name)
  return known ? known[2] : name
}

/**
 * A controller's device name ("<computer>-<name>", the computer as its system calls itself) for people: the known Agent's
 * label and the computer, without its network's ending (.local) and, on a Mac, as its model ("Lins-MacBook-Pro.local"
 * is a MacBook Pro). → { label, computer } | undefined when it does not end with a known Agent's name.
 */
export function agentOfDevice(device) {
  const text = String(device ?? '').trim(), lower = text.toLowerCase()
  const known = KNOWN.map(([, name, label]) => [name, label]).sort((a, b) => b[0].length - a[0].length).find(([name]) => lower.endsWith(`-${name}`))
  if (!known) return undefined
  return { label: known[1], computer: computerName(text.slice(0, -(known[0].length + 1))) }
}
/** A computer's own name as people say it: no .local; a Mac as its model. */
export function computerName(name) {
  const bare = String(name ?? '').trim().replace(/\.(local|lan|home|localdomain|internal)$/i, '')
  const mac = bare.match(/(MacBook[-\s]?Pro|MacBook[-\s]?Air|MacBook|iMac[-\s]?Pro|iMac|Mac[-\s]?mini|Mac[-\s]?Studio|Mac[-\s]?Pro)(?:[-\s]?\d+)?$/i)
  return mac ? mac[1].replace(/[-\s]+/g, ' ').replace(/^macbook/i, 'MacBook').replace(/^imac/i, 'iMac').replace(/^mac /i, 'Mac ') : bare
}
