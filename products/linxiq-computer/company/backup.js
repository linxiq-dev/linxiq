/**
 * The AI companies that live on this computer, and the backups it keeps for those on the owner's other computers
 * (linxiq-remote docs/ai-team/design.md 8). What a backup is, how a company comes back and how it moves is shared code
 * (core/sdk/company-backup); this gives it linxiq's means: the Server with this computer's sign-in, the vault, the link
 * to the other computers.
 *
 *   <home>/companies/<account>/<company>/   a company here, and where it stands (home.js)
 *   <home>/companies/<account>/here.json    what the Server calls this computer, and where else each company is copied to
 *   <home>/company-copies/<account>/        sealed copies kept here for the others
 *
 * The pages, the command line and link.company call the same functions: status, backup, keepOn, restore, move, cancel,
 * confirm. Who may call them is for those to see to (control.js, main.mjs).
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createCopies, problem, serverPort, webRequest } from '../../../core/sdk/company-backup/files.js'
import { createHome, samePlace } from '../../../core/sdk/company-backup/home.js'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { createKeysHere } from './backup-keys.js'
import { createSigner } from './sign.js'

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
/** One piece over the link: well below what one message may carry, in base64. */
const PIECE = 512 * 1024, ASK_MS = 60_000
const scopeOf = who => createHash('sha256').update(JSON.stringify(who)).digest('hex').slice(0, 20)

/**
 * @param {{ home: string, account: () => [string, string] | null, origin: () => string, auth: (method: string, url: string) => Promise<object>,
 *   name: () => string, vault: () => object, keeper: object, mail: (id: string, key: Buffer, epoch: number) => Promise<{ key: string, proof: string }>,
 *   computers: () => Promise<Array<{ deviceId: string, name: string, online?: boolean, self?: boolean }>>,
 *   ask: (deviceId: string, params: object) => Promise<any>, host?: (id: string) => object, open?: Function, notify?: (title: string, text: string) => void,
 *   onState?: (id: string) => void, log?: (line: string) => void, times?: object }} options
 *   account: the Server and the account signed in to, or null; computers: the person's own ones with linxiq;
 *   ask: link.company on one of them; host: what each company's core needs outside (design.md 4); open: see home.js
 */
