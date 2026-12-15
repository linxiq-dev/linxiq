/**
 * The Agents at work on this computer, started and kept by linxiq for whoever commands them (another Agent's link_agent,
 * `linxiq agent run`, a workbench). It runs as a process of its own (keeper-main.mjs) so that linxiq may update and
 * restart while they work; linxiq itself talks to it through client.js, which holds the rules about who may ask what.
 *
 *   <home>/agent-sessions/<id>/session.json    where a session stands; journal.jsonl: what was said (journal.js)
 *
 * A session not used for a while lets its process go and takes the conversation up again with the next message.
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, isAbsolute, join } from 'node:path'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { ACCESS, installedAgents } from './catalog.js'
import { connectAgent, failure } from './connection.js'
import { createJournal } from './journal.js'
import { AgentSession } from './session.js'
import { transcript, transcriptText } from './transcript.js'

const MAX_BUSY = 8
/** An Agent run by linxiq may have others run, and those none further. */
export const MAX_DEPTH = 2
const PARK_MS = 15 * 60_000
const KEEP_MS = 30 * 24 * 60 * 60_000
const MAX_TEXT = 200_000
const MAX_IMAGE = 10 * 1024 * 1024
const MAX_WAIT = 55_000
const IMAGES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }
const REQUIRED = { start: ['agent', 'task'], send: ['session', 'text'], read: ['session'], wait: ['session'], stop: ['session'], close: ['session'], answer: ['session', 'ask'] }

const waitMs = value => Math.max(0, Math.min(MAX_WAIT, Number(value) || 0))

/** Every process here as [its ID, its parent's, when it began (Windows: a parent's ID may since be another program's)]. */
function processes() {
  const [file, args] = process.platform === 'win32'
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $(if ($_.CreationDate) { $_.CreationDate.Ticks } else { 0 }) }"]]
    : ['/bin/ps', ['-axo', 'pid=,ppid=']]
  return new Promise(resolve => execFile(file, args, { maxBuffer: 4 * 1024 * 1024, windowsHide: true, timeout: 20_000 }, (error, stdout) =>
    resolve(error ? [] : stdout.trim().split(/\r?\n/).map(line => line.trim().split(/\s+/).map(Number)))))
}

/** A process and those it was started by, nearest first. An Agent does not hand its variables on to its tools (Codex). */
export async function ancestors(pid, list = processes) {
  if (!Number.isInteger(pid) || pid <= 1) return []
  const known = new Map((await list()).map(([id, parent, began = 0]) => [id, { parent, began }]))
  const line = [pid]
  for (let at = known.get(pid); at && at.parent > 1 && !line.includes(at.parent); at = known.get(at.parent)) {
    if (at.began && known.get(at.parent)?.began > at.began) break
    line.push(at.parent)
  }
  return line
}

function imageBlocks(paths = []) {
  if (!Array.isArray(paths) || paths.length > 8) throw failure('images: up to 8 file paths', 'INVALID')
  return paths.map(path => {
    const mimeType = IMAGES[extname(String(path)).toLowerCase()]
    if (!mimeType || !isAbsolute(path) || !existsSync(path) || statSync(path).size > MAX_IMAGE) throw failure(`Not an image file of up to 10 MB: ${path}`, 'INVALID')
    return { type: 'image', mimeType, data: readFileSync(path).toString('base64') }
  })
}

/**
 * @param {{ home: string, version?: string, environment(): Promise<Record<string, string>>, adapter(name: string): Promise<string>,
 *   agents?: (env: object) => object[], connect?: typeof connectAgent, log?(line: string): void, parkMs?: number, stopMs?: number, now?: () => number }} options
 */
