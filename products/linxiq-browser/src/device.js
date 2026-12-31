/**
 * What controllers reach on this browser, through the linxiq of its computer (link.js, products/linxiq-computer/browsers.js):
 * link.mcp with one connector, `browser`, the screen methods of its sessions and the device-tools capability answer.
 * Each call names the controller (peer: device ID, connection ID, name). A retried call (same request ID) gets its
 * first result.
 */
import { DESCRIPTION, SCHEMA, markSessionRevoked, runTool } from './tool.js'
import { isAgentBrowser, RpcError } from './link.js'
import { cookies } from './cookies.js'
import { screens, screenMethods, peerClosed, TARGET } from './screen.js'
import * as hud from './hud.js'
import { claim, holderOf, loaded, openTab, operatorOf, revokeAdoptedTab, sessionTab, ungroupAllOurGroups } from './tabs.js'
import { containsSensitiveInput } from './page.js'
import { runKeepalive } from './keepalive.js'
import { protectedPage, ruleOf } from './protected.js'
import { answerPerson, handoffFor, hasPendingHandoff } from './handoff.js'
import { sensitiveTab } from './vault-fill.js'
import { isRecordingTab, recordingForRestart } from './recording.js'
import { reserveFlowRestart } from './flow-restart.js'
import { flowPageScript } from './flow-page-script.js'

const PROTECTED_TEXT = '这是灵栖自己的页面（账号、设备、授权），只能由本人操作；没有执行。This is a page of linxiq itself: only the person operates it; nothing was done.'
/** Actions that do not act on the session's page. */
const OFF_TAB = new Set(['tabs', 'close', 'downloads', 'handoff', 'control', 'tools', 'attach', 'detach'])

async function protectedTarget(args, given) {
  const rule = ruleOf(given)
  const urls = [...(args.action === 'open' ? [args.url] : []), ...(Array.isArray(args.steps) ? args.steps.filter(step => step?.action === 'open').map(step => step.url) : [])]
  // The one address linxiq put in this call (a service's one-use link) opens; nothing else of linxiq's pages.
  if (urls.some(url => url !== rule.allow && protectedPage(url, rule))) return true
  if (rule.allow && urls.includes(rule.allow)) return false
  // Allow escaping a tab that was redirected onto a protected page by opening a non-protected URL or navigating back.
  if (args.action === 'open' && typeof args.url === 'string' && args.url) return false
  if (args.action === 'back') return false
  if (['text', 'snapshot', 'screenshot', 'attach'].includes(args.action) && Number.isInteger(args.tabId)) {
    const tab = await chrome.tabs.get(args.tabId).catch(() => undefined)
    if (tab && protectedPage(tab.url, rule)) return true
  }
  if (OFF_TAB.has(args.action) || typeof args.session !== 'string') return false
  const tab = await sessionTab(args.session).catch(() => undefined)
  return Boolean(tab && protectedPage(tab.url, rule))
}

export const VERSION = chrome.runtime.getManifest().version
const MCP_PROTOCOL_VERSION = '2025-06-18'
const family = () => /Edg\//.test(navigator.userAgent) ? 'edge' : /OPR\//.test(navigator.userAgent) ? 'opera' : 'chrome'

/**
 * 终止 from a controller's screen dock: every takeover or pause on this browser ends, and each controller's next
 * tool call is told the remote control was ended (once, within ENDED_NOTICE_MS), as on a linxiq computer.
 */
const ENDED_NOTICE_MS = 60 * 60_000
let ended = null // { at, by (who, for the controllers' next calls), told: Set of controller device IDs }

/** 终止: every takeover or pause on this browser ends; `by` says who in the controllers' next calls, `name` in the journal. */
function terminate(by, name) {
  for (const [key, state] of screens.screens) if (state.holder === 'human') { const [target, screen] = key.split('|'); screens.release(target, screen, { reason: 'terminated' }) }
  ended = { at: Date.now(), by, told: new Set() }
  screens.emit({ kind: 'state', key: 'remote-control', title: `${name} 终止了远程控制`, data: { state: 'remote-control-ended', by: name } })
  void hud.remoteControlEnded()
  return { ended: true, at: ended.at }
}

