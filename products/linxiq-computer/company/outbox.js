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
/** The company was not reached: anything else is its answer. */
export const UNREACHED = ['OFFLINE', 'CLOSED', 'AWAY', 'BROKEN']
/** The Server will not take this letter, whenever it is asked. */
const NEVER = ['COMPANY_HOSTED', 'COMPANY_NOT_FOUND', 'INVALID_MESSAGE']

/**
 * @param {{ file: string, self: () => Promise<{ endpoint: string, privateKey: string }>, letters: { sealLetter, checkMailKey },
 *   place: (company: string) => Promise<{ epoch: number, mail?: { key: string, proof: string }, identityKey?: string } | undefined>,
 *   post: (company: string, letter: object) => Promise<any>, deliver: (company: string, letter: object) => Promise<any>,
 *   settled?: (item: { company: string, id: string, title?: string }, error?: Error) => void, log?: (line: string) => void, now?: () => number, pauses?: number[] }} options
 *   place: where the company is, its computer's identity key as this device knows it; post: to the Server's mailbox;
 *   deliver: to the company itself, its answer back
 */
export function createOutbox({ file, self, letters, place, post, deliver, settled = () => {}, log = () => {}, now = Date.now, pauses = AGAIN_MS }) {
  /** In the order they were made: { company, id, expires, sealed, at, posted } */
  let items = []
  try { if (existsSync(file)) items = JSON.parse(readFileSync(file, 'utf8')).items ?? [] } catch (error) { log(`待发箱读不出来：${error.message}`) }
  const save = () => writeFileAtomic(file, JSON.stringify({ version: 1, items }) + '\n', 0o600)
  let timer, tries = 0, sending, closed = false
  const away = item => { items = items.filter(one => one !== item); save() }

  async function send() {
    const stuck = new Set()
    for (const item of [...items]) {
      if (closed) return
      if (item.expires <= now()) { away(item); settled(item, companyError('EXPIRED', '七天都没送到，已经过期')); continue }
      // First with the company itself: its answer settles it. One after the other, in their order.
      if (!stuck.has(item.company)) {
        try { await deliver(item.company, { id: item.id, expires: item.expires, sealed: item.sealed }); away(item); settled(item); continue } catch (error) {
          if (!UNREACHED.includes(error.code)) { away(item); settled(item, error); continue }
          stuck.add(item.company)
        }
      }
      if (!item.posted) try { await post(item.company, { id: item.id, expires: item.expires, sealed: item.sealed }); item.posted = true; save() } catch (error) {
        if (NEVER.includes(error.code)) { item.posted = true; save() } else log(`没能放进服务器的信箱：${error.code ?? error.message}`)
      }
    }
  }
  function flush() {
    clearTimeout(timer)
    return sending ??= send().catch(error => log(`待发箱：${error.message}`)).finally(() => {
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
      if (!at?.mail || !at.identityKey) throw companyError('OFFLINE', '公司现在连不上，这台电脑也还没有它的收信钥匙，没能存下')
      if (!letters.checkMailKey(at.identityKey, company, at.epoch, at.mail.key, at.mail.proof)) throw companyError('OFFLINE', '公司的收信钥匙对不上，没有存，也没有发出去')
      const { endpoint, privateKey } = await self(), expires = now() + KEEP_MS
      let sealed
      try { sealed = letters.sealLetter({ company, id, expires }, at.mail.key, { from: endpoint, privateKey }, { ...body, at: now() }) } catch (error) { throw companyError('INVALID', error.message) }
      items.push({ company, id, expires, sealed, at: now(), posted: false }); save()
      tries = 0; void flush()
      return { queued: true }
    },
    flush, count: company => items.filter(item => !company || item.company === company).length,
    close() { closed = true; clearTimeout(timer) },
  }
}