export function createKeeping({ home, account, origin, auth, name, vault, keeper, mail, computers, ask, host = () => ({}), open, notify = () => {}, onState = () => {}, log = () => {}, times = {} }) {
  const request = webRequest({ origin, auth }), server = serverPort(request), told = new Map()
  let opened = null, starting = null, closing = Promise.resolve()
  /** Moves the page watches: job → { company, error?, done? }; and whoever waits for the next step of one. */
  const jobs = new Map(), waiting = new Set()

  /** Everything of the account signed in now; another account's is closed first. */
  async function here() {
    const who = account()
    if (!who) throw problem('AUTH_REQUIRED', '先登录灵栖')
    const scope = scopeOf(who)
    if (opened?.scope === scope) return opened
    await close()
    if (opened?.scope === scope) return opened      // somebody else asked at the same time
    const folder = join(home, 'companies', scope), notes = join(folder, 'here.json')
    let noted = { version: 1, device: null, copies: {} }
    try { noted = { ...noted, ...JSON.parse(readFileSync(notes, 'utf8')) } } catch { /* the first time */ }
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    opened = { scope, folder, noted, homes: new Map(), save: next => { writeFileAtomic(notes, JSON.stringify(next)); opened.noted = next },
      copies: createCopies({ folder: join(home, 'company-copies', scope) }),
      keys: createKeysHere({ folder, vault, keeper, vaultVersion: async () => (await request('GET', '/api/v1/device/vault')).keyVersion }),
      signer: createSigner({ file: join(folder, 'signer.json'), seal: async bytes => { await keeper.prepare?.(folder); return keeper.keep(bytes) }, unseal: kept => keeper.take(kept), label: name }) }
    return opened
  }
  /** The companies as the Server has them, and what it calls this computer (which stays when linxiq is installed again). */
  async function listed(o) {
    const { device, user, items } = await server.list()
    if (device && (device !== o.noted.device || user !== o.noted.user)) o.save({ ...o.noted, device, user })
    return items
  }
  async function homeOf(o, id) {
    if (o.homes.has(id)) return o.homes.get(id)
    if (!o.noted.device) await listed(o)
    if (o.homes.has(id)) return o.homes.get(id)
    const made = createHome({ id, folder: join(o.folder, id), here: { device: o.noted.device }, server, keys: o.keys, log: line => log(`公司 ${id.slice(0, 8)}：${line}`), host: host(id), ...(open ? { open } : {}), ...times,
      mail: (key, epoch) => mail(id, key, epoch),
      signer: async () => ({ user: (await server.get(id)).owner, ...await o.signer.signer() }),
      onState: () => { tell(o, id); for (const heard of [...waiting]) heard(); onState(id) },
      peers: { targets: company => o.noted.copies[company] ?? [], store: (device, company, epoch) => storeOn(device, company, epoch), sources: company => others(o, company),
        // Only so that it looks at once; one that cannot be reached finds out when it asks the Server.
        nudge: async (place, company) => { if (place?.device) await ask(place.endpoint ?? place.device, { op: 'look', company }) } } })
    o.homes.set(id, made)
    return made
  }
  /** What the person has to know, once each. */
  function tell(o, id) {
    const now = o.homes.get(id)?.status(), before = told.get(id)
    if (!now) return
    const key = JSON.stringify([now.state, now.epoch, Boolean(now.stray)])
    if (before === key) return
    told.set(id, key)
    if (now.state === 'gone' && now.stray) notify('灵栖：这台电脑上的公司已经在别处接着开了', `这里有 ${now.stray.count} 条改动没来得及传出去，别处没有。在灵栖的公司设置里能看到是哪些。`)
    else if (now.state === 'gone' && !now.moved && before) notify('灵栖：这台电脑上的公司已经在别处接着开了', '这里不再开着。原来的数据先留着，你确认后才删。')
  }

  // --- The other computers -----------------------------------------------------------------------------------------------

  const storeOn = (device, company, epoch = 0) => {
    const call = async (act, more) => {
      const answer = await ask(device, { op: 'copy', act, company, epoch, ...more })
      if (answer?.error) throw Object.assign(new Error(answer.error.message), answer.error)
      return answer
    }
    return { piece: PIECE, list: () => call('list'), append: (file, offset, bytes) => call('append', { file, offset, data: Buffer.from(bytes).toString('base64') }),
      read: async (file, offset, length) => Buffer.from((await call('read', { file, offset, length })).data, 'base64'), sum: file => call('sum', { file }), drop: files => call('drop', { files }) }
  }
  /** Every computer of the person that can be asked now, and this one's own copies. */
  async function others(o, company) {
    const there = (await computers().catch(error => { log(`没问到别的电脑有没有备份：${error.message}`); return [] })).filter(one => !one.self)
    return [{ id: 'here', name: '这台电脑上存的备份', store: o.copies.of(company) }, ...there.map(one => ({ id: one.deviceId, name: one.name, store: storeOn(one.deviceId, company) }))]
  }
  /** link.company of another of the person's own computers: keeping copies for it, looking how things are. */
  async function fromComputer({ op, act, company, epoch = 0, file, offset, length, data, files }) {
    const o = await here()
    if (!ID.test(company ?? '')) throw problem('INVALID', '公司编号不对')
    if (op === 'take') return take(company)
    if (op === 'look') { void o.homes.get(company)?.look(); return {} }
    if (op !== 'copy') throw problem('INVALID', '不认识这个请求')
    const store = o.copies.of(company, epoch), whole = value => { if (!Number.isSafeInteger(value) || value < 0) throw problem('INVALID', '参数不对'); return value }
    try {
      if (act === 'forget') { o.copies.remove(company); return {} }
      if (act === 'list') return await store.list()
      if (act === 'sum') return await store.sum(String(file))
      if (act === 'read') return { data: (await store.read(String(file), whole(offset), Math.min(whole(length), PIECE))).toString('base64') }
      if (act === 'append') {
        const bytes = Buffer.from(String(data ?? ''), 'base64')
        if (!bytes.length || bytes.length > PIECE) throw problem('INVALID', '参数不对')
        return await store.append(String(file), whole(offset), bytes)
      }
      if (act === 'drop' && Array.isArray(files)) { await store.drop(files.map(String)); return {} }
    } catch (error) { return { error: { code: error.code ?? 'FAILED', message: error.message } } }
    throw problem('INVALID', '不认识这个请求')
  }

  // --- For the pages and the command line ----------------------------------------------------------------------------------

  async function start() {
    const o = await here()
    const folders = readdirSync(o.folder).filter(one => ID.test(one) && existsSync(join(o.folder, one, 'place.json')))
    // What the Server calls this computer is known from before; only a first start has to wait for it.
    await Promise.all(folders.map(async id => { const one = await homeOf(o, id); void one.start().catch(error => log(`公司 ${id.slice(0, 8)} 没开起来：${error.message}`)) }))
  }
  const nameOf = (o, view) => typeof view.label === 'string' ? view.label : o.keys.label(view.id, view.label)
  /**
   * Every company of the account, where it is, and how its backup stands where it is this computer's. Nothing of what is
   * done in one: the command line shows this, also to an Agent. The pages have it from keeping.backup.
   */
  async function status() {
    const o = await here(), mine = new Map()
    for (const [id, one] of o.homes) { const { stray, ...how } = one.status(); mine.set(id, stray ? { ...how, stray: { count: stray.count, from: stray.from, to: stray.to } } : how) }
    let views = [], away = null
    try { views = (await listed(o)).filter(view => view.mine) } catch (error) { away = { code: error.code ?? 'FAILED', message: error.message } }
    const companies = await Promise.all(views.map(async view => ({ id: view.id, name: await nameOf(o, view), place: { ...view.place, here: samePlace(view.place, { device: o.noted.device }) }, epoch: view.epoch,
      ...(view.wanted ? { wanted: view.wanted } : {}), ...(view.left && !(view.settled >= view.left.epoch) ? { left: view.left } : {}), ...(mine.has(view.id) ? { here: mine.get(view.id) } : {}), copies: o.noted.copies[view.id] ?? [] })))
    for (const [id, one] of mine) if (!views.some(view => view.id === id)) companies.push({ id, name: null, here: one, copies: o.noted.copies[id] ?? [] })
    return { companies, keeps: o.copies.list(), ...(away ? { away } : {}) }
  }
  /** One of them, by ID, its beginning, or name; none named: the only one. */
  async function find(which) {
    const { companies, away } = await status()
    const found = which ? companies.filter(one => one.id === which || one.name === which || (which.length >= 4 && one.id.startsWith(which))) : companies
    if (found.length === 1) return found[0]
    if (found.length > 1) throw problem('INVALID', `写明是哪一家：${found.map(one => `${one.name ?? '（打不开名字）'} ${one.id}`).join('、')}`)
    throw away ? Object.assign(new Error(away.message), away) : problem('NOT_FOUND', which ? `没有“${which}”这家公司` : '这个账号里还没有公司')
  }
  /** After something was done with one: how it stands, as status() says it. */
  const after = async (id, done) => { await done; return { companies: [await find(id)] } }
  async function at(which) { const o = await here(), one = await find(which); return { o, one, it: await homeOf(o, one.id) } }
  /** A computer by name, for a move or for copies. → { device, name } */
  async function computer(wanted) {
    const all = await computers(), found = all.filter(one => one.deviceId === wanted || one.name === wanted || one.name?.toLowerCase() === String(wanted).toLowerCase())
    if (found.length !== 1) throw problem('NOT_FOUND', found.length ? `有 ${found.length} 台电脑都叫“${wanted}”` : `没有“${wanted}”这台电脑。有：${all.map(one => one.name).join('、')}`)
    return found[0]
  }

  /** Another computer of the person, where it is, hands it over: this one takes it, in its own time. */
  async function take(company) {
    const o = await here(), open = vault()
    await open.ready?.()
    if (!open.isOpen()) throw problem('VAULT_LOCKED', `${name()} 上的保险箱没打开，公司的钥匙在里面。先在那台电脑上打开`)
    if (open.companyKeys) throw problem('VAULT_CONFIRM', `${name()} 上的保险箱由小帮手保管，要本人在那台电脑上选“搬到这里”`)
    const it = await homeOf(o, company)
    if (!['none', 'gone', 'left'].includes(it.status().state)) throw problem('ALREADY_HERE', '那台电脑上正在办这家公司的事')
    void it.take().catch(error => { log(`没有搬过来：${error.message}`); notify('灵栖：公司没有搬过来', error.message) })
    return { taking: true }
  }

  /** Done when the files are let go of: also for whoever opens them next. */
  function close() {
    const was = opened; opened = null
    if (was) closing = Promise.allSettled([closing, ...[...was.homes.values()].map(one => one.close())])
    return closing
  }

  const actions = {
    start: () => starting ??= start().finally(() => { starting = null }), close, status, find, computer, fromComputer,
    /** The home of a company that is here (service.js runs what is open in it): { handle, tick, on, status, … } of home.js. */
    home: async id => homeOf(await here(), id),
    /** A new company here, of the person signed in. → its status */
    async create({ name: called, goal, zone = 'Asia/Shanghai', owner }) {
      const o = await here(), id = randomUUID()
      await listed(o)
      return (await homeOf(o, id)).create({ name: called, ...(goal ? { goal } : {}), zone, owner: { user: o.noted.user, name: owner.name }, signer: await o.signer.signer() })
    },
    async backup(which, { whole = false } = {}) { const { it, one } = await at(which); return { name: one.name, places: await it.backup({ whole }) } },
    /** Copies also on another computer; null: no longer (what is there stays sealed there until it is deleted there). */
    async keepOn(which, wanted) {
      const { o, one, it } = await at(which), there = wanted ? await computer(wanted) : null
      if (there?.self) throw problem('INVALID', '公司就在这台电脑上，备份要放在另一台')
      if (there) await storeOn(there.deviceId, one.id).list()      // it answers, and can keep them
      o.save({ ...o.noted, copies: { ...o.noted.copies, [one.id]: there ? [{ id: there.deviceId, name: there.name }] : [] } })
      it.retarget()
      return { name: one.name, copies: o.noted.copies[one.id] }
    },
    /** Brings a company back here from its backups; the computer it was on does not get it any more. confirm: see backup-keys.js. */
    async restore(which, { confirm } = {}) { const { o, one, it } = await at(which); return after(one.id, o.keys.confirmedWith(confirm, () => it.restore())) },
    /** to: 'here', 'hosted', or a computer (its name). Asked for here: that computer does the rest. */
    async move(which, to, { confirm } = {}) {
      const { o, one, it } = await at(which), here_ = one.place?.here
      const come = () => after(one.id, o.keys.confirmedWith(confirm, () => it.take()))
      if (to === 'here') return come()
      if (to === 'hosted') { if (!here_) throw problem('NOT_HERE', '要在放公司的那台电脑上搬到托管'); return after(one.id, it.leave({ hosted: true })) }
      const there = await computer(to)
      if (there.self) return come()
      if (!here_) throw problem('NOT_HERE', `要在放公司的那台电脑上，或者在 ${there.name} 上搬`)
      // Nothing is closed here before the other one has said that it can take it.
      const answer = await ask(there.deviceId, { op: 'take', company: one.id })
      if (answer?.error) throw Object.assign(new Error(answer.error.message), answer.error)
      return after(one.id)
    },
    async cancel(which) { const { one, it } = await at(which); return after(one.id, it.cancel()) },
    /** All is well where it is now: the old copies may go. On a computer it left: also changes nobody else has. */
    async confirm(which) {
      const { o, one, it } = await at(which), done = await after(one.id, it.confirm())
      // Copies it kept here while the company was on another computer are of no use beside the company itself.
      if (it.status().state === 'here') o.copies.remove(one.id)
      return done
    },
  }

  /** What the company's pages ask (design.md 10, home.*) where the company is, or is to be, on this computer. Only for linxiq's own window: there it is the person. */
  const keeping = {
    async backup(company) {
      const { it, one } = await at(company), { backup = [], trouble, stray } = it.status(), failed = backup.find(place => place.error)
      return { copies: backup.map(({ name: where, at: when, seq }) => ({ name: where, at: when ?? null, seq })), whole: Math.max(0, ...backup.map(place => place.wholeAt ?? 0)) || undefined,
        behind: Math.max(0, ...backup.map(place => place.behind)), ...(stray ? { stray } : {}), ...(failed || trouble ? { trouble: failed ? `${failed.name}：${failed.error.message}` : trouble.message } : {}), ...(one.left ? { old: one.left.place.hosted ? '灵栖托管' : one.left.name ?? '原来那台电脑' } : {}) }
    },
    async move({ company, to }) {
      const { o, it } = await at(company), job = randomUUID(), one = { company, epoch: it.status().epoch ?? 0 }
      for (const [id, old] of jobs) if (old.done) jobs.delete(id)
      jobs.set(job, one)
      const comes = to.device === o.noted.device
      void (async () => {
        await actions.move(company, to.hosted ? 'hosted' : comes ? 'here' : to.device)
        // Where it leaves from here: until the other place has it, or it goes on here.
        const began = Date.now()
        for (let left = false; !comes && ['here', 'leaving'].includes(it.status().state); left ||= it.status().state === 'leaving') {
          if (it.status().state === 'here' && (left || Date.now() - began > 60_000)) break
          await new Promise(done => { const heard = () => { waiting.delete(heard); done() }; waiting.add(heard); setTimeout(heard, 2000).unref?.() })
        }
        const { state, trouble, report, seq } = it.status()
        if (comes ? state !== 'here' : state !== 'gone') throw problem(trouble?.code ?? 'MOVE_FAILED', trouble?.message ?? '没有搬成，公司还在原来的地方')
        // It is the other place's; a moment later it is open there.
        for (let n = 0; n < 120 && !comes && !(await server.get(company).catch(() => ({}))).openedAt; n++) await new Promise(done => setTimeout(done, 500))
        one.checked = comes ? report?.text : `${seq ? `${seq} 条改动` : '内容'}逐条核对过，和原来的一样。`
      })().catch(error => { one.error = { code: error.code ?? 'FAILED', message: error.message } }).finally(() => { one.done = true; for (const heard of [...waiting]) heard() })
      return { job }
    },
    /** → { step: stop | pack | send | check | done, checked?, error? }; waits while it is still `after`, at most 25 seconds. */
    async moving({ job, after }, signal) {
      const one = jobs.get(job)
      if (!one) throw problem('NOT_FOUND', '没有这次搬家')
      const it = await homeOf(await here(), one.company), now = () => one.error ? { step: after ?? 'stop', error: one.error } : one.done ? { step: 'done', checked: one.checked } : { step: it.status().step ?? after ?? 'stop' }
      for (const until = Date.now() + 25_000; !one.done && now().step === after && Date.now() < until && !signal?.aborted;) await new Promise(done => { const heard = () => { clearTimeout(timer); waiting.delete(heard); signal?.removeEventListener('abort', heard); done() }, timer = setTimeout(heard, until - Date.now()); waiting.add(heard); signal?.addEventListener('abort', heard, { once: true }) })
      return now()
    },
    async dropOld(company) { await actions.confirm(company); return {} },
    /** Its owner has closed it for good: nothing of it stays here, nor in the copies kept for it. */
    async forget(company) {
      const o = await here(), one = o.homes.get(company)
      if (!ID.test(company)) throw problem('INVALID', '公司编号不对')
      await one?.close(); o.homes.delete(company); told.delete(company)
      for (const { id, name: where } of o.noted.copies[company] ?? []) await ask(id, { op: 'copy', act: 'forget', company }).catch(error => log(`${where} 上的备份没删掉：${error.message}`))
      const { [company]: _gone, ...copies } = o.noted.copies
      o.save({ ...o.noted, copies })
      await o.keys.forget(company); o.copies.remove(company)
      rmSync(join(o.folder, company), { recursive: true, force: true })
    },
  }
  return { ...actions, keeping }
}