/** A button of the popup for an operated tab (background.js): the person at this browser. */
export const pressHud = (tabId, action) => hud.press(
  tabId,
  action,
  () => terminate('The person at this browser (终止远控 in the extension)', hud.LOCAL_PERSON),
  {
    revoke: async id => {
      const res = await revokeAdoptedTab(id)
      if (res.session) {
        markSessionRevoked(res.session)
        screens.release(TARGET, `browser:${res.session}`, { reason: 'revoked' })
        screens.emit({
          kind: 'state',
          key: `attach-revoked:${id}`,
          title: '本机用户撤销了标签页授权',
          data: { state: 'attach-revoked', tabId: id, session: res.session },
        })
      }
      return res
    },
  },
)

const recent = new Map() // request ID → result promise (the last 64)
function once(id, run) {
  if (!id) return run()
  if (!recent.has(id)) { recent.set(id, run()); if (recent.size > 64) recent.delete(recent.keys().next().value) }
  return recent.get(id)
}

async function callTool(params, by, context) {
  if (params?.name !== 'browser') return { content: [{ type: 'text', text: `Unknown tool ${params?.name}` }], isError: true }
  // The HUD on the session's tab: who (the controller and the assistant the call names) and the step.
  const args = params.arguments ?? {}, step = params._meta?.['linxiq.com/step'] ?? {}
  const session = typeof args.session === 'string' ? args.session : undefined
  const label = typeof step.label === 'string' && step.label ? step.label.slice(0, 80) : args.action
  // The operator (linxiq's scheduler names it): its tab group, its name and colour on the HUD.
  const operator = operatorOf(params._meta?.['linxiq.com/operator'])
  if (session) await claim(session, operator).catch(() => {})
  if (session) await hud.begin(session, { by, assistant: typeof step.assistant === 'string' ? step.assistant.slice(0, 40) : undefined, label, who: operator?.label, color: operator?.color }).catch(() => {})
  let ok = false
  try {
    if (await protectedTarget(args, params._meta?.['linxiq.com/protected'])) return { content: [{ type: 'text', text: JSON.stringify({ success: false, errorCode: 'LINXIQ_OWN_UI', error: PROTECTED_TEXT }) }], isError: true }
    const { text, images = [] } = await runTool(args, label, {
      ...context,
      protectedPages: params._meta?.['linxiq.com/protected'],
      attachApproved: params._meta?.['linxiq.com/attachApproved'] === true,
      operator,
    })
    // Never leak page contents if `back` or a redirect landed on a protected Linxiq page.
    if (session && ['open', 'back', 'forward', 'reload'].includes(args.action)) {
      const rule = ruleOf(params._meta?.['linxiq.com/protected'])
      const afterTab = await sessionTab(session).catch(() => undefined)
      if (afterTab && afterTab.url !== rule.allow && protectedPage(afterTab.url, rule)) {
        return { content: [{ type: 'text', text: JSON.stringify({ success: false, errorCode: 'LINXIQ_OWN_UI', error: PROTECTED_TEXT }) }], isError: true }
      }
    }
    try { ok = JSON.parse(text)?.success !== false } catch { ok = true }
    if (!images.length) return { content: [{ type: 'text', text }] }
    // Images go with an ID the text names; a controller stores each and puts its own attachment ID there
    // (the convention of linxiq computers, core/device-tools/devices.js forwardToLink).
    const ids = images.map((_, index) => `browser-image-${Date.now()}-${index + 1}`)
    let body = text
    try { body = JSON.stringify({ ...JSON.parse(text), screenshot: ids.length === 1 ? ids[0] : ids }) } catch { /* not JSON: leave it */ }
    return { content: [{ type: 'text', text: body }, ...images.map(image => ({ type: 'image', data: image.data, mimeType: image.mimeType }))],
      _meta: { 'linxiq.com/images': ids.map((attachmentId, index) => ({ attachmentId, mediaType: images[index].mimeType })) } }
  } catch (error) {
    return { content: [{ type: 'text', text: JSON.stringify({ success: false, error: error?.message ?? String(error) }) }], isError: true }
  } finally {
    if (session) await hud.end(session, ok).catch(() => {})
  }
}

