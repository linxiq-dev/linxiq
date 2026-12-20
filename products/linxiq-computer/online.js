/**
 * Being online (上线): an Agent that nobody can start waits here for work from its companies (linxiq-remote
 * docs/ai-team/design.md 7). Two programs:
 *
 *   the desk     one for each Agent's sign-in on a computer, in the background (`linxiq online --desk`): holds the open
 *                connection to every company, takes what comes, and keeps it until a conversation of the Agent has it.
 *                It goes on while somebody works, so that a long task does not look like an Agent that went away, and ends
 *                a minute after there is nobody left. Installed (`--install`) it stays, and comes back with its computer.
 *   who waits    `linxiq online`, a command that ends when work arrives, or the tool link_online (company-tool.js): they ask
 *                the desk over its pipe and cost nothing meanwhile. One that is cut off asks again; nothing is lost by it.
 *
 * One conversation of the Agent has the work at a time. The one that got it says so when it comes back (`after`: the run); to
 * any other the place is taken, as long as the company has not heard how it went.
 *
 *   <agent home>/online/   work.json   what was taken up and by whom
 *                          wake        what nobody has yet, a line each: "LX-20 <run>"; all a platform's hook has to look at
 *                          told, hook  what the hook has said; when it last looked
 *                          beat        touched while the desk lives
 *                          installed.json, up.sh   stays here, and how it is put up again on a new computer
 */
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { createCompanyWork } from '../../core/sdk/device/company-work.js'
import { askPipe, isServed, pipePath, servePipe } from './agent-runtime/pipe.js'

export const TIMES = { idle: 60_000, beat: 30_000, stale: 150_000, places: 5 * 60_000, heard: 3_000, forgotten: 3 * 60 * 60_000, keep: 2 * 24 * 60 * 60_000, seize: 15_000, retry: 5_000 }
const failure = (code, message) => Object.assign(new Error(message), { code })
const pause = (ms, signal) => new Promise(resolve => { const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }, timer = setTimeout(done, ms); if (signal?.aborted) done(); else signal?.addEventListener('abort', done, { once: true }) })
const WORD = /^[\w-]{1,100}$/
const folderOf = home => join(home, 'online')
const readJson = (file, otherwise) => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return otherwise } }
const touch = file => { try { const at = new Date(); utimesSync(file, at, at) } catch { try { closeSync(openSync(file, 'a', 0o600)) } catch { /* read only: then nobody learns of it */ } } }
/** A clock that was set back makes nothing fresh. */
const ageOf = file => { try { return Math.abs(Date.now() - statSync(file).mtimeMs) } catch { return Infinity } }

/**
 * The desk. places(): where work comes from: [{ id, company?, name?, ask(body, signal) }], ask as company-work.js wants it (a
 * computer with one company, or all that are hosted); look(one): how a task stands, asked with the run's own key; keep: a
 * request for a company that cannot be reached, stored and sent later; stored(): how many of those there are.
 * @param {{ home: string, places(): Promise<object[]>, look(run: { company, run, key, task }): Promise<any>, stay?: boolean, version?: string,
 *   keep?(company: string, request: object): Promise<any>, stored?(): number, proxy?: boolean, onEnd?(): void, log?(line: string): void, now?: () => number, times?: object }} options
 */
