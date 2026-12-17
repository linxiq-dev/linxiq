/**
 * The members of a company on this computer that wait for work by themselves (reach.by 'online'; linxiq-remote
 * docs/ai-team/design.md 7, 8): Agents in the cloud and others nobody can start. The linxiq beside such an Agent
 * (../online.js) holds one request open over its link to this computer; what is for it goes out as the answer, at once, and
 * is given again until it says it has it. Being there is nothing else than that request: a minute without one is away.
 *
 *   link.company { op: 'online', company, session, done: [{ id, ok, why? }], waitMs, holds?, listening?, takeOver? } → { items, replaced? }
 *   link.company { op: 'run', company, run, key, update }                                             → what run.update answers
 *
 * The same as with companies we host (POST /api/v1/company-work; core/sdk/device/company-work.js), so that the Agent's side is one.
 * Who asks is what its connection says (`caller.identity`), never the request.
 *
 *   session     one program of the Agent: a new one takes an idle one's place; that of one at work only when the person said so
 *   holds       the runs that program has taken up: what it does not have and should, it gets again
 *   listening   somebody waits there for work now, not only the program
 *   seize       a run this program has: another conversation beside it is to have the task instead, if the person says so
 *
 * Nothing is kept for an Agent here: what it was not given yet is in the company's own file, which asks again. On disk is who
 * was there, so that after a restart the company hears who did not come back.
 */
import { readFileSync } from 'node:fs'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'

export const TIMES = { wait: 25_000, again: 5_000, give: 20_000, away: 60_000, silent: 15_000, back: 30_000, look: 5_000, mayTakeOver: 10 * 60_000, askAgain: 60 * 60_000 }
const failure = (code, message) => Object.assign(new Error(message), { code })
const SESSION = /^[\w-]{8,64}$/
/** What an Agent's side may say of a run; the rest is the company's and its host's. */
const SAYS = { accepted: ['note'], alive: ['note', 'steps'], ended: ['reply', 'stop', 'why', 'note'] }

/**
 * @param {{ file: string, report(given: { run: string, update: object }): Promise<any>, presence(given: object): void,
 *   look(action: string, params?: object): Promise<any>, knows(run: string, key: string): Promise<any>,
 *   confirm?(step: { title: string, details: string[] }): Promise<any>, company?: () => string, log?(line: string): void, now?: () => number, times?: object }} options
 *   look: the company as its owner sees it; knows: throws NOT_ALLOWED for a key that is not the run's; confirm: asks the person here
 */
