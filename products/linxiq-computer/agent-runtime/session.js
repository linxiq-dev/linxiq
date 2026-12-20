/**
 * One Agent at work for whoever commands it: its process (connection.js), what was said (journal.js) and where it stands.
 *
 *   starting → idle ⇄ running ⇄ waiting (it asked something) … limit | closed | failed
 *
 * A turn is one piece of work: it ends when the Agent has answered every session/prompt of it. `signal` counts what a
 * commander waits for: a turn ended, a question asked, the session gone.
 *
 * `limits` bound one turn: maxMs, the time it takes (waiting for an answer included), and maxSteps, how many tools it
 * calls; the turn that goes beyond is stopped, with what it still runs. The session is then at `limit`, not at work, and
 * the next message is a turn with the same limits anew.
 *
 * The conversation itself lives in the Agent's own records; this keeps its id there (nativeId). An idle session's process
 * is let go after a while (park) and the next message picks the conversation up again. At "folder" it is let go as soon
 * as nothing is left to do, and the conversation given back (catalog.js): the person can go on with it in the Agent's app.
 */
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { ACCESS, steersByPrompt } from './catalog.js'
import { agentError, connectAgent, failure } from './connection.js'

/** A stop the Agent does not act on: its process ends. */
const STOP_MS = 15_000
const STEER = '_session/steering'
/** Steps that change nothing (ACP's kinds of tools): no one is asked about them. */
const LOOKS = new Set(['read', 'search', 'think'])
const text = value => [{ type: 'text', text: value }]
const firstLine = value => value.trim().split('\n')[0].slice(0, 80)
/** The numbers a session keeps of the requests that became its turns: a repeat after a restart is known by them. */
const KEPT_REQUESTS = 20
const companyRequest = request => /^company\/([\w-]+)\/([\w-]+)\/([\w-]+)\/([\w-]+)\//.exec(request)
const tokens = usage => Number.isFinite(usage?.inputTokens) || Number.isFinite(usage?.outputTokens) ? { in: usage.inputTokens ?? 0, out: usage.outputTokens ?? 0 } : undefined

export class AgentSession {
  #diskAccess
  /**
   * @param {{ record: object, agent: object, journal: any, launch(agent): Promise<{ command, args, env }>, save(record): void,
   *   giveBack?(thread: string): Promise<void>, version?: string, connect?: typeof connectAgent, stopMs?: number, now?: () => number }} options
   */
  constructor({ record, agent, journal, launch, save, giveBack, version, diskAccess, connect = connectAgent, stopMs = STOP_MS, now = Date.now }) {
    Object.assign(this, { record, agent, journal, launch, giveBack, version, connect, stopMs, now })
    this.#diskAccess = diskAccess
    this.asks = new Map()      // id → { id, kind, title, details, options | fields, answer(reply) }
    this.queue = []            // messages for the turns after this one: { prompt, words }
    this.outstanding = 0       // session/prompt requests the Agent has not answered
    this.waiters = new Set()
    this.stops = 0             // how often it was stopped while its process was still starting
    this.save = () => { record.updatedAt = this.now(); save(record) }
    this.keepRecord = () => save(record) // nothing happened in the session itself
    record.signal ??= 0
    record.turns ??= 0
    if (!['closed', 'failed', 'limit'].includes(record.state)) record.state = 'idle'
  }

  get id() { return this.record.id }
  get live() { return !!this.link }
  get busy() { return ['starting', 'running', 'waiting'].includes(this.record.state) }

  // Once it is at work a full disk does not stop it; before that (#open) it is not begun without a record of it.
  #kept() { try { this.save() } catch { /* as it is in memory */ } }
  #state(state) { this.record.state = state; this.#kept(); this.#wake() }
  #signal() { this.record.signal++; this.#kept(); this.#wake() }
  #wake() { for (const done of [...this.waiters]) done() }
  #note(event, fields = {}) { this.journal.add('linxiq', { event, ...fields }) }

