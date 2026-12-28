/**
 * Payment confirmation coordinator (M3.6, §5.4):
 * - Intercepts payment clicks from browser extension.
 * - Creates a unified `/a/<id>` authorization (`kind: 'payment_confirm'`, `requiresEmailOtp: true`, deterministic
 *   `idempotencyKey` per order so retries never duplicate prompts) and returns the `/a/<id>` link.
 * - Strictly 6-digit email OTP verification on the signed-in web confirmation page (zero magic links).
 */
import { createHash } from 'node:crypto'
import { asks, siteCalled } from './site-names.js'

const HOLD_MS = 45_000
const YES_MS = 10 * 60_000
const NO_MS = 10 * 60_000
const PURCHASE_MS = 15 * 60_000

const refused = (message, extra = {}) => Object.assign(new Error(message), extra)
const words = (text, limit) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, limit)
export const sum = amount => {
  const found = /\d[\d,]*(?:\.\d+)?/.exec(String(amount ?? ''))
  return found ? Number(found[0].replaceAll(',', '')) : undefined
}

export function paymentIdempotencyKey({ peer, session, host, label, amount }) {
  return 'pay_' + createHash('sha256')
    .update(JSON.stringify([peer ?? '', session ?? '', host ?? '', label ?? '', amount ?? '']))
    .digest('hex')
    .slice(0, 32)
}

/**
 * @param {{ confirm: Function, device: () => string, serverOrigin?: () => string, record?: (entry: object) => void, now?: () => number, holdMs?: number }} options
 */
export function createPayments({ confirm, device, serverOrigin = () => '', record = () => {}, now = Date.now, holdMs = HOLD_MS }) {
  const asked = new Map()
  const purchases = new Map()
  const sweep = () => {
    for (const map of [asked, purchases]) {
      for (const [key, entry] of map) if (entry.until <= now()) map.delete(key)
    }
  }

  function agreed(session, amount) {
    const value = sum(amount)
    if (value !== undefined) purchases.set(session, { sum: value, until: now() + PURCHASE_MS })
  }
  const covered = (session, amount) => {
    sweep()
    const one = purchases.get(session)
    return Boolean(one) && one.sum === sum(amount)
  }

  return {
    agreed,
    covered,
    async ask({ peer, who, session, browser, url, title, label, amount, currency = '', order = false, reason, task, shot }) {
      sweep()
      const { host, name } = siteCalled(url)
      const said = words(label, 40)
      const cost = words(amount, 40)
      const why = words(reason, 300)
      const entry = { peer, who, host, label: said, amount: cost, currency }
      if (covered(session, cost)) {
        if (!order) purchases.delete(session)
        record({ ...entry, event: 'allowed', by: 'same purchase' })
        return { allowed: true }
      }
      const key = JSON.stringify([peer, session, host, said, cost])
      const idempotencyKey = paymentIdempotencyKey({ peer, session, host, label: said, amount: cost })
      let open = asked.get(key)
      if (open?.state === 'no') throw refused('本人刚刚拒绝了这笔付款，没有点。请先向用户确认。', { refused: true })
      if (!open) {
        if (why.length < 4) {
          throw refused(`点“${said}”会花钱，需要先由本人通过邮箱 6 位验证码确认。请再试一次并在 reason 中说明付款原因。`, { needsReason: true })
        }
        open = { state: 'open', until: Infinity, authorizationId: null, authorizationUrl: null }
        asked.set(key, open)
        open.answer = confirm({
          kind: 'payment_confirm',
          before: 'payment',
          payment: true,
          requiresEmailOtp: true,
          idempotencyKey,
          scope: { host, siteName: name, title: words(title, 80), label: said, amount: cost, currency, order, reason: why, device: device(), browser },
          title: asks(who, `要在${name}${order ? '下单' : '付款'}${cost ? ` ${cost}` : '（金额未识别，请核对截图）'}`),
          details: [
            `原因：${why}`,
            ...(task ? [`任务：${words(task, 200)}`] : []),
            `页面：${[words(title, 80), host].filter(Boolean).join('，')}`,
            `按钮：${said}`,
            `设备：${device()} 的 ${browser}`,
            '需在已登录网页 /a/<id> 输入邮箱 6 位验证码确认（仅对当前订单生效）',
          ],
          onAsked: id => {
            open.authorizationId = id
            const origin = serverOrigin()
            open.authorizationUrl = origin ? `${origin.replace(/\/$/, '')}/a/${id}` : `/a/${id}`
          },
          ...(shot ? { shot } : {}),
        }).then(
          () => {
            Object.assign(open, { state: 'yes', until: now() + YES_MS })
            record({ ...entry, event: 'allowed', by: 'email_otp_6', authorizationId: open.authorizationId })
          },
          error => {
            record({ ...entry, event: 'refused', by: error.refused ? 'account' : error.message, authorizationId: open.authorizationId })
            if (error.refused) Object.assign(open, { state: 'no', until: now() + NO_MS })
            else { asked.delete(key); open.error = error }
          },
        )
      }
      if (open.state === 'open') {
        let timer
        await Promise.race([open.answer, new Promise(resolve => { timer = setTimeout(resolve, holdMs) })]).finally(() => clearTimeout(timer))
      }
      if (open.error) throw refused(`没有付款：${open.error.message}`)
      if (open.state === 'no') throw refused('本人没有同意这笔付款，没有点。请先向用户确认。', { refused: true })
      if (open.state === 'open') {
        const where = open.authorizationUrl ? `（${open.authorizationUrl}）` : '（/a/<id>）'
        throw refused(`已发起付款确认${where}，请本人在登录后的网页输入邮箱 6 位验证码确认；暂未点击，稍后可用相同参数继续等待结果。`, {
          waiting: true,
          ...(open.authorizationId ? { authorizationId: open.authorizationId } : {}),
          ...(open.authorizationUrl ? { authorizationUrl: open.authorizationUrl } : {}),
        })
      }
      if (asked.get(key) !== open) throw refused('这次付款确认已经使用过，没有重复点击。')
      asked.delete(key)
      if (order) agreed(session, cost)
      return {
        allowed: true,
        ...(open.authorizationId ? { authorizationId: open.authorizationId } : {}),
        ...(open.authorizationUrl ? { authorizationUrl: open.authorizationUrl } : {}),
      }
    },
  }
}
