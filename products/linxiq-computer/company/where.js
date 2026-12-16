/**
 * The account's companies, wherever they live (docs/ai-team/design.md 5): on this computer (here.js), on another one
 * (link.company over the encrypted link to it), or hosted (HTTPS). One request() for all three. A change for a company
 * that cannot be reached is stored and sent later (outbox.js); what needs a signature never is, and reading says so.
 */
import { randomUUID } from 'node:crypto'
import { whileAlive } from '../agent-runtime/remote.js'
import { readFileSync } from 'node:fs'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { UNREACHED } from './outbox.js'
import { companyError } from './service.js'

const LIST_MS = 10_000
/** The pages take silence for half a minute as being out of reach: they hear it from here before that. */
const REQUEST_MS = 25_000
/** While an answer is awaited the link is tried this often: a computer that lost its power does not say so. Where the answer
 *  may take half a minute by itself, less often. */
const ALIVE_MS = 2_000, WAITING_MS = 10_000
const READS = /\.(?:get|list)$/
/** The company's own answers, as they come over a link or from the Server; any other error is about the way there. */
const ANSWERS = new Set(['NOT_ALLOWED', 'NOT_FOUND', 'STALE', 'INVALID', 'TAKEN', 'LIMIT', 'APPROVAL_NEEDED', 'APPROVAL_BAD', 'CLOSED', 'OFFLINE', 'BROKEN', 'BUSY_ELSEWHERE', 'BAD_KEY', 'NEWER', 'DAMAGED', 'BUSY'])

/**
 * @param {{ file?: () => string | undefined, here: ReturnType<typeof import('./here.js').createCompaniesHere>, server: (method: string, path: string, body?: object, options?: object) => Promise<any>,
 *   me: () => Promise<object>, isHere: (place: object) => boolean, connect: (device: string) => Promise<{ rpc: Function }>, drop?: (device: string) => unknown, online?: (device: string) => Promise<boolean | undefined>,
 *   nameOf?: (company: string, label: object) => Promise<string | undefined>, outbox: () => ReturnType<typeof import('./outbox.js').createOutbox>, log?: (line: string) => void }} options
 *   file: where the last list is kept, for a start without the Server; me: who asks here, as here.call takes it; connect, drop: the link to a computer; online: what the account's list says of it
 *   (undefined: not known); nameOf: a company's name by its key, where this computer has that (the vault)
 */
export function createWhere({ file = () => undefined, here, server, me, isHere, connect, drop = () => {}, online = async () => undefined, nameOf = async () => undefined, outbox, log = () => {} }) {
  let known, hosting, at = 0, asking
  const names = new Map()

  /** Where they are now; the last known while the Server does not answer. */
  async function list({ fresh = false } = {}) {
    if (!known) try { known = JSON.parse(readFileSync(file() ?? '', 'utf8')).items } catch { known = [] }
    if (fresh || Date.now() - at > LIST_MS) await (asking ??= server('GET', '/api/v1/companies').then(answer => {
      const before = JSON.stringify(known)
      known = answer.items; hosting = answer.hosting === true ? { ...(answer.region ? { region: answer.region } : {}) } : undefined; at = Date.now()
      if (file() && JSON.stringify(known) !== before) writeFileAtomic(file(), JSON.stringify({ version: 1, items: known }) + '\n', 0o600)
    }).finally(() => { asking = undefined })).catch(() => { if (!known.length) throw companyError('OFFLINE', '连不上灵栖服务器，看不到有哪些公司') })
    return known
  }
  async function get(id) {
    const find = () => known?.find(one => one.id === id)
    if (!find() || Date.now() - at > LIST_MS) await list({ fresh: !find() }).catch(error => { if (!find()) throw error })
    return find() ?? (() => { throw companyError('NOT_FOUND', '没有这家公司，或者你不在里面') })()
  }

  /** Over the link to a computer; once more on a new one when it turns out to be dead. Asked twice, a change is done once. */
  async function overLink(device, params, signal, timeoutMs) {
    let timer
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(companyError('TIMEOUT', 'no answer')), timeoutMs) })
    const ask = async () => {
      const client = await connect(device), alive = () => client.rpc('link.alive', {}, undefined, { timeoutMs: 2_500 }).then(() => true, error => error.code === 'METHOD_NOT_FOUND')
      return whileAlive(client.rpc('link.company', params, signal, { timeoutMs }), alive, ['watch', 'online'].includes(params.op) ? WAITING_MS : ALIVE_MS)
    }
    late.catch(() => {})
    try { return await Promise.race([ask().catch(error => { if (error.code !== 'CONNECTION_LOST' || signal?.aborted) throw error; drop(device); return ask() }), late]) }
    catch (error) { if (error.code === 'TIMEOUT' || error.code === 'CONNECTION_LOST') drop(device); throw error } finally { clearTimeout(timer) }
  }

  /** One operation of link.company, at the company itself. Throws UNREACHED codes when it did not get there. */
  async function send(id, op, params, signal, timeoutMs = REQUEST_MS) {
    const one = await get(id)
    if (isHere(one.place)) {
      if (!here.has(id)) throw companyError('OFFLINE', '公司应该在这台电脑上，可是没找到它的文件')
      return here.call({ op, company: id, as: 'window', ...params }, await me(), signal)
    }
    if (one.place.hosted) {
      try { return (await server('POST', `/api/v1/companies/${id}/call`, { op, as: 'window', ...params }, { signal, timeoutMs })).result } catch (error) {
        if (signal?.aborted || ANSWERS.has(error.code)) throw error
        if (error.code === 'COMPANY_ELSEWHERE' || error.code === 'COMPANY_NOT_FOUND') { at = 0; throw companyError('OFFLINE', '公司刚搬了地方，正在重新找') }
        throw companyError('OFFLINE', '连不上托管的公司，过一会儿再试')
      }
    }
    const name = one.place.name ?? '放公司的电脑'
    if (one.place.online === false && await online(one.place.device) !== true) throw companyError('OFFLINE', `${name} 不在线`)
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
    list, get, send, /** Whether companies are hosted there, and where that is: { region? } or undefined. */
    hosting: () => hosting, count: () => known?.length,
    forget() { known = undefined; at = 0; names.clear() },
    /** One action. Under a number of its own where none is given: however often it is sent, it is done once. */
    async request(id, { id: number = randomUUID(), action, params = {}, approval, run }, signal) {
      const change = !READS.test(action) && params.preview !== true, box = outbox()
      // What was stored before goes first, so that a later change does not overtake an earlier one.
      const behind = change && box.count(id) && (await box.flush(), box.count(id))
      try {
        if (behind && !approval) throw companyError('OFFLINE', '前面还有没送到的')
        return await send(id, 'request', { id: number, action, params, ...(approval ? { approval } : {}), ...(run ? { run } : {}) }, signal)
      } catch (error) {
        if (!change || approval || signal?.aborted || !UNREACHED.includes(error.code) || (await get(id)).place.hosted) throw error
        return box.put(id, number, { action, params, as: 'window', ...(run ? { run } : {}) })
      }
    },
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