  /** What a commander sees of it. */
  info() {
    const { id, agent, title, cwd, state, access, by, ref, limits, createdAt, updatedAt, model, effort, nativeId, turns, last, signal, error, requests } = this.record, { turn } = this
    return { id, agent, agentName: this.agent.name, title, cwd, state, access, by, ...(ref ? { ref } : {}), ...(limits ? { limits } : {}), createdAt, updatedAt, ...(model ? { model } : {}), ...(effort ? { effort } : {}),
      nativeId, turns, ...(turn ? { now: { turn: turn.n, steps: turn.calls.size, said: turn.reply.trim().slice(-2000) } } : {}), ...(requests ? { requests: requests.slice(-5) } : {}), ...(last ? { last } : {}), ...(state === 'failed' && error ? { error } : {}), signal, seq: this.journal.last, queued: this.queue.length, live: this.live,
      asks: [...this.asks.values()].map(({ answer, ...ask }) => ask) }
  }

  /** Until something a commander waits for happened after `signal`, or the session stands still. */
  async wait({ after, ms = 25_000, signal }) {
    const reached = () => after === undefined ? !this.busy || this.asks.size > 0 : this.record.signal > after || !this.busy
    if (reached() || ms <= 0 || signal?.aborted) return this.info()
    await new Promise(resolve => {
      const check = () => { if (reached() || signal?.aborted) finish() }
      const finish = () => { clearTimeout(timer); this.waiters.delete(check); signal?.removeEventListener('abort', finish); resolve() }
      const timer = setTimeout(finish, ms)
      this.waiters.add(check)
      signal?.addEventListener('abort', finish, { once: true })
    })
    return this.info()
  }

