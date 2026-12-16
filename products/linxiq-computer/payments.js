/**
 * Paying in a browser of this computer. The extension holds an Agent's click on a button that pays (确认付款, Pay now …)
 * and asks here, with the amount it read and a picture of the page; the person is asked on their account each time, in
 * words: who, on which site, how much, why. The Agent has to say why: without it nobody is asked.
 *
 * An Agent's program gives up on a call long before a person has read an email, so one click waits HOLD_MS and then
 * says that the question is still open; the same click again goes on waiting for the same answer.
 */
import { asks, siteCalled } from './site-names.js'

const HOLD_MS = 45_000
/** A yes is for one payment, made soon; a no keeps the same question from being asked again at once. */
const YES_MS = 10 * 60_000, NO_MS = 10 * 60_000
/** An order placed (or a card filled in) with the person's yes is the same purchase as the payment after it. */
const PURCHASE_MS = 15 * 60_000

const refused = (message, extra = {}) => Object.assign(new Error(message), extra)
const words = (text, limit) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, limit)
/** 128 of ¥128.00, 128 元 or CNY 128.00. */
export const sum = amount => { const found = /\d[\d,]*(?:\.\d+)?/.exec(String(amount ?? '')); return found ? Number(found[0].replaceAll(',', '')) : undefined }

/**
 * @param {{ confirm: Function, device: () => string, record?: (entry: object) => void, now?: () => number, holdMs?: number }} options
 */
export function createPayments({ confirm, device, record = () => {}, now = Date.now, holdMs = HOLD_MS }) {
  const asked = new Map()     // what is asked → { state: 'open' | 'yes' | 'no', until, answer }
  const purchases = new Map() // session → { sum, until }: allowed, and not paid yet
  const sweep = () => { for (const map of [asked, purchases]) for (const [key, entry] of map) if (entry.until <= now()) map.delete(key) }

  /** The person agreed to spend this much in this session (an order placed, a card filled in): its payment is not asked again. */
  function agreed(session, amount) { const value = sum(amount); if (value !== undefined) purchases.set(session, { sum: value, until: now() + PURCHASE_MS }) }
  const covered = (session, amount) => { sweep(); const one = purchases.get(session); return Boolean(one) && one.sum === sum(amount) }

  return {
    agreed, covered,
    /**
     * May this click pay? Resolves { allowed: true } or throws (`waiting`: the person has not answered yet).
     * who: the Agent as the person knows it; session: the browser and session it works in; order: the button places an
     * order, which the site may charge at once or ask to be paid next.
     */
    async ask({ peer, who, session, browser, url, title, label, amount, order = false, reason, task, shot }) {
      sweep()
      const { host, name } = siteCalled(url), said = words(label, 40), cost = words(amount, 40), why = words(reason, 300)
      const entry = { peer, who, host, label: said, amount: cost }
      if (covered(session, cost)) {
        if (!order) purchases.delete(session)
        record({ ...entry, event: 'allowed', by: 'same purchase' })
        return { allowed: true }
      }
      const key = JSON.stringify([peer, session, host, said, cost])
      let open = asked.get(key)
      if (open?.state === 'no') throw refused('本人刚刚没有同意这笔付款。别再点了，先在对话里问清楚。', { refused: true })
      if (!open) {
        if (why.length < 4) throw refused(`点“${said}”会花钱，要先请本人同意。再点一次，并在 reason 里用一句大白话写清楚为什么要付这笔钱（给本人看的，会写进给他的通知）。`, { needsReason: true })
        open = { state: 'open', until: Infinity }
        asked.set(key, open)
        open.answer = confirm({ kind: 'payment', title: asks(who, `要在${name}${order ? '下单' : '付款'}${cost ? ` ${cost}` : '（金额没读出来，看截图）'}`),
          details: [`为什么：${why}（它自己说的）`, ...(task ? [`正在做的事：${words(task, 200)}`] : []),
            `页面：${[words(title, 80), host].filter(Boolean).join('，')}`, `要点的按钮：${said}`, `在哪台电脑：${device()} 的 ${browser}`,
            '同意只管这一笔，下一笔还会再问你'], ...(shot ? { shot } : {}) })
          .then(() => { Object.assign(open, { state: 'yes', until: now() + YES_MS }); record({ ...entry, event: 'allowed', by: 'account' }) },
            error => {
              record({ ...entry, event: 'refused', by: error.refused ? 'account' : error.message })
              if (error.refused) Object.assign(open, { state: 'no', until: now() + NO_MS })
              else { asked.delete(key); open.error = error }
            })
      }
      if (open.state === 'open') {
        let timer
        await Promise.race([open.answer, new Promise(resolve => { timer = setTimeout(resolve, holdMs) })]).finally(() => clearTimeout(timer))
      }
      if (open.error) throw refused(`没有付款：${open.error.message}`)
      if (open.state === 'no') throw refused('本人没有同意这笔付款，没有点。别再点了，先在对话里问清楚。', { refused: true })
      if (open.state === 'open') throw refused(`已经请本人同意（邮件和网页「权限」里都能看到），他还没答复，按钮没有点。等一会儿，用同样的参数再点一次，会接着等这次的答复，不会重复打扰他；10 分钟内没答复就算不同意。`, { waiting: true })
      // One yes, one click: of two that waited for the same answer only the first pays.
      if (asked.get(key) !== open) throw refused('这次同意已经用掉了，没有再点。先看看页面上付了没有。')
      asked.delete(key)
      if (order) agreed(session, cost)
      return { allowed: true }
    },
  }
}
