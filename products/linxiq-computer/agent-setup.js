/**
 * Setting up Agents on this computer (`linxiq agent`, the Agent 接入 page): linxiq's MCP server and its linxiq
 * skill, in the user-level configuration of each Agent found (agent-registry.js). Only on the person's request.
 *
 * Only linxiq's own entries are touched: the MCP server named "linxiq" and skill folders named "linxiq" that carry
 * the marker file .linxiq.json. Everything else in an Agent's configuration stays as it is, and a configuration file
 * is copied to <file>.linxiq-backup before linxiq first changes it. Files are written whole and renamed into place.
 *
 *   scanAgents(ctx)                       the Agents and the state of linxiq in each
 *   setupAgent(ctx, id, { mcp, skills })  add or update linxiq's MCP server and skill for one Agent
 *   removeAgent(ctx, id)                  take them out again (the shared ~/.agents/skills copy stays)
 *   setupShared(ctx) / removeShared(ctx)  the skill in ~/.agents/skills, for Agents not listed
 *   refreshSkills(ctx)                    bring linxiq's installed skill copies up to this version
 *   mcpEntry(ctx, id?)                    the MCP server command ({ command, args })
 *
 * States: MCP missing | ours | stale (linxiq's, but another command, e.g. an older install) | foreign (another
 * server named linxiq) | manual (the Agent's MCP settings are not known: add it by hand) | invalid (unreadable file);
 * a skill folder missing | ours | stale | foreign (a "linxiq" folder without the marker).
 *
 * An Agent is set up (`state` of its row) with both: the MCP server, by which it can use linxiq, and the skill, which tells
 * it how and when. ready | partial (`lacks` says what: 'mcp', 'skill') | stale | foreign | invalid | none.
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { homedir } from 'node:os'
import { knownAgents, SHARED_SKILLS } from './agent-registry.js'

export const SERVER = 'linxiq'
const SKILL = 'linxiq'
const MARKER = '.linxiq.json'

/**
 * Where this linxiq is and whose home it sets up: { home, platform, env, execPath, script, shim?, skillSource, connected?(id) }
 * (connected: that Agent has signed in here, so the MCP server it had to be given by hand is there).
 * The MCP command runs this linxiq's Node and runtime by absolute path (a desktop Agent may not have a login
 * shell's PATH); on macOS and Linux, a shim of linxiq's own (~/.local/bin/linxiq) when there is one.
 */
export function agentContext({ home = homedir(), platform = process.platform, env = process.env, execPath = process.execPath,
  script = process.argv[1], shim, native = nativeMcp(script, platform), skillSource, connected = () => false } = {}) {
  return { home, platform, env, execPath, script, shim, native, skillSource, connected }
}

/**
 * linxiq-mcp (mcp/), where this linxiq is installed with it: an Agent runs it once for every window, and all of them
 * share one linxiq process (mcp-hub.js). Beside the runtime on Windows, with the app's programs on a Mac.
 */
export function nativeMcp(script = process.argv[1], platform = process.platform) {
  const file = platform === 'win32' ? join(dirname(script ?? ''), 'linxiq-mcp.exe') : platform === 'darwin' ? join(dirname(script ?? ''), '..', 'MacOS', 'linxiq-mcp') : undefined
  return file && existsSync(file) ? file : undefined
}

/** The MCP server command; with an Agent id, that Agent's own sign-in name (--as) is fixed in it. */
export function mcpEntry(ctx, id) {
  const as = id ? ['--as', id] : []
  if (ctx.platform !== 'win32' && ctx.shim && existsSync(ctx.shim)) return { command: ctx.shim, args: ['mcp', ...as] }
  if (ctx.native && id) return { command: ctx.native, args: as }
  return { command: ctx.execPath, args: [ctx.script, 'mcp', ...as] }
}

// ---- the skill ----

function filesOf(root) {
  const out = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name)
      if (entry.name === MARKER) continue
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile()) out.push(path)
    }
  }
  walk(root)
  return out
}