  // ── its process ────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Starts the Agent's process and the conversation: a new one, or the one it has (nativeId). What it was started for is
   * said to it right after, in the same breath (no follower sees it idle in between, and takes that for the end).
   */
  async open() {
    if (this.link) return
    await (this.opening ??= this.#open().finally(() => { this.opening = undefined }))
    if (this.record.state === 'starting') this.record.state = 'idle'
  }

  async #open() {
    const { record } = this
    this.record.state = 'starting'
    let link
    try {
      this.save(); this.#wake()
      await this.ending // one process at a time writes the Agent's records of a conversation
      const launch = await this.launch(this.agent)
      link = await this.connect({ ...launch, cwd: record.cwd, version: this.version,
        onMessage: (from, message) => this.#heard(from, message), onRequest: (method, params, signal) => this.#asked(method, params, signal) })
      const capabilities = link.initialized.agentCapabilities ?? {}
      const where = { cwd: record.cwd, mcpServers: [] }
      // A single-use bootstrap, only in the MCP child's environment. Never read a command from task material.
      if (!record.nativeId && this.#diskAccess) {
        where.mcpServers.push({ name: 'company-disk', command: process.execPath,
          args: [join(dirname(process.argv[1]), 'linxiq.mjs'), 'company-disk-mcp'],
          env: [{ name: 'LINXIQ_TASK_DISK', value: this.#diskAccess }] })
      }
      let opened
      if (!record.nativeId) {
        opened = await link.request('session/new', where)
        record.nativeId = opened.sessionId
      } else if (capabilities.sessionCapabilities?.resume) opened = await link.request('session/resume', { ...where, sessionId: record.nativeId })
      else if (capabilities.loadSession) {
        // It tells the whole conversation again: kept apart from what happens now.
        this.replaying = true
        try { opened = await link.request('session/load', { ...where, sessionId: record.nativeId }) } finally { this.replaying = false }
      } else throw failure(`${this.agent.name} cannot take up an earlier conversation`, 'AGENT_CANNOT_RESUME')
      if (record.state === 'closed') throw failure('This session was closed before it began', 'SESSION_CLOSED')
      this.link = link
      if (this.giveBack) record.held = 1
      this.images = capabilities.promptCapabilities?.image === true
      this.steering = link.initialized._meta?.steering?.supported === true ? STEER
        : steersByPrompt(this.agent, link.initialized.agentInfo?.version) ? 'session/prompt' : undefined
      void link.closed.then(end => this.#gone(link, end))
      await this.#configure(opened ?? {})
    } catch (error) {
      this.queue = []
      await this.letGo(link)
      if (record.state === 'closed') throw error
      record.error = this.#diskAccess ? agentError(error).replaceAll(this.#diskAccess, '（已隐藏）') : agentError(error)
      this.#note('failed', { error: record.error })
      record.state = 'failed'
      this.#signal()
      throw failure(`${this.agent.name} did not start: ${record.error}`, error.code ?? 'AGENT_START')
    }
  }

  /** The access level's mode, the model and the effort, as the Agent names them. */
  async #configure({ modes, configOptions }) {
    const { record } = this, sessionId = record.nativeId
    const option = category => configOptions?.find(item => item.category === category)
    const values = item => (item.options ?? []).flatMap(choice => choice.options ?? [choice])
    const set = async (item, value) => {
      const reply = await this.link.request('session/set_config_option', { sessionId, configId: item.id, value })
      configOptions = reply?.configOptions ?? configOptions
    }
    const folder = record.access === 'folder', mode = folder ? this.agent.folder?.mode : this.agent.modes?.[record.access]
    // Its sandbox is the mode: an Agent that does not offer it is not held by anything.
    if (folder && (!mode || !modes?.availableModes?.some(item => item.id === mode))) throw failure(`${this.agent.name} did not take up the sandbox for access "folder"`, 'ACCESS_UNAVAILABLE')
    if (record.companyGrant && record.access === 'full') {
      const config = option('mode')
      if (mode && config && values(config).some(v => v.value === mode)) {
        if (config.currentValue !== mode) await set(config, mode)
        if (option('mode')?.currentValue !== mode) throw failure('Agent 未确认完全访问模式', 'ACCESS_UNAVAILABLE')
      } else if (!mode || !modes?.availableModes?.some(item => item.id === mode)) {
        throw failure('Agent 没有提供已批准的完全访问模式', 'ACCESS_UNAVAILABLE')
      } else if (modes.currentModeId !== mode) await this.link.request('session/set_mode', { sessionId, modeId: mode })
    } else if (mode && modes?.currentModeId !== mode && modes?.availableModes?.some(item => item.id === mode)) await this.link.request('session/set_mode', { sessionId, modeId: mode })
    for (const [name, category] of [['model', 'model'], ['effort', 'thought_level']]) {
      const item = option(category)
      if (record[name] === undefined) continue
      const choice = item && values(item).find(entry => entry.value === record[name])
      if (!choice) throw failure(`${this.agent.name} has no ${name} "${record[name]}"${item ? `; it has ${values(item).map(entry => entry.value).join(', ')}` : ''}`, 'AGENT_OPTION')
      if (item.currentValue !== choice.value) await set(item, choice.value)
    }
  }

  #gone(link, end) {
    if (this.link !== link) return
    this.link = undefined
    for (const ask of [...this.asks.values()]) ask.answer(undefined)
    if (!this.turn) return
    this.outstanding = 0
    this.#endTurn(this.stopping ? { stopReason: 'cancelled' } : { error: `${this.agent.name} ended${end.error ? `: ${end.error}` : ''}` })
  }

  /** Lets the process of an idle session go; the next message starts it again. */
  async park() {
    if (!this.busy && this.link) await this.letGo()
  }

  /** Ends its process, and gives the conversation back. The next start waits for it (ending). */
  letGo(link = this.link) {
    const before = this.ending
    this.link = undefined
    return this.ending = (async () => { await before; await link?.stop(); await this.returned() })()
  }

  /**
   * Also for one a keeper that was killed still held. `held` counts the tries: a busy computer, or an Agent just being
   * updated, gets two more (the keeper's sweep); what cannot be given back (no turn began, or it was deleted) is left at that.
   */
  async returned() {
    const { record } = this
    if (!record.held || !this.giveBack) return
    try { await this.giveBack(record.nativeId); record.held = undefined }
    catch { record.held = record.held < 3 ? Number(record.held) + 1 : undefined }
    this.keepRecord()
  }

  async close() {
    if (this.record.state === 'closed') return
    this.queue = []
    const { link } = this
    this.link = undefined
    for (const ask of [...this.asks.values()]) ask.answer(undefined)
    if (this.turn) { this.outstanding = 0; this.#endTurn({ stopReason: 'cancelled' }) }
    this.#note('closed')
    this.record.state = 'closed'
    this.#signal()
    await this.letGo(link)
    this.journal.close()
  }

  // ── what is said ───────────────────────────────────────────────────────────────────────────────────────────────

  #heard(from, message) {
    const kind = message.method === 'session/update' ? message.params?.update?.sessionUpdate : undefined
    if (this.#diskAccess && message.params?.mcpServers?.length)
      message = { ...message, params: { ...message.params, mcpServers: [{ name: 'company-disk' }] } }
    if (this.#diskAccess && from === 'agent') {
      const frame = JSON.stringify(message)
      if (frame.includes(this.#diskAccess)) message = JSON.parse(frame.replaceAll(this.#diskAccess, '（已隐藏）'))
    }
    this.journal.add(from, this.replaying && kind ? { ...message, replay: true } : message)
    if (!kind || this.replaying || !this.turn) return
    const { update } = message.params
    if (kind === 'agent_message_chunk' && update.content?.type === 'text') {
      // The turn's answer is the last thing it said: words after a tool call (or a new message) start over.
      if (this.turn.said !== kind || (update.messageId && update.messageId !== this.turn.messageId)) this.turn.reply = ''
      this.turn.reply += update.content.text
      this.turn.messageId = update.messageId
    }
    if (kind === 'agent_message_chunk' || kind === 'tool_call') this.turn.said = kind
    if ((kind === 'tool_call' || kind === 'tool_call_update') && update.toolCallId) this.#step(update)
  }

  /** A tool the Agent calls: one of the turn's steps. */
  #step({ toolCallId, status, ...update }) {
    const { calls } = this.turn, { maxSteps } = this.record.limits ?? {}
    const call = told(calls.get(toolCallId), update)
    calls.set(toolCallId, call)
    if (this.record.ref && !call.ended && ['completed', 'failed'].includes(status)) {
      call.ended = true
      this.#did(call, status === 'completed')
    }
    if (calls.size > maxSteps) void this.#limit('maxSteps')
  }

  #did(call, ok) {
    const { title, command, files } = stepText(call)
    this.#note('step', { title: command ?? title, kind: call.kind ?? 'other', ...(files.length ? { files: files.slice(0, 5) } : {}), ok })
  }

  /** The turn took all it may: it is stopped, and says so. */
  async #limit(name) {
    if (!this.turn || this.turn.limit || this.stopping) return
    this.turn.limit = name
    this.#note('limit', { n: this.turn.n, limit: name, value: this.record.limits[name] })
    await this.stop()
  }

  /**
   * A message to the Agent. While it works: a word into the running turn where the Agent takes one, unless `queue`;
   * else it waits for the turn to end. Resolves how it went: started | steered | queued. `request`: the number it came
   * with, kept with the turn it became.
   */
  async send(words, { images = [], queue = false, request, work } = {}) {
    if (this.record.state === 'closed') throw failure('This session is closed', 'SESSION_CLOSED')
    const prompt = [...text(words), ...images]
    if (!this.busy) {
      const { stops } = this
      await this.open()
      if (this.stops !== stops) {
        this.record.last = { turn: this.record.turns, stopReason: 'cancelled', steps: 0, reply: '', ms: 0 }
        this.#signal()
        throw failure('It was stopped before it began', 'STOPPED')
      }
    }
    if (images.length && this.images === false) {
      if (!this.busy) this.#state('idle')
      throw failure(`${this.agent.name} takes no images`, 'AGENT_NO_IMAGES')
    }
    // Another message may have started a turn meanwhile.
    if (!this.busy) { void this.#turn(prompt, words, request, work); return 'started' }
    if (!queue && this.steering && this.turn && !this.stopping) {
      const params = { sessionId: this.record.nativeId, prompt }
      this.#note('steer', { text: words })
      if (this.steering === 'session/prompt') { void this.#prompt(params); return 'steered' }
      const reply = await this.link.request(STEER, { ...params, _meta: { steering: { idleBehavior: 'promptRequired' } } }).catch(error => ({ error }))
      if (reply.outcome === 'injected') return 'steered'
      this.#note('steer-refused', { reason: reply.reason ?? reply.outcome ?? agentError(reply.error) })
    }
    // The turn may have ended while the Agent thought about it.
    if (!this.busy) { void this.#turn(prompt, words, request, work); return 'started' }
    this.queue.push({ prompt, words, request, work })
    this.save()
    return 'queued'
  }

  #turn(prompt, words, request, work) {
    const { record } = this
    this.turn = { n: ++record.turns, reply: '', startedAt: this.now(), calls: new Map() }
    const scope = companyRequest(request ?? record.requests?.at(-1)?.id)
    if (scope) {
      const [, organization, grant, company, controller] = scope
      this.turn.share = { organization, grant, company, controller, run: work?.company === company ? work.run.split('.')[0] : undefined }
    }
    if (record.limits?.maxMs) this.turn.timer = setTimeout(() => void this.#limit('maxMs'), record.limits.maxMs)
    record.title ||= firstLine(words)
    if (request) record.requests = [...(record.requests ?? []).filter(one => one.id !== request), { id: request, turn: this.turn.n }].slice(-KEPT_REQUESTS)
    delete record.error
    this.#note('turn', { n: this.turn.n, text: words, ...(record.ref ? { ref: record.ref } : {}) })
    this.#state('running')
    return this.#prompt({ sessionId: record.nativeId, prompt })
  }

  async #prompt(params) {
    const { turn, link } = this
    this.outstanding++
    const end = await link.request('session/prompt', params).then(({ stopReason, usage }) => ({ stopReason, usage }), error => ({ error: agentError(error), gone: error.code === 'AGENT_GONE' }))
    if (end.gone || this.turn !== turn || this.link !== link) return // #gone tells of it
    turn.end = end.error && turn.end ? turn.end : end
    if (--this.outstanding <= 0) { this.outstanding = 0; this.#endTurn(turn.end) }
  }

  #endTurn({ stopReason, error, usage }) {
    const { turn, record } = this, stopped = !!this.stopping
    clearTimeout(this.stopping)
    clearTimeout(turn.timer)
    // Cut off with the turn, it may have done something; after a turn that ended by itself, the Agent only did not say how it went.
    if (record.ref) for (const call of turn.calls.values()) if (!call.ended) this.#did(call, stopReason === 'end_turn' ? undefined : false)
    this.stopping = this.turn = undefined
    record.last = { turn: turn.n, ...(error ? { error } : { stopReason }), ...(stopReason === 'cancelled' && turn.refused && !stopped ? { refused: turn.refused } : {}), ...(turn.limit ? { limit: turn.limit } : {}), steps: turn.calls.size, reply: turn.reply.trim(), ms: this.now() - turn.startedAt, ...(tokens(usage) ? { tokens: tokens(usage) } : {}) }
    this.#note('turn-end', { n: turn.n, ...(error ? { error } : { stopReason }), ...(turn.limit ? { limit: turn.limit } : {}), ...(usage ? { usage } : {}) })
    const next = this.queue.shift()
    // Stopped, what it still runs is ended as well; its conversation is taken up again with the next message.
    if (stopped || (record.held && !next)) void this.letGo()
    record.state = turn.limit ? 'limit' : 'idle'
    this.#signal()
    if (next) void (this.link ? this.#turn(next.prompt, next.words, next.request, next.work) : this.#resumeWith(next))
  }

  async #resumeWith({ prompt, words, request, work }) {
    try { await this.open() } catch { return } // told by the session's own state
    if (this.busy) this.queue.unshift({ prompt, words, request, work })
    else void this.#turn(prompt, words, request, work)
  }

  /**
   * Ends the running turn, the commands it still runs, and what waits after it. The session stays, and takes the next message.
   * `turn`: only that one; nothing when it is over already, and what others asked for after it stays.
   */
  async stop({ turn } = {}) {
    if (this.record.turns > turn || this.record.turns === turn && !this.turn) return
    if (turn === undefined || turn > this.record.turns) this.queue = []
    // Its process is still starting: what it was started for is not said to it any more (send).
    if (this.record.state === 'starting') this.stops++
    if (!this.turn || !this.link) return
    const { link } = this
    this.#note('stop')
    this.stopping = setTimeout(() => void link.stop(), this.stopMs)
    await link.notify('session/cancel', { sessionId: this.record.nativeId }).catch(() => {})
    for (const ask of [...this.asks.values()]) ask.answer(undefined)
  }

  // ── what it asks ───────────────────────────────────────────────────────────────────────────────────────────────

  #asked(method, params, signal) {
    if (method === 'session/request_permission') return this.#permission(params, signal)
    if (method === 'elicitation/create') return this.#question(params, signal)
    throw Object.assign(failure(`linxiq does not offer ${method}`), { code: -32601 })
  }

  async #permission({ toolCall = {}, options = [] }, signal) {
    const shared = this.turn?.share
    const choose = kind => {
      const option = options.find(item => item.kind === `${kind}_once`) ?? (!shared && options.find(item => item.kind === `${kind}_always`))
      return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } }
    }
    // A request may name the call only by its id (CodeBuddy): what the Agent said of it before goes with it.
    if (this.turn && toolCall.toolCallId) this.#step(toolCall)
    // The turn is being stopped, perhaps at this very step.
    if (this.stopping) return { outcome: { outcome: 'cancelled' } }
    const call = told(this.turn?.calls.get(toolCall.toolCallId), toolCall), { title, details } = stepText(call)
    if (!shared && LOOKS.has(call.kind) && this.record.access !== 'folder') {
      this.#note('answered', { title, decision: 'allow', by: 'it only looks' })
      return choose('allow')
    }
    const rule = ACCESS[this.record.access].request
    if (rule !== 'person') {
      this.#note('answered', { title, decision: rule, by: `access ${this.record.access}` })
      return choose(rule)
    }
    const decision = await this.#ask({ kind: 'permission', title, details }, signal)
    // Some Agents end their turn at a refusal, to be told what to do instead: the turn then says which step it was.
    if (decision?.decision === 'reject' && this.turn) this.turn.refused = title
    return decision ? choose(decision.decision) : { outcome: { outcome: 'cancelled' } }
  }

  /** A question with a form. One without any field only says yes or no: that is a step to allow, and asks the person. */
  async #question({ mode, message = '', requestedSchema = {} }, signal) {
    if (mode !== 'form') return { action: 'decline' }
    const fields = requestedSchema.properties ?? {}
    const approval = !Object.keys(fields).length
    if (approval && ACCESS[this.record.access].request !== 'person') return { action: ACCESS[this.record.access].request === 'allow' ? 'accept' : 'decline' }
    const reply = await this.#ask({ kind: approval ? 'permission' : 'question', title: firstLine(message) || 'Question', details: message ? [message.slice(0, 2000)] : [],
      ...(approval ? {} : { fields: Object.entries(fields).map(([name, field]) => ({ name, ...fieldText(field), ...(requestedSchema.required?.includes(name) ? { required: true } : {}) })) }) }, signal)
    if (!reply) return { action: 'cancel' }
    if (reply.decision === 'reject') return { action: 'decline' }
    return { action: 'accept', ...(approval ? {} : { content: reply.values }) }
  }

