/**
 * The members of a company that are Agents on computers (reach.by 'computer'; linxiq-remote docs/ai-team/design.md 4, 8):
 * linxiq starts them, here or on another computer of the account, follows each run to its end and tells the company.
 *
 * The program works on whatever becomes of the links and of linxiq at either end (agent-runtime/keeper.js keeps it, and what
 * it said). So a run is never lost: whoever asks for it again finds it by the run's ID, which goes with the start as its
 * request ID, and reads what was missed. And it is never done twice: as long as it is not known whether a start arrived,
 * nothing else is tried for that run.
 *
 *   <file>   { runs: [{ run, key?, company?, device, shared?, settings, stage, try, session?, turn?, signal?, over?, at }], devices }
 *            Nothing of what was asked or answered: the company's own file is sealed, and this one is not.
 *
 * The number of a report is the time it was made at: it grows, also over a restart.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { sharedPermissionQuestion } from '../../../core/sdk/company/approvals.js'
import { failure } from '../agent-runtime/connection.js'

const DAY = 24 * 60 * 60_000
export const TIMES = { wait: 20_000, starting: 25_000, retry: 1_000, retryMost: 15_000, look: 60_000, lookWaiting: 20_000, adopt: 5_000, keep: 14 * DAY }
const REPLY = 800_000, NOTE = 600
const WORKING = ['starting', 'running', 'waiting']
/** A computer that is not there now, or a link that broke: later it may be there again. */
const GONE = /CONNECTION_|HOST_OFFLINE|NOT_SENT|MAY_HAVE_RUN|TRANSPORT_CLOSED|CLIENT_CLOSED|KEEPER_GONE|CLOSING|LINXIQ_HERE_GONE|PAUSED|DISCONNECTED_BY_OWNER|RATE_LIMITED|TIMEOUT|timed out|offline|Control socket failed|(?:connection|transport|channel|socket|client) (?:closed|lost|failed)|fetch failed|ECONN|EPIPE|ENOTFOUND|AUTH_REQUIRED|Server request failed|连不上/i
const told = error => `${error?.code ?? ''} ${error?.message ?? ''}`
/** What linxiq there has answered: no network is to blame, whatever words (a folder's name) stand in it. */
const ANSWERED = /^(?:INVALID|AGENT_\w+|AGENTS_UNSUPPORTED|ACCESS_\w+|NO_SESSION|SESSION_CLOSED|STOPPED|TOO_MANY|TOO_DEEP|ASK_\w+|PERMISSION_DENIED)$/
/** What an Agent's own program says of a network it misses is not that. */
const gone = error => !ANSWERED.test(error?.code ?? '') && !/ did not start: /.test(error?.message ?? '') && GONE.test(told(error))
const pause = (ms, signal) => new Promise(resolve => {
  const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }, timer = setTimeout(done, ms)
  if (signal?.aborted) done(); else signal?.addEventListener('abort', done, { once: true })
})
const within = (promise, ms, message) => { let timer; return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(failure(message, 'TIMEOUT')), ms); timer.unref?.() })]).finally(() => clearTimeout(timer)) }

/** Why an Agent cannot be called there, for a person to read. */
export function whyNot(error, { name = '那台电脑', reach = {} } = {}) {
  const { agent, cwd } = reach
  switch (error?.code) {
    case 'NO_PERSON': return `${name}现在没有人登录，登录以后才能启动 Agent`
    case 'AGENT_NOT_INSTALLED': return `${name}上没有装 ${agent}`
    case 'AGENTS_UNSUPPORTED': return `${name}上的灵栖太旧，先在那台电脑上更新`
    case 'ACCESS_LIMIT': return `${name}不许 Agent 有这么大的权限，本人可以在那台电脑的灵栖设置里改`
    case 'ACCESS_UNAVAILABLE': return `${name}上的 ${agent} 还不能“只在文件夹里”干活：把权限改成“只看”，或者换一台电脑`
    case 'PAUSED': case 'DISCONNECTED_BY_OWNER': return `${name}的灵栖暂停了接入，本人可以在那台电脑上恢复`
    case 'TOO_MANY': return `${name}上同时在跑的 Agent 太多了`
    case 'PERMISSION_DENIED': return `${name}不让启动 Agent：${error.message}`
    case 'AGENT_TIMEOUT': return `${agent} 在${name}上启动得太慢，没有等到`
  }
  if (/^Not a folder on this computer/.test(error?.message ?? '')) return `${name}上没有这个文件夹：${cwd}`
  if (gone(error)) return `连不上${name}`
  return `${agent ?? 'Agent'} 在${name}上没能启动：${String(error?.message ?? error).slice(0, 500)}`
}

