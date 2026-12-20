/**
 * The account's companies, wherever they live (docs/ai-team/design.md 5): on this computer (here.js), on another one
 * (link.company over the encrypted link to it), or hosted (HTTPS). One request() for all three. A change for a company
 * that cannot be reached is stored and sent later (outbox.js); what needs a signature never is, and reading says so.
 */
import { createHash, randomUUID } from 'node:crypto'
import { whileAlive } from '../agent-runtime/remote.js'
import { readFileSync } from 'node:fs'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { UNREACHED } from './outbox.js'
import { companyError, inTime } from './service.js'

const LIST_MS = 10_000
/** A Server that does not answer holds up nobody who knows already where the company is. */
const LOOK_MS = 1_000
/** How long the person waits for what was stored before. */
const FLUSH_MS = 5_000
/** The pages take silence for half a minute as being out of reach: they hear it from here before that. */
const REQUEST_MS = 25_000
/** While an answer is awaited the link is tried this often: a computer that lost its power does not say so. Where the answer
 *  may take half a minute by itself, less often; a piece of a backup may fill a slow line for as long. */
const ALIVE_MS = 2_000, WAITING_MS = 10_000, HEAVY_MS = 20_000
const READS = /\.(?:get|list)$|^disk\.(?:usage|log)$/
/** The link closed under the question: that computer, or linxiq on it, has just started again. */
const GONE = new Set(['CLIENT_CLOSED', 'TRANSPORT_CLOSED', 'CONNECTION_CLOSED', 'CONNECTION_FAILED'])
/** The company's own answers, as they come over a link or from the Server; any other error is about the way there. */
const ANSWERS = new Set(['NOT_ALLOWED', 'NOT_FOUND', 'STALE', 'INVALID', 'TAKEN', 'LIMIT', 'APPROVAL_NEEDED', 'APPROVAL_BAD', 'CLOSED', 'OFFLINE', 'EMPTY', 'BROKEN', 'BUSY_ELSEWHERE', 'BAD_KEY', 'NEWER', 'DAMAGED', 'BUSY', 'LETTER_INVALID', 'LETTER_SENDER_UNKNOWN'])

/**
 * @param {{ file?: () => string | undefined, here: ReturnType<typeof import('./here.js').createCompaniesHere>, server: (method: string, path: string, body?: object, options?: object) => Promise<any>,
 *   me: () => Promise<object>, isHere: (place: object) => boolean, connect: (device: string) => Promise<{ rpc: Function }>, drop: (device: string) => unknown, online?: (device: string) => Promise<boolean | undefined>,
 *   nameOf?: (company: string, label: object) => Promise<string | undefined>, outbox: () => ReturnType<typeof import('./outbox.js').createOutbox>, log?: (line: string) => void }} options
 *   file: where the last list is kept, for a start without the Server; me: who asks here, as here.call takes it; connect, drop: the link to a computer; online: what the account's list says of it
 *   (undefined: not known); nameOf: a company's name by its key, where this computer has that (the vault)
 */