  /** Holds the step until somebody answers, the turn is stopped, or the Agent takes it back. */
  #ask(ask, signal) {
    return new Promise(resolve => {
      const id = randomBytes(4).toString('hex')
      const answer = (reply, by) => {
        if (!this.asks.delete(id)) return
        signal?.removeEventListener('abort', withdrawn)
        this.#note('answered', { ask: id, title: ask.title, decision: reply?.decision ?? (reply ? 'answered' : 'cancelled'), ...(by ? { by } : {}) })
        if (!this.asks.size && this.record.state === 'waiting') this.#state('running')
        resolve(reply)
      }
      const withdrawn = () => answer(undefined)
      const share = ask.kind === 'permission' && this.turn?.share
      this.asks.set(id, { id, at: this.now(), ...ask, ...(share ? { share: { ...share, turn: this.turn.n, challenge: randomBytes(16).toString('hex') } } : {}), answer })
      signal?.addEventListener('abort', withdrawn, { once: true })
      this.#note('asks', { ask: id, kind: ask.kind, title: ask.title, details: ask.details, ...(ask.fields ? { fields: ask.fields } : {}) })
      this.record.state = 'waiting'
      this.#signal()
    })
  }

  /**
   * Answers one. Allowing a step is the person's alone (`person`): a commander may refuse it, or answer a question.
   */
  answer(id, { decision, values, reason }, { by, person = false, challenge } = {}) {
    const ask = this.asks.get(id)
    if (!ask) throw failure('This was answered already, or the Agent took it back', 'ASK_GONE')
    if (ask.share && (!person || challenge !== ask.share.challenge || this.stopping || this.turn?.n !== ask.share.turn)) {
      throw failure('这次共享电脑提问需要主人确认', 'PERSON_ONLY')
    }
    if (decision === 'reject') {
      ask.answer({ decision: 'reject' }, by)
      // ACP's refusal carries no words: the reason goes to the Agent as a word into its turn.
      if (reason) void this.send(reason).catch(() => {})
      return
    }
    if (ask.kind === 'permission') {
      if (!person) throw failure('Only the person can allow this step; you can refuse it', 'PERSON_ONLY')
      ask.answer({ decision: 'allow' }, by)
      return
    }
    const missing = ask.fields.filter(field => field.required && values?.[field.name] === undefined).map(field => field.name)
    if (!values || missing.length) throw failure(`Answer with values for ${missing.join(', ') || 'its fields'}`, 'ASK_VALUES')
    ask.answer({ values }, by)
  }
}

