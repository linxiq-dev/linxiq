/**
 * Changes for a company that cannot be reached now (docs/ai-team/design.md 5): each a letter sealed for the company and
 * signed by this device, kept in a file here and left with the Server too, since this computer may itself be off when the
 * company is back. Either way it arrives under the same number and is done once. What became of it is known when the
 * company itself has answered: only then it leaves this box, and a change that was refused after all is told.
 *
 * Letters are all that is kept: nobody reads in this file what was asked.
 */
import { existsSync, readFileSync } from 'node:fs'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { companyError } from './service.js'

/** The Server keeps a letter this long. */
const KEEP_MS = 7 * 24 * 3600_000 - 60_000
const MOST = 500
const AGAIN_MS = [5_000, 15_000, 60_000, 300_000]
/** The company was not reached: anything else is its answer, also that it is closed and takes no changes. */
export const UNREACHED = ['OFFLINE', 'AWAY']
/** Its program broke on a letter, or had no room to write: tried so often, then told. Others wait behind it. */
const BROKEN_TRIES = 6
/** The Server will not take this letter, whenever it is asked. */
const NEVER = ['COMPANY_HOSTED', 'COMPANY_NOT_FOUND', 'INVALID_MESSAGE']

/**
 * @param {{ file: string, self: () => Promise<{ endpoint: string, privateKey: string }>, letters: { sealLetter, checkMailKey },
 *   place: (company: string) => Promise<{ epoch: number, mail?: { key: string, proof: string }, identityKey?: string } | undefined>,
 *   post: (company: string, letter: object) => Promise<any>, deliver: (company: string, letter: object) => Promise<any>,
 *   settled?: (item: { company: string, id: string, title?: string }, error?: Error) => void, log?: (line: string) => void, now?: () => number, pauses?: number[] }} options
 *   place: where the company is, its computer's identity key as this device knows it from having been connected to it (never
 *   the Server's word: it could name a computer of its own and read what is sealed for that one); post: to the Server's mailbox;
 *   deliver: to the company itself, its answer back
 */
export function createOutbox({ file, self, letters, place, post, deliver, settled = () => {}, log = () => {}, now = Date.now, pauses = AGAIN_MS }) {
  /** In the order they were made: { company, id, expires, sealed, at, posted } */
  let items = []
  try { if (existsSync(file)) items = JSON.parse(readFileSync(file, 'utf8')).items ?? [] } catch (error) { log(`待发箱读不出来：${error.message}`) }
  const save = () => writeFileAtomic(file, JSON.stringify({ version: 1, items }) + '\n', 0o600)
  let timer, tries = 0, sending, closed = false
  /** Settled. Not written down (a full disk), it would come again after a restart, under its number. */
  const away = (item, error) => { items = items.filter(one => one !== item); try { save() } catch (cause) { log(`待发箱没写下：${cause.message}`) } settled(item, error) }

  const later = (item, { code }) => UNREACHED.includes(code) || code === 'BROKEN' && (item.broke = (item.broke ?? 0) + 1) < BROKEN_TRIES

  /** What one company is to get, one after the other, in their order: its own answer settles each. */
  async function send(company) {
    let stuck = false
    for (const item of items.filter(one => one.company === company)) {
      if (closed) return
      if (item.expires <= now()) { away(item, companyError('EXPIRED', '七天都没送到，已经过期')); continue }
      if (!stuck) {
        const error = await deliver(company, { id: item.id, expires: item.expires, sealed: item.sealed }).then(() => undefined, problem => problem)
        // Another account signed in meanwhile: what is said now is not about this one.
        if (closed) return
        if (!error || !later(item, error)) { away(item, error); continue }
        stuck = true
      }
      if (!item.posted) try { await post(company, { id: item.id, expires: item.expires, sealed: item.sealed }); item.posted = true; save() } catch (error) {
        if (NEVER.includes(error.code)) { item.posted = true; save() } else log(`没能放进服务器的信箱：${error.code ?? error.message}`)
      }
    }
  }
  function flush() {
    clearTimeout(timer)
    // One that does not answer holds up no other.
    return sending ??= Promise.all([...new Set(items.map(item => item.company))].map(company => send(company).catch(error => log(`待发箱：${error.message}`)))).finally(() => {
      sending = undefined
      if (closed || !items.length) { tries = 0; return }
      timer = setTimeout(flush, pauses[Math.min(tries++, pauses.length - 1)]); timer.unref?.()
    })
  }
  if (items.length) { timer = setTimeout(flush, 1_000); timer.unref?.() }

  return {
    /** Takes one change. → { queued: true }; throws where it cannot be kept (no key of that company known, too long). */
    async put(company, id, body) {
      if (items.some(item => item.company === company && item.id === id)) return { queued: true }
      if (items.length >= MOST) throw companyError('LIMIT', '等着送的太多了，先等公司上线')
      const at = await place(company)
      if (!at?.mail || !at.identityKey) throw companyError('OFFLINE', '公司现在连不上。这台电脑还没有和它连上过，认不准它的收信钥匙，所以没有存')
      if (!letters.checkMailKey(at.identityKey, company, at.epoch, at.mail.key, at.mail.proof)) throw companyError('OFFLINE', '公司的收信钥匙对不上，没有存，也没有发出去')
      const { endpoint, privateKey } = await self(), expires = now() + KEEP_MS
      let sealed
      try { sealed = letters.sealLetter({ company, id, expires }, at.mail.key, { from: endpoint, privateKey }, { ...body, at: now() }) } catch (error) { throw companyError('INVALID', error.message) }
      items.push({ company, id, expires, sealed, at: now(), posted: false })
      // Not kept is not sent either: the person hears that it failed, and does it again.
      try { save() } catch (error) { items.pop(); throw companyError('BROKEN', `没能存下，这次什么都没做：${error.message}`) }
      tries = 0; void flush()
      return { queued: true }
    },
    flush, count: company => items.filter(item => !company || item.company === company).length,
    close() { closed = true; clearTimeout(timer) },
  }
}
