/**
 * Backup, recovery and moving of the AI companies of a person, as their pages, the command line and their other computers
 * ask for it (linxiq-remote docs/ai-team/design.md 8.1). How it is done is shared code: each company's home
 * (core/sdk/company-backup/home.js), which here.js has; this gives the homes the person's other computers, keeps sealed
 * copies for those, and watches what takes minutes.
 *
 *   <home>/company-copies/<account>/        sealed copies kept here for the person's other computers
 *
 * Who may call what is for index.js (pages, links) and command() (the control pipe, where an Agent gets to as well) to see to.
 */
import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import { createCopies, plain, problem } from '../../../core/sdk/company-backup/files.js'
import { UUID } from './here.js'
import { inTime } from './service.js'

/** One piece over the link: well below what one message may carry, in base64. */
const PIECE = 512 * 1024
/** A computer that may be off holds up a recovery no longer than this: what it has is of use only where the rest has gaps. */
const LIST_MS = 10_000
/** How often another computer is asked how far it is with a move, and how often in vain. */
const LOOK_MS = 700, MISSES = 90
/** stuck: how long what went wrong over there may last before the person hears of it, most of it mends itself; forget: a
 *  computer that keeps copies holds up the deletion of a company no longer than this */
const TIMES = { stuck: 20_000, forget: 8_000 }
const pause = ms => new Promise(done => setTimeout(done, ms).unref?.())

/**
 * @param {{ home: string, folder: () => string | undefined, here: ReturnType<typeof import('./here.js').createCompaniesHere>, keys: ReturnType<typeof import('./keys.js').createCompanyKeys>,
 *   server: ReturnType<typeof import('../../../core/sdk/company-backup/files.js').serverPort>, isHere: (place: object) => boolean,
 *   computers: () => Promise<Array<{ id: string, name: string, here?: boolean }>>, ask: (device: string, params: object) => Promise<any>, name: () => string,
 *   open?: (plan: object) => Promise<{ id: string }>, notify?: (title: string, text: string) => void, log?: (line: string) => void, times?: object }} options
 *   folder: of the account's companies; computers: the person's own ones with linxiq; ask: link.company on one of them; open: a
 *   new company (index.js)
 */