/** A step the Agent asks about, in words: what it is, and the command, the files or the rest of it. */
export function stepText({ title, kind, rawInput, content = [], locations = [] }) {
  const command = rawInput?.command ?? rawInput?.cmd ?? rawInput?.CommandLine
  // A tool called through another one (CodeBuddy's DeferExecuteTool): the tool it is about.
  if (typeof rawInput?.toolName === 'string') title = rawInput.toolName
  const line = Array.isArray(command) ? command.join(' ') : typeof command === 'string' ? command : undefined
  const files = [...new Set([...(content ?? []).filter(item => item.type === 'diff').map(item => item.path), ...(locations ?? []).map(item => item.path)].filter(Boolean))]
  const words = (content ?? []).flatMap(item => item.type === 'content' && item.content?.type === 'text' ? [item.content.text] : [])
  const details = [...(line ? [line] : []), ...files.slice(0, 5), ...words].map(item => item.slice(0, 1000))
  return { title: firstLine(title || line || kind || 'a step'), command: line, files, details: details.filter(item => item !== title).slice(0, 8) }
}

/** What an Agent told of a tool call, put together: an update names only what is new. */
const told = (before = {}, update) => ({ ...before, ...Object.fromEntries(['title', 'kind', 'rawInput', 'content', 'locations'].filter(key => update[key] !== undefined && update[key] !== null).map(key => [key, update[key]])) })

function fieldText({ title, description, type, enum: values, oneOf, anyOf, items }) {
  const choices = values ?? (oneOf ?? anyOf ?? items?.anyOf ?? items?.oneOf)?.map(item => item.const) ?? items?.enum
  return { type: type ?? 'string', ...(title ? { title } : {}), ...(description ? { description } : {}), ...(choices ? { choices } : {}) }
}
