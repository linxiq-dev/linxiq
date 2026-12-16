/**
 * The companies that live on this computer (docs/ai-team/design.md 5): each with its folder, its sealed key and its
 * program (service.js). A company is opened with the Server first, which knows where it lives now: a copy left behind by
 * a move must not go on working. Then the letters left for it while this computer was off are handed in, and only then it
 * begins to look after itself, so that it settles accounts before it gives out new work.
 *
 *   <home>/companies/<account>/<company>/company.json    { version, id, epoch, key (sealed), label, after, users, senders, device, was }
 *                                        company.db       the core's file, its contents encrypted
 *
 * Who is who is decided here for every request. A person is whoever this computer's own window speaks for, or the window
 * of another of their computers (the Server says that it is one, and never that of an Agent); an Agent's connection is an
 * Agent whatever it says; whoever shows the key of a run is that run.
 */
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { openLabel, sealLabel } from './keys.js'
import { companyError, FOR_GOOD, startCompany } from './service.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const RUN = /^([\w-]{1,60})\.([\w-]{1,100})$/
const WATCH_MS = 25_000
/** Changes remembered for those who wait for the next one: which tables they were in. */
const KEPT = 300
/** What the Server says when a company is no longer this computer's. */
const GONE = { COMPANY_MOVED: '公司搬到别处去了，这台电脑上的是旧的', COMPANY_ELSEWHERE: '公司不放在这台电脑上了', COMPANY_NOT_FOUND: '公司已经删掉了' }
/** Where the text a person signs is made. */
const NAMING = /^(?:member\.|card\.answer)/
const NAMES_MS = 30_000
/** The company could not be asked at all: the letter stays and is handed in later. One its program breaks on is tried so often:
 *  it must not stand before everybody else's for a week. */
const LATER = ['OFFLINE', 'AWAY', 'BROKEN'], BROKEN_TRIES = 5
const sleep = (ms, signal) => new Promise(resolve => { const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }, timer = setTimeout(done, ms); timer.unref?.(); if (signal?.aborted) done(); else signal?.addEventListener('abort', done) })

/**
 * @param {{ folder: () => Promise<string | undefined> | string | undefined, keys: ReturnType<typeof import('./keys.js').createCompanyKeys>,
 *   server: (method: string, path: string, body?: object, options?: object) => Promise<any>,
 *   self: () => Promise<{ device: string, endpoint: string, privateKey: string }>,
 *   letters: { companyMailKey, proveMailKey, openLetter }, knownKey?: (endpoint: string) => string | undefined, refusal?: (device: { deviceId: string, identityKey: string }) => Promise<{ code: string, message: string } | undefined>,
 *   hostOf: (company: object) => { host: object, begin?: () => unknown, close?: () => unknown, online?: Function, run?: Function, seen?: (caller: object) => void, allowTakeOver?: (identity: string) => void, names?: () => Promise<Record<string, string>> },
 *   webLetter?: (company: string, item: object, body: object) => Promise<{ action: string, params: object }>,
 *   log?: (line: string) => void, onChange?: (company: string, kinds: string[]) => void, program?: string, pause?: number }} options
 *   folder: of the account signed in now; server: a request with this computer's sign-in, errors carry the Server's code;
 *   knownKey, refusal: the key a device had when it came before, and why one may not come at all (vault-devices.js);
 *   hostOf: what the company does things through (host.js), for one company; online, run, seen: for Agents that wait by
 *   themselves (online.js); names: the account's computers, id → name
 */
