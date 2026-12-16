/**
 * linxiq's AI companies on this computer, put together (docs/ai-team/design.md 5, 8): those that live here (here.js), the
 * way to all of the account's (where.js), their window (window.js), notes (reminders.js), the person's signature (sign.js)
 * and keys (keys.js). main.mjs hands in what linxiq has and passes on:
 *
 *   device(params, caller, signal)   the device method link.company. caller: { user, name, identity, agent, person, endpoint,
 *                                    key }, as the Server and the connection say, never as the request does
 *   show(to?)                        the window, from the tray; with no company yet it begins with opening one
 *   sync()                           after linxiq signed in, connected or signed out
 *   hosted(count)                    the Server's word in how many hosted companies the person is (notices.js)
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createEmployees } from './employees.js'
import { createCompanyEvents } from './events.js'
import { createCompaniesHere } from './here.js'
import { createHost } from './host.js'
import { createHostedWork } from './hosted.js'
import { accountFolder, createCompanyKeys, newCompanyKey, openLabel, sealLabel } from './keys.js'
import { createOnline } from './online.js'
import { createOutbox } from './outbox.js'
import { createCompanyNotes, createReminders, HERE_MS } from './reminders.js'
import { companyError, inTime } from './service.js'
import { createSigner, verifyApproval } from './sign.js'
import { createWebPeers } from './web-peers.js'
import { createWhere } from './where.js'
import { createCompanyWindow } from './window.js'

/** Agents seen working as members on a real computer (agent-runtime/catalog.js names them all). */
const TESTED = new Set(['codex'])
/** Agents that say what they spent. */
const COST_SEEN = new Set(['claude-code'])
const AGENT_SOURCES = ['linxiq-agent', 'codex', 'claude-code']
const ASK_MS = 8_000
/** How long the account's list of computers is waited for: it comes from the Server, which may not answer. */
const LIST_MS = 4_000
/** What a company's computer asks for it where its person may be; with the rest, what linxiq answers without the company. */
const HOLDER = new Set(['here', 'note', 'unnote']), LOCAL = new Set([...HOLDER, 'open', 'drop', 'list', 'events'])

/** The pages, beside the runtime as it is shipped; in a checkout, where the SDK keeps them. */
export function pagesFile() {
  const shipped = join(dirname(process.argv[1] ?? '.'), 'company', 'index.html')
  return existsSync(shipped) ? shipped : fileURLToPath(new URL('../../../core/sdk/company/ui/index.html', import.meta.url))
}

/**
 * @param {{ home: string, account: () => { server: string, account: string } | undefined, name: () => string,
 *   request: (method: string, path: string, body?: object, options?: { signal?: AbortSignal, timeoutMs?: number }) => Promise<any>,
 *   host: () => { device?: string, endpoint: string, publicKey: string, privateKey: string } | undefined, hostKnows: (endpoint: string) => string | undefined, refusal?: (device: object) => Promise<object | undefined>,
 *   link: () => Promise<{ devices(): Promise<object[]>, connect(device: string): Promise<{ rpc: Function }>, drop?(device: string): unknown, self(): Promise<{ endpoint: string, privateKey: string }>,
 *     knows(endpoint: string): string | undefined, post(path: string, body: object): Promise<any> }>,
 *   keeper: object, vault: () => object, prepare?: (folder: string) => Promise<void>, letters: object,
 *   pages?: object, notes?: object, agents: (device: string, params: object, signal?: AbortSignal) => Promise<any>,
 *   confirm?: (step: { title: string, details: string[] }) => Promise<any>, keeping?: object, openVault: () => unknown, openUrl: (url: string) => void, reveal?: (path: string) => Promise<any>,
 *   log?: (line: string) => void, program?: string }} options
 *   account: signed in now; request: to the Server with this computer's own sign-in; host: this computer as the Server knows it;
 *   hostKnows, knows: the pinned key of a device that came here, of a computer reached from here; link: the controller side;
 *   plugins, services: what happens on this computer (events.js);
 *   agents: one request to the Agents on a computer of the account; keeping: copies and moving (backup.js)
 */