export async function openDesk({ home, places, look, keep, stored = () => 0, stay = false, version = 'dev', proxy = false, onEnd = () => {}, log = () => {}, now = Date.now, times: given = {} }) {
  const times = { ...TIMES, ...given }, folder = folderOf(home), closing = new AbortController()
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  /** run → { run, key, place, company, name, task: { id, title }, kind, text, at, state: 'waiting' | 'taken' | 'over', by?, takenAt?, reminded?, stopped?, unsaid?: why it ended, until the company has heard that, queued? } */
  const saved = readJson(join(folder, 'work.json'), { runs: [] })
  const deskId = typeof saved.deskId === 'string' && WORD.test(saved.deskId) ? saved.deskId : randomUUID()
  const runs = new Map((saved.runs ?? []).map(one => [one.run, one]))
  const lines = new Map()       // place → { work, ask, ok, refused }
  let waiter, placesAt = 0, finding, last = now(), trouble

  function save() {
    for (const [id, one] of runs) if (one.at < now() - times.keep) runs.delete(id)
    const open = [...runs.values()].filter(one => one.state === 'waiting')
    writeFileAtomic(join(folder, 'work.json'), JSON.stringify({ deskId, runs: [...runs.values()] }))
    writeFileAtomic(join(folder, 'wake'), open.map(one => `${one.task.id} ${one.run}\n`).join(''))
  }
  /** On a full disk work goes on from memory; only what comes new is not taken up then (take). */
  const keepUp = () => { try { save() } catch (error) { log(`online: not saved: ${error.message}`) } }
  const over = (one, why) => { one.state = 'over'; if (why) one.stopped = why; one.text = undefined; keepUp() }
  const taken = () => [...runs.values()].filter(one => one.state === 'taken')
  /** Where its company is by now: it may have moved since it gave this out, to our hosting (one line for all there) or home. */
  const lineOf = one => lines.get(one.place) ?? lines.get(one.company) ?? lines.get('hosted')
  const tell = (one, update) => lineOf(one)?.work.report({ company: one.company, run: one.run, key: one.key }, update, { signal: closing.signal }) ?? Promise.reject(failure('OFFLINE', '这家公司现在够不着'))

  /** Its own as the company sees it: also what is over here and the company has not heard that yet. */
  const holds = one => one.state !== 'over' || Boolean(one.unsaid) || Boolean(one.queued) && stored() > 0
  const sayEnded = one => { void tell(one, { state: 'ended', stop: 'end', why: one.unsaid }).then(() => { one.unsaid = undefined; keepUp() }, () => {}) }

  // ── The companies ──────────────────────────────────────────────────────────────────────────────────────────────

  async function take(place, item) {
    if (item.type === 'stop') {
      const one = runs.get(item.run)
      if (one && one.state !== 'over') over(one, one.state === 'taken' ? item.reason || '这件活收回了' : undefined)
      return {}
    }
    if (item.type === 'try') return {}
    if (item.type !== 'run') return { ok: false, why: '这种东西它接不了' }
    // They go into a command line and into the text the Agent reads.
    if (![item.run, item.key, item.task?.id].every(word => WORD.test(word))) return { ok: false, why: '写法不对' }
    const known = runs.get(item.run)
    if (known?.unsaid) sayEnded(known)
    if (known?.state === 'taken') void tell(known, { state: 'alive' }).catch(() => {})
    if (known) return {}
    // A run of before this computer was there, of which the company has only the number left: it comes again, whole.
    if (!item.prompt && !item.fresh) { void lines.get(place.id)?.work.report({ company: item.company ?? place.company, run: item.run, key: item.key }, { state: 'ended', stop: 'gone', why: '它换了一台机器，原来那一次的内容没有了' }).catch(() => {}); return {} }
    runs.set(item.run, { run: item.run, key: item.key, place: place.id, company: item.company ?? place.company, name: item.name ?? place.name, task: { id: item.task.id, title: item.task.title }, kind: item.kind, text: item.fresh ?? item.prompt, at: now(), state: 'waiting' })
    try { save() } catch (error) { runs.delete(item.run); throw failure('DISK', `它那台电脑存不下来：${error.message}`) }
    void handOut()
    return {}
  }

  /** Who the companies are, now and every few minutes: each new place gets a line. */
  const find = () => finding ??= places().then(all => {
    placesAt = now(); trouble = undefined
    for (const [id, line] of lines) if (!all.some(place => place.id === id)) { lines.delete(id); void line.work.stop() }
    for (const place of all) if (!lines.has(place.id)) connect(place)
  }, error => { trouble = error; log(`online: ${error.message}`) }).finally(() => { finding = undefined })
  function connect(place) {
    const line = { place }
    const work = createCompanyWork({ pause: times.retry, log: text => log(`online: ${text}`), take: item => take(place, item),
      onReplaced: () => {
        // Another computer of this Agent has its place now. It is not taken back by itself: the last one wins, and stays.
        if (lines.get(place.id) === line) { line.replaced = true; waiter?.settle({ replaced: true }) }
      },
      takeOver: () => waiter?.takeOver === true,
      ask: async (body, signal) => {
        if (body.op !== 'wait') return place.ask(body, signal)
        for (;;) {
          const cut = line.cut = new AbortController(), from = now()
          try {
            const answer = await place.ask({ ...body, ...(place.plugin && { deskId }), holds: [...runs.values()].filter(holds).map(one => one.run), listening: Boolean(waiter) || ageOf(join(folder, 'hook')) < times.stale }, AbortSignal.any([signal, cut.signal]))
            line.ok = true; line.member = answer.member !== false; line.why = line.refused = line.refusedAt = undefined
            // Nothing comes: its company may have gone from our hosting, where the wait for all that are there goes on.
            if (place.id === 'hosted' && !answer.items?.length && now() - placesAt > 4 * times.retry) void find()
            // A company that does not let it wait (it is just closing) is not asked all the time.
            if (!answer.items?.length && !answer.replaced && now() - from < 50 && !signal.aborted && !cut.signal.aborted) await pause(Math.min(1000, times.retry), signal)
            return answer
          } catch (error) {
            if (cut.signal.aborted && !signal.aborted) continue
            if (!signal.aborted) {
              line.ok = false; line.why = error.message
              // It may have gone elsewhere: where the companies are is asked anew, not only every few minutes.
              if (now() - placesAt > times.retry) void find()
              if (error.code === 'BUSY_ELSEWHERE') {
                // Hosted, it takes a quarter of a minute until a program that was started again gets its own place back.
                line.refusedAt ??= now()
                if (place.id !== 'hosted' || now() - line.refusedAt > 20_000) { line.refused = error.message; waiter?.refused(error.message) }
              }
            }
            throw error
          }
        }
      } })
    lines.set(place.id, Object.assign(line, { work: work.start() }))
    // That somebody is at it may not have been heard before this program ended.
    for (const one of taken()) if (one.place === place.id) void tell(one, { state: 'alive' }).then(answer => { if (answer?.stale && one.state === 'taken') over(one, '这件活收回了') }, () => {})
    for (const one of runs.values()) if (one.place === place.id && one.unsaid) sayEnded(one)
  }

  // ── The conversations ──────────────────────────────────────────────────────────────────────────────────────────

  const shown = one => ({ run: one.run, key: one.key, company: one.company, name: one.name, task: one.task, text: one.text, by: one.by })
  let giving
  /** What waits goes to who waits, once the company knows: what it gave to somebody else meanwhile is not handed out. */
  const handOut = () => giving ??= (async () => {
    while (waiter && !closing.signal.aborted) {
      const one = [...runs.values()].find(run => run.state === 'waiting'), to = waiter
      if (!one) return
      let answer
      if (lineOf(one)?.place.plugin) {
        // A plugin run was accepted when it was claimed. Confirm the current lease
        // before giving the key out, including after a desk restart or handover.
        const stop = AbortSignal.any([closing.signal, AbortSignal.timeout(times.heard)])
        try {
          const found = await look(one, stop)
          if (found.task?.state !== 'working') answer = { stale: true }
        } catch (error) {
          if (['STALE', 'NOT_ALLOWED', 'NOT_FOUND'].includes(error.code)) answer = { stale: true }
          else { await pause(times.retry, closing.signal); continue }
        }
      } else answer = await Promise.race([tell(one, { state: 'accepted' }).catch(() => undefined), pause(times.heard)])
      if (answer?.stale) { over(one); continue }
      if (waiter !== to || one.state !== 'waiting') continue
      Object.assign(one, { state: 'taken', by: to.conversation, takenAt: now() })
      keepUp(); to.settle({ work: shown(one) })
    }
  })().catch(error => log(`online: ${error.stack ?? error}`)).finally(() => {
    giving = undefined
    // Somebody came, or something, while the last round ended.
    if (waiter && !closing.signal.aborted && [...runs.values()].some(run => run.state === 'waiting')) void handOut()
  })

  /** What somebody has, and the company no longer waits for. It may have been handed in from anywhere. */
  async function settled(one) {
    if (now() - one.takenAt > times.forgotten) return true
    let found
    try { found = await look(one) } catch (error) { return ['STALE', 'NOT_ALLOWED', 'NOT_FOUND'].includes(error.code) }
    return one.kind === 'check' ? found.task.state !== 'checking' && !found.cards?.some(card => card.state === 'open') : !['sent', 'working'].includes(found.task.state)
  }

  async function wait({ conversation, after, takeOver = false, waitMs, since }, signal) {
    const until = waitMs === undefined ? Infinity : now() + waitMs
    if (!lines.size || now() - placesAt > 30_000 || [...lines.values()].some(line => line.replaced)) {
      for (const [id, line] of lines) if (line.replaced) lines.delete(id)
      await find()
    }
    if (!lines.size) { if (trouble) throw trouble; return { none: true } }
    for (const one of taken()) {
      if (await settled(one)) { over(one); continue }
      const afterMine = after === one.run && (!lineOf(one)?.place.plugin || one.by === conversation)
      if (afterMine || conversation !== undefined && one.by === conversation) {
        // It comes for more and has not handed this in: told so once; then the company sends it again, saying what is missing.
        // Without the run it may never have seen it: an app that gives a call up loses the answer. Then it gets all of it.
        if (!one.reminded) { one.reminded = now(); one.by = conversation ?? one.by; keepUp(); return { remind: shown(one), ...(after === one.run ? {} : { whole: true }) } }
        one.unsaid = '没有交就又来接活了'; over(one); sayEnded(one)
        continue
      }
      const busy = { task: one.task, name: one.name, run: one.run, at: one.takenAt }
      if (!takeOver) return { busy }
      // Only with the person's word, which the company asks for.
      for (;;) {
        try {
          const { needsReview } = await seize(one, signal)
          over(one, '旧轮次已失效，不要再做或交付')
          if (needsReview) return { busy: { ...busy, why: '旧轮次已失效；有对外操作结果不明，先由本人在任务页核对' } }
          break
        } catch (error) {
          if (error.code !== 'BUSY_ELSEWHERE') throw error
          if (now() + times.seize > until || signal?.aborted) return { busy: { ...busy, why: error.message } }
          await pause(times.seize, signal)
          if (signal?.aborted) return { gone: true }
        }
      }
    }
    if (signal?.aborted) return { gone: true }
    // The latest to come waits: one that only asks again, its desk having been started anew, is not that.
    if (waiter?.since > since) return { replaced: true, here: true }
    waiter?.settle({ replaced: true, here: true })
    const refused = [...lines.values()].map(line => line.refused).find(Boolean)
    if (refused && !takeOver) return { busy: { why: refused } }
    const answer = await new Promise(resolve => {
      const settle = value => { if (waiter !== mine) return; clearTimeout(timer); signal?.removeEventListener('abort', gone); waiter = undefined; last = now(); resolve(value) }
      const gone = () => settle({ gone: true }), mine = { conversation, since, takeOver, settle, refused(why) { if (!takeOver) settle({ busy: { why } }) } }
      const timer = until === Infinity ? undefined : setTimeout(settle, Math.max(0, until - now()), { again: true })
      waiter = mine
      signal?.addEventListener('abort', gone, { once: true })
      // The companies hear at once that somebody listens (again).
      for (const line of lines.values()) if (line.ok) line.cut?.abort()
      void handOut()
    })
    return answer
  }
  async function seize(one, signal) {
    const { place, work } = lineOf(one) ?? (() => { throw failure('OFFLINE', '这家公司现在够不着') })()
    const answer = await place.ask({ op: 'wait', session: work.session, waitMs: 0, seize: one.run,
      ...(place.plugin && { deskId, task: one.task.id }) }, signal)
    if (!answer.seized) throw failure('BUSY_ELSEWHERE', `要接过来，请本人在公司页面确认 ${one.task.id}`)
    return answer
  }

  /** Only looking does not keep it here. */
  const LOOKS = new Set(['hello', 'work', 'news'])
  const actions = {
    wait,
    hello: () => ({ version, pid: process.pid, stay, proxy, reached: placesAt > 0, online: [...lines.values()].some(line => line.ok), waiting: Boolean(waiter), places: [...lines.values()].map(({ place, ok, replaced, member, why }) => ({ id: place.id, name: place.name, ok: ok === true, ...(member === false ? { member } : {}), ...(why ? { why } : {}), ...(replaced ? { replaced } : {}) })), ...(trouble ? { why: trouble.message } : {}) }),
    store: ({ company, request }) => keep(company, request),
    /** It was handed in here: the company need not be asked. `queued`: what was handed in is stored until the company is back. */
    over({ run, queued }) { const one = runs.get(run); if (one?.state === 'taken') { if (queued) one.queued = true; over(one) } return {} },
    work: () => ({ taken: taken().map(shown), waiting: [...runs.values()].filter(one => one.state === 'waiting').map(({ task, name }) => ({ task, name })) }),
    /** For the end of another tool's answer: what waits, and what is not to be done any more (said once; `by`: to that conversation). */
    news({ by } = {}) {
      const stopped = [...runs.values()].filter(one => one.stopped && !one.told && (by === undefined || one.by === undefined || one.by === by))
      if (stopped.length) { for (const one of stopped) one.told = true; keepUp() }
      return { waiting: [...runs.values()].filter(one => one.state === 'waiting').map(one => one.task.id), stopped: stopped.map(one => ({ task: one.task.id, why: one.stopped })) }
    },
    /** Another program takes its place: a newer version, or one that has the way out this one lacks. */
    quit() { setImmediate(() => void close()); return { quitting: true } },
  }
  const path = pipePath(folder, 'desk')
  const server = await servePipe(path, (method, params, signal) => { if (!LOOKS.has(method)) last = now(); return Object.hasOwn(actions, method) ? actions[method](params, signal) : Promise.reject(failure('INVALID', `Unknown request ${String(method).slice(0, 40)}`)) })

  let ended
  const done = new Promise(resolve => { ended = resolve })
  async function close() {
    if (closing.signal.aborted) return done
    closing.abort(); clearInterval(beat); server.close()
    waiter?.settle({ restart: true })
    await Promise.race([Promise.all([...lines.values()].map(line => line.work.stop())), pause(2000)])
    try { rmSync(join(folder, 'beat'), { force: true }) } catch { /* read only: it grows old by itself */ }
    ended(); onEnd()
    return done
  }
  const alive = () => {
    touch(join(folder, 'beat'))
    if (now() - placesAt > times.places) void find()
    const atWork = [...runs.values()].some(one => one.state === 'waiting' && now() - one.at < times.forgotten || one.state === 'taken' && now() - one.takenAt < times.forgotten)
    if (!stay && !waiter && !atWork && !stored() && now() - last > times.idle && ageOf(join(folder, 'hook')) > times.stale) void close()
  }
  const beat = setInterval(alive, times.beat)
  touch(join(folder, 'beat')); keepUp()
  void find().then(handOut)
  return { path, close, done, actions }
}

