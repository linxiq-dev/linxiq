/**
 * Pages in browsers that have come for a company on this computer (docs/ai-team/design.md 10, 网页通道): the computer's
 * end of their line. The Server passes the line on and says who it is for; neither is believed. What is said on it only
 * this computer and the page can read, and a page gets nothing until its person has proved themselves over this very line:
 *
 *   computer → page   { hello: { v, key, proof, commit } }              proves that the company is here
 *   page → computer   { login: { at, assertion, source } }              a passkey the company has, over this line
 *                     { resume: { ticket, proof, source } }             the same page, back within minutes
 *                     { number }, then { register: { publicKey, credential, on } }
 *                                                                       a new passkey: all it can do is ask for it
 *   computer → page   { in: { ticket, secret, minutes } }  { out: { code, message } }  { number }  { asked }  { agreed }
 *   then, page →      { n, op, args } { cancel: n }        → page       { n, result } { n, error }
 *
 * A new passkey counts once an owner has agreed on a device that counts already (signer.add in the core opens that card).
 * The six digits both screens show are in its name, so they stand on the card and in what is signed.
 *
 * Whoever is in is that person (`person`), as far as link.company goes: no file, no command, no screen. What needs a
 * signature needs another one, under exactly that.
 */
import { randomBytes } from 'node:crypto'
import { companyError } from './service.js'
import { verifyApproval } from './sign.js'

const MINUTE = 60_000
export const PAGE_LIMITS = {
  /** To come in; to wait for the card to be answered. */
  loginMs: 5 * MINUTE, askedMs: 30 * MINUTE,
  /** Back without another touch: so long after the line broke, and so long after the touch at all. */
  resumeMs: 10 * MINUTE, ticketMs: 12 * 60 * MINUTE, tickets: 200,
  /**
   * New passkeys one person may have waiting. Lines of a company that may hear this computer's number in an hour: each has
   * other digits, and whoever stands between a phone and this computer could draw until they are those on the phone.
   */
  asked: 3, draws: 10,
  /** Requests under way on one line, and how fast they may come. */
  pending: 40, burst: 120, perSecond: 20,
  message: 3 * 1024 * 1024, answer: 4 * 1024 * 1024,
  /** A letter a page wrote counts this long after the touch it goes back to: the Server keeps one seven days. */
  letterMs: 8 * 24 * 60 * MINUTE,
}
/** What a new passkey is called. The page only says which; its own words would stand on the card beside the digits. */
const ON = { iphone: 'iPhone', ipad: 'iPad', android: '安卓手机', mac: 'Mac 上的浏览器', windows: 'Windows 上的浏览器', other: '浏览器' }
const SOURCES = ['phone', 'web']
const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * @param {{ identity: () => { publicKey: string, privateKey: string }, origin: () => Promise<string | undefined>, crypto: object,
 *   mailKey: (company: string) => Promise<{ publicKey: string, privateKey: string } | undefined>,
 *   call: (request: object, caller: object, signal?: AbortSignal) => Promise<any>,
 *   home?: (op: string, args: object, caller: object) => Promise<any>, log?: (line: string) => void, now?: () => number, limits?: object }} options
 *   identity: what this computer connects with; origin: of the web console, where the passkeys belong; crypto: remote-crypto;
 *   mailKey: companyMailKey of a company here (undefined: not here); call: here.js; home: what else it answers (home.candidates …)
 */
