import * as page from './page.js'
import { screens, screenOf, TARGET } from './screen.js'
import { sessionTab, show } from './tabs.js'
import { foregroundAgentWindow } from './link.js'
import { checkFlowRestart } from './flow-restart.js'

export const HANDOFF_MS = 600_000
const pending = new Map()
const error = message => Object.assign(new Error(message), { code: 'HANDOFF_FAILED' })

export function hasPendingHandoff() {
  return [...pending.values()].some(request => !request.settled)
}

export function handoffFor(session, tabId) {
  const request = pending.get(session) ?? [...pending.values()].find(item => item.tabId === tabId)
  if (!request) return undefined
  const { id, reason, url, needsCode, expiresAt } = request
  return { id, reason, url, needsCode, expiresAt }
}

async function foreground(tab) {
  const window = await chrome.windows.get(tab.windowId)
  const { left, top, width, height } = window
  const moved = await foregroundAgentWindow({ left, top, width, height })
  if (moved === false) {
    await show(tab)
    return false
  }
  if (window.state === 'minimized') await chrome.windows.update(window.id, { state: 'normal' })
  await show(tab)
  if (moved || !window.focused) await chrome.windows.update(window.id, { focused: true })
  return true
}

export async function askPerson(session, { reason, code, signal, expect, checkUrl, waitMs = HANDOFF_MS } = {}) {
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) throw error('请说明需要本人做什么')
  const tab = await sessionTab(session)
  if (!tab?.id || handoffFor(session, tab.id)) throw error('这个标签页还未打开，或正在等待本人')
  if (signal?.aborted) throw error('已取消求助')
  checkFlowRestart()
  checkUrl?.(tab.url)
  const address = new URL(tab.url)
  address.username = address.password = address.search = address.hash = ''
  const request = {
    id: crypto.randomUUID(), tabId: tab.id, reason: reason.trim(), url: address.href,
    needsCode: typeof code === 'function', code, expiresAt: Date.now() + Math.min(HANDOFF_MS, Math.max(100, Number(waitMs) || HANDOFF_MS)),
  }
  const where = screenOf(session)
  const result = new Promise(resolve => { request.finish = outcome => {
    if (request.settled) return
    request.settled = true
    resolve(outcome)
  } })
  pending.set(session, request)
  const cancel = () => request.finish('cancelled')
  const timeout = setTimeout(() => request.finish('timeout'), request.expiresAt - Date.now())
  let poll
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    const raised = await foreground(tab).catch(() => false)
    screens.emit({ kind: 'handoff', key: `${TARGET}|${where}`, title: 'Agent 请求协助', body: request.reason,
      data: { screen: where, url: address.href, id: request.id, needsCode: request.needsCode, expiresAt: request.expiresAt, ...(!raised ? { windowElsewhere: true } : {}) } })
    if (raised) void chrome.action.openPopup?.({ windowId: tab.windowId }).catch(() => {})
    if (expect && !request.needsCode) {
      const observe = async () => {
        if (pending.get(session) !== request || request.answering) return
        const actual = await page.testFlowExpect(tab.id, expect, 350, checkUrl ?? (() => {})).catch(() => undefined)
        if (pending.get(session) !== request || request.answering) return
        if (actual && Object.keys(expect).every(key => actual[key])) request.finish('done')
        else poll = setTimeout(observe, 400)
      }
      void observe()
    }
    const outcome = await result
    if (outcome !== 'done') throw error(outcome === 'timeout' ? '等待本人操作超时' : '本人取消了这一步')
    return { outcome }
  } finally {
    clearTimeout(timeout)
    clearTimeout(poll)
    signal?.removeEventListener('abort', cancel)
    if (pending.get(session) === request) pending.delete(session)
    screens.emit({ kind: 'handoff.completed', key: `${TARGET}|${where}`, title: '人工求助已结束', data: { id: request.id, screen: where } })
    screens.changed()
  }
}

/** Called only by the extension's own popup. No answer contains the typed value. */
export async function answerPerson(session, id, action, value) {
  const request = pending.get(session)
  if (!request || request.id !== id || request.expiresAt <= Date.now() || request.answering || request.settled) throw error('求助已结束或正在处理')
  if (action === 'cancel') { request.finish('cancelled'); return }
  if (action !== 'done') throw error('无效的求助答复')
  if (request.needsCode && value !== undefined) {
    if (typeof value !== 'string' || !value.trim() || [...value].length > 32 || /[\u0000-\u001f\u007f]/.test(value)) throw error('请输入有效的验证码')
    request.answering = true
    try {
      const tab = await sessionTab(session)
      if (tab?.id !== request.tabId) throw error('标签页已经切换')
      await request.code(tab, value, () => pending.get(session) === request && !request.settled && request.expiresAt > Date.now())
    } catch { throw error('验证码未填入，请在页面上操作') }
    finally { request.answering = false }
  }
  request.finish('done')
}

chrome.tabs.onRemoved.addListener(tabId => {
  for (const request of pending.values()) if (request.tabId === tabId) request.finish('cancelled')
})
