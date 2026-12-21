/**
 * The Agents at work on this computer, started and kept by linxiq for whoever commands them (another Agent's link_agent,
 * `linxiq agent run`, a workbench). It runs as a process of its own (keeper-main.mjs) so that linxiq may update and
 * restart while they work; linxiq itself talks to it through client.js, which holds the rules about who may ask what.
 *
 *   <home>/agent-sessions/<id>/session.json    where a session stands; journal.jsonl: what was said (journal.js)
 *
 * A session started for a task carries its `ref`: what it did is handed to linxiq for the computer's operation record
 * (`records`), each line until linxiq says it has it, so that none is lost while linxiq restarts.
 *
 * A session not used for a while lets its process go and takes the conversation up again with the next message.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, isAbsolute, join } from 'node:path'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { ACCESS, inspectAgents, installedAgents, keepsToFolder } from './catalog.js'
import { connectAgent, failure } from './connection.js'
import { createJournal } from './journal.js'
import { ancestors } from './processes.js'
import { AgentSession } from './session.js'
import { transcript, transcriptText } from './transcript.js'

const MAX_BUSY = 8
/** An Agent run by linxiq may have others run, and those none further. */
export const MAX_DEPTH = 2
const PARK_MS = 15 * 60_000
/** To give conversations back when all ends; what is not done by then is done at the next start. */
const CLOSE_MS = 5000
const KEEP_MS = 30 * 24 * 60 * 60_000
const MAX_TEXT = 200_000
const MAX_IMAGE = 10 * 1024 * 1024
const MAX_WAIT = 55_000
const MAX_REF = 120
const MAX_LISTED = 500
/** How far the limits of one turn may be set: a week, and more steps than any turn has. */
const LIMITS = { maxMs: 7 * 24 * 60 * 60_000, maxSteps: 100_000 }
const IMAGES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }
const REQUIRED = { start: ['agent', 'task'], send: ['session', 'text'], read: ['session'], wait: ['session'], stop: ['session'], close: ['session'], answer: ['session', 'ask'] }

/** The operation record takes the sessions in turn: no more than these lines and one session's in one answer. */
const MAX_LINES = 1000
/** A line of the operation record from linxiq's own notes in a journal: what was done, not what was said. */
function didText({ from, event, n, ok, kind, files, title, decision, by, error, stopReason, limit }) {
  if (from !== 'linxiq') return undefined
  const what = { turn: { turn: n }, steer: {}, step: { title, kind, files, ok }, answered: { title, decision, by }, 'turn-end': { turn: n, ...(error ? { error } : { stopReason }), limit }, failed: { error }, closed: {} }[event]
  const short = value => typeof value === 'string' ? value.slice(0, 200) : Array.isArray(value) ? value.map(short) : value
  return what && { did: event, ...Object.fromEntries(Object.entries(what).filter(([, value]) => value !== undefined).map(([key, value]) => [key, short(value)])) }
}

const waitMs = value => Math.max(0, Math.min(MAX_WAIT, Number(value) || 0))

const checkedRef = value => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > MAX_REF || /[\u0000-\u001f\u007f]/.test(value)) throw failure(`ref: 1–${MAX_REF} characters on one line`, 'INVALID')
  return value.trim()
}
/** The run of a company a session works for. */
const checkedWork = ({ company, run } = {}) => {
  if (typeof company !== 'string' || typeof run !== 'string' || company.length > 100 || !/^[\w-]{1,60}\.[\w-]{1,100}$/.test(run)) throw failure('work: { company, run }', 'INVALID')
  return { company, run }
}
function checkedLimits(given) {
  const limits = Object.fromEntries(Object.keys(LIMITS).filter(name => given[name] !== undefined).map(name => [name, given[name]]))
  for (const [name, value] of Object.entries(limits)) if (!Number.isInteger(value) || value < 1 || value > LIMITS[name]) throw failure(`${name}: a whole number from 1 to ${LIMITS[name]}`, 'INVALID')
  return Object.keys(limits).length ? { limits } : {}
}