// --- linxiq company ---------------------------------------------------------------------------------------------------------

export const COMPANY_USAGE = `
  company [status] [--json]               账号里的 AI 公司：放在哪，备份到第几条、差多少、最后一次是什么时候
  company backup [公司] [--whole]          现在就备份，等到每一处都收好；--whole：再存一份整的
  company backup [公司] --on <电脑>|off     另一台电脑也存一份加密备份；off 不再往那里存
  company restore <公司>                   放公司的电脑坏了：用备份在这台接着开（原来那台就不再算数）。要你在「权限」里同意
  company move <公司> --to <电脑>|here|hosted   搬家：停一下，逐条核对后再开；原来那份留到你确认。要你同意
  company cancel [公司] | confirm [公司]    不搬了 | 看过没问题，原来那份可以删。confirm 要你同意`

const clock = at => at ? new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '还没有'
const STATES = { here: '开在这台电脑上', leaving: '正从这台电脑搬走', arriving: '正在搬到这台电脑', gone: '已经不在这台电脑上，原来的数据还留着', left: '已经搬走' }
export function companyText({ companies, keeps = [], away }) {
  const lines = away ? [`问不到灵栖服务器（${away.message}），下面只有这台电脑知道的。`] : []
  for (const one of companies) {
    const { here } = one, where = one.place ? one.place.here ? '这台电脑' : one.place.hosted ? '灵栖托管' : `${one.place.name ?? '一台已经移除的电脑'}${one.place.online ? '' : '（离线）'}` : '服务器上没有登记'
    lines.push(`${one.name ?? '（名字打不开：这台电脑没有它的钥匙）'}  ${one.id}`, `  放在：${where}${one.wanted ? `，正要搬到${one.wanted.place.hosted ? '灵栖托管' : one.wanted.name ?? '另一台电脑'}` : ''}`)
    if (here && here.state !== 'none' && !(here.state === 'here' && here.open)) lines.push(`  ${STATES[here.state]}${here.state === 'here' ? '，还没开起来' : ''}`)
    if (here?.trouble) lines.push(`  ${here.trouble.message}`)
    for (const place of here?.backup ?? []) lines.push(`  备份到${place.name}：${place.error ? `没传上（${place.error.message}），差 ${place.behind} 条` : place.behind ? `还差 ${place.behind} 条` : `第 ${place.seq} 条，一条不差`}；最后一次 ${clock(place.syncedAt)}；整份 ${place.copies} 份，最近 ${clock(place.wholeAt)}`)
    if (here?.report) lines.push(`  ${here.report.text}`)
    if (here?.stray) lines.push(`  这里有 ${here.stray.count} 条改动别处没有（第 ${here.stray.from.seq} 到第 ${here.stray.to.seq} 条，${clock(here.stray.from.at)} 到 ${clock(here.stray.to.at)}）。是哪些，在灵栖的公司设置里看。`)
    if (one.left) lines.push(`  原来那份还留在${one.left.place.hosted ? '灵栖托管' : one.left.name ?? '原来那台电脑'}，看过没问题就执行：linxiq company confirm ${one.id.slice(0, 8)}`)
  }
  if (!companies.length && !away) lines.push('这个账号里还没有 AI 公司。')
  if (keeps.length) lines.push(`这台电脑替 ${keeps.length} 家公司存着加密备份。`)
  return lines.join('\n')
}

