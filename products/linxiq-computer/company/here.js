/**
 * The companies that live on this computer (docs/ai-team/design.md 5, 8.1). Whether one is open here, with which key and
 * under which epoch, its backup, how it comes and goes: that is its home's to say (core/sdk/company-backup/home.js), and
 * nobody else opens its file. While it is open, its program works on it (service.js), and this is what goes in and out:
 * requests, and the letters left for it while this computer was off. Those are handed in before it begins to look after
 * itself, so that it settles accounts before it gives out new work.
 *
 *   <home>/companies/<account>/<company>/place.json, company.db, backup.*, work/   home.js
 *                                        key.json         its key, sealed (keys.js)
 *                                        company.json     { version, id, owner, users, people, after, senders, copies }: who is
 *                                                         in it, how far its letters are read, where else it is copied to
 *                                        members.json, online.json   its Agents (employees.js, online.js)
 *
 * Who is who is decided here for every request. A person is whoever this computer's own window speaks for, or the window
 * of another of their computers (the Server says that it is one, and never that of an Agent); an Agent's connection is an
 * Agent whatever it says; whoever shows the key of a run is that run.
 */
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createHome } from '../../../core/sdk/company-backup/home.js'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { companyError, inTime, startCompany } from './service.js'

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const RUN = /^([\w-]{1,60})\.([\w-]{1,100})$/
const WATCH_MS = 25_000
/** Changes remembered for those who wait for the next one: which tables they were in. */
const KEPT = 300
/** What the Server says when a company is no longer this computer's, or this computer another one to it: its home finds out. */
const GONE = ['COMPANY_MOVED', 'COMPANY_ELSEWHERE', 'COMPANY_NOT_FOUND']
/** Where the text a person signs is made. */
const NAMING = /^(?:member\.|card\.answer)/
const NAMES_MS = 30_000
/** How long somebody who opens a company waits for it. */
const OPEN_MS = 30_000
/** The company could not be asked at all: the letter stays and is handed in later. One its program breaks on is tried so often:
 *  it must not stand before everybody else's for a week. */
const LATER = ['OFFLINE', 'AWAY', 'BROKEN'], BROKEN_TRIES = 5
const sleep = (ms, signal) => new Promise(resolve => { const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }, timer = setTimeout(done, ms); timer.unref?.(); if (signal?.aborted) done(); else signal?.addEventListener('abort', done) })

/**
 * @param {{ folder: () => Promise<string | undefined> | string | undefined, keys: ReturnType<typeof import('./keys.js').createCompanyKeys>,
 *   request: (method: string, path: string, body?: object, options?: object) => Promise<any>, server: object, self: () => Promise<{ device: string, endpoint: string, privateKey: string }>,
 *   letters: { companyMailKey, proveMailKey, openLetter }, knownKey?: (endpoint: string) => string | undefined, refusal?: (device: { deviceId: string, identityKey: string }) => Promise<{ code: string, message: string } | undefined>,
 *   hostOf: (company: object) => { host: object, begin?: () => unknown, close?: () => unknown, online?: Function, run?: Function, seen?: (caller: object) => void, allowTakeOver?: (identity: string) => void, names?: () => Promise<Record<string, string>> },
 *   peers?: object, signer?: () => Promise<object>, dropped?: (one: { id: string, copies: object[] }) => Promise<void>,
 *   webLetter?: (company: string, item: object, body: object) => Promise<{ action: string, params: object }>,
 *   log?: (line: string) => void, onChange?: (company: string, kinds: string[]) => void, onState?: (company: string) => void, program?: string, pause?: number, times?: object }} options
 *   folder: of the account signed in now; request: with this computer's sign-in, errors carry the Server's code; server: the
 *   same as a home needs it (serverPort); knownKey, refusal: the key a device had when it came before, and why one may not
 *   come at all (vault-devices.js);
 *   hostOf: what the company does things through (host.js), for one company; online, run, seen: for Agents that wait by
 *   themselves (online.js); names: the account's computers, id → name
 *   peers, signer, times: of home.js; dropped: one is deleted here for good
 */