/**
 * @param {{ file: string, ask(device: string, params: object, signal?: AbortSignal): Promise<any>, computers(): Promise<object[]>,
 *   report(given: { run: string, key?: string, company?: string, update: object }): Promise<any>, presence?(given: object): void, company?: () => string, id?: string,
 *   log?(line: string): void, now?: () => number, times?: object }} options
 *   ask        one request to the Agents on a computer of the account, here or elsewhere (agent-runtime/client.js, remote.js)
 *   computers  the account's linxiq computers: [{ id, name, online, here? }]; id is what reach.device names
 *   company, id  the company's name and ID, where an order does not name it itself
 *   report     brings the company a run.update → its answer; throws while it cannot be reached
 */
export function createEmployees({ file, ask, computers, report, presence = () => {}, company = () => '', id, log = () => {}, now = Date.now, times: given = {} }) {
  const times = { ...TIMES, ...given }, jobs = new Map(), closing = new AbortController()
  /** device → { state: 'online' | 'offline' | undefined, waits: somebody has to come first (a sign-in there, or the computer itself) } */
  const devices = new Map()
  let saved = { runs: [], devices: [] }
  try { saved = { ...saved, ...JSON.parse(readFileSync(file, 'utf8')) } } catch { /* none yet */ }
  for (const device of saved.devices) devices.set(device, {})
  for (const { at, ...one } of saved.runs) if (at > now() - times.keep) jobs.set(one.run, { ...one, at, out: [], stopping: new AbortController() })

  const save = () => {
    for (const job of jobs.values()) if (job.over && job.at < now() - times.keep) jobs.delete(job.run)
    const runs = [...jobs.values()].map(({ run, key, company, device, shared, settings, stage, try: tries, session, turn, signal, over, halt, at }) => ({ run, key, company, device, shared, settings, stage, try: tries, session, turn, signal, over, halt, at }))
    try { writeFileAtomic(file, JSON.stringify({ runs, devices: [...devices.keys()] })) } catch (error) { log(`employees: not saved (${error.message})`) }
  }
  const nameOf = async device => (await computers().catch(() => [])).find(one => one.id === device)?.name ?? '那台电脑'

  // ── What the company is told ───────────────────────────────────────────────────────────────────────────────────

  /** One after the other, each again under its number until the company has answered. */
  function tell(job, update) {
    if (job.over) return
    const waiting = job.out.at(-1)
    // Of several "still at it" only the last is news. The first in line may be on its way already.
    if (update.state === 'alive' && job.out.length > 1 && waiting.state === 'alive') Object.assign(waiting, update)
    else job.out.push({ n: job.n = Math.max((job.n ?? 0) + 1, now()), ...update })
    deliver(job)
  }
  // Something may have been added just when the last round had found nothing more.
  const deliver = job => job.telling ??= send(job).finally(() => { job.telling = undefined; if (job.out.length && !job.over && !closing.signal.aborted) deliver(job) })
  async function send(job) {
    for (let wait = times.retry; job.out.length && !closing.signal.aborted;) {
      const update = job.out[0]
      let answer
      try { answer = await report({ run: job.run, key: job.key, company: job.company, update }) } catch (error) {
        // Too many questions are open: this one is asked when the next look still finds it waiting.
        if (error.code === 'LIMIT' && update.state === 'asking') { job.asks?.delete(update.ask.id.replace(/~\d+$/, '')); answer = {} } else if (error.code === 'INVALID') { log(`employees: the company does not take ${update.state} of ${job.run}: ${error.message}`); answer = {} } else {
          // That company is not there for this computer any more: deleted, or moved, and where it is now it asks for the run itself.
          if ([403, 404].includes(error.status)) { log(`employees: ${job.run} is not followed any more: ${error.message}`); job.out = []; end(job); return }
          await pause(wait, closing.signal); wait = Math.min(wait * 2, times.retryMost); continue
        }
      }
      wait = times.retry
      if (job.over) return
      // It knows a higher number than any from here: this clock was ahead before linxiq started again. Said once more.
      if (answer?.ignored && answer.n > update.n) { job.n = Math.max(job.n, answer.n); for (const one of job.out) one.n = ++job.n; continue }
      if (answer?.stale) { job.out = []; end(job); void haltAtLast(job); return }
      job.out.shift()
      if (['ended', 'limit', 'away'].includes(update.state) && !job.out.length && job.ending) end(job)
    }
  }
  const end = job => { job.over = true; job.order = undefined; job.ending = false; save() }
  const finish = (job, update) => { job.ending = true; tell(job, update) }

  // ── Starting ───────────────────────────────────────────────────────────────────────────────────────────────────

  /** Same Agent, folder and rights: the conversation goes on in the session it is in. */
  const settingsOf = ({ agent, cwd, access, model, effort }) => createHash('sha256').update(JSON.stringify([agent, cwd, access, model ?? null, effort ?? null])).digest('hex').slice(0, 12)
  /** What the company keeps as a run's `session`: where its conversation is. */
  const placeOf = (job, info) => JSON.stringify([job.device, info.id, info.nativeId ?? null, job.settings])
  function before({ session, reach }) {
    try {
      const [device, id, native, settings] = JSON.parse(session)
      return device === reach.device && typeof id === 'string' ? { id, native, same: settings === settingsOf(reach) } : null
    } catch { return null }
  }

  async function sharedFor(order) {
    if (order.shared !== undefined) return order.shared === true
    const which = order.company ?? id
    if (!which) return false
    const computer = (await computers().catch(() => [])).find(one => one.id === order.reach.device)
    return computer?.organizationShare?.permissions?.company?.companies?.includes(which) === true
  }

  /** The run as a turn of a session: of the one before, of its conversation taken up anew, or of a new one told everything. */
  async function begin(job) {
    const { order } = job, { task, limits } = order, call = params => ask(job.device, params, job.stopping.signal)
    const [{ agents }, already, shared] = await Promise.all([call({ action: 'agents' }), adopt(job), job.shared ?? sharedFor(order)])
    // Ask on every change, even if this Agent was previously allowed here. Keep the read-only and folder restrictions.
    job.shared = shared
    const reach = shared && !['read', 'folder'].includes(order.reach.access) ? { ...order.reach, access: 'ask' } : order.reach
    job.settings = settingsOf(reach)
    // It has begun there already: the answer got lost, or what this linxiq had noted.
    if (already && already.session.state !== 'failed') return already
    if (!order.prompt && !order.fresh) return undefined
    if (!agents.some(one => one.id === reach.agent)) throw failure(`${reach.agent} is not installed`, 'AGENT_NOT_INSTALLED')
    const ref = [order.name ?? company(), task.id].filter(Boolean).join(' ').slice(-120), bounds = { ref, maxMs: limits.ms, maxSteps: limits.steps, ...(order.company ?? id ? { work: { company: order.company ?? id, run: `${job.run}.${order.key}` } } : {}) }
    const start = (text, how, more) => { job.request = `${job.run}.${job.try}.${how}`; return call({ action: 'start', agent: reach.agent, cwd: reach.cwd, access: reach.access, ...(reach.model ? { model: reach.model } : {}), ...(reach.effort ? { effort: reach.effort } : {}),
      title: `${task.id} ${task.title}`.replace(/\s+/g, ' ').slice(0, 80), by: order.name ?? company(), depth: 0, task: text, requestId: job.request, ...bounds, ...more }) }
    job.stage = 'sent'; save()
    const last = order.session && before({ session: order.session, reach })
    if (last?.same) {
      try {
        // What an earlier run left going there (it was taken back) ends first: two at once would be in each other's way.
        for (let tries = 0, { session: info } = await call({ action: 'wait', session: last.id, waitMs: 0 }); WORKING.includes(info.state) && tries < 5; tries++) {
          await call({ action: 'stop', session: last.id });
          ({ session: info } = await call({ action: 'wait', session: last.id, after: info.signal, waitMs: 5000 }))
        }
        job.request = `${job.run}.${job.try}.send`
        return await call({ action: 'send', session: last.id, text: order.prompt, queue: true, requestId: job.request, ...bounds })
      } catch (error) { if (gone(error) || job.over || error.code === 'NO_PERSON') throw error; last.error = error }
    }
    // linxiq there no longer has the session, or the Agent has other rights now: its own conversation can still go on.
    if (last?.native && (!last.same || ['NO_SESSION', 'SESSION_CLOSED'].includes(last.error?.code))) {
      if (!last.same) await call({ action: 'close', session: last.id }).catch(error => { if (gone(error)) throw error })
      try { return await start(order.prompt, 'resume', { resume: last.native }) } catch (error) { if (gone(error) || job.over || error.code === 'NO_PERSON') throw error }
    }
    return start(order.fresh ?? order.prompt, 'start')
  }

  /** Whether the run is there: a start whose answer got lost, or linxiq here was restarted and the words of it are gone. */
  async function adopt(job) {
    const { sessions } = await ask(job.device, { action: 'sessions', request: `${job.run}.` }, job.stopping.signal), mine = one => one.id.startsWith(`${job.run}.`)
    const found = sessions.filter(info => info.requests?.some(mine)), session = found.find(info => info.state !== 'failed') ?? found[0]
    return session && { session, turn: session.requests.find(mine).turn }
  }

  async function work(job) {
    let away = false, wait = times.retry
    while (!job.over && !job.ending && !closing.signal.aborted) {
      try {
        if (!job.session) {
          if (away) {
            // It may have begun there, or not yet. Not worth beginning any more when the company gave it to somebody else meanwhile.
            tell(job, { state: 'alive' }); await job.telling
            if (job.over) return
          }
          if (!job.order) await Promise.race([pause(times.adopt, closing.signal), new Promise(resolve => { job.asked = resolve })])
          const slow = setTimeout(() => { if (job.stage === 'sent' && !job.over) { job.begun = true; tell(job, { state: 'accepted', note: '正在启动' }) } }, times.starting)
          let began
          try { began = await (job.order ? begin(job) : adopt(job)) } finally { clearTimeout(slow) }
          // Asked after by its number alone, and not known here: it is over, and comes again whole. Else it never began.
          if (!began) { finish(job, job.order ? { state: 'ended', stop: 'gone', why: '那台电脑上没有这一次的记录了' } : { state: 'away', why: '灵栖重启了，这件还没有开始' }); return }
          Object.assign(job, { session: began.session.id, turn: began.turn ?? began.session.turns + (began.delivered === 'queued' ? began.session.queued : 0), signal: began.session.signal - 1, stage: 'on' })
          save()
          if (job.over) return
          tell(job, { state: 'accepted', session: placeOf(job, began.session) })
        }
        await follow(job, () => { away = false; wait = times.retry; here(job.device) })
        return
      } catch (error) {
        if (job.over || closing.signal.aborted) return
        // At work there, or perhaps: whatever is in the way of seeing it (the person switched commands off there), it goes on.
        const login = error.code === 'NO_PERSON', unseen = login || gone(error) || (job.session ? error.code !== 'NO_SESSION' : away && error.code === 'PERMISSION_DENIED')
        const why = whyNot(error, { name: await nameOf(job.device), reach: job.order?.reach })
        if (!unseen) {
          // It cannot be started there as things are. Once the company took it for begun, that is an end like any other.
          finish(job, job.session || job.begun ? { state: 'ended', stop: 'failed', why: error.code === 'NO_SESSION' ? '那台电脑上找不到这段对话了' : why } : { state: 'away', why })
          return
        }
        lost(job.device, login)
        const waits = login ? { waits: 'login' } : {}
        // Nothing has been sent yet: somebody else may have it.
        if (job.stage === 'new') { finish(job, { state: 'away', why, ...waits }); return }
        if (!away) {
          away = true
          if (!job.session && !job.begun) { job.begun = true; tell(job, { state: 'accepted', note: why }) }
          tell(job, { state: 'away', why, ...waits })
        }
        await pause(wait, job.stopping.signal); wait = Math.min(wait * 2, times.retryMost)
      }
    }
  }

  // ── Following ──────────────────────────────────────────────────────────────────────────────────────────────────

  // Keep the words in memory until the session is known and the link answers. Without a forced queue, the
  // keeper steers where possible and queues otherwise. Follow (and stop) through the last turn of this run.
  const relay = job => job.relaying ??= sendMore(job).finally(() => { job.relaying = undefined })
  async function sendMore(job) {
    while (job.more.length && !job.over && !job.stopping.signal.aborted) {
      const work = job.company ?? id
      try {
        const { delivered, session, turn } = await ask(job.device, { action: 'send', session: job.session, ...job.more[0],
          ...(work ? { work: { company: work, run: `${job.run}.${job.key}` } } : {}) }, job.stopping.signal)
        if (delivered === 'queued' || delivered === 'started') { job.turn = turn ?? session.turns + session.queued; save() }
      } catch (error) {
        if (gone(error) || error.code === 'NO_PERSON') throw error      // same request ID on reconnection
        log(`employees: ${job.run} 没能送到补充的话：${error.code}`)
      }
      job.more.shift()
    }
  }

  async function follow(job, reached) {
    for (;;) {
      if (job.more?.length) await relay(job)
      const turn = job.turn
      const { session: info } = await ask(job.device, { action: 'wait', session: job.session, after: job.signal, waitMs: times.wait }, job.stopping.signal)
      if (job.over || job.stopping.signal.aborted) return
      if (job.more?.length || job.turn !== turn) continue      // this wait may predate the extra turn
      reached()
      if (info.signal !== job.signal) { job.signal = info.signal; save() }
      const queued = info.state !== 'closed' && info.state !== 'failed' && info.turns < job.turn && (info.queued > 0 || WORKING.includes(info.state))
      if (!WORKING.includes(info.state) && !queued) { finish(job, endOf(job, info)); return }
      const permission = info.asks.find(one => one.kind === 'permission')
      for (const one of info.asks) if ((one.kind === 'question' || one.permission?.run === job.run || job.shared && one.kind === 'permission' && !one.permission) && !job.asks?.has(one.id)) {
        (job.asks ??= new Map()).set(one.id, { fields: one.fields, again: 0 })
        askPerson(job, one)
      }
      // "Still at it", with what it said last; that also tells the company that the computer is there.
      const note = permission ? `${job.shared ? '等电脑主人答复' : '等本人在网页上点头'}：${permission.title}` : info.now?.said
      tell(job, { state: 'alive', ...(info.now ? { steps: info.now.steps } : {}), ...(note ? { note: note.slice(-NOTE) } : {}) })
    }
  }

  function endOf(job, info) {
    // The turn after it, if somebody at that computer went on talking to it: its last word is then the one that counts.
    const last = info.last?.turn >= job.turn ? info.last : undefined
    const common = { session: placeOf(job, info), steps: last?.steps ?? 0, ...(last?.reply ? { note: last.reply.slice(-NOTE) } : {}), ...(last?.tokens ? { usage: { tokensIn: last.tokens.in, tokensOut: last.tokens.out } } : {}) }
    if (info.state === 'limit' && last) return { state: 'limit', ...common, why: last.limit === 'maxSteps' ? `做了 ${last.steps} 步，到了上限` : `做了 ${Math.max(1, Math.round(last.ms / 60_000))} 分钟，到了上限` }
    const ended = (stop, why) => ({ state: 'ended', stop, ...(why ? { why: why.slice(0, 1000) } : {}), ...common, ...(last?.reply ? { reply: last.reply.slice(-REPLY) } : {}) })
    if (info.state === 'failed') return ended('failed', info.error ?? '没能启动')
    if (!last) return ended('gone', info.state === 'closed' ? '那段对话被关掉了' : '还没有开始就停了')
    if (last.error) return ended('died', last.error)
    if (last.stopReason === 'end_turn') return ended('end')
    if (last.refused) return ended('refused', `有一步没有得到允许：${last.refused}`)
    return ended(last.stopReason ?? 'cancelled', last.stopReason === 'cancelled' ? '有人在那台电脑上叫停了' : `程序停了：${last.stopReason}`)
  }

  // ── What its program asks ──────────────────────────────────────────────────────────────────────────────────────

  const wanted = fields => { const all = fields?.filter(one => one.required) ?? []; return all.length ? all : (fields ?? []).slice(0, 1) }
  function askPerson(job, { id, kind, title, details = [], fields, permission }, wrong = '') {
    const asked = wanted(fields), several = asked.length > 1, again = job.asks.get(id).again
    const about = field => [field.title ?? (several ? field.name : ''), field.description, field.choices && several ? `可以写：${field.choices.join('、')}` : ''].filter(Boolean).join('，')
    const question = permission ? sharedPermissionQuestion({ title, details }) : [wrong, ...new Set([title, ...details]), ...(several ? ['一行答一个，按这个先后：', ...asked.map((field, at) => `${at + 1}. ${about(field)}`)] : [about(asked[0] ?? {})])].filter(Boolean).join('\n')
    const options = kind === 'permission' ? ['允许', '不允许'] : !several && (asked[0]?.choices ?? (asked[0]?.type === 'boolean' ? ['是', '不是'] : undefined))
    const binding = permission && { session: permission.session, turn: permission.turn, challenge: permission.challenge }
    tell(job, { state: 'asking', device: job.device, ask: { id: again ? `${id}~${again}` : id, question: question.slice(0, 8000),
      ...(binding ? { permission: binding } : {}), ...(options && options.length <= 8 ? { options: options.map(String) } : {}) } })
  }
  /** A person's words as the form wants them; undefined where they do not fit. */
  function valueOf({ type, choices }, words) {
    const said = words.trim()
    if (choices) { const one = choices.find(choice => String(choice) === said) ?? choices.find(choice => said.includes(String(choice))); return one === undefined ? undefined : type === 'array' ? [one] : one }
    if (type === 'boolean') return /^(?:是|好|可以|行|对|同意|yes|true|y)/i.test(said) ? true : /^(?:不|否|no|false|n)/i.test(said) ? false : undefined
    if (type === 'number' || type === 'integer') return said && Number.isFinite(Number(said)) ? Number(said) : undefined
    return type === 'array' ? [said] : said
  }

  // ── Stopping ───────────────────────────────────────────────────────────────────────────────────────────────────

  const halt = job => job.halting ??= stopIt(job).finally(() => { job.halting = undefined })
  /** For what the company does not ask again for: until it has stopped, or a day has passed. */
  async function haltAtLast(job) {
    for (let wait = times.retry; !closing.signal.aborted && job.at > now() - DAY; wait = Math.min(wait * 2, times.look)) {
      try { return await halt(job) } catch (error) { if (wait === times.retry) log(`employees: ${job.run} could not be stopped yet: ${error.message}`) }
      await pause(wait, closing.signal)
    }
  }
  async function stopIt(job) {
    job.halt = true; save()
    // It is still being started: the session is there before its program is, and then says nothing to it.
    if (!job.session && job.stage === 'sent') {
      const there = () => adopt(job).catch(error => { if (error.code === 'NO_PERSON') return undefined; throw error })
      const starting = await there()
      if (starting) await ask(job.device, { action: 'stop', session: starting.session.id, turn: starting.turn }).catch(quiet)
      if (job.working) await within(job.working, 20_000, '它还在启动')
      const found = starting ?? await there()
      if (!job.session && found) Object.assign(job, { session: found.session.id, turn: found.turn })
    }
    if (job.session) {
      // Only this run's turn: the task may be with the same Agent again by now, in the same conversation.
      const going = info => info && WORKING.includes(info.state) && !(info.turns > job.turn), look = params => ask(job.device, { action: 'wait', session: job.session, ...params }).catch(quiet)
      let { session: info } = await look({ waitMs: 0 })
      if (going(info)) ({ session: info } = await ask(job.device, { action: 'stop', session: job.session, turn: job.turn }).catch(quiet))
      for (let tries = 0; going(info) && tries < 4; tries++) ({ session: info } = await look({ after: info.signal, waitMs: 5000 }))
      if (going(info)) throw failure('它还没有停下来', 'BUSY')
    }
    job.halt = false; job.stage = 'stopped'; save()
  }
  /** Not there, or nobody signed in to run it: nothing to stop. */
  const quiet = error => { if (['NO_SESSION', 'SESSION_CLOSED', 'NO_PERSON'].includes(error.code)) return {}; throw error }

  // ── Who is there ───────────────────────────────────────────────────────────────────────────────────────────────

  let looking, timer
  function here(device) { const one = devices.get(device) ?? {}; devices.set(device, one); if (one.state !== 'online' || one.waits) { Object.assign(one, { state: 'online', waits: false }); presence({ device, state: 'online', since: now() }) } }
  function lost(device, login) {
    const one = devices.get(device) ?? {}
    devices.set(device, one)
    one.waits = true
    // With nobody signed in it is on, and the company knows why it does nothing (waits: 'login').
    if (!login && one.state !== 'offline') { one.state = 'offline'; presence({ device, state: 'offline', since: now() }) }
    plan(times.lookWaiting)
  }
  /** The computers of members, once a minute: more often while something waits for one. */
  async function look() {
    if (!devices.size) return
    const all = await computers().catch(() => null)
    for (const [device, one] of all ? devices : []) {
      const found = all.find(other => other.id === device)
      if (!found?.online && !found?.here) { if (one.state !== 'offline') { one.state = 'offline'; presence({ device, state: 'offline', since: now() }) } continue }
      if (one.state === 'online' && !one.waits) continue
      // On: but is linxiq there able to start anything (somebody signed in)?
      if (await within(ask(device, { action: 'agents' }), 30_000, 'no answer').then(() => true, () => false)) here(device)
    }
  }
  function plan(ms) {
    if (closing.signal.aborted || timer && timer.due <= now() + ms) return
    clearTimeout(timer)
    timer = Object.assign(setTimeout(() => {
      timer = undefined
      looking ??= look().finally(() => { looking = undefined; plan([...devices.values()].some(one => one.waits || one.state === 'offline') ? times.lookWaiting : times.look) })
    }, ms), { due: now() + ms })
    timer.unref?.()
  }

  const run = job => { job.working ??= work(job).catch(error => log(`employees: ${job.run}: ${error.stack ?? error}`)).finally(() => { job.working = undefined }) }

  return {
    /** The runs of before the restart are taken up; what was to be stopped is. */
    start() {
      for (const job of jobs.values()) {
        if (job.halt) void haltAtLast(job)
        else if (!job.over) {
          // That it had begun may not have been heard: without that word, "out of reach" would mean that somebody else may have it.
          if (job.session) tell(job, { state: 'accepted' })
          run(job)
        }
      }
      plan(devices.size ? 0 : times.look)
    },

    async runStart(order) {
      const { run: id, key, reach } = order, known = jobs.get(id)
      if (known && !known.over) {
        known.order ??= order
        known.asked?.()
        if (known.session) tell(known, { state: 'alive' })
        return
      }
      if (known?.halt) return      // it was told to stop, and is not to be done any more
      if (!devices.has(reach.device)) devices.set(reach.device, {})
      // Asked again after its end: it never began (then it begins now), or its last word is said once more.
      const job = known?.session ? Object.assign(known, { over: false, order, out: [], stopping: new AbortController() })
        : { run: id, key, company: order.company, device: reach.device, settings: settingsOf(reach), stage: 'new', try: (known?.try ?? 0) + 1, at: now(), out: [], order, stopping: new AbortController(), n: known?.n }
      if (job === known) job.signal = -1
      jobs.set(id, job); save()
      run(job); plan(times.look)
    },

    async runStop({ run: id }) {
      const job = jobs.get(id)
      if (!job || job.stage === 'stopped' || job.over && !job.halt) return
      job.out = []; job.over = true
      await halt(job)
      job.stopping.abort()
    },

    async runTell({ run: id, text }) {
      const job = jobs.get(id)
      if (!job || job.over || job.ending || job.stopping.signal.aborted) return
      const at = text.indexOf('：'), words = at > 0 ? `${text.slice(0, at)}在群里补充：${text.slice(at + 1)}` : `老板在群里补充：${text}`
      ;(job.more ??= []).push({ text: words, requestId: randomUUID() })
      if (job.session) await relay(job)
    },

    async runAnswer({ run: id, ask: asked, answer, proof }) {
      const job = jobs.get(id), askId = String(asked).replace(/~\d+$/, '')
      if (!job || job.over || !job.session) return
      const reply = given => ask(job.device, { action: 'answer', session: job.session, ask: askId, by: company(), ...given }).catch(error => { if (error.code !== 'ASK_GONE') throw error })
      if (proof) return reply({ answer, proof })
      const { session: info } = await ask(job.device, { action: 'wait', session: job.session, waitMs: 0 }), one = info.asks.find(open => open.id === askId)
      if (!one) return      // it took it back, or was stopped
      if (one.permission) {
        if (answer === '不允许，这台电脑的主人不在公司里了') await ask(job.device, { action: 'stop', session: job.session, turn: job.turn })
        return
      }
      // Never let a negative answer match an affirmative choice by substring.
      if (answer === '不允许，这台电脑的主人不在公司里了') return reply({ decision: 'reject', reason: answer })
      if (one.kind === 'permission') {
        if (!job.shared) return
        return reply(answer.trim() === '允许' ? { decision: 'allow' } : { decision: 'reject', reason: answer })
      }
      const fields = wanted(one.fields), rows = String(answer).split('\n').filter(row => row.trim())
      const values = Object.fromEntries(fields.map((field, at) => [field.name, valueOf(field, fields.length === 1 ? String(answer) : (rows[at] ?? rows.at(-1) ?? '').replace(/^\s*\d+[.、)]\s*/, ''))]))
      if (Object.values(values).includes(undefined)) {
        if (!job.asks?.has(askId)) (job.asks ??= new Map()).set(askId, { fields: one.fields, again: 0 })
        job.asks.get(askId).again++
        askPerson(job, one, `上次的回答“${String(answer).slice(0, 100)}”对不上，请再答一次。`)
        return
      }
      await reply({ values })
    },

    /** Is the Agent there, with the folder and the rights? Its program is started once, nothing is said to its model. */
    async memberTry({ reach }) {
      const name = await nameOf(reach.device)
      try {
        const { agents, limit } = await ask(reach.device, { action: 'agents' }), agent = agents.find(one => one.id === reach.agent)
        if (!agent) throw failure('not installed', 'AGENT_NOT_INSTALLED')
        if (reach.access === 'folder' && !agent.folder) throw failure('no sandbox', 'ACCESS_UNAVAILABLE')
        if (limit && LEVELS.indexOf(reach.access) > LEVELS.indexOf(limit)) throw failure('limit', 'ACCESS_LIMIT')
        await ask(reach.device, { action: 'sessions', agent: reach.agent, history: true, cwd: reach.cwd }).catch(error => { if (error.code !== 'AGENT_CANNOT_LIST') throw error })
        here(reach.device); save(); plan(times.look)
        return { ok: true }
      } catch (error) { return { ok: false, why: whyNot(error, { name, reach }) } }
    },

    /** The account's computers and the Agents each can start: [{ device, name, here?, agents: [{ id, name, folder }], limit?, state, why? }]. */
    async roster() {
      return Promise.all((await computers()).map(async ({ id, name, online, here: own }) => {
        const base = { device: id, name, ...(own ? { here: true } : {}), agents: devices.get(id)?.agents ?? [] }
        if (!online && !own) return { ...base, state: 'offline', why: `${name} 不在线` }
        try {
          const [{ agents, limit }, { sessions }] = await within(Promise.all([ask(id, { action: 'agents' }), ask(id, { action: 'sessions' })]), 10_000, '没有回音')
          const found = agents.map(one => ({ id: one.id, name: one.name, folder: one.folder === true }))
          if (devices.has(id)) devices.get(id).agents = found
          return { ...base, agents: found, ...(limit ? { limit } : {}), state: sessions.some(one => WORKING.includes(one.state)) ? 'busy' : 'online' }
        } catch (error) { return { ...base, state: gone(error) ? 'offline' : 'online', why: whyNot(error, { name }) } }
      }))
    },

    async close() {
      closing.abort(); clearTimeout(timer)
      for (const job of jobs.values()) job.stopping.abort()
      await Promise.race([Promise.allSettled([...jobs.values()].flatMap(job => [job.working, job.telling])), pause(2000)])
      save()
    },
  }
}
/** Access levels, least first (agent-runtime/catalog.js), as far as a member may have them. */
const LEVELS = ['read', 'ask', 'folder', 'edit', 'full']