export function createKeeper({ home, version, environment, adapter, agents = env => installedAgents({ env }), connect = connectAgent, log = () => {}, parkMs = PARK_MS, stopMs, now = Date.now }) {
  const root = join(home, 'agent-sessions')
  const sessions = new Map()   // id → AgentSession
  const requests = new Map()   // requestId → the promise of what it did: the same request again does nothing new
  const followers = new Set()  // asks(): woken when any session changes
  let closing = false
  mkdirSync(root, { recursive: true, mode: 0o700 })

  const known = async () => agents(await environment())
  async function agentOf(id) {
    const list = await known()
    const agent = list.find(item => item.id === id)
    if (!agent) throw failure(`${id} is not installed on this computer${list.length ? `; installed: ${list.map(item => item.id).join(', ')}` : ''}`, 'AGENT_NOT_INSTALLED')
    return agent
  }

  function keep(record, agent) {
    const folder = join(root, record.id)
    const session = new AgentSession({ record, agent, version, connect, stopMs, now,
      journal: createJournal({ file: join(folder, 'journal.jsonl'), now }),
      save: value => { writeFileAtomic(join(folder, 'session.json'), JSON.stringify(value, null, 2) + '\n'); for (const wake of [...followers]) wake() },
      async launch() {
        // Where it is now: it may have been updated or moved since the session began.
        const current = await agentOf(record.agent)
        const env = await environment()
        if (!current.adapter) return { command: current.command, args: current.args, env }
        return { command: process.execPath, args: [await adapter(current.adapter)], env: { ...env, [current.commandEnv]: current.command } }
      } })
    sessions.set(record.id, session)
    return session
  }

  /** The sessions of an earlier keeper (after a restart of the computer): their conversations go on with the next message. */
  function load(list) {
    for (const id of readdirSync(root)) {
      const file = join(root, id, 'session.json')
      let record
      try { record = JSON.parse(readFileSync(file, 'utf8')) } catch { continue }
      if (record.updatedAt < now() - KEEP_MS) { rmSync(join(root, id), { recursive: true, force: true }); continue }
      const cut = ['starting', 'running', 'waiting'].includes(record.state)
      const session = keep(record, list.find(item => item.id === record.agent) ?? { id: record.agent, name: record.agent })
      if (cut) {
        record.last = { turn: record.turns, error: 'linxiq was ended while it worked', reply: '' }
        record.signal++
        session.journal.add('linxiq', { event: 'turn-end', n: record.turns, error: record.last.error })
        session.save()
      }
    }
  }
  const ready = known().then(load).catch(error => log(`agent sessions: ${error.message}`))

  function find(id) {
    const exact = sessions.get(id)
    if (exact) return exact
    const matching = typeof id === 'string' && id.length >= 4 ? [...sessions.values()].filter(item => item.id.startsWith(id)) : []
    if (matching.length === 1) return matching[0]
    throw failure(`No Agent session ${id}`, 'NO_SESSION')
  }
  const busy = () => [...sessions.values()].filter(session => session.busy)
  const room = () => { if (busy().length >= MAX_BUSY) throw failure(`${MAX_BUSY} Agents are at work on this computer already; wait for one or stop one`, 'TOO_MANY') }

  /** The Agent at work here that a request came from: the process that asks descends from its. */
  async function commanderOf(caller) {
    if (![...sessions.values()].some(item => item.link)) return undefined
    const line = await ancestors(caller)
    return [...sessions.values()].find(item => item.link && line.includes(item.link.pid))
  }

  const actions = {
    /** How many Agents run by linxiq stand between the person and whoever asks, for a request to another computer. */
    async depth({ caller }) { return { depth: (await commanderOf(caller))?.record.depth ?? 0 } },

    async agents() {
      return { agents: (await known()).map(({ id, name }) => ({ id, name })), access: Object.entries(ACCESS).map(([id, { name }]) => ({ id, name })) }
    },

    /** linxiq's sessions, newest first; with `history` an Agent's own earlier conversations (to take up with start { resume }). */
    async sessions({ agent, history, cwd }) {
      if (!history) return { sessions: [...sessions.values()].map(session => session.info()).filter(info => !agent || info.agent === agent).sort((a, b) => b.updatedAt - a.updatedAt) }
      const entry = await agentOf(agent)
      const env = await environment()
      const link = await connect({ cwd: cwd ?? home, version, onRequest: () => { throw failure('Not now') },
        ...(entry.adapter ? { command: process.execPath, args: [await adapter(entry.adapter)], env: { ...env, [entry.commandEnv]: entry.command } } : { command: entry.command, args: entry.args, env }) })
      try {
        if (!link.initialized.agentCapabilities?.sessionCapabilities?.list) throw failure(`${entry.name} does not list its conversations`, 'AGENT_CANNOT_LIST')
        const { sessions: list = [] } = await link.request('session/list', cwd ? { cwd } : {})
        return { history: list.map(item => ({ resume: item.sessionId, title: item.title, cwd: item.cwd, updatedAt: item.updatedAt })) }
      } finally { void link.stop() }
    },

    async start({ agent: id, cwd, task, title, access = 'edit', model, effort, resume, images, by, caller, depth: behind }) {
      const agent = await agentOf(id)
      if (!ACCESS[access]) throw failure(`access: ${Object.keys(ACCESS).join(', ')}`, 'INVALID')
      if (typeof cwd === 'string' && /^~(?:$|[\\/])/.test(cwd)) cwd = join(homedir(), cwd.slice(1))
      if (typeof cwd !== 'string' || !isAbsolute(cwd) || !existsSync(cwd) || !statSync(cwd).isDirectory()) throw failure(`Not a folder on this computer: ${cwd}`, 'INVALID')
      if (resume && [...sessions.values()].some(item => item.record.nativeId === resume && item.record.state !== 'closed')) throw failure('This conversation is already one of the sessions here: send to it', 'INVALID')
      // Who asks may be an Agent at work here itself, or (asked from another computer) one at work there: `behind`.
      const commander = await commanderOf(caller)
      const depth = (commander?.record.depth ?? (Number.isInteger(behind) && behind > 0 ? behind : 0)) + 1
      if (depth > MAX_DEPTH) throw failure('An Agent run by linxiq can have others run, and those none further: do this part yourself', 'TOO_DEEP')
      room()
      const blocks = imageBlocks(images)
      const at = now()
      const session = keep({ id: randomBytes(4).toString('hex'), agent: id, cwd: realpathSync(cwd), access, by, depth, ...(commander ? { parent: commander.id } : {}), createdAt: at, updatedAt: at, state: 'idle',
        ...(title ? { title: String(title).slice(0, 80) } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(resume ? { nativeId: resume } : {}) }, agent)
      await session.send(task, { images: blocks })
      return { session: session.info() }
    },

    async send({ session: id, text, images, queue }) {
      const session = find(id)
      if (!session.busy) room()
      const delivered = await session.send(text, { images: imageBlocks(images), queue: queue === true })
      return { delivered, session: session.info() }
    },

    /** What happened after `since`, in words; `raw`: the protocol's own messages instead. */
    async read({ session: id, since = 0, raw, thoughts, limit, waitMs: ms }, signal) {
      const session = find(id)
      await session.journal.wait(since, waitMs(ms), signal)
      if (raw) {
        const entries = session.journal.read(since)
        return { entries, next: entries.at(-1)?.seq ?? since, session: session.info() }
      }
      // A piece still growing (an answer being written, a command running) is given whole again, at its latest.
      const items = transcript(session.journal.read(0), { thoughts }).filter(item => item.seq > since)
      return { text: transcriptText(items, { limit: Math.min(100_000, Number(limit) || 12_000) }), next: session.journal.last, session: session.info() }
    },

    async wait({ session: id, after, waitMs: ms }, signal) {
      return { session: await find(id).wait({ after, ms: waitMs(ms ?? 25_000), signal }) }
    },
    async stop({ session: id }) { const session = find(id); await session.stop(); return { session: session.info() } },
    async close({ session: id }) { const session = find(id); await session.close(); return { session: session.info() } },
    async answer({ session: id, ask, decision, values, reason, by, person }) {
      const session = find(id)
      session.answer(ask, { decision, values, reason }, { by, person: person === true })
      return { session: session.info() }
    },

    /** The steps waiting for the person, in every session: as soon as they are others than `known`, or after `waitMs`. */
    async asks({ known: have = [], waitMs: ms }, signal) {
      const now_ = () => busy().flatMap(session => [...session.asks.values()].filter(ask => ask.kind === 'permission')
        .map(({ answer, ...ask }) => ({ ...ask, session: session.id, agent: session.record.agent, agentName: session.agent.name, cwd: session.record.cwd, sessionTitle: session.record.title })))
      const changed = () => { const ids = now_().map(ask => ask.id); return ids.length !== have.length || ids.some(id => !have.includes(id)) || !busy().length }
      if (!changed()) await new Promise(resolve => {
        const check = () => { if (changed() || signal?.aborted) finish() }
        const finish = () => { clearTimeout(timer); followers.delete(check); signal?.removeEventListener('abort', finish); resolve() }
        const timer = setTimeout(finish, waitMs(ms))
        followers.add(check)
        signal?.addEventListener('abort', finish, { once: true })
      })
      return { asks: now_(), busy: busy().length }
    },

    async hello() { return { version, pid: process.pid, busy: busy().length, live: [...sessions.values()].filter(session => session.live).length } },
  }

  const sweep = setInterval(() => {
    for (const session of sessions.values()) if (session.live && !session.busy && session.record.updatedAt < now() - parkMs) void session.park().catch(() => {})
  }, Math.min(60_000, parkMs))
  sweep.unref?.()

  return {
    async handle(method, params = {}, signal) {
      if (closing) throw failure('linxiq is ending its Agents here', 'CLOSING')
      if (!Object.hasOwn(actions, method)) throw failure(`Unknown request ${String(method).slice(0, 40)}`, 'INVALID')
      for (const name of REQUIRED[method] ?? []) if (typeof params[name] !== 'string' || !params[name].trim() || params[name].length > MAX_TEXT) throw failure(`${method} needs ${name}`, 'INVALID')
      await ready
      const { requestId, ...rest } = params
      if (typeof requestId !== 'string') return actions[method](rest, signal)
      if (!requests.has(requestId)) {
        requests.set(requestId, actions[method](rest, signal))
        if (requests.size > 500) requests.delete(requests.keys().next().value)
      }
      return requests.get(requestId)
    },
    get live() { return [...sessions.values()].some(session => session.live) },
    async close() {
      closing = true
      clearInterval(sweep)
      await Promise.all([...sessions.values()].map(async session => { if (session.busy) await session.stop(); await session.link?.stop() }))
      for (const session of sessions.values()) session.journal.close()
    },
  }
}