/** The skill's digest: its files' relative paths and contents. */
export function skillDigest(root) {
  const hash = createHash('sha256')
  for (const file of filesOf(root)) hash.update(relative(root, file).split(sep).join('/')).update('\0').update(readFileSync(file)).update('\0')
  return hash.digest('hex')
}

function skillState(ctx, dir) {
  const target = join(dir, SKILL)
  if (!existsSync(target)) return 'missing'
  let marker
  try { marker = JSON.parse(readFileSync(join(target, MARKER), 'utf8')) } catch { return 'foreign' }
  if (!marker || marker.by !== 'linxiq') return 'foreign'
  return ctx.skillSource && marker.digest === skillDigest(ctx.skillSource) ? 'ours' : 'stale'
}

function installSkill(ctx, dir) {
  if (!ctx.skillSource || !existsSync(join(ctx.skillSource, 'SKILL.md'))) throw new Error('这个 linxiq 没有带 skill（SKILL.md）')
  const state = skillState(ctx, dir)
  if (state === 'foreign') throw new Error(`${join(dir, SKILL)} 已经存在，不是灵栖装的，没有覆盖`)
  const target = join(dir, SKILL), staging = `${target}.linxiq-${process.pid}`
  rmSync(staging, { recursive: true, force: true })
  for (const file of filesOf(ctx.skillSource)) {
    const to = join(staging, relative(ctx.skillSource, file))
    mkdirSync(dirname(to), { recursive: true })
    copyFileSync(file, to)
  }
  writeFileSync(join(staging, MARKER), JSON.stringify({ by: 'linxiq', digest: skillDigest(ctx.skillSource), at: new Date().toISOString() }, null, 2) + '\n')
  rmSync(target, { recursive: true, force: true })
  renameSync(staging, target)
}

function removeSkill(ctx, dir) {
  const state = skillState(ctx, dir)
  if (state === 'ours' || state === 'stale') rmSync(join(dir, SKILL), { recursive: true, force: true })
}

// ---- MCP configurations ----

function backup(file) {
  const copy = `${file}.linxiq-backup`
  if (existsSync(file) && !existsSync(copy)) copyFileSync(file, copy)
}

function writeWhole(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  backup(file)
  const temporary = `${file}.linxiq-${process.pid}.tmp`
  writeFileSync(temporary, text)
  renameSync(temporary, file)
}

/** An existing entry is linxiq's when its command runs linxiq (its runtime, a shim or an older install). */
const isLinxiq = entry => [entry?.command, ...(Array.isArray(entry?.args) ? entry.args : [])].some(part => typeof part === 'string' && /linxiq/i.test(part))
const same = (entry, wanted) => entry?.command === wanted.command && JSON.stringify(entry?.args ?? []) === JSON.stringify(wanted.args)

function readJsonFile(file) {
  if (!existsSync(file)) return {}
  const text = readFileSync(file, 'utf8')
  if (!text.trim()) return {}
  const value = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not a JSON object')
  return value
}

