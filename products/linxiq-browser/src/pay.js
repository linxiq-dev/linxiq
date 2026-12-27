/**
 * Payment interception in browser extension (M3.6, §5.4):
 * Holds any Agent click/submit that triggers payment -> sends order summary, amount, currency, site & screenshot
 * to local daemon -> Control Plane creates /a/<id> authorization requiring 6-digit email OTP verification.
 * Never clicks payment until verified; aborts if page/amount/button changed while waiting.
 */
import * as page from './page.js'

const refuse = (message, extra) => Object.assign(new Error(message), extra)

/** Extract currency code from detected amount string when available. */
function detectCurrency(amountText) {
  const text = String(amountText ?? '')
  if (/USD|\$/i.test(text)) return 'USD'
  if (/CNY|RMB|￥|¥|元|人民币/i.test(text)) return 'CNY'
  if (/EUR|€/i.test(text)) return 'EUR'
  if (/GBP|£/i.test(text)) return 'GBP'
  if (/JPY/i.test(text)) return 'JPY'
  if (/HKD/i.test(text)) return 'HKD'
  if (/SGD/i.test(text)) return 'SGD'
  return ''
}

/** at: { ref } | { x, y } | { pressed, space }. context: { pays } (link.js); `agreed`: flow step already confirmed. */
export async function payGate(tabId, at, reason, context = {}) {
  const found = await page.payTarget(tabId, at).catch(error => {
    if (at.ref !== undefined) throw error
    return null
  })
  if (!found || context.agreed) return
  if (!context.pays) throw refuse(`“${found.label}”会花钱，这里没法发起邮箱 6 位码确认，没有点`, { code: 'PAY_REFUSED' })
  const tab = await chrome.tabs.get(tabId), url = tab.url
  const shot = await page.payShot(tab, found.box).catch(() => undefined)
  const currency = detectCurrency(found.amount)
  let approval
  try {
    approval = await context.pays({
      url,
      title: String(tab.title ?? '').slice(0, 200),
      label: found.label,
      ...(found.amount ? { amount: found.amount } : {}),
      ...(currency ? { currency } : {}),
      ...(found.order ? { order: true } : {}),
      ...(reason ? { reason: String(reason).slice(0, 500) } : {}),
      ...(shot ? { shot } : {}),
      verificationMethod: 'email_otp_6',
    })
  } catch (error) {
    throw refuse(error.message, { code: error.code ?? 'PAY_REFUSED', ...(error.authorizationUrl ? { authorizationUrl: error.authorizationUrl } : {}) })
  }
  const now = await page.payTarget(tabId, at).catch(() => null), after = await chrome.tabs.get(tabId)
  if (!now || now.label !== found.label || now.amount !== found.amount || after.url !== url) {
    throw refuse('等本人完成邮箱 6 位码确认的时候页面变了，没有点。先看一眼现在的页面，再决定要不要付。', { code: 'PAY_REFUSED' })
  }
  return approval
}