async function mcp(message, peer, peerName, context) {
  const { id, method, params } = message ?? {}
  const reply = result => ({ jsonrpc: '2.0', id, result })
  if (method === 'initialize') return reply({ protocolVersion: params?.protocolVersion ?? MCP_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'linxiq-browser', version: VERSION } })
  if (method === 'tools/list') return reply({ tools: [{ name: 'browser', description: DESCRIPTION, inputSchema: SCHEMA }] })
  if (method === 'tools/call') {
    if (ended && Date.now() - ended.at < ENDED_NOTICE_MS && peer?.deviceId && !ended.told.has(peer.deviceId)) {
      ended.told.add(peer.deviceId)
      return reply({ content: [{ type: 'text', text: JSON.stringify({ success: false, code: 'ENDED_BY_OWNER', error: `${ended.by ?? 'The user'} ended the remote control of this browser; nothing was run. Stop and tell your user.` }) }], isError: true })
    }
    return reply(await once(params?._meta?.['linxiq.com/requestId'], () => callTool(params, peerName(peer?.deviceId), context)))
  }
  if (id === undefined) return null
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
}

/**
 * @param {() => { name?: string }} identity  this browser's name on its computer (Edge, Chrome（个人）…)
 * @param {(deviceId: string) => string} peerName a controller's name, as linxiq says with each call
 */
