import * as page from './page.js'
import { checkCheckout, checkVaultReference } from './flow.js'
import { isLinxiqOwnDomain, LINXIQ_OWN_UI_CODE } from './protected.js'
import { sessionTab } from './tabs.js'

const key = tabId => `vault-mask:${tabId}`
const MASKED = '••••（保险箱）'
const supported = new Map([['￥', 'CNY'], ['人民币', 'CNY'], ['€', 'EUR'], ['£', 'GBP']])

export function checkoutTotal(text) {
  const normalized = String(text).trim().replace(/^(?:应付|支付金额|总计|合计)[：:\s]*/, '').trim()
  const number = '([0-9]{1,12}(?:\\.[0-9]{1,3})?)'
  const unit = '(CNY|USD|EUR|GBP|JPY|HKD|CAD|AUD|SGD|￥|人民币|€|£)'
  const match = new RegExp(`^${unit}\\s*${number}$`).exec(normalized)
  const suffix = new RegExp(`^${number}\\s*${unit}$`).exec(normalized)
  const currency = match?.[1] ?? suffix?.[2], amount = match?.[2] ?? suffix?.[1]
  if (!currency || !(Number(amount) > 0)) throw new Error('结算页需要明确显示金额和币种')
  return `${supported.get(currency) ?? currency} ${amount}`
}

export async function sensitiveTab(tabId) {
  if (!Number.isInteger(tabId)) return false
  return Boolean((await chrome.storage.session.get(key(tabId)))[key(tabId)])
}

export { MASKED }
export function protectTab(tabId) { return chrome.storage.session.set({ [key(tabId)]: true }) }

export async function fillFromVault(session, step, { locate, resolveVault, vaultResult, checkUrl }) {
  const reference = checkVaultReference(step.text)
  if (!resolveVault) throw new Error('保险箱代填必须经过本机灵栖')
  const tab = await sessionTab(session)
  if (!tab) throw new Error('请先打开代填页面')
  const ref = step.ref ?? await locate(session, step.target, 'fill')
  const identify = async () => {
    const current = await sessionTab(session)
    if (current?.id !== tab.id) throw new Error('代填标签页已切换')
    const top = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 })
    if (!top?.documentId) throw new Error('代填页面已切换')
    if (isLinxiqOwnDomain(top.url)) {
      throw Object.assign(new Error('禁止将保险箱凭据、银行卡或验证码自动代填到灵栖自身域名'), { code: LINXIQ_OWN_UI_CODE })
    }
    checkUrl(top.url)
    const frame = await page.flowTargetDocument(tab.id, ref, checkUrl, 'vault')
    return { top: new URL(top.url).origin, frame: new URL(frame.url).origin, topDocument: top.documentId, frameDocument: frame.documentId }
  }
  const document = await identify()
  // Hard-deny autofilling any vault password/card/PIN/OTP into Linxiq's own domains (§6.4, M3.6).
  if (isLinxiqOwnDomain(document.top) || isLinxiqOwnDomain(document.frame)) {
    throw Object.assign(new Error('禁止将保险箱凭据、银行卡或验证码自动代填到灵栖自身域名'), { code: LINXIQ_OWN_UI_CODE })
  }
  const summary = step.checkout === undefined ? undefined : checkCheckout(step.checkout)
  const readCheckout = async () => {
    if (!summary) return undefined
    const read = async target => {
      const found = await locate(session, target, 'text')
      const frame = await page.refFrame(tab.id, found)
      if (frame.frameId !== 0) throw new Error('结算摘要和金额必须位于结算主页面')
      return (await page.readText(tab.id, found, { maxChars: 220 })).text.trim()
    }
    const values = { total: checkoutTotal(await read(summary.amount)), summary: await read(summary.summary) }
    if (!values.summary || values.summary.length > 200) throw new Error('订单摘要无效')
    return values
  }
  const checkout = await readCheckout()
  const answer = await resolveVault({ reference, document: { top: document.top, frame: document.frame, checkout } })
  let ok = false
  try {
    if (!answer || typeof answer.value !== 'string') throw new Error('未获保险箱代填授权')
    if (JSON.stringify(await identify()) !== JSON.stringify(document) ||
      JSON.stringify(await readCheckout()) !== JSON.stringify(checkout)) throw new Error('页面或金额已经变化，未代填')
    await protectTab(tab.id)
    await page.markVaultField(tab.id, ref)
    try { await page.fill(tab.id, ref, answer.value, { perKey: true, pace: 'human', allowPrivate: true }) }
    catch { throw new Error('没有完成保险箱代填，请本人检查页面') }
    ok = true
    return { tabId: tab.id, notice: `已填（来自保险箱「${answer.name}」）` }
  } finally {
    if (answer?.ticket) vaultResult?.({ ticket: answer.ticket, ok })
  }
}

chrome.webNavigation.onCommitted.addListener(({ tabId, frameId }) => {
  if (frameId === 0) void chrome.storage.session.remove(key(tabId)).catch(() => {})
})
chrome.tabs.onRemoved.addListener(tabId => { void chrome.storage.session.remove(key(tabId)).catch(() => {}) })