/**
 * Asking the desk, which is started when it is not there (start: a process of its own; here: in this one, where nothing
 * started outlives its parent). It asks again when the desk went away under it.
 * A desk of another version, or one that does not get out where this program would (its service has no proxy), gives way.
 * @param {{ home: string, start?(): void, here?(): Promise<{ close(): Promise<void> }>, version?: string, proxy?: boolean, startMs?: number }} options
 */
export function deskClient({ home, start, here, version, proxy = false, startMs = 15_000 }) {
  const path = pipePath(folderOf(home), 'desk')
  let own, starting, looked = false
  const ask = (method, params, signal) => askPipe(path, method, params, signal)
  const ensure = () => starting ??= (async () => {
    if (await isServed(path)) {
      if (looked || !version) return
      looked = true
      const there = await ask('hello', {}, AbortSignal.timeout(5000)).catch(() => undefined)
      if (!there || there.version === version && (there.reached || there.proxy || !proxy)) return
      await ask('quit').catch(() => {})
      for (let tries = 0; tries < 30 && await isServed(path); tries++) await pause(100)
    }
    if (start) {
      start()
      for (const until = Date.now() + startMs; Date.now() < until; await pause(100)) if (await isServed(path)) return
    }
    if (!here) throw failure('DESK_START', '等活的程序没有启动起来')
    try { own = await here() } catch (error) { if (error.code !== 'EADDRINUSE') throw error }
  })().finally(() => { starting = undefined })
  return {
    /** Nothing is started for it: undefined while there is no desk. */
    peek: (method, params) => ask(method, params, AbortSignal.timeout(2000)).catch(() => undefined),
    ask,
    async wait(params, signal) {
      const since = Date.now()
      for (let cut = 0; ;) {
        if (signal?.aborted) return { gone: true }
        const from = Date.now()
        try {
          await ensure()
          const answer = await ask('wait', { ...params, since }, signal)
          if (!answer.restart) return answer
        } catch (error) {
          if (signal?.aborted) return { gone: true }
          if (error.code !== 'KEEPER_GONE') throw error
          if (Date.now() - from < 5000 && ++cut > 5) throw failure('DESK_START', '等活的程序一启动就停，没法等。看看 linxiq online --status')
        }
        await pause(200, signal)
      }
    },
    /** For the desk to deliver once the company is back. */
    async store(company, request) { await ensure(); return ask('store', { company, request }, AbortSignal.timeout(60_000)) },
    async close() { await own?.close() },
  }
}