export function createWebPeers({ identity, origin, crypto, mailKey, call, home, log = () => {}, now = Date.now, limits: given }) {
  const limits = { ...PAGE_LIMITS, ...given }
  const lines = new Set(), tickets = new Map(), drawn = new Map()
  const signersOf = async (company, user) => (await call({ op: 'request', company, action: 'company.get', params: {} }, { user, person: true })).signers
  const until = (ms, then) => { const timer = setTimeout(then, ms); timer.unref?.(); return timer }

  /** The signer behind a passkey's signature over this, among this person's. An asked one is nobody's word yet. */
  async function signerOf(signers, user, grant, assertion) {
    if (!isObject(assertion)) return undefined
    const signer = signers.find(one => one.kind === 'passkey' && one.user === user && one.credential === assertion.credential && ['active', 'asked'].includes(one.state))
    if (!signer) return undefined
    const at = await origin()
    if (verifyApproval({ approval: { signer: signer.id, payload: crypto.pageGrant(grant), sig: assertion }, signers: [signer] }, at).ok) return signer
    let from
    try { from = JSON.parse(Buffer.from(assertion.clientDataJSON, 'base64url').toString('utf8')).origin } catch { /* said as it is */ }
    // Not what it signed: where. A page at another address than the console's looks like a stranger's otherwise.
    log(`网页：有登记，但签名不算数${typeof from === 'string' && from !== at ? `（网页开在 ${from.slice(0, 200)}，这里认的是 ${at}）` : ''}`)
    return undefined
  }

  function forget() {
    for (const [id, one] of tickets) if (now() - one.since > limits.ticketMs || one.away !== undefined && now() - one.away > limits.resumeMs) tickets.delete(id)
    while (tickets.size > limits.tickets) tickets.delete(tickets.keys().next().value)
  }

  /** One page (PageHost in the SDK's server-connection.ts). */
  function open(channel) {
    const ends = { company: channel.company, user: channel.user }
    const one = { ends, state: 'new', signer: undefined, asked: undefined, ticket: undefined, calls: new Map(), close }
    let line, over = false, work = Promise.resolve(), budget = limits.burst, at = performance.now(), number, heard, saying = Promise.resolve(), timer = until(limits.loginMs, () => close('TIME'))
    lines.add(one)

    function closed() {
      if (over) return
      over = true; clearTimeout(timer); lines.delete(one); line?.close()
      for (const { stop } of one.calls.values()) stop.abort()
      if (one.ticket) one.ticket.away = now()
    }
    function close(code) { if (!over) { closed(); channel.close(code) } }
    /** Whole messages, one after the other: frames of another among those of a long one would break the line. */
    function say(message) {
      const said = saying.then(async () => { if (!over) for (const frame of line.write(message)) await channel.send(frame) })
      saying = said.catch(() => {})
      return said
    }
    /** What does not fit the line ends it, whoever it came from; the page opens another. */
    const wrong = error => { if (!over) { log(`网页：${error.code ?? error.message}`); close('INVALID') } }

    async function begin(first) {
      let mail
      try { mail = await mailKey(ends.company) } catch { /* said below */ }
      if (over) return
      if (!mail) return close('NOT_HERE')
      const { answer, line: made } = crypto.acceptPageLine(ends, identity(), first)
      line = made; number = crypto.pageNumber()
      await channel.send(answer)
      await say({ hello: { v: 1, key: mail.publicKey, proof: crypto.proveCompany(mail, ends.company, line.hash), commit: crypto.pageCommitment(line.hash, number) } })
    }

    async function enter(signer, source, ticket) {
      forget()
      one.state = 'in'; one.signer = signer; one.source = SOURCES.includes(source) ? source : 'web'
      clearTimeout(timer)
      line.limit = limits.message
      if (!ticket) {
        ticket = { id: randomBytes(16).toString('base64url'), secret: randomBytes(32).toString('base64url'), ...ends, signer, key: line.pageKey, since: now() }
        tickets.set(ticket.id, ticket)
      }
      delete ticket.away
      one.ticket = ticket
      await say({ in: { ticket: ticket.id, secret: ticket.secret, minutes: Math.floor(limits.resumeMs / MINUTE) } })
    }
    const out = (code, message) => say({ out: { code, message } })

    async function login({ at: when, assertion, source }) {
      const signer = await signerOf(await signersOf(ends.company, ends.user), ends.user, { ...ends, key: line.pageKey, hash: line.hash, at: when }, assertion)
      if (!signer) return out('UNKNOWN', '这家公司不认识这把通行密钥，请登记这台设备')
      if (signer.state === 'asked') { wait(signer.id); return out('WAITING', '电脑上还没有点同意') }
      return enter(signer.id, source)
    }
    async function resume({ ticket: id, proof, source }) {
      forget()
      const ticket = text(id, 64) ? tickets.get(id) : undefined
      let good = false
      try { good = Boolean(ticket) && ticket.company === ends.company && ticket.user === ends.user && ticket.key === line.pageKey && crypto.checkTicket(ticket.secret, line.hash, proof) } catch { /* not a proof */ }
      if (good) good = (await signersOf(ends.company, ends.user)).some(signer => signer.id === ticket.signer && signer.state === 'active')
      if (!good) return out('RESUME', '断开久了，再按一次指纹或面容')
      // A line of this page the computer still thinks is there: the page has left it.
      for (const other of [...lines]) if (other !== one && other.ticket === ticket) other.close('REPLACED')
      return enter(ticket.signer, source, ticket)
    }

    async function register({ publicKey, credential, on }) {
      if (!heard) throw new Error('no number yet')
      if (!text(publicKey, 2000) || !text(credential, 1000) || one.asked) throw new Error('not a passkey')
      const before = await signersOf(ends.company, ends.user)
      if (before.filter(signer => signer.state === 'asked' && signer.user === ends.user).length >= limits.asked) return out('LIMIT', '已经有几个登记在等同意了。先到电脑上的灵栖处理掉')
      const { signer } = await call({ op: 'request', company: ends.company, action: 'signer.add', params: { kind: 'passkey', publicKey, credential, label: `${ON[on] ?? ON.other}，校验码 ${heard}` } }, { user: ends.user, person: true })
      wait(signer.id)
      return say({ asked: true })
    }
    /** Until somebody has answered the card (changed). */
    function wait(signer) { one.state = 'asked'; one.asked = signer; clearTimeout(timer); timer = until(limits.askedMs, () => close('TIME')) }

    async function serve({ n, op, args }) {
      if (!Number.isSafeInteger(n) || n < 1 || !text(op, 40) || !isObject(args) || one.calls.has(n)) throw new Error('not a request')
      budget = Math.min(limits.burst, budget + (performance.now() - at) / 1000 * limits.perSecond) - 1; at = performance.now()
      const failed = (code, message, details) => say({ n, error: { code, message, ...(details ? { details } : {}) } })
      if (budget < 0 || one.calls.size >= limits.pending) { budget = Math.max(budget, -limits.burst); return failed('LIMIT', '操作得太快了，等一下再试') }
      const stop = new AbortController(), caller = { user: ends.user, person: true }
      one.calls.set(n, { stop })
      try {
        const result = await answer(op, args, caller, stop.signal)
        if (stop.signal.aborted) return
        const message = { n, result: result ?? null }
        if (Buffer.byteLength(JSON.stringify(message)) > limits.answer) await failed('LIMIT', '内容太多，这里放不下'); else await say(message)
      } catch (error) { if (!stop.signal.aborted && !over) await failed(typeof error.code === 'string' ? error.code : 'BROKEN', typeof error.code === 'string' ? error.message : '公司那台电脑上出了点问题', error.details) } finally { one.calls.delete(n) }
    }
    async function answer(op, args, caller, signal) {
      const { action, params, id, approval, after, waitMs } = args, { company } = ends
      switch (op) {
        // Where a task came from is this line's to say, not the page's.
        case 'request': {
          const result = await call({ op, company, id, action, params: action === 'task.create' && isObject(params) ? { ...params, source: one.source } : params, ...(approval ? { approval } : {}) }, caller, signal)
          // A web login cannot authorize a plugin on the person's computer.
          if (action === 'channel.connect' && result?.channel) return { ...result, note: '请到装微信插件的电脑上打开公司窗口，点一次接上，确认消息规则已保存' }
          return result
        }
        case 'preview': return call({ op, company, action, params }, caller, signal)
        case 'watch': return call({ op, company, after, waitMs }, caller, signal)
        case 'takeOver': return call({ op, company, member: args.member }, caller, signal)
        // Use this person's membership, never the host's. The page cannot set the actor, run or transfer operation.
        case 'home.disk.list': {
          const { items, more } = await call({ op: 'disk', company, act: 'list', path: args.path, continuation: args.continuation }, caller, signal)
          return { items, more }
        }
        case 'home.disk.open': {
          const { url, expires } = await call({ op: 'disk', company, act: 'get', path: args.path }, caller, signal)
          if (typeof url !== 'string' || !url.startsWith('https://')) throw companyError('INVALID', '请在电脑上检查公司盘的下载地址')
          return { url, expires }
        }
        default:
          if (home && ['home.candidates', 'home.backup', 'home.events', 'home.groups'].includes(op)) return home(op, { company }, caller)
          if (home && op === 'home.folders') return home(op, { company, device: args.device, path: args.path, make: args.make }, caller)
          throw companyError('ELSEWHERE', '这一步要在装了灵栖的电脑上做')
      }
    }

    async function hear(message) {
      if (!isObject(message)) throw new Error('not a message')
      if (one.state === 'in') {
        if (message.cancel !== undefined) { one.calls.get(message.cancel)?.stop.abort(); return }
        // Beside each other: one that waits for changes holds up nothing.
        void serve(message).catch(wrong); return
      }
      if (message.number !== undefined) {
        // Once on a line: whoever has heard this computer's number could choose theirs to fit.
        if (heard || !text(message.number, 64)) throw new Error('a second number')
        const draws = (drawn.get(ends.company) ?? []).filter(when => performance.now() - when < 60 * MINUTE)
        if (draws.length >= limits.draws) return out('LIMIT', '登记得太频繁，过一小时再试')
        drawn.set(ends.company, [...draws, performance.now()])
        heard = crypto.pageDigits(line.hash, message.number, number)
        return say({ number })
      }
      try {
        if (isObject(message.login)) return await login(message.login)
        if (isObject(message.resume)) return await resume(message.resume)
        if (isObject(message.register)) return await register(message.register)
      } catch (error) { if (typeof error.code === 'string') return out(error.code, error.message); throw error }
      throw new Error('not a message')
    }

    one.tell = async signers => {
      if (one.state === 'in' && !signers.some(signer => signer.id === one.signer && signer.state === 'active')) { tickets.delete(one.ticket?.id); one.ticket = undefined; return close('REMOVED') }
      if (one.state !== 'asked') return
      const signer = signers.find(each => each.id === one.asked)
      if (signer?.state === 'asked') return
      const agreed = signer?.state === 'active'
      one.state = 'new'; one.asked = undefined; clearTimeout(timer); timer = until(limits.loginMs, () => close('TIME'))
      await say({ agreed })
    }

    return {
      // In order, one after the other: what they say builds on what was said.
      data(frame) {
        work = work.then(async () => {
          if (over) return
          if (!line) return await begin(frame)
          const whole = line.read(frame)
          if (whole) await hear(whole.message)
        }).catch(wrong)
      },
      closed,
    }
  }

  return {
    open,
    /** Who may sign changed in a company here: whoever waits hears it, whoever was taken out is out at once. */
    async changed(company) {
      const there = [...lines].filter(one => one.ends.company === company && one.state !== 'new')
      for (const user of new Set(there.map(one => one.ends.user))) {
        let signers
        // Somebody who is no longer in the company has none.
        try { signers = await signersOf(company, user) } catch (error) { if (error.code !== 'NOT_ALLOWED' && error.code !== 'NOT_FOUND') continue; signers = [] }
        await Promise.all(there.filter(one => one.ends.user === user).map(one => one.tell(signers).catch(() => one.close('INVALID'))))
      }
    },
    /**
     * A letter a page left with the Server while the company was away. The Server names the sender and their key, so a key
     * counts only with a passkey's word for it inside the letter (the page's login, or one given for writing letters).
     * → what it asks, without its proof; throws when nobody stands behind it
     */
    async letter(company, { from }, body) {
      const { grant, assertion, source, ...request } = isObject(body) ? body : {}
      const good = isObject(grant) && Number.isSafeInteger(grant.at) && grant.at > now() - limits.letterMs && grant.at < now() + 24 * 60 * MINUTE
        && (await signerOf(await signersOf(company, from.user), from.user, { company, user: from.user, key: from.key, hash: typeof grant.hash === 'string' ? grant.hash : null, at: grant.at }, assertion))?.state === 'active'
      if (!good) throw companyError('NOT_ALLOWED', '这封信后面没有本人的通行密钥')
      const { action, params } = request
      return { action, params: action === 'task.create' && isObject(params) ? { ...params, source: SOURCES.includes(source) ? source : 'web' } : params }
    },
    get size() { return lines.size },
    close() { for (const one of [...lines]) one.close('OFFLINE'); tickets.clear() },
  }
}
