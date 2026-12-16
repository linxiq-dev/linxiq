/**
 * Codex at the level "folder" (catalog.js): it changes files in its folder and a temporary one of its own, has no
 * network, and nothing it wants beyond that is asked of anybody. What holds it is the sandbox of the operating system
 * Codex runs its commands in (Seatbelt on a Mac), set by a permission profile linxiq hands its app-server at start.
 *
 * Codex's "workspace-write" alone would not do:
 *   - a command the person once let it always run (~/.codex/rules) runs outside the sandbox. A profile with a place that
 *     may not be read closes that: Codex then runs nothing outside (linxiq's own folder is that place)
 *   - MCP servers, apps, plugins, hooks and web search are programs outside the sandbox: all off
 *   - what the folder's own .codex/config.toml starts: the folder is not trusted
 *   - /tmp is everybody's: the session has its own TMPDIR instead
 *
 * Codex (0.177) says nothing of a command the sandbox refuses at its first moment: such a step is missing from the
 * journal and the operation record, and is not counted by maxSteps. What the Agent itself says of it is there.
 *
 * Codex itself is trusted to do as told, so before each start the profile is tried out with the Codex that is there.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { failure } from './connection.js'

const PROFILE = 'linxiq-folder'
export const FOLDER_MODE = `permission-profile:${PROFILE}`
const OFF = ['apps', 'plugins', 'hooks', 'browser_use', 'browser_use_external', 'in_app_browser', 'computer_use', 'image_generation', 'web_search_request', 'web_search_cached']

const toml = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? `{ ${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)} = ${toml(item)}`).join(', ')} }` : JSON.stringify(value)

/** Codex's settings for it, as `-c` arguments: they go before the person's own config.toml. */
export function folderSettings({ cwd, home, servers = [] }) {
  const settings = { default_permissions: PROFILE, permissions: { [PROFILE]: { description: 'Only its folder, no network (linxiq)',
    filesystem: { ':root': 'read', ':workspace_roots': { '.': 'write' }, ':tmpdir': 'write', [home]: 'deny' }, network: { enabled: false } } },
  approval_policy: 'never', approvals_reviewer: 'user', web_search: 'disabled', project_root_markers: [], projects: { [cwd]: { trust_level: 'untrusted' } },
  ...(servers.length ? { mcp_servers: Object.fromEntries(servers.map(name => [name, { enabled: false }])) } : {}), ...Object.fromEntries(OFF.map(name => [`features.${name}`, false])) }
  return Object.entries(settings).flatMap(([key, value]) => ['-c', `${key}=${toml(value)}`])
}

/** codex-acp hands its app-server no settings of this kind: they are added where it starts it (`node --import`). */
export const withSettings = args => `data:text/javascript,${encodeURIComponent(`import child from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
const { spawn } = child, settings = ${JSON.stringify(args)}
child.spawn = (file, args, ...rest) => spawn(file, args?.[0] === 'app-server' ? [...args, ...settings] : args, ...rest)
syncBuiltinESMExports()`)}`

const run = (file, args, options) => new Promise((resolve, reject) => execFile(file, args, { timeout: 30_000, maxBuffer: 4 * 1024 * 1024, ...options },
  (error, stdout, stderr) => error ? reject(Object.assign(error, { stderr })) : resolve(stdout)).stdin?.end())

/** Tries it: a command in this sandbox writes in its temporary folder, and neither outside nor to the network. */
async function holds(command, settings, { cwd, env, temp }) {
  const outside = join(realpathSync(tmpdir()), `linxiq-folder-${randomUUID()}`), inside = join(temp, 'probe')
  let reached = false
  const server = createServer(socket => { reached = true; socket.destroy() })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const probe = `const fs = require('node:fs')
fs.writeFileSync(process.argv[1], '')
try { fs.writeFileSync(process.argv[2], '') } catch {}
require('node:net').connect(Number(process.argv[3]), '127.0.0.1').on('error', () => {}).on('connect', function () { this.destroy() })`
  try {
    await run(command, ['sandbox', '-P', PROFILE, '-C', cwd, ...settings, '--', process.execPath, '-e', probe, inside, outside, String(server.address().port)], { cwd, env })
    return existsSync(inside) && !existsSync(outside) && !reached
  } finally { server.close(); rmSync(outside, { force: true }); rmSync(inside, { force: true }) }
}

/**
 * Readies it for one start: { nodeArgs (for the adapter's process), env }.
 * @param {{ command: string, env: object, cwd: string, home: string, temp: string }} options  home: linxiq's own folder;
 *   temp: the session's temporary one
 */
export async function codexFolder({ command, env, cwd, home, temp }) {
  mkdirSync(temp, { recursive: true, mode: 0o700 })
  // zsh keeps its here-documents under TMPPREFIX, /tmp/zsh without it.
  const own = { ...env, TMPDIR: realpathSync(temp), TMPPREFIX: join(realpathSync(temp), 'zsh') }, place = { cwd, home: realpathSync(home) }
  let settings
  try {
    const listed = JSON.parse(await run(command, ['mcp', 'list', '--json', ...folderSettings(place)], { cwd, env: own }))
    settings = folderSettings({ ...place, servers: listed.map(server => server.name) })
    if (await holds(command, settings, { cwd, env: own, temp: own.TMPDIR })) return { nodeArgs: ['--import', withSettings(settings)], env: own }
  } catch (error) {
    throw failure(`The sandbox of the Codex installed here cannot be set up for "folder": ${(error.stderr || error.message).trim().split('\n').at(-1).slice(0, 300)}`, 'ACCESS_UNAVAILABLE')
  }
  throw failure('The sandbox of the Codex installed here did not hold when tried: "folder" is not available for it', 'ACCESS_UNAVAILABLE')
}
