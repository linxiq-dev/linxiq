/**
 * linxiq browser extension, service worker. This browser is part of its computer's linxiq (link.js): linxiq
 * installed the extension here and controllers reach the browser through that computer, with its owner switches,
 * pause, record and screen arbitration. No sign-in of its own. The popup shows the connection.
 *
 * MV3 stops an idle worker after about 30 s; the connection's pings keep it running (Chrome 116+), and an alarm every
 * minute connects again after the worker was stopped.
 *
 * Nothing of the extension goes into a page: who operates a tab shows on the toolbar button and in the popup (hud.js).
 */
import { device, pressHud } from './device.js'
import { decideAttachPrompt, list as operatedTabs } from './hud.js'
import { startLink, connect, hostTrustedSites, isAgentBrowser, linkStatus, peerName, proxyCredentials, send } from './link.js'
import { discardIdleTabs } from './tabs.js'
import { noteUserActivity } from './keepalive.js'
import { screens } from './screen.js'
import { answerPerson } from './handoff.js'
import { recordInput, recordingStatus, startRecording, stopRecording } from './recording.js'
import { getTrustedSites, setTrustedSites } from './trusted-sites.js'

const methods = device(() => ({ name: linkStatus().id ?? 'browser' }), peerName)
// This browser's screen journal (takeovers, handbacks, handoff requests) joins its computer's.
const emit = screens.emit.bind(screens)
screens.emit = event => { emit(event); send({ type: 'event', event: { kind: event.kind, key: event.key, title: event.title, body: event.body, data: event.data } }) }
let starting = startLink(methods).catch(error => { console.error('linxiq: start failed', error); return linkStatus() })
const proxyAttempts = new Set()
chrome.webRequest?.onAuthRequired.addListener((details, reply) => {
  if (!details.isProxy) { reply({}); return }
  void starting.then(async () => {
    if (!isAgentBrowser()) { reply({}); return }
    if (proxyAttempts.has(details.requestId)) { reply({ cancel: true }); return }
    if (proxyAttempts.size >= 300) proxyAttempts.delete(proxyAttempts.values().next().value)
    proxyAttempts.add(details.requestId)
    const credentials = await proxyCredentials(details.challenger)
    reply(credentials ? { authCredentials: credentials } : { cancel: true })
  }).catch(() => reply({ cancel: true }))
}, { urls: ['<all_urls>'] }, ['asyncBlocking'])
for (const event of [chrome.webRequest?.onCompleted, chrome.webRequest?.onErrorOccurred]) {
  event?.addListener(details => proxyAttempts.delete(details.requestId), { urls: ['<all_urls>'] })
}

chrome.alarms.create('linxiq-keepalive', { periodInMinutes: 1 })
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === 'linxiq-keepalive') {
    starting = starting.then(async () => {
      const st = await connect()
      if (isAgentBrowser()) await discardIdleTabs().catch(() => {})
      return st
    })
  }
})
chrome.runtime.onStartup.addListener(() => {})

// Track user activity & persist Agent browser window bounds for graceful restore (A4/A5).
chrome.tabs?.onActivated?.addListener(() => { if (isAgentBrowser()) noteUserActivity() })
chrome.windows?.onFocusChanged?.addListener(windowId => {
  if (isAgentBrowser() && windowId !== chrome.windows.WINDOW_ID_NONE) noteUserActivity()
})
let boundsTimer = null
chrome.windows?.onBoundsChanged?.addListener(win => {
  if (!isAgentBrowser() || win?.type !== 'normal') return
  noteUserActivity()
  clearTimeout(boundsTimer)
  boundsTimer = setTimeout(() => {
    send({
      type: 'window.bounds',
      bounds: { left: win.left, top: win.top, width: win.width, height: win.height, state: win.state },
    })
  }, 800)
})

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type === 'keepalive-user-activity' && sender.tab) {
    if (isAgentBrowser()) noteUserActivity(Number.isFinite(message.at) ? message.at : Date.now())
    return false
  }
  if (message?.type === 'recorded-input' && sender.id === chrome.runtime.id && sender.tab) {
    void recordInput(message, sender).catch(() => {})
    return false
  }
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) return false // only the extension's own pages
  const run = async () => {
    await starting
    switch (message?.type) {
      case 'status': return linkStatus()
      case 'reconnect': return connect()
      case 'trusted-sites-get': return [...new Set([...await getTrustedSites(), ...hostTrustedSites()])].sort()
      case 'trusted-sites-set': {
        if (sender.url !== chrome.runtime.getURL('popup.html')) throw new Error('请在灵栖扩展设置页操作')
        const saved = await setTrustedSites(message.sites)
        send({ type: 'trustedSites.set', sites: saved })
        return saved
      }
      // The popup: the tabs an assistant operates, and the person's buttons for one of them.
      case 'operated': return operatedTabs()
      case 'press': return pressHud(Number(message.tabId), String(message.action))
      case 'recording': {
        if (sender.url !== chrome.runtime.getURL('popup.html')) throw new Error('请在灵栖扩展弹窗操作')
        if (message.action === 'stop') return stopRecording()
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
        if (message.action === 'start') return startRecording(tab?.id, message.name)
        return recordingStatus(tab?.id)
      }
      case 'answer-person':
        if (sender.url !== chrome.runtime.getURL('popup.html')) throw new Error('请在灵栖扩展弹窗中答复')
        await answerPerson(message.session, message.id, message.action, message.value)
        return { accepted: true }
      case 'attach-decide':
        if (sender.url !== chrome.runtime.getURL('popup.html')) throw new Error('请在灵栖扩展弹窗中确认授权')
        return decideAttachPrompt(message.id, message.approve === true)
      default: throw new Error('Unknown request')
    }
  }
  run().then(result => respond({ ok: true, result }), error => respond({ ok: false, error: error?.message ?? String(error) }))
  return true
})