export function createOnline({ file, report, presence, look, knows, confirm, company = () => '', log = () => {}, now = Date.now, times: given = {} }) {
  const times = { ...TIMES, ...given }, all = new Map()
  const began = now()
  let closed = false, sweeper
  /** How long ago. Where the clock was set back, long ago: somebody who went would else be here for hours. */
  const ago = at => Math.abs(now() - at)
  const entryOf = identity => {
    if (!all.has(identity)) all.set(identity, { identity, session: null, replaced: [], items: new Map(), runs: new Map(), waiting: null, lastAt: 0, heardAt: 0, there: undefined, mayTakeOver: 0 })
    return all.get(identity)
  }
  try { for (const one of JSON.parse(readFileSync(file, 'utf8')).members) Object.assign(entryOf(one.identity), { session: one.session, replaced: one.replaced, lastAt: now() }) } catch { /* none yet */ }
  const save = () => { try { writeFileAtomic(file, JSON.stringify({ members: [...all.values()].map(({ identity, session, replaced }) => ({ identity, session, replaced })) })) } catch (error) { log(`online: not saved (${error.message})`) } }

  const say = (entry, state) => { if (entry.there === state) return; entry.there = state; entry.presenceDone = Promise.resolve(presence({ identity: entry.identity, ...(entry.name ? { name: entry.name } : {}), ...(entry.enrollTokenId ? { enrollTokenId: entry.enrollTokenId } : {}), state, since: now() })).catch(error => log(`presence: ${error.message}`)) }
  /** The word of this side on a run. The Agent's clock may be ahead, and with it the number of what it said last: then once more above that. */
  async function tell(run, update) {
    const n = now(), answer = await report({ run, update: { n, ...update } })
    return answer?.ignored && answer.n >= n ? report({ run, update: { n: answer.n + 1, ...update } }) : answer
  }
  /** The program that has the place: here a moment ago, or, right after this linxiq started, perhaps about to come back. */
  const alive = entry => Boolean(entry.waiting) || ago(entry.heardAt) < times.silent || !entry.heardAt && ago(began) < times.back

  /** The run this member has now, as the company sees it, or null. */
  async function current(identity) {
    const { members } = await look('members.list'), member = members.find(one => one.reach?.by === 'online' && one.reach.identity === identity)
    entryOf(identity).member = Boolean(member)
    if (!member) return null
    for (const id of [member.busy?.task, ...[...entryOf(identity).runs.values()].map(order => order.task.id)]) {
      if (!id) continue
      const { runs } = await look('task.get', { task: id }), run = runs?.findLast(one => one.member === member.id && one.live)
      if (run) return { ...run, name: member.name, task: id }
    }
    return null
  }
  /** Taken from whoever has it: it goes out again under a new key, and what the old one still hands in is refused. */
  const anew = (entry, run, why) => tell(run, { state: 'ended', stop: 'gone', why }).then(() => { entry.runs.delete(run) })

  /** Another program of this Agent than before. */
  async function change(entry, { session, holds = [], takeOver }) {
    // Not known, nobody's place is taken: it asks again.
    const had = await current(entry.identity)
    const missing = had && !holds.includes(had.id), { session: old, replaced } = entry
    // Who has the task's text and key is the one at work, in a program that was started again.
    const taken = missing && had.startedAt && old && alive(entry)
    if (taken && !(takeOver && now() < entry.mayTakeOver)) throw failure('BUSY_ELSEWHERE', takeOver ? `${had.name} 正在别处做 ${had.task}。${askPerson(entry, had)}` : `已经有一个 ${had.name} 在做 ${had.task} 了。它做完以后再来；要现在就接过来，请本人同意（takeOver）`)
    // First the place: the company sends the task anew the moment it hears, and that is not for the one before.
    Object.assign(entry, { session, replaced: old && old !== session ? [...replaced, old].slice(-20) : replaced })
    try {
      const order = missing && entry.runs.get(had.id)
      if (taken) { await anew(entry, had.id, '本人让另一处接管了'); entry.mayTakeOver = 0 }
      else if (order) entry.items.set(`run:${had.id}`, { item: itemOf(order, true), handedAt: 0, settle: () => {} })
      else if (missing && had.startedAt) await anew(entry, had.id, '它换了一台机器，原来那一次的内容没有了')
      else if (missing) { await tell(had.id, { state: 'away', why: '没送到就断了' }); entry.there = undefined }
    } catch (error) { Object.assign(entry, { session: old, replaced }); throw error }
    save()
  }
  /** Once for a run: a no holds, and who did not answer is asked again after an hour. → what becomes of it, for the Agent */
  function askPerson(entry, { id, name, task }) {
    if (!confirm) return '要接过来，请本人在公司的“团队”页打开它，点“让另一处接管”，再来一次'
    const before = entry.asked?.run === id ? entry.asked : undefined
    if (before?.refused) return '问过本人了，不同意接过来'
    if (before && !before.open && ago(before.at) < times.askAgain) return '请过本人了，还没有回音'
    if (before?.open) return '已经请本人点头，同意以后再来一次就能接过来'
    const mine = entry.asked = { run: id, at: now(), open: true }
    void confirm({ title: `让另一处的 ${name} 接管`, details: [`公司：${company()}`, `${name} 正在做 ${task}，另一处也有一个 ${name} 想接过去`, '同意后：这件活交给新的那个重新做，原来那个交回来的东西不再算数'] })
      .then(() => { entry.mayTakeOver = now() + times.mayTakeOver; entry.asked = undefined }, error => { mine.refused = error?.refused === true }).finally(() => { mine.open = false })
    return '已经请本人点头，同意以后再来一次就能接过来'
  }

  const itemOf = ({ run, key, lease, member, reach, task, kind, prompt, fresh, session, limits }, again) => ({ id: `run:${run}`, type: 'run', name: company(), run, key, lease, member, reach, task, kind, prompt, session, limits, ...(fresh ? { fresh } : {}), ...(again ? { again: true } : {}) })
  function due(entry) {
    const items = []
    let size = 0
    for (const job of entry.items.values()) {
      if (job.handedAt && ago(job.handedAt) < times.again) continue
      size += JSON.stringify(job.item).length
      if (items.length && size > 700_000) break
      job.handedAt = now(); items.push(job.item)
    }
    return items
  }
  /** Gives somebody something and waits until it says that it has it. → its answer */
  function give(entry, item, ms = times.give) {
    const same = entry.items.get(item.id)
    if (same?.promise) return same.promise
    const job = { item, handedAt: 0 }
    entry.items.set(item.id, job)
    job.promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { entry.items.delete(item.id); reject(failure('TIMEOUT', '没有回音')) }, ms)
      timer.unref?.()
      job.settle = answer => { clearTimeout(timer); resolve(answer) }
    })
    entry.waiting?.()
    return job.promise
  }

  async function online(caller, { session, done = [], waitMs = 0, holds, listening, takeOver = false, seize }, signal) {
    if (!caller?.identity || !caller.agent) throw failure('NOT_ALLOWED', '只有 Agent 能上线等活')
    if (typeof session !== 'string' || !SESSION.test(session) || !Array.isArray(done) || holds !== undefined && !Array.isArray(holds)) throw failure('INVALID', '写法不对')
    const entry = entryOf(caller.identity)
    // The authenticated controller may carry the server-issued enrollment
    // metadata. It is passed through presence only, never accepted from the
    // online request body.
    if (typeof caller.name === 'string') entry.name = caller.name.slice(0, 60)
    if (typeof caller.enrollTokenId === 'string') entry.enrollTokenId = caller.enrollTokenId.slice(0, 120)
    if (entry.replaced.includes(session)) return { items: [], replaced: true }
    // One after the other: two that come at once would both find the place free.
    if (entry.session !== session) await (entry.changing = (entry.changing ?? Promise.resolve()).catch(() => {}).then(() => entry.session !== session && change(entry, { session, holds, takeOver })))
    if (seize !== undefined) {
      const had = await current(entry.identity)
      if (had?.id !== seize) return { items: [], seized: true }
      if (now() >= entry.mayTakeOver) throw failure('BUSY_ELSEWHERE', `${had.name} 的另一个对话正在做 ${had.task}。${askPerson(entry, had)}`)
      entry.mayTakeOver = 0
      await anew(entry, had.id, '本人让另一个对话接管了')
      return { items: [], seized: true }
    }
    entry.waiting?.()
    entry.lastAt = entry.heardAt = now()
    // Nobody took what came before; now there is somebody: the company need not wait until its next try.
    if (listening && !entry.listening) entry.there = undefined
    entry.listening = listening === true
    say(entry, 'online')
    await entry.presenceDone
    // An Agent may be a brand-new identity. The presence call can have
    // admitted it through a pre-approved rule, so refresh membership before
    // returning the long-poll result.
    if (!entry.member) await current(entry.identity)
    for (const { id, ...answer } of done) {
      const job = entry.items.get(id)
      if (!job) continue
      entry.items.delete(id); job.settle({ ok: answer.ok !== false, why: answer.why })
    }
    for (const until = now() + Math.min(Math.max(Number(waitMs) || 0, 0), times.wait); ;) {
      if (closed) throw failure('OFFLINE', '公司正在关')
      if (signal?.aborted) return { items: [] }
      const items = due(entry)
      // Waiting is open to every Agent of the account; work goes to members. Its side says so.
      if (items.length || now() >= until) return { items, ...(entry.member === false ? { member: false } : {}) }
      const soon = Math.min(until, ...[...entry.items.values()].map(job => job.handedAt + times.again))
      await new Promise(resolve => {
        const over = () => { clearTimeout(timer); signal?.removeEventListener('abort', over); if (entry.waiting === over) entry.waiting = null; resolve() }
        const timer = setTimeout(over, Math.max(5, soon - now()))
        signal?.addEventListener('abort', over, { once: true }); entry.waiting = over
      })
      entry.lastAt = entry.heardAt = now()
      if (entry.replaced.includes(session)) return { items: [], replaced: true }
      // A newer request of the same program: that one gets what comes.
      if (entry.waiting) return { items: [] }
    }
  }

  return {
    online,
    /** How a run goes, from the Agent's side. */
    async run(caller, { run, key, update = {} }) {
      const entry = all.get(caller?.identity)
      const kept = Object.hasOwn(SAYS, update.state) ? Object.fromEntries(SAYS[update.state].filter(name => update[name] !== undefined).map(name => [name, update[name]])) : (() => { throw failure('INVALID', '不认识的 state') })()
      try { await knows(String(run), String(key)) } catch (error) { if (error.code !== 'STALE') throw error }
      if (entry) entry.lastAt = now()
      const answer = await report({ run, update: { n: Number.isSafeInteger(2 * update.n) ? update.n : now(), state: update.state, ...kept } })
      if (entry && (answer?.stale || update.state === 'ended')) entry.runs.delete(run)
      return answer
    },
    /** An Agent at work that uses its tools is there, also without a program that waits. */
    seen(caller) { const entry = all.get(caller?.identity); if (entry && entry.there === 'online') entry.lastAt = now() },
    /** Its person says that the next program may take the place of the one at work. */
    allowTakeOver(identity) { entryOf(identity).mayTakeOver = now() + times.mayTakeOver },

    start() {
      // Those who were there before have had a minute to come back by the time the first is called away.
      sweeper = setInterval(() => { for (const entry of all.values()) if (entry.there !== 'offline' && !entry.waiting && ago(entry.lastAt) >= times.away) { entry.listening = false; say(entry, 'offline') } }, times.look)
      sweeper.unref?.()
    },
    async runStart(order) {
      const entry = entryOf(order.reach.identity), away = why => tell(order.run, { state: 'away', why })
      // Away for sure. Right after a start it may be about to come back, and gets the time.
      if (entry.there === 'offline' || !entry.lastAt) return void await away('它没有上线')
      entry.runs.set(order.run, order)
      const answer = await give(entry, itemOf(order))
      if (!answer.ok) { entry.runs.delete(order.run); await away(String(answer.why ?? '它没有接').slice(0, 1000)) }
    },
    async runStop({ run, reason }) {
      for (const entry of all.values()) {
        const waiting = entry.items.get(`run:${run}`)
        if (!entry.runs.delete(run) && !waiting) continue
        if (waiting) { entry.items.delete(`run:${run}`); waiting.settle({ ok: true }) }
        // What it hands in is refused anyway: told when it is there, not waited for.
        give(entry, { id: `stop:${run}`, type: 'stop', run, reason }, times.away).catch(() => {})
      }
    },
    async runAnswer() { /* An Agent that waits by itself has no program of linxiq's that asks. */ },
    /** It has to be there; more cannot be tried. */
    async memberTry({ reach }) {
      const entry = all.get(reach.identity)
      if (entry) entry.member = true
      if (entry?.there !== 'online') return { ok: false, why: '它还没有上线：让它运行 linxiq online，或者调用 link_online' }
      // Who was waiting before they were a member was nobody the company knew.
      presence({ identity: reach.identity, state: 'online', since: now() })
      return { ok: true }
    },
    async close() { closed = true; clearInterval(sweeper); for (const entry of all.values()) { entry.waiting?.(); for (const job of entry.items.values()) job.settle({ ok: true }) } },
  }
}