/** `linxiq company …`: one request on the control pipe, its answer in words. → the exit code */
export async function runCompanyCli({ args, request, password, print = line => console.log(line) }) {
  const words = args.filter((word, n) => !word.startsWith('--') && !['--to', '--on'].includes(args[n - 1])), option = name => { const n = args.indexOf(name); return n < 0 ? undefined : args[n + 1] }, has = name => args.includes(name)
  const [op = 'status', which] = words, out = value => { print(has('--json') ? JSON.stringify(value, null, 2) : companyText(value)); return 0 }
  const asked = { status: {}, backup: has('--on') ? { op: 'keepOn', on: option('--on') === 'off' ? null : option('--on') } : { whole: has('--whole') }, restore: {}, move: { to: option('--to') }, cancel: {}, confirm: {} }[op]
  if (!asked || (op === 'move' && !asked.to) || (has('--on') && !option('--on'))) { print(COMPANY_USAGE.trim()); return 1 }
  if (['restore', 'move', 'confirm'].includes(op)) print('这一步要你本人同意：在灵栖网页的「权限」里点，邮件里也有链接。')
  let answer = await request({ op, which, ...asked })
  // Where the vault guard has the key, it takes the person's password, not only their yes.
  if (answer?.needs === 'password') answer = await request({ op, which, ...asked, password: await password() })
  if (answer === null) throw new Error('灵栖没有在这台电脑上运行，先启动它（linxiq start）')
  if (op === 'backup') {
    if (has('--json')) print(JSON.stringify(answer, null, 2))
    else if (answer.copies) print(answer.copies.length ? `以后也往 ${answer.copies.map(one => one.name).join('、')} 存一份加密备份。` : '以后只备份到灵栖服务器。')
    else for (const place of answer.places) print(place.error ? `${place.name}：没传上，${place.error.message}，差 ${place.behind} 条` : `${place.name}：到第 ${place.seq} 条，一条不差`)
    return answer.places?.some(place => place.error) ? 1 : 0
  }
  return out(answer)
}