/** `--once`, for a platform that looks every few seconds: only files here. → what nobody has been told of, or [] */
export function lookOnce(home) {
  const folder = folderOf(home), lines = file => { try { return readFileSync(join(folder, file), 'utf8').split('\n').filter(Boolean) } catch { return [] } }
  touch(join(folder, 'hook'))
  const told = new Set(lines('told')), fresh = lines('wake').filter(line => !told.has(line))
  if (fresh.length) appendFileSync(join(folder, 'told'), fresh.join('\n') + '\n', { mode: 0o600 })
  return fresh.map(line => line.split(' ')[0])
}
/** Should be here and is not: the computer was replaced, or the desk was killed. */
export const isMissing = home => Boolean(readJson(join(folderOf(home), 'installed.json'))) && ageOf(join(folderOf(home), 'beat')) > TIMES.stale

const quote = text => `'${String(text).replaceAll("'", `'\\''`)}'`
/** The same as `--once` in a few lines of shell, without starting a program of linxiq's: for a hook that runs every few seconds. */
export function hookScript({ home, command, name }) {
  return `#!/bin/sh
# 灵栖：有活时叫醒 ${name}。只看本机的文件，不联网。没有活输出 silent，有活输出 wake 和活的编号，同一件只说一次。
d=${quote(folderOf(home))}
[ -d "$d" ] || { echo silent; exit 0; }
: > "$d/hook"; touch "$d/told" "$d/wake"
# 等活的程序不在了（电脑换新、被清理）：在后台拉起来，它自己登录、上线、补收攒着的活。
[ -n "$(find "$d/beat" -mmin -3 2>/dev/null)" ] || (${command} online --up --as ${name} >/dev/null 2>&1 &)
new=$(grep -vxF -f "$d/told" "$d/wake")
[ -n "$new" ] || { echo silent; exit 0; }
printf '%s\\n' "$new" >> "$d/told"
echo "wake $(printf '%s\\n' "$new" | cut -d' ' -f1 | paste -sd' ' -)"
`
}

// ── Staying ────────────────────────────────────────────────────────────────────────────────────────────────────────

const unitName = name => `linxiq-online-${name}.service`
/** What keeps the desk running on a Linux computer, and puts itself up again on a new one that has the same home. */
export function unitText({ name, node, script, baseHome, user }) {
  const word = value => /[\s"'\\%$]/.test(value) ? `"${value.replace(/(["\\])/g, '\\$1').replaceAll('%', '%%').replaceAll('$', '$$$$')}"` : value
  return ['[Unit]', `Description=linxiq (灵栖): ${name} waits for work`, 'Wants=network-online.target', 'After=network-online.target', 'StartLimitIntervalSec=0', '',
    '[Service]', ...(user ? [`User=${user}`] : []), `Environment=${word(`LINXIQ_HOME=${baseHome}`)}`, `ExecStart=${word(node)} ${word(script)} online --desk --stay --as ${name}`, 'Restart=always', 'RestartSec=5', '',
    '[Install]', `WantedBy=${user ? 'multi-user.target' : 'default.target'}`, ''].join('\n')
}
/**
 * run(command, args, input?) → { code, out }. Resolves how it stays: 'system' (systemd, also before anybody signs in), 'user', or
 * 'process' where nothing on this computer keeps services: it is then put up again by whatever of linxiq runs here next.
 */