/** A folder here by its real path; `~` is the person's home. */
function folderHere(cwd) {
  if (typeof cwd === 'string' && /^~(?:$|[\\/])/.test(cwd)) cwd = join(homedir(), cwd.slice(1))
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || !existsSync(cwd) || !statSync(cwd).isDirectory()) throw failure(`Not a folder on this computer: ${cwd}`, 'INVALID')
  return realpathSync(cwd)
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
 *   agents?: (env: object) => object[], connect?: typeof connectAgent, log?(line: string): void, parkMs?: number, stopMs?: number, now?: () => number, platform?: string }} options
 */
export function createKeeper({ home, version, builtinKeys = {}, environment, adapter, agents, connect = connectAgent, log = () => {}, parkMs = PARK_MS, stopMs, now = Date.now, platform = process.platform }) {
  const root = join(home, 'agent-sessions')
  const sessions = new Map()   // id → AgentSession
  const requests = new Map()   // requestId → the promise of what it did: the same request again does nothing new
  const followers = new Set()  // asks(): woken when any session changes
  let activePluginContext = {}
  let closing = false
  mkdirSync(root, { recursive: true, mode: 0o700 })

  function rememberPluginContext(pluginScope, keys) {
    if (typeof pluginScope === 'string' && /^[0-9a-f]{64}$/.test(pluginScope)) {
      activePluginContext = { ...activePluginContext, pluginScope }
    }
    if (keys && typeof keys === 'object' && !Array.isArray(keys)) {
      activePluginContext = { ...activePluginContext, builtinKeys: { ...(activePluginContext.builtinKeys ?? {}), ...keys } }
    }
  }

  async function inspect(context = {}) {
    const mergedScope = context.pluginScope ?? activePluginContext.pluginScope
    const mergedKeys = { ...builtinKeys, ...(activePluginContext.builtinKeys ?? {}), ...(context.builtinKeys ?? {}) }
    const env = await environment()
    if (typeof agents === 'function') {
      const list = await agents(env, { linxiqHome: home, pluginScope: mergedScope, builtinKeys: mergedKeys, cwd: context.cwd })
      return { installed: Array.isArray(list) ? list : [], diagnostics: [] }
    }
    return inspectAgents({ env, linxiqHome: home, platform, pluginScope: mergedScope, builtinKeys: mergedKeys, cwd: context.cwd })
  }
  const known = async context => (await inspect(context)).installed
  async function agentOf(id, context = {}) {
    const { installed, diagnostics } = await inspect(context)
    const agent = installed.find(item => item.id === id)
    if (agent) {
      if (agent.ready === false) throw failure(agent.reason || `${agent.name} 尚未配置完成，请前往插件中心检查。`, agent.code || 'AGENT_NOT_READY')
      return agent
    }
    const diag = diagnostics.find(item => item.id === id)
    if (diag?.reason) throw failure(diag.reason, diag.code || 'AGENT_NOT_INSTALLED')
    throw failure(`${id} is not installed on this computer${installed.length ? `; installed: ${installed.map(item => item.id).join(', ')}` : ''}`, 'AGENT_NOT_INSTALLED')
  }

  /** What holds an Agent in its folder here; one without it is not started at that level. */
  function sandboxed(agent) {
    if (!keepsToFolder(agent, platform)) throw failure(`access "folder" is not available for ${agent.name} on this computer: it has no sandbox here that is proven to hold`, 'ACCESS_UNAVAILABLE')
    return agent.folder
  }

  function keep(record, agent, diskAccess) {
    const folder = join(root, record.id)
    const session = new AgentSession({ record, agent, version, connect, stopMs, now, diskAccess,
      journal: createJournal({ file: join(folder, 'journal.jsonl'), now }),
      ...(record.access === 'folder' && agent.folder?.giveBack ? { giveBack: async thread => {
        const { command } = await agentOf(record.agent)
        await agent.folder.giveBack({ command, env: await environment(), cwd: record.cwd, thread })
      } } : {}),
      save: value => { writeFileAtomic(join(folder, 'session.json'), JSON.stringify(value, null, 2) + '\n'); for (const wake of [...followers]) wake() },
      async launch() {
        // Where it is now: it may have been updated or moved since the session began.
        const current = await agentOf(record.agent, { cwd: record.cwd })
        let env = await environment(), nodeArgs = []
        if (current.extraEnv) env = { ...env, ...current.extraEnv }
        if (record.access === 'folder') ({ env = env, nodeArgs = nodeArgs } = await sandboxed(current).ready({ command: current.command, env, cwd: record.cwd, home, temp: join(folder, 'tmp') }) ?? {})
        if (!current.adapter) return { command: current.command, args: current.args, env }
        return { command: process.execPath, args: [...nodeArgs, await adapter(current.adapter)], env: { ...env, [current.commandEnv]: current.command } }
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
      if (record.held) session.ending = session.returned()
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

  /** A start or a message that an earlier keeper took (the computer was restarted): what became of it. */
  function done(method, requestId) {
    if (method !== 'start' && method !== 'send') return undefined
    for (const session of sessions.values()) {
      const known = session.record.requests?.find(one => one.id === requestId)
      if (known) return Promise.resolve({ ...(method === 'send' ? { delivered: 'started' } : {}), session: session.info(), turn: known.turn })
    }
    return undefined
  }

  const actions = {
    /**
     * How many Agents run by linxiq stand between the person and whoever asks, and the task it works for: for a request to
     * another computer. `work`: the run of an AI company it was started for, so that its tools act for that (company-tool.js).
     */
    async depth({ caller }) { const { depth = 0, ref, work } = (await commanderOf(caller))?.record ?? {}; return { depth, ...(ref ? { ref } : {}), ...(work ? { work } : {}) } },

    async agents({ pluginScope, builtinKeys: keys } = {}) {
      rememberPluginContext(pluginScope, keys)
      const { installed, diagnostics } = await inspect({ pluginScope, builtinKeys: keys })
      return {
        agents: installed.filter(agent => agent.ready !== false).map(agent => ({
          id: agent.id, name: agent.name,
          ...(keepsToFolder(agent, platform) ? { folder: true } : {}),
          ...(agent.source ? { source: agent.source } : {}),
          ...(agent.pluginVersion ? { pluginVersion: agent.pluginVersion } : {}),
        })),
        ...(diagnostics.length ? { diagnostics } : {}),
        access: Object.entries(ACCESS).map(([id, { name }]) => ({ id, name })),
      }
    },

    /**
     * linxiq's sessions, newest first, their answers cut short (a month of them whole is more than a link carries at once);
     * `request`: only those that took one whose number begins so. With `history` an Agent's own earlier conversations (to
     * take up with start { resume }).
     */
    async sessions({ agent, request, history, cwd, pluginScope, builtinKeys: keys }) {
      rememberPluginContext(pluginScope, keys)
      if (!history) {
        const all = [...sessions.values()].map(session => session.info()).filter(info => (!agent || info.agent === agent) && (!request || info.requests?.some(one => one.id.startsWith(request))))
        return { sessions: all.map(info => info.last?.reply?.length > MAX_LISTED ? { ...info, last: { ...info.last, reply: info.last.reply.slice(-MAX_LISTED) } } : info).sort((a, b) => b.updatedAt - a.updatedAt) }
      }
      const entry = await agentOf(agent, { pluginScope, builtinKeys: keys, cwd })
      if (cwd !== undefined) cwd = folderHere(cwd)
      const env = { ...(await environment()), ...(entry.extraEnv ?? {}) }
      const link = await connect({ cwd: cwd ?? home, version, onRequest: () => { throw failure('Not now') },
        ...(entry.adapter ? { command: process.execPath, args: [await adapter(entry.adapter)], env: { ...env, [entry.commandEnv]: entry.command } } : { command: entry.command, args: entry.args, env }) })
      try {
        if (!link.initialized.agentCapabilities?.sessionCapabilities?.list) throw failure(`${entry.name} does not list its conversations`, 'AGENT_CANNOT_LIST')
        const { sessions: list = [] } = await link.request('session/list', cwd ? { cwd } : {})
        return { history: list.map(item => ({ resume: item.sessionId, title: item.title, cwd: item.cwd, updatedAt: item.updatedAt })) }
      } finally { void link.stop() }
    },

    async start({ agent: id, cwd, task, title, companyGrant, diskAccess, access = 'edit', model, effort, resume, images, by, caller, depth: behind, ref, maxMs, maxSteps, work, requestId, pluginScope, builtinKeys: keys }) {
      rememberPluginContext(pluginScope, keys)
      const agent = await agentOf(id, { pluginScope, builtinKeys: keys, cwd })
      if (!ACCESS[access]) throw failure(`access: ${Object.keys(ACCESS).join(', ')}`, 'INVALID')
      if (access === 'folder') sandboxed(agent)
      const limits = checkedLimits({ maxMs, maxSteps })
      cwd = folderHere(cwd)
      if (resume && [...sessions.values()].some(item => item.record.nativeId === resume && item.record.state !== 'closed')) throw failure('This conversation is already one of the sessions here: send to it', 'INVALID')
      // Who asks may be an Agent at work here itself, or (asked from another computer) one at work there: `behind`.
      const commander = await commanderOf(caller)
      const depth = (commander?.record.depth ?? (Number.isInteger(behind) && behind > 0 ? behind : 0)) + 1
      if (depth > MAX_DEPTH) throw failure('An Agent run by linxiq can have others run, and those none further: do this part yourself', 'TOO_DEEP')
      // What an Agent at work for a task has others do is done for that task too.
      const reference = ref === undefined ? commander?.record.ref : checkedRef(ref)
      room()
      const blocks = imageBlocks(images)
      const at = now()
      const session = keep({ id: randomBytes(4).toString('hex'), agent: id, cwd, access, by, depth, ...(companyGrant && { companyGrant: true }), ...(commander ? { parent: commander.id } : {}), createdAt: at, updatedAt: at, state: 'idle',
        ...(title ? { title: String(title).slice(0, 80) } : {}), ...(reference ? { ref: reference } : {}), ...limits, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(resume ? { nativeId: resume } : {}), ...(work ? { work: checkedWork(work) } : {}),
        // Known before anything is started: whatever happens now, asked again it is this session.
        ...(requestId ? { requests: [{ id: requestId, turn: 1 }] } : {}) }, agent, !resume && requestId?.startsWith('company-run:') && typeof diskAccess === 'string' && /^[a-f0-9]{64}$/.test(diskAccess) ? diskAccess : undefined)
      await session.send(task, { images: blocks, request: requestId, work: session.record.work })
      return { session: session.info(), turn: 1 }
    },

    /** `ref`, `maxMs`, `maxSteps`, `work`: for this turn and those after it, where they differ from those it was started with. */
    async send({ session: id, text, images, queue, ref, maxMs, maxSteps, work, requestId }) {
      const session = find(id), { limits } = checkedLimits({ maxMs, maxSteps })
      // Each company run owns a single turn. Further prompts require a fresh, verified lease.
      if (session.record.companyGrant) throw failure('请通过公司派发下一轮任务', 'PERMISSION_DENIED')
      if (!session.busy) room()
      const blocks = imageBlocks(images)
      if (ref !== undefined) session.record.ref = checkedRef(ref)
      if (work) session.record.work = checkedWork(work)
      if (limits) session.record.limits = { ...session.record.limits, ...limits }
      const delivered = await session.send(text, { images: blocks, queue: queue === true, request: requestId, work: work && session.record.work })
      return { delivered, session: session.info(), ...(delivered === 'started' ? { turn: session.record.turns } : {}) }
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
    async stop({ session: id, turn }) { const session = find(id); await session.stop({ turn }); return { session: session.info() } },
    async close({ session: id }) { const session = find(id); await session.close(); rmSync(join(root, session.id, 'tmp'), { recursive: true, force: true }); return { session: session.info() } },
    async answer({ session: id, ask, decision, values, reason, by, person, challenge }) {
      const session = find(id)
      session.answer(ask, { decision, values, reason }, { by, person: person === true, challenge })
      return { session: session.info() }
    },

    /** The steps waiting for the person, in every session: as soon as they are others than `known`, or after `waitMs`. */
    async asks({ known: have = [], waitMs: ms }, signal) {
      const now_ = () => busy().flatMap(session => [...session.asks.values()].filter(ask => ask.kind === 'permission')
        .map(({ answer, ...ask }) => ({ ...ask, session: session.id, agent: session.record.agent, agentName: session.agent.name, cwd: session.record.cwd, sessionTitle: session.record.title,
          access: session.record.access, turn: session.record.turns })))
      const changed = () => { const ids = now_().map(ask => ask.id); return ids.length !== have.length || ids.some(id => !have.includes(id)) || !busy().length }
      if (!changed()) await new Promise(resolve => {
        const check = () => { if (changed() || signal?.aborted) finish() }
        const finish = () => { clearTimeout(timer); followers.delete(check); signal?.removeEventListener('abort', finish); resolve() }
        const timer = setTimeout(finish, waitMs(ms))
        followers.add(check)
        signal?.addEventListener('abort', finish, { once: true })
      })
      return { asks: now_(), busy: busy().length, sharedPermissions: true }
    },

    /**
     * What the sessions with a `ref` did since linxiq last took it down: { lines, next }. `taken` is the `next` of the
     * answer before: those lines are not given again.
     */
    async records({ taken = {} }) {
      for (const [id, seq] of Object.entries(taken)) {
        const session = sessions.get(id)
        if (session && Number.isInteger(seq) && seq > (session.record.recorded ?? 0)) { session.record.recorded = seq; session.keepRecord() }
      }
      const lines = [], next = {}
      for (const { id, agent, record, journal } of sessions.values()) {
        if (!record.ref || journal.last <= (record.recorded ?? 0) || lines.length >= MAX_LINES) continue
        next[id] = journal.last
        for (const entry of journal.read(record.recorded ?? 0)) {
          const did = didText(entry)
          if (did) lines.push({ at: new Date(entry.at).toISOString(), event: 'agent-work', agent: record.agent, agentName: agent.name, session: id, ref: record.ref, seq: entry.seq, ...did })
        }
      }
      return { lines, next }
    },

    async hello() { return { version, pid: process.pid, busy: busy().length, live: [...sessions.values()].filter(session => session.live).length, sharedPermissions: true } },
  }

  const sweep = setInterval(() => {
    for (const session of sessions.values()) {
      if (session.live && !session.busy && session.record.updatedAt < now() - parkMs) void session.park().catch(() => {})
      else if (!session.live && !session.busy && session.record.held) void session.letGo()
    }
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
        requests.set(requestId, done(method, requestId) ?? actions[method]({ ...rest, requestId }, signal))
        if (requests.size > 500) requests.delete(requests.keys().next().value)
      }
      return requests.get(requestId)
    },
    get live() { return [...sessions.values()].some(session => session.live) },
    async close() {
      closing = true
      clearInterval(sweep)
      await Promise.all([...sessions.values()].map(async session => { if (session.busy) await session.stop(); await session.link?.stop(); await Promise.race([session.ending, new Promise(resolve => setTimeout(resolve, CLOSE_MS))]) }))
      for (const session of sessions.values()) session.journal.close()
    },
  }
}