export function createCompaniesHere({ folder, keys, request: ask, server, self, peers, signer, dropped = async () => {}, letters, webLetter, knownKey = () => undefined, refusal = async () => undefined, hostOf, log = () => {}, onChange = () => {}, onState = () => {}, program, pause = 5_000, times = {} }) {
  /** id → the company as it stands here */
  const all = new Map()
  let at, stopped = false, work = Promise.resolve()
  const serial = fn => { const done = work.then(fn); work = done.catch(() => {}); return done }

  // No room on the disk: the Server is asked again after the next start; meanwhile the company can be read.
  const save = one => { try { writeFileAtomic(join(one.folder, 'company.json'), JSON.stringify(one.record) + '\n', 0o600) } catch (error) { log(`公司 ${one.id}：没能写下（${error.message}）`) } }
  const wake = one => { for (const look of [...one.watchers]) look() }

  // --- Its home, and its program while it is open --------------------------------------------------------------------------

  /** Looks which companies the account signed in now has here; those of another one stop. */
  const sync = () => serial(async () => {
    const now = stopped ? undefined : await folder()
    if (now !== at) { const old = [...all.values()]; all.clear(); at = now; await Promise.all(old.map(one => one.home.close())) }
    // It is connected again: whatever waited for the Server goes on now, not when its time comes.
    for (const { home } of all.values()) if (home.status().trouble) void home.look()
    if (!at || !existsSync(at)) return
    for (const id of readdirSync(at)) if (UUID.test(id) && !all.has(id) && existsSync(join(at, id, 'place.json'))) try { void take(id).home.start() } catch (error) { log(`公司 ${id}：读不出来（${error.message}）`) }
  })
  function take(id) {
    const own = join(at, id), one = { id, folder: own, record: { version: 1, id, after: 0 }, watchers: new Set(), seq: 0, changes: [] }, say = line => log(`公司“${one.home?.name ?? id}”：${line}`)
    try { const kept = JSON.parse(readFileSync(join(own, 'company.json'), 'utf8')); if (kept.version === 1 && kept.id === id) one.record = kept } catch { /* the first time */ }
    one.home = createHome({ id, folder: own, keys, server, peers: peers?.(one), signer, log: say, times: times.home, backupTimes: times.backup, here: async () => ({ device: (await self()).device }),
      mail: async (key, epoch) => { const { privateKey } = await self(), { publicKey } = letters.companyMailKey(key); return { key: publicKey, proof: letters.proveMailKey(privateKey, id, epoch, publicKey) } },
      open: given => run(one, given, say), onState: () => { wake(one); onState(id) },
      onView(view) { Object.assign(one.record, { owner: view.owner, users: view.users ?? one.record.users, people: view.people }); save(one) } })
    all.set(id, one)
    return one
  }
  const open = one => Boolean(one.service && one.ready && one.home.status().state === 'here')

  /** Its program, and what it does through this computer: for its home, which closes it again. */
  async function run(one, { file, key, lost }, say) {
    const stop = new AbortController(), { signal } = stop
    const asked = async (actor, action, params = {}) => { if (!one.service) throw companyError('OFFLINE', '公司程序停了'); return one.service.handle({ actor, action, params }) }
    const parts = one.parts = await hostOf({ id: one.id, get name() { return one.home.name }, folder: one.folder, get epoch() { return one.home.status().epoch }, get owner() { return one.record.owner },
      /** What this computer was called before it was signed out and in again: members here may still be known by it. */
      get was() { return one.home.was }, /** The same of the computers it was moved here from. */ get others() { return one.home.others },
      /** What the host has for the company: how runs go, who is there. */
      tell: (action, params) => asked({ kind: 'host' }, action, params),
      ask: (action, params) => asked({ kind: 'person', user: one.record.owner }, action, params),
      /** Throws for a key that is not this run's. */
      knows: (run, key) => asked({ kind: 'run', run, key }, 'company.get') })
    const service = one.service = startCompany({ file, key, host: parts.host, lost, ...(program ? { program } : {}), log: say })
    const close = async () => {
      stop.abort()
      if (one.service === service) { one.service = one.parts = undefined; one.ready = false }
      wake(one)
      await Promise.all([service.close(), parts.close?.()])
    }
    service.on('change', ({ seq, kinds }) => {
      one.seq = seq
      // Its program is a new one: in which tables the last changes were, nobody knows.
      if (kinds.length) { one.changes.push({ seq, kinds }); if (one.changes.length > KEPT) one.changes.shift() } else one.changes = []
      wake(one); onChange(one.id, kinds)
    })
    try { await service.ready(60_000) } catch (error) { await close(); throw error }
    if (!service.empty) { one.changes = []; one.ready = true; wake(one); void begin(one, service, parts, signal).catch(error => { if (!signal.aborted) say(`没有开始照看：${error.message}`) }) }
    return Object.assign(Object.create(service), { close })
  }
  /** What was left for it first, then it looks after itself; from then on letters are read as they come. */
  async function begin(one, service, parts, signal) {
    try { const { gone } = await post(one, 0, signal); if (gone) await one.home.look() } catch (error) { log(`公司 ${one.id}：先前的信没取到（${error.message}）`) }
    if (signal.aborted) return
    await service.begin()
    await parts.begin?.()
    await read(one, signal)
  }

  // --- Letters -----------------------------------------------------------------------------------------------------------

  /** Fetches and hands in what waits, once. → { gone } when the Server says that it is not here, { wanted } elsewhere by its owner */
  async function post(one, wait, signal) {
    for (;;) {
      const { epoch } = one.home.status(), query = new URLSearchParams({ epoch, after: one.record.after ?? 0, wait, ...(one.record.people === undefined ? {} : { people: one.record.people }) })
      let got
      try { got = await ask('GET', `/api/v1/company-mail/${one.id}?${query}`, undefined, { signal, timeoutMs: wait + 20_000 }) } catch (error) { if (GONE.includes(error.code)) return { gone: true }; throw error }
      if (got.people !== one.record.people) { const view = await ask('GET', `/api/v1/companies/${one.id}`); Object.assign(one.record, { users: view.users, people: got.people }); save(one) }
      for (const item of got.items) {
        try { await handIn(one, item) } catch (error) {
          if (error.code === 'BROKEN') one.broke = { seq: item.seq, tries: one.broke?.seq === item.seq ? one.broke.tries + 1 : 1 }
          if (signal.aborted || LATER.includes(error.code) && !(error.code === 'BROKEN' && one.broke.tries >= BROKEN_TRIES)) throw error
          // The sender asks again over its own connection and hears it there; here it is only gone.
          log(`公司 ${one.id}：一封信没有收（${error.code ?? error.message}）`)
        }
        one.record.after = item.seq
      }
      if (got.items.length) { save(one); await ask('POST', `/api/v1/company-mail/${one.id}/ack`, { epoch, upTo: one.record.after }) }
      if (!got.more) return got.wanted ? { wanted: true } : {}
    }
  }
  /** Sealed for the key the company has, or had until a few days ago: whoever wrote it did not know of the new one yet. */
  async function openFor(one, head, sealed, sender) {
    let wrong
    for (const key of await keys.list(one.id)) try { return letters.openLetter({ company: one.id, ...head }, sealed, letters.companyMailKey(key), sender) } catch (error) { wrong ??= error }
    throw wrong ?? companyError('OFFLINE', '公司的钥匙现在拿不出来')
  }
  /** One letter: opened, its sender made out, done. */
  async function handIn(one, { id, expires, from, sealed }) {
    const sender = from.endpoint ?? from.user
    // A device met before is known by the key it had then, whatever the Server says now; a web page has a key for itself.
    const known = from.endpoint && (knownKey(from.endpoint) ?? one.record.senders?.[from.endpoint]), key = known ?? from.key
    // Which devices are the owner's, their vault may say; of other people's it knows nothing.
    const refused = from.endpoint && from.user === one.record.owner && await refusal({ deviceId: from.endpoint, identityKey: key })
    if (refused) throw companyError(refused.code, refused.message)
    const { body } = await openFor(one, { id, expires }, sealed, { from: sender, key })
    if (from.endpoint && !known) { one.record.senders = { ...one.record.senders, [from.endpoint]: from.key }; save(one) }
    // A page is known by nothing but what its person's passkey says of it, in the letter (web-peers.js).
    if (from.kind === 'web') {
      if (!webLetter) throw companyError('NOT_ALLOWED', '网页的信这里还不能收')
      return request(one, { ...await webLetter(one.id, { id, from }, body), id }, { user: from.user, name: from.name, agent: false, person: true })
    }
    // `window`: a Mac or a PC of the person's. On their other computers (a rented one, where Agents have the run of it) is no
    // window that could speak for them.
    const person = from.kind === 'device' && from.window === true && body.as === 'window'
    const caller = { user: from.user, name: from.name, identity: from.device ?? from.endpoint, agent: from.kind === 'agent', person }
    return body.event ? event(one, body.event, caller) : request(one, { ...body, id, approval: undefined }, caller)
  }
  /** Something happened outside, as a computer of somebody in the company tells it (events.js): in nobody's name, so it needs none. */
  async function event(one, { source, name, of, id, at, text, sender, account, chat, device }, caller) {
    here(one)
    const { members } = caller.agent ? {} : await one.service.handle({ actor: { kind: 'person', user: one.record.owner }, action: 'members.list', params: {} })
    if (!members?.some(({ kind, reach, state, access }) => kind === 'person' && reach.user === caller.user && state === 'active' && access !== 'viewer')) throw companyError('NOT_ALLOWED', '只有公司里的人的电脑能报外面的事')
    // A device cannot claim to be the computer whose plugin the company trusts for this chat.
    if (source === 'plugin:wechat' && device && device !== caller.identity) throw companyError('NOT_ALLOWED', '消息不是从接上这个群的电脑发来的')
    return one.service.handle({ actor: { kind: 'host' }, action: 'event', params: { source, name, id, sender, account, chat, device: source === 'plugin:wechat' ? caller.identity : device, ...(of ? { of } : {}), ...(at ? { at } : {}), ...(text ? { text } : {}) } })
  }
  async function read(one, signal) {
    for (let wait = pause; !signal.aborted;) {
      const began = Date.now()
      try {
        const { gone, wanted } = await post(one, WATCH_MS, signal)
        // Moved, wanted elsewhere, or this computer has another name now: its home sees to it, and closes it where it has to.
        if (gone || wanted) await one.home.look()
        wait = pause
      } catch (error) {
        if (signal.aborted) return
        // Another program of this company reads: only one may (a second linxiq with the same folder).
        if (error.code !== 'COMPANY_MAIL_READ_ELSEWHERE' && wait === pause) log(`公司 ${one.id}：取信：${error.code ?? error.message}`)
        await sleep(wait, signal); wait = Math.min(wait * 2, 60_000)
        // The Server may be another one now, or from a backup: said once more where the company is.
        if (!signal.aborted) await one.home.look()
      }
      if (Date.now() - began < 200) await sleep(200, signal)      // a Server that does not wait
    }
  }

  // --- Requests ------------------------------------------------------------------------------------------------------------

  function actorOf(one, { run, as }, caller) {
    const device = caller.identity ? { device: caller.identity } : {}
    if (run !== undefined) {
      const [, id, key] = RUN.exec(String(run)) ?? (() => { throw companyError('INVALID', 'run 的写法不对，照派活文字里的原样写') })()
      return { kind: 'run', run: id, key, ...device }
    }
    if (caller.agent) return { kind: 'agent', identity: caller.identity, name: caller.name, ...device }
    if (caller.person && caller.user) return { kind: 'person', user: caller.user, name: caller.name, ...device }
    throw companyError('NOT_ALLOWED', as === 'window' ? '没有认出是谁在操作' : '这件事要在灵栖自己的窗口里操作')
  }
  /** Those that are here, or on their way: not those whose old file only waits for its person's word. */
  const living = one => ['here', 'leaving', 'arriving'].includes(one.home.status().state)

  /** A company here that this caller may know of; to everybody else there is none. */
  function find(id, caller) {
    // Just started, and not looked yet which there are, or stopping: to say "none" would have what was brought here thrown away.
    if (!at) throw companyError('OFFLINE', '灵栖正在启动，马上就好')
    const one = all.get(id)
    // Just come, and the Server has not said yet who is in it.
    if (one && living(one) && !one.record.users) throw companyError('OFFLINE', why(one))
    if (!one || !one.record.users?.some(({ user }) => user === caller.user)) throw companyError('NOT_FOUND', '这台电脑上没有这家公司')
    return one
  }
  /** Why it cannot be asked now. Never CLOSED: whoever has a change for it keeps it and sends it later, also to where it has gone. */
  function why(one) {
    const { state, trouble } = one.home.status()
    if (['leaving', 'arriving'].includes(state)) return '公司正在搬家，过一会儿再试'
    if (['gone', 'left'].includes(state)) return '公司搬到别处去了，这台电脑上的是旧的'
    return trouble?.message ?? '公司正在开张，马上就好'
  }
  /** moved: whoever asks looks anew where it is (where.js). */
  const here = one => { if (!open(one)) throw companyError('OFFLINE', why(one), living(one) ? undefined : { moved: true }) }
  /** The computers by their names, for what a person is about to read and sign. */
  async function name(one) {
    const { service, service: { pid } } = one
    if (!one.parts.names || one.named?.pid === pid && Math.abs(Date.now() - one.named.at) < NAMES_MS) return
    const names = await one.parts.names().catch(error => { log(`公司 ${one.id}：电脑的名字没拿到（${error.message}）`) })
    if (!names) return
    await service.handle({ actor: { kind: 'host' }, action: 'names', params: { names } })
    one.named = { pid, at: Date.now() }
  }
  async function request(one, { id, action, params = {}, approval, run, as }, caller) {
    here(one)
    const actor = actorOf(one, { run, as }, caller), { service } = one
    if (caller.agent) one.parts.seen?.(caller)
    if (NAMING.test(action)) await name(one)
    try { return await service.handle({ actor, action, params, ...(id ? { id } : {}), ...(approval ? { approval } : {}) }) }
    catch (error) { if (error.code === 'CLOSED' && one.service !== service) here(one); throw error }
  }
  async function watch(one, { after = 0, waitMs = 0 }, caller, signal) {
    here(one)
    actorOf(one, {}, caller)
    if (one.seq <= after) await new Promise(resolve => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); one.watchers.delete(look); resolve() }, look = () => { if (one.seq > after || !open(one)) done() }
      const timer = setTimeout(done, Math.min(Math.max(Number(waitMs) || 0, 0), WATCH_MS))
      one.watchers.add(look); signal?.addEventListener('abort', done); if (signal?.aborted) done()
    })
    here(one)
    const missed = one.changes.filter(change => change.seq > after), whole = after > 0 && after <= one.seq && one.seq - after <= missed.length
    return { seq: one.seq, ...(whole ? { kinds: [...new Set(missed.flatMap(change => change.kinds))] } : {}) }
  }

  return {
    sync,
    list: caller => [...all.values()].filter(one => living(one) && one.record.users?.some(({ user }) => user === caller.user)).map(one => ({ id: one.id, name: one.home.name ?? undefined, state: open(one) ? 'open' : one.home.status().state, ...(open(one) ? {} : { problem: why(one) }) })),
    has: id => all.has(id) && living(all.get(id)), /** Open here now. */ runs: id => all.has(id) && open(all.get(id)),
    diskConfigured: id => all.has(id) && existsSync(join(all.get(id).folder, 'disk.json')),
    // No RPC for connecting the bucket. Only the local window has this method.
    connectDisk(id, caller, keys, options) {
      const one = find(id, caller)
      here(one)
      return one.parts.disk.connect(caller, keys, options)
    },
    /** One operation of link.company for a company here; `caller`: { user, name, identity, agent, person } as linxiq found out. */
    async call({ op, company, ...params }, caller, signal) {
      const one = find(company, caller)
      switch (op) {
        case 'disk': {
          here(one)
          const actor = actorOf(one, params, caller), { service } = one
          return one.parts.disk.call(actor, request => service.handle(request), params, signal)
        }
        case 'request': return request(one, params, caller)
        case 'preview': return request(one, { ...params, params: { ...params.params, preview: true } }, caller)
        case 'watch': return watch(one, params, caller, signal)
        case 'event': return event(one, params, caller)
        // Stored while the company was away (outbox.js), now brought by its sender: the same letter as in the mailbox.
        case 'letter': here(one); return handIn(one, { ...params, from: { kind: caller.agent ? 'agent' : 'device', window: caller.person === true, user: caller.user, device: caller.identity, endpoint: caller.endpoint, name: caller.name, key: caller.key } })
        case 'online': case 'run':
          here(one)
          if (!one.parts[op]) throw companyError('INVALID', '这台电脑上的灵栖还不能让 Agent 上线等活，请更新灵栖')
          return one.parts[op](caller, params, signal)
        // Somebody's Agent is to go on in another program of it, although the first one is at work (online.js).
        case 'takeOver': {
          here(one)
          const [{ me }, { members }] = await Promise.all(['company.get', 'members.list'].map(action => request(one, { action }, caller))), member = members.find(other => other.id === params.member)
          if (member?.reach?.by !== 'online') throw companyError('NOT_FOUND', '没有这个自己上线的 Agent')
          if (!caller.person || !['owner', 'admin'].includes(me.access) && member.keeper !== me.member) throw companyError('NOT_ALLOWED', '只有负责它的人和管理员能点接管')
          one.parts.allowTakeOver(member.reach.identity)
          return {}
        }
        default: throw companyError('INVALID', `不认识 ${String(op).slice(0, 40)}`)
      }
    },
    /** A company begins here. `create`: the core's; `key`: made by the computer its person is at, and in their vault. */
    begin: ({ id, key, create }) => serial(async () => {
      if (!UUID.test(id)) throw companyError('INVALID', '公司编号不对')
      if (!at) throw companyError('OFFLINE', '这台电脑还没有登录灵栖')
      const known = all.get(id)
      if (known && known.home.status().state !== 'none') return { one: known }
      await mkdir(join(at, id), { recursive: true, mode: 0o700 })
      const one = known ?? take(id)
      one.record.users = [{ user: create.owner.user }]; one.record.owner = create.owner.user
      const making = one.home.create({ ...create, key })
      making.catch(() => {})
      return { one, making }
    }).then(async ({ one, making }) => {
      const late = AbortSignal.timeout(OPEN_MS)
      if (making) try { await inTime(making, OPEN_MS, companyError('OFFLINE', 'late')) } catch (error) {
        // Where the Server does not answer, nobody knows whether it has heard: the company stays, and opens once it has.
        if (one.home.status().state !== 'none') throw companyError('OFFLINE', '灵栖服务器没有回音。公司已经记在那台电脑上，连上就自己开张，不用再开一次')
        // Nothing of one that could not be made stays behind: whoever opened it tries again.
        await serial(async () => { all.delete(id); await one.home.close(); rmSync(one.folder, { recursive: true, force: true }) })
        throw error
      }
      while (!open(one) && !one.home.status().trouble && !late.aborted) await sleep(50, late)
      here(one)
      return { id, name: one.home.name }
    }),
    /** Away with it, its file and its key here: only once its owner has said so. */
    drop: (id, caller) => serial(async () => {
      const one = all.get(id)
      if (!one) return { dropped: false }
      if (caller.user !== (one.record.owner ?? caller.user) || !caller.person) throw companyError('NOT_ALLOWED', '只有老板本人能删')
      all.delete(id); await one.home.close()
      await dropped({ id, copies: one.record.copies ?? [] })
      rmSync(one.folder, { recursive: true, force: true })
      return { dropped: true }
    }),
    /** The home of one, also of a company that is not here (yet). */
    async home(id) {
      if (!at) await sync()
      if (!at) throw companyError('AUTH_REQUIRED', '先登录灵栖')
      return (all.get(id) ?? take(id)).home
    },
    /** Every company that has something here: { id, home, copies: where else it is backed up to }. */
    homes: () => [...all.values()].filter(one => one.home.status().state !== 'none').map(({ id, home, record }) => ({ id, home, copies: record.copies ?? [] })),
    /** Where else it is backed up to: [{ id, name }] */
    async keepOn(id, copies) { const one = all.get(id); one.record.copies = copies; save(one); one.home.retarget() },
    /** The program of one that is open here. */
    service: id => all.get(id)?.service,
    async close() { stopped = true; await serial(async () => { await Promise.all([...all.values()].map(one => one.home.close())); all.clear(); at = undefined }) },
  }
}