// Codex's TOML: linxiq's table [mcp_servers.linxiq] and its sub-tables ([mcp_servers.linxiq.env]).
const LINXIQ_TABLE = /^\s*\[\s*mcp_servers\s*\.\s*(?:"linxiq"|linxiq)\s*(?:\.[^\]]*)?\]\s*(?:#.*)?$/
const TABLE = /^\s*\[/
const TOOL_SECONDS = 3300 // long-waiting tools (approvals, handoff, long-running commands)

function tomlLinxiq(text) {
  const lines = text.split(/\r?\n/), kept = [], own = []
  let inside = false
  for (const line of lines) {
    if (TABLE.test(line)) inside = LINXIQ_TABLE.test(line)
    ;(inside ? own : kept).push(line)
  }
  const value = key => {
    const line = own.find(row => new RegExp(`^\\s*${key}\\s*=`).test(row))
    if (!line) return undefined
    try { return JSON.parse(line.slice(line.indexOf('=') + 1).trim()) } catch { return line.slice(line.indexOf('=') + 1).trim() }
  }
  return { kept, present: own.length > 0, entry: own.length ? { command: value('command'), args: value('args') } : undefined, body: own.filter(row => !TABLE.test(row)).join('\n') }
}

function mcpState(ctx, agent) {
  const mcp = agent.mcp
  if (!mcp) return { state: 'manual' }
  const wanted = mcpEntry(ctx, agent.id)
  try {
    if (mcp.toml) {
      const found = tomlLinxiq(existsSync(mcp.toml) ? readFileSync(mcp.toml, 'utf8') : '')
      if (!found.present) return { state: 'missing', file: mcp.toml }
      if (same(found.entry, wanted)) return { state: 'ours', file: mcp.toml }
      return { state: isLinxiq(found.entry) || /linxiq/i.test(found.body) ? 'stale' : 'foreign', file: mcp.toml }
    }
    const entry = readJsonFile(mcp.file)[mcp.key]?.[SERVER]
    if (!entry) return { state: 'missing', file: mcp.file }
    if (same(entry, wanted)) return { state: 'ours', file: mcp.file }
    return { state: isLinxiq(entry) ? 'stale' : 'foreign', file: mcp.file }
  } catch (error) {
    return { state: 'invalid', file: mcp.toml ?? mcp.file, error: error.message }
  }
}

function writeMcp(ctx, agent) {
  if (!agent.mcp) return
  const mcp = agent.mcp, wanted = mcpEntry(ctx, agent.id)
  const current = mcpState(ctx, agent)
  if (current.state === 'foreign') throw new Error(`${current.file} 里已经有一个名为 linxiq 的其他 MCP 服务，没有覆盖`)
  if (current.state === 'invalid') throw new Error(`${current.file} 读不出来（${current.error}），请手动添加 linxiq 的 MCP 服务`)
  if (current.state === 'ours') return
  if (mcp.toml) {
    const { kept } = tomlLinxiq(existsSync(mcp.toml) ? readFileSync(mcp.toml, 'utf8') : '')
    while (kept.length && !kept.at(-1).trim()) kept.pop()
    const block = [`[mcp_servers.${SERVER}]`, `command = ${JSON.stringify(wanted.command)}`, `args = ${JSON.stringify(wanted.args)}`,
      // Codex gives a tool up after a minute or two; long waits and owner approvals need more time.
      `tool_timeout_sec = ${TOOL_SECONDS}`]
    writeWhole(mcp.toml, [...kept, ...(kept.length ? [''] : []), ...block, ''].join('\n'))
    return
  }
  const config = readJsonFile(mcp.file)
  const servers = config[mcp.key] && typeof config[mcp.key] === 'object' && !Array.isArray(config[mcp.key]) ? config[mcp.key] : {}
  servers[SERVER] = { ...(mcp.type ? { type: mcp.type } : {}), command: wanted.command, args: wanted.args }
  config[mcp.key] = servers
  writeWhole(mcp.file, JSON.stringify(config, null, 2) + '\n')
}

function removeMcp(ctx, agent) {
  const mcp = agent.mcp
  if (!mcp) return
  const current = mcpState(ctx, agent)
  if (current.state !== 'ours' && current.state !== 'stale') return
  if (mcp.toml) {
    const { kept } = tomlLinxiq(readFileSync(mcp.toml, 'utf8'))
    while (kept.length && !kept.at(-1).trim()) kept.pop()
    writeWhole(mcp.toml, [...kept, ''].join('\n'))
    return
  }
  const config = readJsonFile(mcp.file)
  delete config[mcp.key][SERVER]
  writeWhole(mcp.file, JSON.stringify(config, null, 2) + '\n')
}

// ---- the operations ----

const detected = agent => agent.detect.some(path => existsSync(path))
const sharedDir = ctx => join(ctx.home, ...SHARED_SKILLS.split('/'))

function row(ctx, agent) {
  const mcp = mcpState(ctx, agent)
  const skills = agent.skills.map(dir => ({ dir: join(dir, SKILL), state: skillState(ctx, dir), shared: dir === sharedDir(ctx) }))
  const reaches = mcp.state === 'ours' || mcp.state === 'manual' && ctx.connected(agent.id) === true, taught = skills.every(skill => skill.state === 'ours')
  const ready = reaches && taught, stale = mcp.state === 'stale' || skills.some(skill => skill.state === 'stale')
  // The skill in the folder every Agent shares may be another's: it alone is no beginning of setting this one up.
  const begun = reaches || skills.some(skill => skill.state === 'ours' && !skill.shared)
  const state = ready ? 'ready' : stale ? 'stale' : ['foreign', 'invalid'].includes(mcp.state) ? mcp.state : skills.some(skill => skill.state === 'foreign') ? 'foreign' : begun ? 'partial' : 'none'
  const lacks = [...(reaches ? [] : ['mcp']), ...(taught ? [] : ['skill'])]
  return { id: agent.id, name: agent.name, detected: detected(agent), mcp, skills, ready, stale, state, lacks,
    // What the person pastes into its settings, where linxiq does not know them.
    ...(mcp.state === 'manual' && !reaches ? { config: manualConfig(ctx, agent.id).mcpServers } : {}) }
}

export function scanAgents(ctx) {
  const agents = knownAgents(ctx).map(agent => row(ctx, agent))
  return {
    agents,
    shared: { dir: join(sharedDir(ctx), SKILL), state: skillState(ctx, sharedDir(ctx)) },
    entry: mcpEntry(ctx),
    skill: ctx.skillSource && existsSync(join(ctx.skillSource, 'SKILL.md')) ? ctx.skillSource : null,
  }
}

function agentOf(ctx, id) {
  const agent = knownAgents(ctx).find(known => known.id === id)
  if (!agent) throw new Error(`不认识的 Agent：${id}（linxiq agent list 列出能接入的 Agent）`)
  return agent
}

export function setupAgent(ctx, id, { mcp = true, skills = true } = {}) {
  const agent = agentOf(ctx, id)
  const problems = []
  if (mcp) { try { writeMcp(ctx, agent) } catch (error) { problems.push(error.message) } }
  if (skills) for (const dir of agent.skills) { try { installSkill(ctx, dir) } catch (error) { problems.push(error.message) } }
  return { ...row(ctx, agent), problems }
}

export function removeAgent(ctx, id) {
  const agent = agentOf(ctx, id)
  removeMcp(ctx, agent)
  // The shared folder serves Agents that are not listed too: it goes only with removeShared.
  for (const dir of agent.skills) if (dir !== sharedDir(ctx)) removeSkill(ctx, dir)
  return row(ctx, agent)
}

export function setupShared(ctx) { installSkill(ctx, sharedDir(ctx)); return scanAgents(ctx).shared }
export function removeShared(ctx) { removeSkill(ctx, sharedDir(ctx)); return scanAgents(ctx).shared }

/** Bring every copy of the skill linxiq installed (and only those) up to this version; the folders updated. */
export function refreshSkills(ctx) {
  if (!ctx.skillSource || !existsSync(join(ctx.skillSource, 'SKILL.md'))) return []
  const dirs = [...new Set([...knownAgents(ctx).flatMap(agent => agent.skills), sharedDir(ctx)])]
  const updated = []
  for (const dir of dirs) if (skillState(ctx, dir) === 'stale') { try { installSkill(ctx, dir); updated.push(join(dir, SKILL)) } catch {} }
  return updated
}

/** The MCP server for an Agent that is not listed: the JSON most Agents take, and where the skill goes. */
export function manualConfig(ctx, id) {
  const entry = mcpEntry(ctx, id)
  return { mcpServers: { [SERVER]: { command: entry.command, args: entry.args } }, skillFolder: join(sharedDir(ctx), SKILL) }
}

/** The skill this linxiq carries: next to its runtime (installed: skills/linxiq), or in the source tree. */
export function skillSourceNear(script) {
  const dir = dirname(script ?? '')
  for (const candidate of [join(dir, 'skills', SKILL), join(dir, 'agent-skill', SKILL)]) {
    try { if (statSync(join(candidate, 'SKILL.md')).isFile()) return candidate } catch {}
  }
  return null
}