export function createCompanies({ home, account, name, request, host, hostKnows, refusal, link, keeper, vault, prepare, letters, pages, notes, agents, confirm, keeping = {}, openVault, openUrl, reveal, plugins, services, log = () => {}, program, pause }) {
  const root = join(home, 'companies')
  let prepared
  /** The folder of the companies, nobody's but linxiq's; made before the first thing is written into it. */
  const ready = () => prepared ??= Promise.resolve(prepare?.(root)).catch(error => { prepared = undefined; throw error })
  const folder = () => { const who = account(); return who && join(root, accountFolder(who.server, who.account)) }
  const keys = createCompanyKeys({ keeper, vault })

  // --- This computer, as the Server knows it -------------------------------------------------------------------------------

  let who, whose
  async function me() {
    const now = host(), signed = JSON.stringify(account() ?? null)
    if (!now) throw companyError('OFFLINE', '灵栖还没登录，或者还在连接')
    // Signed in again after its sign-in had run out, this computer is another one to the Server.
    if (!who || whose !== signed || who.device !== now.device) {
      const told = await request('GET', '/api/v1/me/ai-device-control').catch(() => { throw companyError('OFFLINE', '连不上灵栖服务器') })
      if (!told.user) throw companyError('ELSEWHERE', '灵栖服务器还不支持 AI 公司')
      who = { user: told.user, identity: told.identity, device: now.device }; whose = signed
    }
    return { user: who.user, identity: who.identity, name: account().account.split('@')[0], agent: false, person: true, endpoint: now.endpoint, key: now.publicKey }
  }
  const isHere = place => { const now = host(); return Boolean(now) && [now.device, now.endpoint, who?.identity].filter(Boolean).some(id => id === place.device || id === place.endpoint) }

  const eligible = device => !device.harnessVersion && !device.organizationShare && !device.assistGrant
  /** The account's computers with linxiq: this one, then the others, as last heard where the Server does not answer. */
  let others = []
  async function computers() {
    const own = await me(), asked = link().then(one => one.devices()).then(all => { if (whose === JSON.stringify(account() ?? null)) others = all })
    await inTime(asked, LIST_MS, new Error('no list')).catch(() => {})
    return [{ id: own.identity, name: name(), online: true, here: true, platform: process.platform },
      ...others.filter(eligible).map(device => ({ id: device.deviceId, name: device.name, online: device.online === true, platform: device.platform, ...(device.lastSeenAt ? { seenAt: device.lastSeenAt } : {}) }))]
  }
  const rpc = (device, params, ms) => inTime(link().then(one => one.connect(device)).then(client => client.rpc('link.company', { as: 'window', ...params }, undefined, { timeoutMs: ms })), ms, companyError('OFFLINE', '那台电脑没有回音'))

  // --- The companies here ----------------------------------------------------------------------------------------------------

  const here = createCompaniesHere({ folder, keys, server: request, self: async () => host() ?? (() => { throw companyError('OFFLINE', '灵栖还在连接') })(), letters, knownKey: hostKnows, refusal, hostOf, log, program, pause,
    webLetter: (company, item, body) => web.letter(company, item, body), onChange: (company, kinds) => { if (!kinds.length || kinds.some(kind => kind === 'signers' || kind === 'members')) void web.changed(company).catch(error => log(`网页：${error.message}`)) } })
  // Pages in browsers, over the Server: their person is known by their passkey alone, and gets no further than a window here.
  const web = createWebPeers({ crypto: letters, identity: host, origin: () => { const at = account()?.server; return at && new URL(at).origin }, log,
    mailKey: async company => { const one = here.running(company); return one && one.state !== 'gone' ? letters.companyMailKey(await one.key()) : undefined },
    call: (params, caller, signal) => here.call(params, caller, signal),
    // Computers and Agents of this account are nobody else's business in a company of several people.
    home: async (op, args, caller) => { if (caller.user !== (await me()).user) throw companyError('ELSEWHERE', '这一步要公司老板在灵栖里做'); return homeCalls[op.slice(5)](args) } })
  function hostOf(company) {
    const report = ({ run, update }) => company.tell('run.update', { run, ...update }), presence = given => { void company.tell('presence', given).catch(error => log(`在不在线没有记上：${error.message}`)) }
    // Under the names this computer had before, too: what a member's `reach` says was signed, and stays as it is.
    const all = async () => { const [own, ...rest] = await computers(); return [own, ...company.was.map(id => ({ ...own, id })), ...rest] }
    const ask = async (device, ...given) => agents(company.was.includes(device) ? (await me()).identity : device, ...given)
    const of = { file: join(company.folder, 'members.json'), company: () => company.name, report, presence, computers: all, log }
    const employees = createEmployees({ ...of, id: company.id, ask }), online = createOnline({ ...of, file: join(company.folder, 'online.json'), look: company.ask, knows: company.knows, confirm: confirm && (step => confirm({ ...step, kind: 'company.takeOver', before: 'agent.new' })) })
    const reminders = createReminders({ company, notice: body => request('POST', '/api/v1/company-notice', body), log,
      computers: async () => (await computers()).filter(one => one.online).map(one => ({ id: one.id, ask: params => one.here ? me().then(caller => device(params, caller)) : rpc(one.id, params, ASK_MS) })) })
    // Whoever has just been hired may be on a computer that was there all the time: said again, it is theirs too.
    const memberTry = async given => { const answer = await employees.memberTry(given); if (answer.ok) presence({ device: given.reach.device, state: 'online', since: Date.now() }); return answer }
    return { host: createHost({ employees: { ...employees, memberTry }, online, notify: reminders.notify, unnotify: reminders.unnotify, verify: async given => verifyApproval(given, account()?.server) }),
      online: online.online, run: online.run, seen: online.seen, allowTakeOver: online.allowTakeOver, names: async () => Object.fromEntries((await all()).map(one => [one.id, one.name])), begin() { employees.start(); online.start() }, close: () => Promise.all([employees.close(), online.close()]) }
  }

  // --- All of them ------------------------------------------------------------------------------------------------------------------

  let box, boxOf
  const outbox = () => {
    const at = folder()
    if (!at) return { count: () => 0, flush: async () => {}, async put() { throw companyError('OFFLINE', '灵栖还没登录') } }
    if (boxOf !== at) {
      box?.close(); boxOf = at
      box = createOutbox({ file: join(at, 'outbox.json'), letters, log, self: async () => (await link()).self(),
        async place(id) { const { place, epoch, mail } = await where.get(id); return { epoch, mail, identityKey: isHere(place) ? host()?.publicKey : (await link()).knows(place.endpoint) } },
        post: async (id, letter) => (await link()).post(`/api/v1/company-mail/${id}`, letter),
        deliver: (id, letter) => where.send(id, 'letter', letter),
        settled({ company }, error) {
          if (!error) return
          log(`先前存下的一件事没办成：${error.message}`)
          notes?.put({ id: `outbox/${company}`, from: 'AI 公司', text: `公司不在线时存下的一件事，没办成：${error.message}`.slice(0, 400), buttons: ['打开看看'], heard: ({ button }) => button && void show(`/c/${company}/tasks`) })
        } })
    }
    return box
  }
  const nameByKey = async (id, label) => { const kept = await keys.load(id); return kept && [kept.key, ...kept.before].map(key => openLabel(key, id, label)).find(Boolean) }
  const where = createWhere({ file: () => { const at = folder(); return at && join(at, 'known.json') }, here, server: request, me, isHere, outbox, log, nameOf: nameByKey, connect: async device => (await link()).connect(device), drop: device => void link().then(one => one.drop?.(device), () => {}),
    online: async device => (await computers()).find(one => one.id === device)?.online })

  // --- The person: their signature, the window, notes -------------------------------------------------------------------------

  /** What happens on this computer and may begin work in one of them. */
  const events = createCompanyEvents({ computer: name, plugins, services, log, send: where.event, tell: (id, event) => where.send(id, 'event', event), companies: async () => account() ? Promise.all((await where.list()).map(async one => ({ id: one.id, mine: one.mine === true, name: await where.name(one) }))) : [] })

  let signer, signerOf
  const signing = () => {
    const at = folder()
    if (!at) throw companyError('OFFLINE', '灵栖还没登录')
    if (signerOf !== at) { signerOf = at; signer = createSigner({ file: join(at, 'signer.json'), seal: keys.seal, unseal: keys.unseal, label: name }) }
    return signer
  }
  const sign = async (company, look) => signing().sign({ ...look, company }, (await where.request(company, { action: 'company.get' })).signers ?? [])
  const companyNotes = notes && createCompanyNotes({ notes, request: where.request, sign, busy: () => window?.isOpen() === true, open: (company, to) => void show(`/c/${company}${to}`).catch(error => log(`窗口没打开：${error.message}`)), log })

  async function places() {
    const all = await where.list({ fresh: true })
    return { hosting: where.hosting() ?? null, items: await Promise.all(all.map(async one => ({ id: one.id, name: await where.name(one), mine: one.mine === true, ...(one.waiting ? { waiting: one.waiting } : {}),
      place: one.place.hosted ? { hosted: true, ...where.hosting() } : { device: one.place.device, name: one.place.name ?? '一台电脑', online: one.place.online === true || isHere(one.place) } }))) }
  }
  /** The person's vault takes the company's key; where it cannot, they are led to it. */
  async function needVault() {
    const state = await keys.vault().catch(error => { throw companyError('OFFLINE', `没问到保险箱开没开：${error.message}`) })
    if (!state.ready) { void Promise.resolve().then(openVault).catch(error => log(`保险箱页没打开：${error.message}`)); throw companyError('VAULT_LOCKED', state.enabled ? '先在这台电脑上打开保险箱，公司的钥匙要存一把进去' : '先开通保险箱，公司的钥匙要存一把进去') }
  }
  /** `again`: a hosted one that was begun and got no further; not given up for failing once more. */
  async function begin({ name: called, goal, place, company: again }) {
    const own = await me(), id = again ?? randomUUID(), zone = Intl.DateTimeFormat().resolvedOptions().timeZone, about = { name: called, ...(goal ? { goal } : {}), zone, signer: await signing().signer() }
    if (place.hosted) {
      await request('POST', '/api/v1/companies', { id, place: { hosted: true }, label: called })
      try { await where.list({ fresh: true }); await where.send(id, 'request', { id: `create:${id}`, action: 'company.create', params: about }) } catch (error) { if (!again) await request('DELETE', `/api/v1/companies/${id}`).catch(() => {}); throw error }
    } else {
      await needVault()
      const key = newCompanyKey(), open = { op: 'open', company: id, key: key.toString('base64url'), ...about, owner: own.name.slice(0, 40) }
      // Into the vault before anything is written with it: from then on it can be got back.
      await keys.save(id, { key, name: called })
      try {
        await request('POST', '/api/v1/companies', { id, place: { device: place.device }, label: sealLabel(key, id, called) })
        if (isHere(place)) await device(open, own); else await rpc(place.device, open, 60_000)
      } catch (error) {
        // It may be open there all the same, and only the answer lost: its key stays as long as the Server has it.
        await request('DELETE', `/api/v1/companies/${id}`).then(() => keys.forget(id)).catch(() => {})
        throw error.code === 'METHOD_NOT_FOUND' ? companyError('ELSEWHERE', '那台电脑上的灵栖太旧，先更新它') : error
      }
    }
    return (await places()).items.find(one => one.id === id)
  }
  const elsewhere = what => async () => { throw companyError('ELSEWHERE', `这台电脑上的灵栖还不能${what}`) }
  let led = false
  const homeCalls = {
    companies: places, computers: async () => (await computers()).map(({ platform, ...one }) => ({ here: false, ...one, system: { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[platform] ?? platform })),
    candidates,
    async vault() {
      const { ready, enabled } = await keys.vault()
      // Led there once; after that they say themselves that they have been.
      if (!ready && !led) { led = true; void Promise.resolve().then(openVault).catch(error => log(`保险箱页没打开：${error.message}`)) }
      return { ready, enabled }
    },
    /** What could begin a task by itself, on all of the person's computers that are on: { items, notes } (events.js). */
    async events({ company }, signal) {
      if ((await where.get(company)).place.hosted) return where.send(company, 'home.events', {}, signal)
      const all = await computers(), off = all.filter(one => !one.online), found = await Promise.all(all.filter(one => one.online).map(one => one.here ? events.offers(company)
        : rpc(one.id, { op: 'events', company }, ASK_MS).catch(error => ({ items: [], notes: [['INVALID', 'NOT_FOUND'].includes(error.code) ? `${one.name} 上的灵栖太旧，先更新它` : `${one.name} 没有回音，上面的这次看不到`] }))))
      return { items: found.flatMap(one => one.items), notes: [...found.flatMap(one => one.notes), ...(off.length ? [`${off.map(one => one.name).join('、')} 现在不在线，上面的要等它开机才看得到`] : [])] }
    },
    open: ({ plan }) => begin(plan),
    backup: async ({ company }, signal) => (await where.get(company)).place.hosted ? where.send(company, 'home.backup', {}, signal) : (keeping.backup ?? elsewhere('备份公司'))(company), move: args => (keeping.move ?? elsewhere('搬公司'))(args), moving: args => (keeping.moving ?? elsewhere('搬公司'))(args), dropOld: ({ company }) => (keeping.dropOld ?? elsewhere('搬公司'))(company),
    async close({ company }) {
      const one = await where.get(company)
      if (!one.mine) throw companyError('NOT_ALLOWED', '只有老板本人能删')
      if (one.place.device) await (isHere(one.place) ? device({ op: 'drop', company }, await me()) : rpc(one.place.device, { op: 'drop', company }, 30_000).catch(error => { throw companyError('OFFLINE', `${one.place.name ?? '放公司的电脑'} 连不上，等它在线再删，免得留一份在那里（${error.message}）`) }))
      await request('DELETE', `/api/v1/companies/${company}`)
      await keeping.forget?.(company)
      if (one.place.device) await keys.forget(company).catch(error => log(`保险箱里的公司钥匙没清掉：${error.message}`))
      await where.list({ fresh: true })
    },
    async invite({ company, email }) { const { link: url, emailed } = await request('POST', `/api/v1/companies/${company}/invites`, { email }); return { link: url, emailed } },
    /** Those nobody has used yet, for its owner. */
    async invites({ company }) { return { items: (await request('GET', `/api/v1/companies/${company}`)).invites ?? [] } },
    async withdraw({ company, invite }) { await request('DELETE', `/api/v1/companies/${company}/invites/${encodeURIComponent(invite)}`) },
    signer: async () => signing().signer(),
    async openItem({ item = {} }) {
      if (item.url) { if (!/^https?:\/\//i.test(item.url)) throw companyError('INVALID', '这不是一个网址'); openUrl(item.url); return }
      const own = await me()
      if (item.device && item.device !== own.identity) throw companyError('ELSEWHERE', `文件在 ${(await computers()).find(one => one.id === item.device)?.name ?? '另一台电脑'} 上：${item.path}`)
      if (!item.path || !reveal) throw companyError('ELSEWHERE', '这里打不开它')
      // An Agent wrote this path. One on another machine's share would have Windows sign in there with the person's name.
      if (!isAbsolute(item.path) || /^[\\/]{2}/.test(item.path)) throw companyError('INVALID', `这不是这台电脑上的一个文件：${item.path}`)
      if (!existsSync(item.path)) throw companyError('NOT_FOUND', `文件已经不在这里了：${item.path}`)
      await reveal(item.path)
    },
  }
  /** Who can be hired: the Agents the account's computers can start, and those that connect by themselves. */
  async function candidates() {
    const roster = await roll(), own = await me()
    const started = roster.flatMap(one => one.agents.map(agent => ({ id: `${one.device}/${agent.id}`, name: agent.name, kind: one.device === own.identity ? 'here' : 'remote', agent: agent.id, device: one.device, deviceName: one.name, online: one.state !== 'offline', tested: TESTED.has(agent.id), sandbox: agent.folder === true,
      abilities: { waits: false, wakes: true, computer: true, cost: COST_SEEN.has(agent.id) ? 'seen' : 'unseen', good: [] } })))
    const { items = [] } = await request('GET', '/api/v1/account/devices?identity=application').catch(() => ({})), group = item => item.deviceGroup?.id ?? item.identityId ?? item.deviceId
    // An Agent on one of the person's own computers is started there; here are those linxiq cannot start.
    const own_ = new Set(items.filter(item => item.role === 'host' && item.connectionSource === 'linxiq' && ['darwin', 'win32'].includes(item.platform)).map(group))
    const cloud = items.filter(item => item.role === 'client' && AGENT_SOURCES.includes(item.connectionSource) && !own_.has(group(item)))
      .map(item => ({ id: item.identityId ?? item.deviceId, name: item.displayName || item.name, kind: 'cloud', agent: 'online', identity: item.identityId ?? item.deviceId, online: item.online === true, ...(item.lastSeenAt ? { seenAt: item.lastSeenAt } : {}), tested: false, sandbox: false,
        abilities: { waits: true, wakes: false, computer: false, cost: 'unseen', good: [] } }))
    return [...started, ...cloud]
  }
  const roll = async () => { const one = createEmployees({ file: join(root, 'none.json'), company: () => '', report: async () => ({}), presence() {}, computers, log, ask: agents }); try { return await one.roster() } finally { await one.close() } }

  // --- Work for hosted companies --------------------------------------------------------------------------------------------------------

  let work, workOf
  /** In how many hosted companies the person is, as the Server says with its notices: for those this computer waits. */
  function hosted(count) {
    const at = account() && folder()
    if (workOf !== at) { void work?.close(); work = undefined; workOf = at }
    if (!at || !count && !work) return
    work ??= createHostedWork({ folder: at, ask: (body, signal) => request('POST', '/api/v1/company-work', body, { signal, timeoutMs: 40_000 }), agents, confirm, log, tested: agent => TESTED.has(agent), events: events.offers,
      self: async () => ({ id: (await me()).identity, name: name() }), nameOf: async id => where.name(await where.get(id)), notes: companyNotes, present: async () => { const idle = pages?.available() && await pages.idle(); return Boolean(idle) && !idle.locked && idle.idle < HERE_MS } })
    work.sync(count)
  }

  const window = pages && createCompanyWindow({ pages, file: pagesFile, where, sign, home: homeCalls, log })
  async function show(to) {
    if (!window || !pages.available()) throw new Error('这台电脑上的灵栖没有带窗口程序（linxiq-pages）')
    led = false
    return window.show(to)
  }

  // --- link.company --------------------------------------------------------------------------------------------------------------------

  async function device(params, caller, signal) {
    const { op, company } = params ?? {}
    if (!LOCAL.has(op)) return here.call(params, caller, signal)
    if (op === 'list') return { companies: here.list(caller) }
    const own = await me()
    if (caller.agent || caller.user !== own.user) throw companyError('NOT_ALLOWED', '这件事要本人来做')
    if (op === 'events') return events.offers(company)
    if (HOLDER.has(op)) {
      // Only the computer the company lives on speaks for it, also one that has no window of its own (a rented one).
      const { place } = await where.get(company)
      if (caller.identity !== place.device && !(isHere(place) && caller.endpoint === own.endpoint)) throw companyError('NOT_ALLOWED', '公司不在那台电脑上')
    } else if (!caller.person) throw companyError('NOT_ALLOWED', '这件事要在灵栖自己的窗口里操作')
    switch (op) {
      case 'here': { const idle = pages?.available() && notes ? await pages.idle().catch(() => undefined) : undefined; return { idle: idle?.idle ?? 1e12, locked: idle?.locked ?? true, notes: Boolean(idle) } }
      case 'note': await companyNotes?.show(company, String(params.name ?? 'AI 公司').slice(0, 40), params.note); return {}
      case 'unnote': companyNotes?.take(company, params.id); return {}
      case 'open': {
        const key = Buffer.from(String(params.key), 'base64url')
        if (key.length !== 32) throw companyError('INVALID', '公司的钥匙不对')
        const { name: called, goal, zone, signer: first, owner } = params
        return here.begin({ id: company, key, name: called, create: { id: company, name: called, ...(goal ? { goal } : {}), ...(zone ? { zone } : {}), owner: { user: caller.user, name: String(owner ?? caller.name ?? '老板').slice(0, 40) }, signer: first } })
      }
      case 'drop': return here.drop(company, caller)
    }
  }

  return {
    device, show, where, here, keys, hosted, events,
    /** A page that has come for a company here (the SDK's companyPages). */
    page: channel => web.open(channel),
    async sync() {
      if (whose !== undefined && whose !== JSON.stringify(account() ?? null)) { who = whose = undefined; others = []; where.forget(); window?.close() }
      if (account()) await ready()
      await here.sync()
      if (account()) { outbox(); await where.list().catch(() => {}); hosted((await where.list().catch(() => [])).filter(one => one.place.hosted).length) } else { box?.close(); boxOf = undefined; hosted(0) }
    },
    /** For the tray: how many there are (undefined until known). */
    count: () => where.count(),
    async close() { box?.close(); window?.close(); web.close(); await Promise.all([here.close(), work?.close()]) },
  }
}
