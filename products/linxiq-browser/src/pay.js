/**
 * An input that would pay (a click on 确认付款, Enter in the form of it …) waits for the person: this browser's computer
 * asks them on their account, with what the page says it costs, the Agent's reason and a picture of the page
 * (payments.js there). The input is sent only after their yes, and only on the button and the amount they saw.
 */
import * as page from './page.js'

const refuse = (message, extra) => Object.assign(new Error(message), extra)

/** at: { ref } | { x, y } | { pressed, space }. context: { pays } (link.js); `agreed`: the step of a flow the person just allowed. */
export async function payGate(tabId, at, reason, context = {}) {
  const found = await page.payTarget(tabId, at).catch(error => {
    // A reference that ended is found again by the caller; a page nothing can be read on has no button to know.
    if (at.ref !== undefined) throw error
    return null
  })
  if (!found || context.agreed) return
  if (!context.pays) throw refuse(`“${found.label}”会花钱，这里没法请本人同意，没有点`, { code: 'PAY_REFUSED' })
  const tab = await chrome.tabs.get(tabId), url = tab.url
  // The amount the page shows may still be loading.
  const shot = await page.payShot(tab, found.box).catch(() => undefined)
  try { await context.pays({ url, title: String(tab.title ?? '').slice(0, 200), label: found.label, ...(found.amount ? { amount: found.amount } : {}), ...(found.order ? { order: true } : {}), ...(reason ? { reason: String(reason).slice(0, 500) } : {}), ...(shot ? { shot } : {}) }) }
  catch (error) { throw refuse(error.message, { code: 'PAY_REFUSED' }) }
  const now = await page.payTarget(tabId, at).catch(() => null), after = await chrome.tabs.get(tabId)
  if (!now || now.label !== found.label || now.amount !== found.amount || after.url !== url) {
    throw refuse('等本人同意的时候页面变了，没有点。先看一眼现在的页面，再决定要不要付。', { code: 'PAY_REFUSED' })
  }
}