export async function installDesk({ home, baseHome, name, node, script, user, userHome, isRoot, run, start }) {
  const folder = folderOf(home), unit = unitName(name), write = text => `cat > "$1.part" && mv "$1.part" "$1"`
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  let how = 'process'
  if ((await run('systemctl', ['--version'])).code === 0) {
    const root = isRoot ? [] : (await run('sudo', ['-n', 'true'])).code === 0 ? ['sudo', '-n'] : null
    const as = (args, input) => run(...(root?.length ? [root[0], [...root.slice(1), ...args]] : [args[0], args.slice(1)]), input)
    if (root) {
      const file = `/etc/systemd/system/${unit}`
      if ((await as(['sh', '-c', write(), 'sh', file], unitText({ name, node, script, baseHome, user }))).code === 0 && (await as(['systemctl', 'daemon-reload'])).code === 0 && (await as(['systemctl', 'enable', '--now', unit])).code === 0) how = 'system'
    }
    if (how === 'process') {
      const at = join(userHome, '.config/systemd/user')
      mkdirSync(at, { recursive: true }); writeFileAtomic(join(at, unit), unitText({ name, node, script, baseHome }), 0o644)
      if ((await run('systemctl', ['--user', 'daemon-reload'])).code === 0 && (await run('systemctl', ['--user', 'enable', '--now', unit])).code === 0) { how = 'user'; await run('loginctl', ['enable-linger', user]) }
    }
  }
  writeFileAtomic(join(folder, 'installed.json'), JSON.stringify({ how, node, script, at: new Date().toISOString() }) + '\n')
  writeFileAtomic(join(folder, 'up.sh'), `#!/bin/sh\n# 灵栖：换了新电脑以后，把 ${name} 的等活程序重新装好、上线。登录沿用这个文件夹里的，不用人点。\nLINXIQ_HOME=${quote(baseHome)} exec ${quote(node)} ${quote(script)} online --install --as ${name}\n`, 0o700)
  if (how === 'process') start()
  return { how, up: join(folder, 'up.sh') }
}
export async function uninstallDesk({ home, name, userHome, isRoot, run }) {
  const unit = unitName(name), sudo = isRoot ? [] : ['sudo', '-n']
  const as = (...args) => run(...(sudo.length ? ['sudo', ['-n', ...args]] : [args[0], args.slice(1)]))
  const { how } = readJson(join(folderOf(home), 'installed.json'), {})
  rmSync(join(folderOf(home), 'installed.json'), { force: true }); rmSync(join(folderOf(home), 'up.sh'), { force: true })
  if (how === 'system') { await as('systemctl', 'disable', '--now', unit); await as('rm', '-f', `/etc/systemd/system/${unit}`); await as('systemctl', 'daemon-reload') }
  if (how === 'user') { await run('systemctl', ['--user', 'disable', '--now', unit]); rmSync(join(userHome, '.config/systemd/user', unit), { force: true }) }
  await askPipe(pipePath(folderOf(home), 'desk'), 'quit').catch(() => {})
  return { how }
}
