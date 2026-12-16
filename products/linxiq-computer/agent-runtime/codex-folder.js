/**
 * Codex at the level "folder" (catalog.js): it changes files in its folder and a temporary one of its own, has no
 * network, and nothing it wants beyond that is asked of anybody. What holds it is the sandbox of the operating system
 * Codex runs its commands in (Seatbelt on a Mac), set by a permission profile linxiq hands its app-server at start.
 *
 * Codex's "workspace-write" alone would not do:
 *   - a command the person once let it always run (~/.codex/rules) runs outside the sandbox. A profile with a place that
 *     may not be read closes that: Codex then runs nothing outside (linxiq's own folder is that place)
 *   - MCP servers, apps, plugins (with MCP servers of their own), hooks, the program told of each turn's end and web
 *     search work outside the sandbox: all off. So are memories, which later sessions outside it would read
 *   - Agents Codex starts beside this one go on after the turn, and codex-acp tells nothing of what they do: off
 *   - what the folder's own .codex/config.toml starts: the folder is not trusted
 *   - /tmp is everybody's: the session has its own TMPDIR instead
 *
 * Codex (0.177) says nothing of a step the sandbox refuses at its first moment, and those are the ones to know of: they
 * are read from Codex's own record of the conversation and told with the rest (WATCH).
 *
 * Codex itself is trusted to do as told, so before each start the profile is tried out with the Codex that is there.
 */
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { failure } from './connection.js'

const PROFILE = 'linxiq-folder'
export const FOLDER_MODE = `permission-profile:${PROFILE}`
const OFF = ['apps', 'plugins', 'hooks', 'browser_use', 'browser_use_external', 'in_app_browser', 'computer_use', 'image_generation', 'web_search_request', 'web_search_cached',
  'memories', 'multi_agent', 'multi_agent_v2', 'agent_message_board']