export function createKeeping({ home, folder, here, keys, server, isHere, computers, ask: rpc, name, open, notify = () => {}, log = () => {}, times = {} }) {
  const time = { ...TIMES, ...times }
  /** What a link says of itself is not for a person to read. */
  const ask = (device, params) => rpc(device, params).catch(error => { throw Object.assign(new Error(error.code === 'METHOD_NOT_FOUND' ? '那台电脑上的灵栖太旧，先更新它' : plain(error)), { code: error.code }) })
  const told = new Map(), taking = new Set()
  /** What takes minutes and the page watches: job → { company, step?, checked?, error?, done? }; and whoever waits for news of it. */
  const jobs = new Map(), waiting = new Set()
  const news = () => { for (const heard of [...waiting]) heard() }
  const change = (ms, signal) => new Promise(done => { const heard = () => { clearTimeout(timer); waiting.delete(heard); signal?.removeEventListener('abort', heard); done() }, timer = setTimeout(heard, ms); timer.unref?.(); waiting.add(heard); signal?.addEventListener('abort', heard, { once: true }) })

  let kept, keptOf
  function copies() {
    const at = folder()
    if (!at) throw problem('AUTH_REQUIRED', '先登录灵栖')
    if (keptOf !== at) { keptOf = at; kept = createCopies({ folder: join(home, 'company-copies', basename(at)) }) }
    return kept
  }

  /** What the person has to know, once each. */
  function heard(id) {
    news()
    const now = here.homes().find(one => one.id === id)?.home.status(), before = told.get(id)
    if (!now) return
    const key = JSON.stringify([now.state, now.epoch, Boolean(now.stray)])
    if (before === key) return
    told.set(id, key)
    if (now.state === 'gone' && now.stray) notify('灵栖：这台电脑上的公司已经在别处接着开了', `这里有 ${now.stray.count} 条改动没来得及传出去，别处没有。在灵栖的公司设置里能看到是哪些。`)
    else if (now.state === 'gone' && !now.moved && before) notify('灵栖：这台电脑上的公司已经在别处接着开了', '这里不再开着。原来的数据先留着，你确认后才删。')
  }

  // --- The other computers -----------------------------------------------------------------------------------------------

  const answered = answer => { if (answer?.error) throw Object.assign(new Error(answer.error.message), answer.error); return answer }
  const storeOn = (device, company, epoch = 0) => {
    const call = async (act, more) => answered(await ask(device, { op: 'copy', act, company, epoch, ...more }))
    return { piece: PIECE, list: () => call('list'), append: (file, offset, bytes) => call('append', { file, offset, data: Buffer.from(bytes).toString('base64') }),
      read: async (file, offset, length) => Buffer.from((await call('read', { file, offset, length })).data, 'base64'), sum: file => call('sum', { file }), drop: files => call('drop', { files }) }
  }
  /** Every computer of the person that can be asked now, and this one's own copies. */
  async function sources(company) {
    const there = (await computers().catch(error => { log(`没问到别的电脑有没有备份：${error.message}`); return [] })).filter(one => !one.here)
    return [{ id: 'here', name: '这台电脑上存的备份', store: copies().of(company) }, ...there.map(one => {
      const store = storeOn(one.id, company)
      return { id: one.id, name: one.name, store: { ...store, list: () => inTime(store.list(), LIST_MS, problem('OFFLINE', '没有回音')) } }
    })]
  }
  /** For home.js: where a company is copied to besides the Server, and where else copies may be. */
  const peers = one => ({ targets: () => one.record.copies ?? [], store: storeOn, sources,
    // Only so that it looks at once; one that cannot be reached finds out when it asks the Server.
    nudge: async (place, company) => { if (place?.device) await ask(place.endpoint ?? place.device, { op: 'look', company }) },
    /** It has moved here: copied to where it was copied before, and to the computer it comes from in the place of this one. */
    async arrived(company, before, from) {
      const others = before.filter(one => !isHere({ device: one.id }))
      if (others.length < before.length && from && !isHere({ device: from })) others.push({ id: from, name: (await computers()).find(one => one.id === from)?.name ?? '原来那台电脑' })
      if (others.length) await here.keepOn(company, others)
    } })

  /** link.company of another of the person's own computers: keeping copies for it, looking how things are, taking a company. */
  async function fromComputer({ op, act, company, epoch = 0, file, offset, length, data, files }) {
    if (!UUID.test(company ?? '')) throw problem('INVALID', '公司编号不对')
    if (op === 'take') return take(company)
    const it = here.homes().find(one => one.id === company)?.home
    if (op === 'look') { void it?.look(); return {} }
    if (op === 'how') { const { state, open: opened, step, trouble, report } = it?.status() ?? (await here.home(company)).status(); return { state, open: opened, ...(step ? { step } : {}), ...(trouble ? { trouble } : {}), ...(report ? { text: report.text } : {}) } }
    if (op !== 'copy') throw problem('INVALID', '不认识这个请求')
    const store = copies().of(company, epoch), whole = value => { if (!Number.isSafeInteger(value) || value < 0) throw problem('INVALID', '参数不对'); return value }
    try {
      if (act === 'forget') { copies().remove(company); return {} }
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
  /** Another computer of the person, where it is, hands it over: this one takes it, in its own time. */
  async function take(company) {
    if (!(await keys.state()).ready) throw problem('VAULT_LOCKED', `${name()} 上的保险箱没打开，公司的钥匙在里面。先在那台电脑上打开`)
    // From our hosting it comes with its key.
    if (keys.guarded() && !(await server.get(company)).place.hosted) throw problem('VAULT_CONFIRM', `${name()} 上的保险箱由小帮手保管，要本人在那台电脑上选“搬到这里”`)
    const it = await here.home(company), { state } = it.status()
    // Asked once more, because the first answer was lost or the person pressed again: it is on its way, or here already.
    if (taking.has(company) || state === 'arriving' || state === 'here' && isHere((await server.get(company)).place)) return { taking: true }
    if (!['none', 'gone', 'left'].includes(state)) throw problem('ALREADY_HERE', '那台电脑上正在办这家公司的事')
    taking.add(company)
    void honest(company, () => it.take()).catch(error => { log(`没有搬过来：${error.message}`); notify(error.code === 'UNFINISHED' ? '灵栖：公司还没有搬完' : '灵栖：公司没有搬过来', error.message) }).finally(() => taking.delete(company))
    return { taking: true }
  }

  // --- For the pages and the command line ----------------------------------------------------------------------------------

  const nameOf = view => typeof view.label === 'string' ? view.label : keys.label(view.id, view.label)
  const settled = view => !view.left || view.settled >= view.left.epoch
  /**
   * Every company of the account, where it is, and how its backup stands where it is this computer's. Nothing of what is
   * done in one: the command line shows this, also to an Agent. The pages have it from backup().
   */
  async function status() {
    copies()
    const mine = new Map()
    for (const { id, home: it, copies: to } of here.homes()) { const { stray, ...how } = it.status(); mine.set(id, { how: stray ? { ...how, stray: { count: stray.count, from: stray.from, to: stray.to } } : how, to }) }
    let views = [], away = null
    try { views = (await server.list()).items.filter(view => view.mine) } catch (error) { away = { code: error.code ?? 'FAILED', message: error.message } }
    const companies = await Promise.all(views.map(async view => ({ id: view.id, name: await nameOf(view), place: { ...view.place, here: isHere(view.place) }, epoch: view.epoch,
      ...(view.wanted ? { wanted: view.wanted } : {}), ...(settled(view) ? {} : { left: view.left }), ...(mine.has(view.id) ? { here: mine.get(view.id).how } : {}), copies: mine.get(view.id)?.to ?? [] })))
    for (const [id, { how, to }] of mine) if (!views.some(view => view.id === id)) companies.push({ id, name: null, here: how, copies: to })
    return { companies, keeps: copies().list(), ...(away ? { away } : {}) }
  }
  /** One of them, by ID, its beginning, or name; none named: the only one. */
  async function find(which) {
    const { companies, away } = await status()
    const found = which ? companies.filter(one => one.id === which || one.name === which || (which.length >= 4 && one.id.startsWith(which))) : companies
    if (found.length === 1) return found[0]
    if (found.length > 1) throw problem('INVALID', `写明是哪一家：${found.map(one => `${one.name ?? '（打不开名字）'} ${one.id}`).join('、')}`)
    throw away ? Object.assign(new Error(away.message), away) : problem('NOT_FOUND', which ? `没有“${which}”这家公司` : '这个账号里还没有公司')
  }
  /** A computer by name, for a move or for copies. */
  async function computer(wanted) {
    const all = await computers(), found = all.filter(one => one.id === wanted || one.name === wanted || one.name?.toLowerCase() === String(wanted).toLowerCase())
    if (found.length !== 1) throw problem('NOT_FOUND', found.length ? `有 ${found.length} 台电脑都叫“${wanted}”` : `没有“${wanted}”这台电脑。有：${all.map(one => one.name).join('、')}`)
    return found[0]
  }

  /** How it stands with the backup of one that is here; stray: what this computer has of it that no other place does. */
  async function backup(company) {
    const { state, backup: places = [], trouble, stray, unusable } = (await here.home(company)).status(), lost = ['none', 'gone', 'left'].includes(state), failed = places.find(place => place.error), also = here.homes().find(one => one.id === company)?.copies[0]
    return { copies: places.map(({ name: where, at: when, seq }) => ({ name: where, at: when ?? null, seq })), whole: Math.max(0, ...places.map(place => place.wholeAt ?? 0)) || undefined, behind: Math.max(0, ...places.map(place => place.behind)),
      ...(also ? { also } : {}), ...(stray ? { stray } : {}), ...(unusable || lost ? { rescue: true } : {}), ...(trouble || failed || lost ? { trouble: trouble?.message ?? (lost ? '公司登记在这台电脑上，可是没找到它的文件' : undefined) ?? `${failed.name}：${failed.error.message}` } : {}) }
  }
  /** Copies also on another computer (its ID); null: no longer (what is there stays sealed there until it is deleted there). */
  async function keepOn(company, device) {
    const there = device ? await computer(device) : null, it = await here.home(company)
    if (it.status().state !== 'here') throw problem('NOT_HERE', '这家公司现在没有开在这里')
    if (there?.here) throw problem('INVALID', '公司就在这台电脑上，备份要放在另一台')
    if (there) await storeOn(there.id, company).list()      // it answers, and can keep them
    await here.keepOn(company, there ? [{ id: there.id, name: there.name }] : [])
    return { copies: there ? [{ id: there.id, name: there.name }] : [] }
  }
  /** All is well where it is now: the old copies may go. On a computer it left: also changes nobody else has. */
  async function confirm(company) {
    const it = await here.home(company)
    await it.confirm()
    // Copies it kept here while the company was on another computer are of no use beside the company itself.
    if (it.status().state === 'here') copies().remove(company)
  }
  /** What went wrong, and whether that is the end of it: one that is on its way here, or already this computer's, goes on by itself. */
  const honest = async (company, run) => {
    try { return await run() } catch (error) {
      const { state, open: opened, unusable } = (await here.home(company)).status()
      throw state === 'arriving' || state === 'here' && !opened && !unusable ? problem('UNFINISHED', `还没办完，过会儿自己接着办：${plain(error)}`) : error
    }
  }
  /** Brings a company back here from its backups; the computer it was on does not get it any more. confirm: see keys.js. */
  const restore = async (company, { confirm: typed } = {}) => { const it = await here.home(company); return honest(company, () => keys.confirmedWith(company, typed, () => it.restore())) }
  /**
   * to: { hosted: true } or { device }. Asked for at any of the person's computers; to our hosting only where the company
   * is, because its key goes along: no other word than that of the person there will do.
   * → how it came out, once it has: { text }. onStep: how far it is (stop, pack, send, check)
   */
  async function move(company, to, { confirm: typed, onStep = () => {} } = {}) {
    if (to.device && isHere(to)) return (await honest(company, () => keys.confirmedWith(company, typed, async () => (await here.home(company)).take()))).report
    if (to.device) {
      // Nothing is closed before the other one has said that it can take it.
      answered(await ask(to.device, { op: 'take', company }))
      for (let misses = 0, came = false, stuck; ;) {
        await pause(LOOK_MS)
        let now
        try { now = await ask(to.device, { op: 'how', company }); misses = 0 } catch (error) { if (++misses > MISSES) throw problem('OFFLINE', `那台电脑没有回音了，不知道搬成没有（${error.message}）`); continue }
        if (now.state === 'here' && now.open) return now
        came ||= ['arriving', 'here'].includes(now.state)
        if (!now.trouble) stuck = undefined; else if (came && Date.now() - (stuck ??= Date.now()) > time.stuck) throw problem('UNFINISHED', `那台电脑上还没办完，它过会儿自己接着办：${now.trouble.message}`)
        if (now.state === 'arriving') onStep(now.step)
        else if (now.state !== 'here' && (came || now.trouble)) throw problem(now.trouble?.code ?? 'MOVE_FAILED', now.trouble?.message ?? '没有搬成，公司还在原来的地方')
      }
    }
    const it = await here.home(company)
    if (it.status().state !== 'here') throw problem('NOT_HERE', '要在放公司的那台电脑上搬到托管')
    await it.leave({ hosted: true })
    while (it.status().state === 'leaving') await change(2000)
    const { state, trouble, seq } = it.status()
    if (state !== 'gone') throw problem(trouble?.code ?? 'MOVE_FAILED', trouble?.message ?? '没有搬成，公司还在原来的地方')
    return { text: `搬过去了，${seq} 条改动逐条核对过，和原来的一样。` }
  }

  /** What takes minutes, for the page: begun, then asked after. */
  function begin(company, run) {
    const job = randomUUID(), one = { company }
    for (const [id, old] of jobs) if (old.done) jobs.delete(id)
    jobs.set(job, one)
    void run(step => { if (step && step !== one.step) { one.step = step; news() } }).then(result => { one.checked = result?.text }, error => { one.error = { code: error.code ?? 'FAILED', message: error.message } }).finally(() => { one.done = true; news() })
    return { job }
  }
  const typedBy = password => { if (!password) throw problem('PASSWORD_NEEDED', '公司的钥匙在保险箱里，由小帮手保管。输入灵栖密码，取出来才能接着开'); return password ? { password: String(password) } : undefined }

  return {
    peers, heard, fromComputer, status, find, backup, keepOn, confirm, restore, move,
    /** Deleted for good by its owner: nothing of it stays in the copies kept for it either. */
    async dropped({ id, copies: to }) {
      told.delete(id)
      await Promise.all(to.map(({ id: device, name: where }) => inTime(ask(device, { op: 'copy', act: 'forget', company: id }), time.forget, problem('OFFLINE', '没有回音')).catch(error => log(`${where} 上的备份没删掉：${error.message}`))))
      copies().remove(id)
    },
    /** from: where it is. Its key comes out of the vault only for this computer, and with our hosting it comes along. */
    beginMove: (company, from, to, password) => { const typed = isHere(to) && !from.hosted && keys.guarded() ? typedBy(password) : undefined; return begin(company, onStep => move(company, to, { confirm: typed, onStep })) },
    beginRestore: (company, password) => { const typed = keys.guarded() ? typedBy(password) : undefined; return begin(company, async () => { const { report, trouble } = await restore(company, { confirm: typed }); return report ?? { text: trouble?.message } }) },
    /** → { step: stop | pack | send | check | done, checked?, error? }; waits while it is still `after`, at most 25 seconds. */
    async moving({ job, after }, signal) {
      const one = jobs.get(job)
      if (!one) throw problem('NOT_FOUND', '灵栖重新启动过，这次搬家看不到进度了。看一眼“放在哪”，就知道搬成没有')
      const it = await here.home(one.company), now = () => one.error ? { step: after ?? 'stop', error: one.error } : one.done ? { step: 'done', checked: one.checked } : { step: one.step ?? it.status().step ?? after ?? 'stop' }
      for (const until = Date.now() + 25_000; !one.done && now().step === after && Date.now() < until && !signal?.aborted;) await change(until - Date.now(), signal)
      return now()
    },

    /**
     * `linxiq company` (control pipe). Any program of this person reaches the pipe, an Agent too: what takes a company to
     * another place, or deletes a copy, is the person's, asked on the account (confirmStep).
     */
    async command({ op, which, whole, on, to, name: wanted, password }, { confirmStep, audit, account }) {
      const there = op === 'move' && to && !['here', 'hosted'].includes(to) ? await computer(to) : null, comes = to === 'here' || there?.here === true
      if ((op === 'restore' || (op === 'move' && comes)) && keys.guarded() && !password && !(await find(which)).place?.hosted) return { needs: 'password' }
      const typed = password ? { password: String(password) } : undefined
      if (op === 'status') return status()
      const asked = (title, details) => confirmStep({ kind: 'company.move', title: title.slice(0, 120), details }).then(() => audit({ at: new Date().toISOString(), event: `company-${op}`, ...(to ? { to } : {}) }))
      if (op === 'create') {
        const called = String(wanted ?? '').trim()
        if (!called) throw new Error('公司要有名字')
        await asked(`在 ${name()} 上开一家公司「${called}」`, ['公司放在这台电脑上，内容只有这台电脑和你授权的成员看得到。', '钥匙在你的保险箱里存一份，加密备份存在灵栖服务器。'])
        return open({ name: called, place: { device: (await computers()).find(one => one.here).id }, owner: account })
      }
      // What the person says yes to is what is done: by its ID, whatever is called so by then.
      const one = await find(which), { id } = one, title = one.name ?? '（名字打不开）', now = async () => ({ companies: [await find(id)] })
      switch (op) {
        case 'backup': return { name: one.name, places: await (await here.home(id)).backup({ whole: whole === true }) }
        case 'cancel': await (await here.home(id)).cancel(); return now()
        case 'keepOn': {
          const there = on ? await computer(on) : null
          await asked(`公司「${title}」的加密备份${there ? `也存到 ${there.name}` : '只留在服务器'}`, ['备份是加密的，要有你保险箱里的钥匙才打得开。'])
          return { name: one.name, ...await keepOn(id, there?.id ?? null) }
        }
        case 'restore':
          await asked(`在 ${name()} 上用备份接着开公司「${title}」`, ['公司以后放在这台电脑上。原来那台就算又开机，也不再算数。', '原来那台要是还好好的，请选搬家，不要选恢复。'])
          await restore(id, { confirm: typed }); return now()
        case 'move': {
          if (!to) break
          const place = to === 'hosted' ? { hosted: true } : { device: there?.id ?? (await computers()).find(each => each.here).id }
          await asked(`把公司「${title}」搬到${to === 'hosted' ? '灵栖托管' : ` ${there?.name ?? name()}`}`, ['公司会停一小会儿，逐条核对过再开。原来那份留到你确认。', ...(to === 'hosted' ? ['托管以后，灵栖运营的人技术上看得到公司的内容。'] : [])])
          await move(id, place, { confirm: typed }); return now()
        }
        case 'confirm':
          await asked(`公司「${title}」搬好了，删掉原来那份`, ['删掉以后找不回来。', '如果这台电脑上有别处没有的改动，也会一起删。'])
          await confirm(id); return now()
      }
      throw new Error('linxiq company status | backup | restore | move | cancel | confirm')
    },
  }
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