export function device(identity, peerName = deviceId => String(deviceId ?? '').slice(0, 8)) {
  return {
    // A view (and any control taken from it) ends with the connection it was opened on.
    onPeerClosed: peer => peerClosed(peer.connectionId),
    methods: {
      // Live view and takeover of a session's tab, as on a linxiq computer.
      ...Object.fromEntries(Object.entries(screenMethods(() => identity().name ?? 'browser')).map(([name, handler]) => [`deviceTools/${name}`, async (params, peer) => {
        // The viewer sees why (a closed session, a view that expired), not a generic failure.
        try { return await handler(params?.request, peer) } catch (error) { throw error instanceof RpcError ? error : new RpcError('SCREEN_FAILED', String(error?.message ?? error)) }
      }])),
      /** Takeovers, handbacks and handoff requests after a cursor, for a controller that wakes a waiting conversation. */
      'link.events': params => screens.events({ after: params?.after, boot: params?.boot, waitMs: params?.waitMs }),
      'deviceTools/capabilities': () => ({ platform: 'browser', appVersion: VERSION, product: 'linxiq-browser', browser: true, computer: false, shell: false, files: false }),
      'link.status': () => ({ version: VERSION, name: identity().name, browser: family() }),
      /** Gentle keepalive inside an Agent browser only (never touches personal Chrome/Edge). */
      'link.keepalive': params => runKeepalive(params ?? {}, {
        isAgentBrowser,
        hasPendingHandoff,
        hasHumanTakeover: () => [...screens.screens.values()].some(state => state.holder === 'human'),
        hasAgentActivity: async () => {
          for (const state of screens.screens.values()) if (state.agent?.running) return true
          const operated = await hud.list().catch(() => [])
          return operated.some(item => item.running === true)
        },
        isRecording: async () => Boolean(await recordingForRestart(recording => Boolean(recording)).catch(() => false)),
        loaded,
      }),
      /** Current normal window bounds of an Agent browser (optionally updates bounds when `bounds` is passed). */
      'link.window-bounds': async params => {
        if (!isAgentBrowser()) throw new RpcError('FORBIDDEN', '只有 Agent 浏览器支持窗口位置查询')
        const wins = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => [])
        let primary = wins.find(w => w.focused) ?? wins[0]
        if (!primary) return { bounds: null }
        if (params?.bounds && typeof params.bounds === 'object') {
          const b = params.bounds
          const update = {}
          if (b.state === 'maximized' || b.state === 'minimized' || b.state === 'fullscreen') {
            update.state = b.state
          } else {
            update.state = 'normal'
            if (Number.isFinite(b.left)) update.left = Math.round(b.left)
            if (Number.isFinite(b.top)) update.top = Math.round(b.top)
            if (Number.isFinite(b.width) && b.width >= 200) update.width = Math.round(b.width)
            if (Number.isFinite(b.height) && b.height >= 150) update.height = Math.round(b.height)
          }
          primary = await chrome.windows.update(primary.id, update).catch(() => primary)
        }
        return {
          bounds: {
            left: primary.left,
            top: primary.top,
            width: primary.width,
            height: primary.height,
            state: primary.state,
          },
        }
      },
      /** Gracefully close all normal windows of an Agent browser after capturing bounds and ungrouping linxiq groups. */
      'link.close-windows': async () => {
        if (!isAgentBrowser()) throw new RpcError('FORBIDDEN', '只有 Agent 浏览器支持自动关闭窗口')
        const wins = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => [])
        const primary = wins.find(w => w.focused) ?? wins[0]
        const bounds = primary ? {
          left: primary.left,
          top: primary.top,
          width: primary.width,
          height: primary.height,
          state: primary.state,
        } : null
        await ungroupAllOurGroups().catch(() => {})
        const ids = wins.map(w => w.id).filter(Number.isInteger)
        if (ids.length) {
          setTimeout(() => {
            for (const id of ids) void chrome.windows.remove(id).catch(() => {})
          }, 50)
        }
        return { closing: true, count: ids.length, bounds }
      },
      'link.handoff-code': async ({ session, id, value }) => {
        await answerPerson(session, id, 'done', value)
        return { accepted: true }
      },
      'link.flow-page-script': async ({ session, ...request }) => ({ value: await flowPageScript(session, request) }),
      'link.flow-restart': () => {
        if (!isAgentBrowser()) throw new RpcError('INVALID_ARGUMENT', '只有 Agent 浏览器可以自动重启')
        return recordingForRestart(recording => {
          if (hasPendingHandoff()) return { busy: 'handoff' }
          if (recording) return { busy: 'recording' }
          if ([...screens.screens.values()].some(screen => screen.holder === 'human')) return { busy: 'takeover' }
          return reserveFlowRestart()
        })
      },
      'link.flow-tab': async ({ session, operator, rules, check = false }) => {
        if (!isAgentBrowser() || !/^[A-Za-z0-9_.-]{1,64}$/.test(session ?? '')) throw new RpcError('INVALID_ARGUMENT', 'Playwright 需要 Agent 浏览器会话')
        if (!check) await claim(session, operatorOf(operator))
        let tab = await sessionTab(session)
        if (handoffFor(session, tab?.id) || await sensitiveTab(tab?.id) || await isRecordingTab(tab?.id) ||
          screens.status(TARGET, `browser:${session}`).holder === 'human' || protectedPage(tab?.url, ruleOf(rules))) {
          throw new RpcError('FLOW_STOPPED', '这个标签页需要本人操作')
        }
        if (check) {
          if (!tab) throw new RpcError('FLOW_STOPPED', '会话标签页已关闭')
          return { tabId: tab.id }
        }
        tab ??= await openTab(session, 'about:blank')
        for (let attempt = 0; attempt < 20; attempt++) {
          const target = (await chrome.debugger.getTargets()).find(item => item.tabId === tab.id && item.type === 'page')
          if (target?.id) return { targetId: target.id, tabId: tab.id }
          await new Promise(resolve => setTimeout(resolve, 100))
        }
        throw new RpcError('FLOW_STOPPED', '没有找到这个标签页的调试目标')
      },
      /** Sign-ins of sites here, for linxiq's 登录同步 (cookies.js); only linxiq on this computer calls it. */
      'link.cookies': params => cookies(params),
      /** Host-only pre-flight inspection for existing user tab attach (P3-2). */
      'link.inspect-tab': async params => {
        const tabId = Number(params?.tabId)
        if (!Number.isInteger(tabId) || tabId < 0) return { exists: false }
        const tab = await chrome.tabs.get(tabId).catch(() => undefined)
        if (!tab) return { exists: false }
        const rule = ruleOf(params?.protectedPages)
        const isHttp = /^https?:/.test(tab.url ?? '')
        const isProtected = protectedPage(tab.url, rule)
        let sensitive = await sensitiveTab(tab.id).catch(() => false)
        if (!sensitive && isHttp && !tab.discarded && !isProtected) {
          sensitive = await containsSensitiveInput(tab.id).catch(() => false)
        }
        const recording = await isRecordingTab(tab.id).catch(() => false)
        const holder = await holderOf(tab.id).catch(() => undefined)
        return {
          exists: true,
          tabId: tab.id,
          windowId: tab.windowId,
          url: tab.url ?? '',
          title: tab.title ?? '',
          discarded: tab.discarded === true,
          frozen: tab.frozen === true,
          isHttp,
          protected: isProtected,
          sensitive,
          recording,
          ...(holder ? { holder } : {}),
        }
      },
      /** Host-only in-browser approval prompt (toolbar `!` badge + Popup Allow/Reject) for P3-2 attach. */
      'link.attach-prompt': async params => {
        if (params?.op === 'cancel') return hud.cancelAttachPrompt(params.id)
        return await hud.requestAttachPrompt({
          id: params?.id,
          tabId: params?.tabId,
          session: params?.session,
          agent: params?.agent,
          reason: params?.reason,
          url: params?.url,
          title: params?.title,
          timeoutMs: params?.timeoutMs,
        })
      },
      /** Reload the extension from its files (an unpacked development install takes a new version this way). */
      'link.reload': () => { setTimeout(() => chrome.runtime.reload(), 300); return { reloading: true, version: VERSION } },
      'link.mcp': async (params, peer, context) => {
        if (params?.connector !== 'browser') throw new RpcError('CONNECTOR_NOT_FOUND', `This device has no ${params?.connector} connector`)
        return { message: await mcp(params.message, peer, peerName, context) }
      },
      /**
       * A controller's take, release or state of one session's screen (browser:<session>) without a view: the
       * screen dock's take, release and state actions, as on a linxiq computer.
       */
      'link.screen': async (params, peer) => {
        const { action = 'state', screen, from } = params ?? {}
        if (params?.paused === true) throw new RpcError('INVALID_ARGUMENT', '远控支持接管和交还')
        if (typeof screen !== 'string' || !/^browser:[A-Za-z0-9_.-]{1,64}$/.test(screen)) throw new RpcError('INVALID_ARGUMENT', 'Name a session screen (browser:<session>)')
        const viewer = peer?.connectionId, label = typeof from === 'string' && from ? from.slice(0, 80) : peer?.deviceId
        if (action === 'take') return { ...await screens.take(TARGET, screen, { viewer, from: label }), screen }
        if (action === 'release') return { ...screens.release(TARGET, screen, { viewer }), screen }
        if (action !== 'state') throw new RpcError('INVALID_ARGUMENT', 'Unknown screen action')
        return { ...screens.status(TARGET, screen), screen }
      },
      /** 终止 from a controller's screen dock: every hold on this browser ends; each controller's next call learns it. */
      'link.end': (params, peer) => {
        const name = typeof params?.from === 'string' && params.from ? params.from.slice(0, 80) : peerName(peer?.deviceId)
        return terminate(`${name} (from its screen dock)`, name)
      },
    },
  }
}
