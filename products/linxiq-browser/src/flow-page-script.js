import { withDebugger, watchDebuggerEvent } from './cdp.js'
import { onSites } from './flow.js'
import { paymentOrSensitiveDocument } from './flow-script.js'
import { evaluate, containsSensitiveInput } from './page.js'
import { protectedPage, ruleOf } from './protected.js'
import { isRecordingTab } from './recording.js'
import { sessionTab } from './tabs.js'
import { sensitiveTab } from './vault-fill.js'

export async function flowPageScript(session, { code, url, sites, rules }) {
  const policy = ruleOf(rules)
  const allowed = address => onSites(address, sites) && !protectedPage(address, policy)
  const tab = await sessionTab(session)
  if (!tab || tab.url !== url || !allowed(url) || await sensitiveTab(tab.id) ||
    await isRecordingTab(tab.id) || await containsSensitiveInput(tab.id)) throw new Error('这个页面不能运行做法脚本')
  const before = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 })
  const guarded = await evaluate(tab.id, 'return (' + paymentOrSensitiveDocument.toString() + ')()', { timeoutMs: 2000 })
  if (!before?.documentId || guarded.result !== false) throw new Error('付款或敏感页面不能运行脚本')
  return withDebugger(tab.id, async send => {
    let crossed = false
    const unwatch = watchDebuggerEvent(tab.id, 'Fetch.requestPaused', ({ request, requestId }) => {
      if (allowed(request.url)) void send('Fetch.continueRequest', { requestId }).catch(() => {})
      else {
        crossed = true
        void send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {})
      }
    })
    try {
      await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
      const result = await evaluate(tab.id, code, { world: 'isolated', timeoutMs: 5000 })
      const after = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 })
      if (result.error || crossed || !after || after.documentId !== before.documentId || !allowed(after.url)) {
        throw new Error('页面脚本未完成或请求离开了允许的网站')
      }
      if (JSON.stringify(result.result ?? null).length > 32_768) throw new Error('页面脚本回传超过上限')
      return result.result
    } finally {
      await send('Fetch.disable').catch(() => {})
      unwatch()
    }
  })
}