export function createWhere({ file = () => undefined, here, server, me, isHere, connect, drop, online = async () => undefined, nameOf = async () => undefined, outbox, log = () => {} }) {
  let known, hosting, at = 0, asking, turn = 0
  const names = new Map()
  /** Also when the clock was set back meanwhile. */
  const old = () => Math.abs(Date.now() - at) > LIST_MS

  /** Where they are now; the last known while the Server does not answer. */
  async function list({ fresh = false } = {}) {
    if (!known) try { known = JSON.parse(readFileSync(file() ?? '', 'utf8')).items } catch { known = [] }
    const mine = turn
    if (fresh || old()) await (asking ??= server('GET', '/api/v1/companies').then(answer => {
      if (mine !== turn) return      // another account's by now
      const before = JSON.stringify(known)
      known = answer.items; hosting = answer.hosting === true ? { ...(answer.region ? { region: answer.region } : {}) } : undefined; at = Date.now()
      if (file() && JSON.stringify(known) !== before) writeFileAtomic(file(), JSON.stringify({ version: 1, items: known }) + '\n', 0o600)
    }).finally(() => { if (mine === turn) asking = undefined })).catch(() => { if (!known?.length) throw companyError('OFFLINE', '连不上灵栖服务器，看不到有哪些公司') })
    return known ?? []
  }
  async function get(id) {
    const find = () => known?.find(one => one.id === id)
    if (!find()) await list({ fresh: true })
    else if (old() && !asking) await inTime(list(), LOOK_MS).catch(() => {})
    return find() ?? (() => { throw companyError('NOT_FOUND', '没有这家公司，或者你不在里面') })()
  }

  /** Over the link to a computer; once more on a new one when it turns out to be dead. Asked twice, a change is done once. */
  async function overLink(device, params, signal, timeoutMs) {
    const ask = async () => {
      const client = await connect(device), alive = () => client.rpc('link.alive', {}, undefined, { timeoutMs: 2_500 }).then(() => true, error => error.code === 'METHOD_NOT_FOUND')
      return whileAlive(client.rpc('link.company', params, signal, { timeoutMs }), alive, ['watch', 'online'].includes(params.op) ? WAITING_MS : params.op === 'copy' && params.act !== 'list' ? HEAVY_MS : ALIVE_MS)
    }
    const once = () => ask().catch(error => { throw GONE.has(error.code) ? Object.assign(error, { code: 'CONNECTION_LOST' }) : error })
    const twice = once().catch(error => { if (error.code !== 'CONNECTION_LOST' || signal?.aborted) throw error; drop(device); return once() })
    try { return await inTime(twice, timeoutMs, companyError('TIMEOUT', 'no answer')) }
    catch (error) { if (error.code === 'TIMEOUT' || error.code === 'CONNECTION_LOST') drop(device); throw error }
  }

  /** One operation of link.company, at the company itself. Throws UNREACHED codes when it did not get there. */
  async function send(id, op, params, signal, timeoutMs) {
    const before = here.runs(id) ? undefined : (await get(id)).epoch
    try { return await sendOnce(id, op, params, signal, timeoutMs) } catch (error) {
      // It has moved since the list was read: nothing was done there, and where it is now it is asked the same.
      if (!error.details?.moved || signal?.aborted) throw error
      const now = await list({ fresh: true }).then(() => get(id))
      if (now.epoch === before) throw error
      return sendOnce(id, op, params, signal, timeoutMs)
    }
  }
  async function sendOnce(id, op, params, signal, timeoutMs = REQUEST_MS) {
    // Open here, the Server has said so; no need to ask it again.
    const one = here.runs(id) ? undefined : await get(id)
    if (!one || isHere(one.place)) {
      if (!here.has(id)) throw companyError('OFFLINE', '公司登记在这台电脑上，可是没找到它的文件')
      return inTime(here.call({ op, company: id, as: 'window', ...params }, await me(), signal), timeoutMs, companyError('OFFLINE', '公司程序没有回音，正在重启它'))
    }
    if (one.place.hosted) {
      // A company can move after the caller checked its place, including during the retry above.
      if (op === 'disk' || op === 'secret') throw companyError('ELSEWHERE', '请在放在自己电脑上的公司使用公司盘和公司保险箱')
      try { return (await server('POST', `/api/v1/companies/${id}/call`, { op, as: 'window', ...params }, { signal, timeoutMs })).result } catch (error) {
        if (signal?.aborted || ANSWERS.has(error.code)) throw error
        if (error.code === 'COMPANY_ELSEWHERE' || error.code === 'COMPANY_NOT_FOUND') { at = 0; throw companyError('OFFLINE', '公司刚搬了地方，正在重新找', { moved: true }) }
        throw companyError('OFFLINE', '连不上托管的公司，过一会儿再试')
      }
    }
    const name = one.place.name ?? '放公司的电脑'
    if (one.place.online === false && await online(one.place.device) !== true) throw companyError('OFFLINE', `${name} 不在线`, { away: true })
    try { return await overLink(one.place.device, { op, company: id, as: 'window', ...params }, signal, timeoutMs) } catch (error) {
      if (signal?.aborted || ANSWERS.has(error.code)) throw error
      if (error.code === 'METHOD_NOT_FOUND') throw companyError('ELSEWHERE', `${name} 上的灵栖太旧，先更新它`)
      // The person has not confirmed this computer on that one, whose vault is open (vault-devices.js).
      if (error.code === 'PEER_NOT_CONFIRMED') throw companyError('OFFLINE', `${name} 还不认得这台电脑：到它的“保险箱”页，核对数字后确认一下`)
      log(`公司 ${id}：${name} 没有回答（${error.code ?? error.message}）`)
      throw companyError('OFFLINE', `连不上 ${name}`)
    }
  }

  return {
    list, get, send, /** link.company on one of the person's computers, whatever is there. */ over: overLink, /** Whether companies are hosted there, and where that is: { region? } or undefined. */
    hosting: () => hosting, count: () => known?.length, /** One may have gone elsewhere: asked anew with the next look. */ stale() { at = 0 },
    forget() { known = asking = undefined; at = 0; turn++; names.clear() },
    /** One action. Under a number of its own where none is given: however often it is sent, it is done once. */
    async request(id, { id: number = randomUUID(), action, params = {}, approval, run }, signal) {
      // A vault value must never become a letter, not even for an unsigned request from an older page.
      const queueable = !READS.test(action) && !/^secret\./.test(action) && params.preview !== true && !approval, box = outbox()
      // What was stored before goes first, so that a later change does not overtake an earlier one.
      // Where that takes long, this one waits behind it in the box.
      if (queueable && box.count(id)) await inTime(box.flush(), FLUSH_MS).catch(() => {})
      try {
        if (queueable && box.count(id)) throw companyError('OFFLINE', '前面还有没送到的')
        return await send(id, 'request', { id: number, action, params, ...(approval ? { approval } : {}), ...(run ? { run } : {}) }, signal)
      } catch (error) {
        // A program that broke: the person sees it and tries again; what an Agent hands in must not be lost for it.
        const later = UNREACHED.includes(error.code) || run && error.code === 'BROKEN'
        if (!queueable || signal?.aborted || !later || (await get(id)).place.hosted) throw error
        return box.put(id, number, { action, params, as: 'window', ...(run ? { run } : {}) })
      }
    },
    /** Something happened outside (events.js). A company that is away gets it as a letter, like a change. */
    event: (id, event) => send(id, 'event', event).catch(async error => {
      if (!UNREACHED.includes(error.code) || (await get(id)).place.hosted) throw error
      // The same one told again is the same letter.
      return outbox().put(id, createHash('sha256').update(JSON.stringify([event.source, event.name, event.id])).digest('hex'), { event })
    }),
    watch: (id, { after, waitMs = 25_000 }, signal) => send(id, 'watch', { after, waitMs }, signal, waitMs + 15_000),
    preview: (id, action, params, signal) => send(id, 'preview', { action, params }, signal),
    /** A company's name: from itself, else by its key, else as it was last known. */
    async name(one) {
      if (typeof one.label === 'string') return one.label
      const own = here.list({ user: (await me()).user }).find(({ id }) => id === one.id)?.name
      if (own) return own
      if (!names.has(one.id) || names.get(one.id).label !== JSON.stringify(one.label)) {
        const name = await nameOf(one.id, one.label).catch(() => undefined) ?? (one.place.online ? (await send(one.id, 'request', { action: 'company.get', params: {} }, AbortSignal.timeout(8_000)).catch(() => undefined))?.name : undefined)
        if (name) names.set(one.id, { name, label: JSON.stringify(one.label) })
      }
      return names.get(one.id)?.name ?? `${one.place.name ?? '一台电脑'}上的公司`
    },
  }
}