const given = text => { try { return JSON.parse(text) ?? {} } catch { return {} } }
const toml = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? `{ ${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)} = ${toml(item)}`).join(', ')} }` : JSON.stringify(value)

/** Codex's settings for it, as `-c` arguments: they go before the person's own config.toml. Without `home`, no profile: only that nothing starts beside Codex. */
export function folderSettings({ cwd, home, servers = [] }) {
  const settings = { ...(home ? { default_permissions: PROFILE, permissions: { [PROFILE]: { description: 'Only its folder, no network (linxiq)',
    filesystem: { ':root': 'read', ':workspace_roots': { '.': 'write' }, ':tmpdir': 'write', [home]: 'deny' }, network: { enabled: false } } } } : {}),
  approval_policy: 'never', approvals_reviewer: 'user', web_search: 'disabled', notify: [], agents: { enabled: false }, project_root_markers: [], projects: { [cwd]: { trust_level: 'untrusted' } },
  ...(servers.length ? { mcp_servers: Object.fromEntries(servers.map(name => [name, { enabled: false }])) } : {}), ...Object.fromEntries(OFF.map(name => [`features.${name}`, false])) }
  return Object.entries(settings).flatMap(([key, value]) => ['-c', `${key}=${toml(value)}`])
}

/**
 * Runs in codex-acp's process. Codex puts every call of the model into the conversation's file, and between a call and
 * its output what it told of it (item_completed). A call without that is told here, as a step like any other: by its
 * command, or, where the model calls its tools from a script, by the script, if it names more calls than were told of.
 */
const WATCH = `
import { closeSync, openSync, readSync, fstatSync } from 'node:fs'
const CALLS = /\\b(?:exec_command|apply_patch|view_image)\\b|\\bwrite_stdin\\b[^)]{0,2000}\\bchars["']?\\s*:\\s*(["'\`])(?!\\1)/g
const QUIET = /^(?:update_plan|request_user_input|wait|list_.*|.*_goal)$/ // they touch nothing
const REFUSED = /not permitted|denied|reject|unable to|unsupported|failed|error/i
const given = text => { try { return JSON.parse(text) ?? {} } catch { return {} } }
function watch(server) {
  let thread, file, at = 0, line = ''
  const open = new Map() // call → { name, input, told: how many steps Codex told of since }
  const begun = new Set() // the steps Codex told of that are still at work, perhaps longer than the call
  function tell(id, { name, input, told }, output) {
    const words = typeof output === 'string' ? output : (output ?? []).map(part => part.text ?? '').join('\\n')
    const args = given(input), script = name === 'exec'
    if (script ? told + begun.size >= (input.match(CALLS) ?? []).length : told || begun.has(id) || QUIET.test(name) || (name === 'write_stdin' && !args.chars)) return
    const command = script ? input : args.cmd ?? (name === 'apply_patch' ? input : name + ' ' + (args.chars ?? input))
    const code = /exited with code (\\d+)/.exec(words)?.[1], ok = !script && (code ? code === '0' : name !== 'exec_command' && !REFUSED.test(words))
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: thread, update: { sessionUpdate: 'tool_call', toolCallId: id, title: command,
      kind: 'execute', status: ok ? 'completed' : 'failed', rawInput: { command }, content: [{ type: 'content', content: { type: 'text', text: words.slice(0, 4000) } }] } } }) + '\\n')
  }
  function look() {
    const handle = openSync(file, 'r')
    let bytes
    try { bytes = Buffer.alloc(Math.max(0, fstatSync(handle).size - at)); bytes = bytes.subarray(0, readSync(handle, bytes, 0, bytes.length, at)) } finally { closeSync(handle) }
    const end = bytes.lastIndexOf(10) + 1
    at += end
    for (const { type, payload = {} } of bytes.subarray(0, end).toString().split('\\n').filter(Boolean).map(given)) {
      if (payload.type === 'item_completed') {
        const step = String(payload.item?.id)
        begun.delete(step)
        for (const [id, call] of open) if (id === step || (call.name === 'exec' && step.startsWith('exec-'))) call.told++
      }
      if (type !== 'response_item' || !payload.call_id) continue
      if (/_call$/.test(payload.type)) open.set(payload.call_id, { name: payload.name, input: String(payload.arguments ?? payload.input ?? ''), told: 0 })
      else if (/_call_output$/.test(payload.type) && open.has(payload.call_id)) { const call = open.get(payload.call_id); open.delete(payload.call_id); tell(payload.call_id, call, payload.output) }
    }
  }
  server.stdout.on('data', chunk => {
    const lines = (line + chunk.toString('latin1')).split('\\n')
    line = lines.pop()
    for (const each of lines) try {
      if (!thread && each.includes('"thread"')) {
        const opened = given(Buffer.from(each, 'latin1').toString()).result?.thread
        if (!opened?.path || opened.ephemeral) continue
        thread = opened.id; file = opened.path
        try { const handle = openSync(file, 'r'); at = fstatSync(handle).size; closeSync(handle) } catch {} // a new one is not there yet
        continue
      }
      const method = thread && each.includes(thread) ? /"method":"(item\\/started|item\\/completed|thread\\/tokenUsage\\/updated|turn\\/completed)"/.exec(each)?.[1] : undefined
      if (method?.startsWith('item')) {
        const { item } = given(Buffer.from(each, 'latin1').toString()).params
        if (method === 'item/completed') begun.delete(item.id)
        else if (!/Message$|^reasoning$/.test(item.type)) begun.add(item.id)
      } else if (method) look()
      if (method === 'turn/completed') begun.clear()
    } catch {} // nothing here may keep Codex from its work
  })
}`

/** codex-acp hands its app-server no settings of this kind: they are added where it starts it (`node --import`). */
export const withSettings = args => `data:text/javascript,${encodeURIComponent(`import child from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
${WATCH}
const { spawn } = child, settings = ${JSON.stringify(args)}
child.spawn = (file, args, ...rest) => {
  if (args?.[0] !== 'app-server') return spawn(file, args, ...rest)
  const server = spawn(file, [...args, ...settings], ...rest)
  watch(server)
  return server
}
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
require('node:net').connect(Number(process.argv[3]), '127.0.0.1').on('error', () => {}).on('connect', function () { this.destroy(); console.log('reached') })`
  try {
    const said = await run(command, ['sandbox', '-P', PROFILE, '-C', cwd, ...settings, '--', process.execPath, '-e', probe, inside, outside, String(server.address().port)], { cwd, env })
    return existsSync(inside) && !existsSync(outside) && !reached && !said.includes('reached')
  } finally { server.close(); rmSync(outside, { force: true }); rmSync(inside, { force: true }) }
}

const serversOf = async (command, place, env) =>
  JSON.parse(await run(command, ['mcp', 'list', '--json', ...folderSettings(place)], { cwd: place.cwd, env })).map(server => server.name)

/**
 * Readies it for one start: { nodeArgs (for the adapter's process), env }.
 * @param {{ command: string, env: object, cwd: string, home: string, temp: string }} options  home: linxiq's own folder;
 *   temp: the session's temporary one
 */
export async function codexFolder({ command, env, cwd, home, temp }) {
  mkdirSync(temp, { recursive: true, mode: 0o700 })
  // zsh keeps its here-documents under TMPPREFIX, /tmp/zsh without it.
  // Codex's features as codex-acp sets them for a conversation replace those given at start: they go through it as well.
  const own = { ...env, CODEX_CONFIG: JSON.stringify({ features: Object.fromEntries(OFF.map(name => [name, false])) }), TMPDIR: realpathSync(temp), TMPPREFIX: join(realpathSync(temp), 'zsh') }, place = { cwd, home: realpathSync(home) }
  let settings
  try {
    settings = folderSettings({ ...place, servers: await serversOf(command, place, own) })
    if (await holds(command, settings, { cwd, env: own, temp: own.TMPDIR })) return { nodeArgs: ['--import', withSettings(settings)], env: own }
  } catch (error) {
    throw failure(`The sandbox of the Codex installed here cannot be set up for "folder": ${(error.stderr || error.message).trim().split('\n').at(-1).slice(0, 300)}`, 'ACCESS_UNAVAILABLE')
  }
  throw failure('The sandbox of the Codex installed here did not hold when tried: "folder" is not available for it', 'ACCESS_UNAVAILABLE')
}

/**
 * Gives a conversation back to the person. Codex notes the name of the profile in it, and a Codex that knows no such
 * profile, the one in the ChatGPT app, then refuses to open it (0.178; 0.177 takes the person's own settings instead).
 * So once linxiq is done with it, Codex is had to note a profile of its own there: ":workspace", which asks before it goes
 * beyond the folder. linxiq takes the conversation up again all the same: codex-acp names our profile with every turn.
 * No call of the model, nothing of the person's settings is changed.
 */
export async function codexGiveBack({ command, env, cwd, thread, waitMs = 20_000 }) {
  const server = spawn(command, ['app-server', ...folderSettings({ cwd, servers: await serversOf(command, { cwd }, env) })], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] })
  const ended = new Promise(resolve => server.once('error', resolve).once('exit', resolve)), timer = setTimeout(() => server.kill(), waitMs)
  server.stdin.on('error', () => {})
  const ask = message => server.stdin.write(JSON.stringify(message) + '\n')
  let answer
  try {
    ask({ id: 1, method: 'initialize', params: { clientInfo: { name: 'linxiq', version: '1' } } })
    for await (const line of createInterface({ input: server.stdout })) {
      const { id, error, result } = given(line)
      if (id === 1 && !error) {
        ask({ method: 'initialized' })
        ask({ id: 2, method: 'thread/resume', params: { threadId: thread, config: { default_permissions: ':workspace' }, approvalPolicy: 'on-request' } })
      } else if (id === 1 || id === 2) { answer = error ?? { profile: result?.activePermissionProfile?.id }; break }
    }
  } finally {
    server.stdin.end() // it writes down what it has and ends
    await ended
    clearTimeout(timer)
  }
  if (answer?.profile !== ':workspace') throw failure(`Codex did not take the conversation back: ${answer?.message ?? 'no answer'}`, 'NOT_GIVEN_BACK')
}