export function createCompaniesHere({ folder, keys, server, self, letters, webLetter, knownKey = () => undefined, refusal = async () => undefined, hostOf, log = () => {}, onChange = () => {}, program, pause = 5_000 }) {
  /** id → the company as it stands here */
  const all = new Map()
  let at, stopped = false, work = Promise.resolve()
  const serial = fn => { const done = work.then(fn); work = done.catch(() => {}); return done }

  const save = one => writeFileAtomic(join(one.folder, 'company.json'), JSON.stringify(one.record) + '\n', 0o600)

  // --- Opening ---------------------------------------------------------------------------------------------------------

  /** Looks which companies the account signed in now has here; those of another one stop. */
  const sync = () => serial(async () => {
    const now = stopped ? undefined : await folder()
    if (now !== at) { await Promise.all([...all.values()].map(end)); all.clear(); at = now }
    if (!at || !existsSync(at)) return
    for (const id of readdirSync(at)) {
      if (!UUID.test(id) || all.has(id)) continue
      let record
      try { record = JSON.parse(readFileSync(join(at, id, 'company.json'), 'utf8')) } catch (error) { log(`公司 ${id}：读不出来（${error.message}）`); continue }
      if (record.version === 1 && record.id === id) take({ id, folder: join(at, id), record })
    }
  })
  function take(one, create) {
    Object.assign(one, { stop: new AbortController(), state: 'opening', seq: 0, changes: [], watchers: new Set(), name: undefined })
    all.set(one.id, one)
    one.running = opening(one, create)
    return one
  }
  /** Opened again where it failed only for now: a key the system does not give out yet, a program that did not start. */
  async function opening(one, create) {
    const { signal } = one.stop
    for (let wait = pause; !signal.aborted; wait = Math.min(wait * 2, 60_000)) {
      try { await open(one, create); return } catch (error) {
        one.state = 'broken'; one.problem = { code: error.code ?? 'BROKEN', message: error.message }
        log(`公司 ${one.id}：${error.message}`); wake(one)
        await shut(one)
        if (create || FOR_GOOD.includes(error.code)) return
        await sleep(wait, signal)
      }
    }
  }
  /** Its program, and what it does through this computer. */
  async function shut(one) {
    const { service, parts } = one
    one.service = one.parts = undefined
    await Promise.all([service?.close(), parts?.close?.()])
  }
  async function end(one) {
    one.stop.abort(); one.state = 'closed'; one.problem = { code: 'OFFLINE', message: '公司程序停了' }
    wake(one)
    await shut(one); await one.running; await shut(one)
  }
  const wake = one => { for (const look of [...one.watchers]) look() }

  /** Says where the company is, with the key letters to it are sealed to; learns who is in it. */
  async function announce(one, key) {
    const { privateKey, device } = await self(), mail = letters.companyMailKey(key), { epoch } = one.record
    const view = await server('POST', `/api/v1/companies/${one.id}/open`, { epoch, mail: { key: mail.publicKey, proof: letters.proveMailKey(privateKey, one.id, epoch, mail.publicKey) } }, { signal: one.stop.signal })
    const { was = [], device: before } = one.record
    Object.assign(one.record, { epoch: Math.max(epoch, view.epoch), owner: view.owner, users: view.users ?? one.record.users, people: view.people, device,
      ...(before && before !== device ? { was: [...was.filter(id => id !== device), before].slice(-20) } : {}) })
    one.mail = mail
    // No room on the disk: the Server is asked again after the next start; meanwhile the company can be read.
    try { save(one) } catch (error) { log(`公司 ${one.id}：没能写下（${error.message}）`) }
  }
  /**
   * Whether it is this computer's all the same: signing out ends a device for good, and signed in again the computer is
   * another one to the Server. Nobody has moved the company since (the epoch is the one known here) and the computer it is
   * said to be on is no longer the account's, so that was this one; the Server is told. A copy on another computer has no
   * key that opens there.
   */
  async function ours(one) {
    const [view, { device }] = await Promise.all([server('GET', `/api/v1/companies/${one.id}`), self()]), { epoch } = one.record
    if (view.epoch === epoch && view.place.device && view.place.device !== device && !view.place.endpoint) view.epoch = (await server('POST', `/api/v1/companies/${one.id}/move`, { epoch, place: { device }, label: one.record.label })).epoch
    // Told before, and the answer lost: from a holder to itself goes no other move.
    else if (view.epoch !== epoch + 1 || view.place.device !== device) return false
    one.record.epoch = view.epoch; save(one)
    return true
  }

  /** The same, where the Server knows this computer by another name than it did; throws a code of GONE where it is really gone. */
  async function claim(one, key) {
    try { await announce(one, key) } catch (error) {
      if (!GONE[error.code] || error.code === 'COMPANY_NOT_FOUND' || !await ours(one)) throw error
      await announce(one, key)
    }
  }

  async function open(one, create) {
    const { signal } = one.stop, key = await keys.unseal(one.record.key)
    one.name = openLabel(key, one.id, one.record.label)
    for (let wait = pause; !signal.aborted;) {
      try { await claim(one, key); break } catch (error) {
        if (GONE[error.code]) return leave(one, error.code)
        // Nobody knows now whether it still belongs here: it waits for the Server.
        one.state = 'waiting'; one.problem = { code: 'OFFLINE', message: '还没连上灵栖服务器，连上就开张' }
        wake(one)
        await sleep(wait, signal); wait = Math.min(wait * 2, 60_000)
      }
    }
    if (signal.aborted) return
    const asked = async (actor, action, params = {}) => { if (!one.service) throw companyError('OFFLINE', '公司程序停了'); return one.service.handle({ actor, action, params }) }
    const parts = one.parts = await hostOf({ id: one.id, get name() { return one.name }, folder: one.folder, get epoch() { return one.record.epoch }, get owner() { return one.record.owner },
      /** What this computer was called before it was signed out and in again: members here may still be known by it. */
      get was() { return one.record.was ?? [] },
      /** What the host has for the company: how runs go, who is there. */
      tell: (action, params) => asked({ kind: 'host' }, action, params),
      ask: (action, params) => asked({ kind: 'person', user: one.record.owner }, action, params),
      /** Throws for a key that is not this run's. */
      knows: (run, key) => asked({ kind: 'run', run, key }, 'company.get') })
    if (signal.aborted) return
    const service = one.service = startCompany({ file: join(one.folder, 'company.db'), key, host: parts.host, ...(create ? { create } : {}), ...(program ? { program } : {}), log: line => log(`公司“${one.name ?? one.id}”：${line}`) })
    service.on('change', ({ seq, kinds }) => {
      one.seq = seq
      // Its program is a new one: in which tables the last changes were, nobody knows.
      if (kinds.length) { one.changes.push({ seq, kinds }); if (one.changes.length > KEPT) one.changes.shift() } else one.changes = []
      wake(one); onChange(one.id, kinds)
      if (kinds.includes('company')) void rename(one, key).catch(error => log(`公司 ${one.id}：名字没有更新（${error.message}）`))
    })
    await service.ready(60_000)
    if (service.empty) throw companyError('EMPTY', '这家公司上次没有开成，里面什么也没有。删掉它，再开一次')
    one.state = 'open'; one.problem = undefined
    wake(one)
    let last
    try { last = await post(one, 0) } catch (error) { log(`公司 ${one.id}：先前的信没取到（${error.message}）`) }
    if (signal.aborted) return
    if (last?.gone) return leave(one, last.gone)
    await service.begin()
    await parts.begin?.()
    one.reading = read(one)
  }
  function leave(one, code) {
    one.state = 'gone'; one.problem = { code, message: GONE[code] }
    log(`公司 ${one.id}：${GONE[code]}`); wake(one)
    void shut(one)
  }

  async function rename(one, key) {
    const { name } = await one.service.handle({ actor: { kind: 'person', user: one.record.owner }, action: 'company.get', params: {} })
    if (name === one.name) return
    const label = sealLabel(key, one.id, name)
    await server('PATCH', `/api/v1/companies/${one.id}`, { label, epoch: one.record.epoch })
    one.name = name; one.record.label = label; save(one)
  }

  // --- Letters -----------------------------------------------------------------------------------------------------------

  /** Fetches and hands in what waits, once. → { gone } when the company is not this computer's any more */
  async function post(one, wait) {
    const { signal } = one.stop
    for (;;) {
      const query = new URLSearchParams({ epoch: one.record.epoch, after: one.record.after ?? 0, wait, ...(one.record.people === undefined ? {} : { people: one.record.people }) })
      let got
      try { got = await server('GET', `/api/v1/company-mail/${one.id}?${query}`, undefined, { signal, timeoutMs: wait + 20_000 }) } catch (error) { if (GONE[error.code]) return { gone: error.code }; throw error }
      if (got.people !== one.record.people) { const view = await server('GET', `/api/v1/companies/${one.id}`); Object.assign(one.record, { users: view.users, people: got.people }); save(one) }
      for (const item of got.items) {
        try { await handIn(one, item) } catch (error) {
          if (error.code === 'BROKEN') one.broke = { seq: item.seq, tries: one.broke?.seq === item.seq ? one.broke.tries + 1 : 1 }
          if (LATER.includes(error.code) && !(error.code === 'BROKEN' && one.broke.tries >= BROKEN_TRIES)) throw error
          // The sender asks again over its own connection and hears it there; here it is only gone.
          log(`公司 ${one.id}：一封信没有收（${error.code ?? error.message}）`)
        }
        one.record.after = item.seq
      }
      if (got.items.length) { save(one); await server('POST', `/api/v1/company-mail/${one.id}/ack`, { epoch: one.record.epoch, upTo: one.record.after }) }
      if (!got.more) return {}
    }
  }
  /** One letter: opened, its sender made out, done. */
  async function handIn(one, { id, expires, from, sealed }) {
    const sender = from.endpoint ?? from.user
    // A device met before is known by the key it had then, whatever the Server says now; a web page has a key for itself.
    const known = from.endpoint && (knownKey(from.endpoint) ?? one.record.senders?.[from.endpoint]), key = known ?? from.key
    // Which devices are the owner's, their vault may say; of other people's it knows nothing.
    const refused = from.endpoint && from.user === one.record.owner && await refusal({ deviceId: from.endpoint, identityKey: key })
    if (refused) throw companyError(refused.code, refused.message)
    const { body } = letters.openLetter({ company: one.id, id, expires }, sealed, one.mail, { from: sender, key })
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
  async function event(one, { source, name, of, id, at, text }, caller) {
    here(one)
    const { members } = caller.agent ? {} : await one.service.handle({ actor: { kind: 'person', user: one.record.owner }, action: 'members.list', params: {} })
    if (!members?.some(({ kind, reach, state, access }) => kind === 'person' && reach.user === caller.user && state === 'active' && access !== 'viewer')) throw companyError('NOT_ALLOWED', '只有公司里的人的电脑能报外面的事')
    return one.service.handle({ actor: { kind: 'host' }, action: 'event', params: { source, name, id, ...(of ? { of } : {}), ...(at ? { at } : {}), ...(text ? { text } : {}) } })
  }
  async function read(one) {
    const { signal } = one.stop, known = async () => claim(one, await keys.unseal(one.record.key))
    for (let wait = pause; !signal.aborted;) {
      const began = Date.now()
      try { const { gone } = await post(one, WATCH_MS); if (gone) await known(); wait = pause } catch (error) {
        if (signal.aborted) return
        if (GONE[error.code]) return leave(one, error.code)
        // Another program of this company reads: only one may (a second linxiq with the same folder).
        if (error.code !== 'COMPANY_MAIL_READ_ELSEWHERE' && wait === pause) log(`公司 ${one.id}：取信：${error.code ?? error.message}`)
        await sleep(wait, signal); wait = Math.min(wait * 2, 60_000)
        // The Server may be another one now, or from a backup: said once more where the company is.
        try { await known() } catch (again) { if (GONE[again.code]) return leave(one, again.code) }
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
  /** A company here that this caller may know of; to everybody else there is none. */
  function find(id, caller) {
    // Just started, and not looked yet which there are, or stopping: to say "none" would have what was brought here thrown away.
    if (!at) throw companyError('OFFLINE', '灵栖正在启动，马上就好')
    const one = all.get(id)
    if (!one || !one.record.users?.some(({ user }) => user === caller.user)) throw companyError('NOT_FOUND', '这台电脑上没有这家公司')
    return one
  }
  const here = one => { if (one.state !== 'open') throw companyError(one.problem?.code === 'EMPTY' ? 'EMPTY' : 'OFFLINE', one.problem?.message ?? '公司正在开张，马上就好') }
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
    catch (error) { if (error.code === 'CLOSED' && one.state !== 'open') here(one); throw error }
  }
  async function watch(one, { after = 0, waitMs = 0 }, caller, signal) {
    here(one)
    actorOf(one, {}, caller)
    if (one.seq <= after) await new Promise(resolve => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); one.watchers.delete(look); resolve() }, look = () => { if (one.seq > after || one.state !== 'open') done() }
      const timer = setTimeout(done, Math.min(Math.max(Number(waitMs) || 0, 0), WATCH_MS))
      one.watchers.add(look); signal?.addEventListener('abort', done); if (signal?.aborted) done()
    })
    here(one)
    const missed = one.changes.filter(change => change.seq > after), whole = after > 0 && after <= one.seq && one.seq - after <= missed.length
    return { seq: one.seq, ...(whole ? { kinds: [...new Set(missed.flatMap(change => change.kinds))] } : {}) }
  }

  return {
    sync,
    list: caller => [...all.values()].filter(one => one.record.users?.some(({ user }) => user === caller.user)).map(one => ({ id: one.id, name: one.name, state: one.state, ...(one.problem ? { problem: one.problem.message } : {}) })),
    has: id => all.has(id), /** Open here now. */ runs: id => all.get(id)?.state === 'open',
    /** One operation of link.company for a company here; `caller`: { user, name, identity, agent, person } as linxiq found out. */
    async call({ op, company, ...params }, caller, signal) {
      const one = find(company, caller)
      switch (op) {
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
    /** A company begins here. `create`: the core's; the Server already knows that it lives on this computer. */
    begin: ({ id, key, name, create }) => serial(async () => {
      if (!UUID.test(id)) throw companyError('INVALID', '公司编号不对')
      if (!at) throw companyError('OFFLINE', '这台电脑还没有登录灵栖')
      if (all.has(id)) return { one: all.get(id) }
      const path = join(at, id)
      const one = { id, folder: path, record: { version: 1, id, epoch: 1, key: await keys.seal(key), label: sealLabel(key, id, name), users: [{ user: create.owner.user }], owner: create.owner.user, after: 0 } }
      save(one)
      return { one: take(one, create), made: true }
    }).then(async ({ one, made }) => {
      const late = AbortSignal.timeout(30_000)
      while ((one.state === 'opening' || made && one.state === 'waiting') && !late.aborted) await sleep(50, late)
      if (one.state === 'open') return { id, name: one.name }
      // Nothing of one that has just been made stays behind: whoever opened it tries again. One that was here before is left alone.
      if (made) await serial(async () => { all.delete(id); await end(one); rmSync(one.folder, { recursive: true, force: true }) })
      throw companyError(one.problem?.code ?? 'OFFLINE', one.problem?.message ?? '公司没有开起来，请再试一次')
    }),
    /** Away with it, its file and its key here: only once its owner has said so. */
    drop: (id, caller) => serial(async () => {
      const one = all.get(id)
      if (!one) return { dropped: false }
      if (caller.user !== one.record.owner || !caller.person) throw companyError('NOT_ALLOWED', '只有老板本人能删')
      all.delete(id); await end(one); rmSync(one.folder, { recursive: true, force: true })
      return { dropped: true }
    }),
    /** For what keeps its copies (backup.js): the running company with its key, its record and how it is told of a new epoch. */
    running: id => { const one = all.get(id); return one && { id, folder: one.folder, record: one.record, service: one.service, name: one.name, state: one.state, key: () => keys.unseal(one.record.key), save: () => save(one) } },
    ids: () => [...all.keys()],
    async close() { stopped = true; await serial(async () => { await Promise.all([...all.values()].map(end)); all.clear(); at = undefined }) },
  }
}
