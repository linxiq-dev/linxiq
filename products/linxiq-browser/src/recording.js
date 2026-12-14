import { checkFlow, checkTarget, FLOW_LIMITS } from './flow.js'
import { linkStatus } from './link.js'
import { protectedPage, ruleOf } from './protected.js'
import { checkFlowRestart } from './flow-restart.js'

const KEY = 'linxiq-recording'
let pending = Promise.resolve()
const serial = work => {
  const next = pending.then(work)
  pending = next.catch(() => {})
  return next
}
const read = async () => ({ active: (await chrome.storage.session.get(KEY))[KEY], latest: (await chrome.storage.local.get(KEY))[KEY] })
const save = async ({ active, latest }) => {
  if (active) await chrome.storage.session.set({ [KEY]: active })
  else {
    if (latest) await chrome.storage.local.set({ [KEY]: latest })
    await chrome.storage.session.remove(KEY)
  }
}

function address(value) {
  const url = new URL(value)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
    protectedPage(url.href, ruleOf(linkStatus().computer?.protected))) throw new Error('这个页面不能录制')
  const publicUrl = url.origin + url.pathname
  if (publicUrl.length > 2000) throw new Error('页面地址过长，无法录制')
  return { origin: url.origin, host: url.hostname, url: publicUrl }
}

async function toggleContent(tabId, enabled) {
  const message = () => chrome.tabs.sendMessage(tabId, { linxiq: 'recordFlow', enabled }, { frameId: 0 })
  try { await message() } catch {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'], injectImmediately: true })
    await message()
  }
}

export async function recordingStatus(tabId) {
  const { active, latest } = await read()
  return { active: Boolean(active), selected: active?.id === tabId, steps: active?.steps.length ?? 0,
    ...(latest ? { latest: { name: latest.name, steps: latest.steps.length } } : {}) }
}
export const isRecordingTab = async tabId => Number.isInteger(tabId) && (await read()).active?.id === tabId
export const recordedDraft = async () => (await read()).latest

export const recordingForRestart = afterward => serial(async () => afterward(Boolean((await read()).active)))

export function startRecording(tabId, name) {
  return serial(async () => {
    const state = await read()
    if (state.active) throw new Error('已有一个标签页正在录制')
    const tab = await chrome.tabs.get(tabId)
    checkFlowRestart()
    const { origin, host, url } = address(tab.url)
    const title = typeof name === 'string' && name.trim() ? [...name.trim()].slice(0, 80).join('') : '录制的做法'
    const active = { id: tabId, origin, flow: title, sites: [host], params: [], steps: [{ action: 'open', url }] }
    await save({ ...state, active })
    try { await toggleContent(tabId, true) }
    catch { await save(state); throw new Error('无法开始录制这个标签页') }
    return { active: true, selected: true, steps: 1 }
  })
}

export function stopRecording() {
  return serial(async () => {
    const { active } = await read()
    if (!active) throw new Error('没有正在录制的标签页')
    const latest = checkFlow({ name: active.flow, sites: active.sites, params: active.params, steps: active.steps })
    await save({ latest })
    await toggleContent(active.id, false).catch(() => {})
    return { active: false, latest: { name: latest.name, steps: latest.steps.length } }
  })
}

export function recordInput(message, sender) {
  return serial(async () => {
    const state = await read(), item = state.active
    if (!item || sender.frameId !== 0 || item.id !== sender.tab?.id || item.steps.length >= FLOW_LIMITS.steps) return
    if (address(sender.url).origin !== item.origin) return
    const { action } = message
    if (!['click', 'check', 'uncheck', 'fill', 'select'].includes(action)) return
    const target = checkTarget(message.target, 'target')
    if (/密码|验证码|动态码|安全码|卡号|password|passcode|verification[ -]?code|\botp\b/i.test(target.name ?? target.text)) return
    const param = action === 'fill' || action === 'select'
    if (param && item.params.length >= FLOW_LIMITS.params) return
    const name = `value${item.params.length + 1}`
    const irreversible = action === 'click' && (/付款|支付|转账|\b(?:pay|transfer)\b/i.test(target.name) ? 'payment' :
      /提交|发送|删除|\b(?:submit|send|delete)\b/i.test(target.name) ? true : undefined)
    const step = { action, target, ...(param ? { text: `{{${name}}}` } : {}), ...(irreversible ? { irreversible } : {}) }
    if (param) item.params.push({ name, description: target.name ?? target.text })
    item.steps.push(step)
    await save(state)
  })
}

chrome.webNavigation.onCommitted.addListener(({ tabId, url, frameId }) => {
  if (frameId !== 0) return
  void serial(async () => {
    const state = await read(), item = state.active
    if (item?.id !== tabId) return
    const next = (() => { try { return address(url) } catch { return undefined } })()
    if (next?.origin !== item.origin) {
      const latest = checkFlow({ name: item.flow, sites: item.sites, params: item.params, steps: item.steps })
      await save({ latest })
      return
    }
    if (item.steps.length < FLOW_LIMITS.steps) {
      item.steps.push({ action: 'open', url: next.url })
      await save(state)
    }
    await toggleContent(tabId, true).catch(() => {})
  }).catch(() => {})
})
chrome.tabs.onRemoved.addListener(tabId => { void isRecordingTab(tabId).then(active => active && stopRecording()).catch(() => {}) })
