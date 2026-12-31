/**
 * One tab, every frame of it: reading goes through the content script (content.js) in each frame and
 * needs no debugger; real input (mouse and keyboard events) goes through the debugger at the element's
 * point in the tab's viewport, which is attached only for that (cdp.js). Screenshots of the visible
 * part come from the tab itself; only a full-page screenshot uses the debugger.
 *
 * References: e<n> in the top frame, f<k>e<n> in another frame (k numbers the tab's frames).
 */
import { withDebugger, nextEvent, DialogUnseen } from './cdp.js'
import * as human from './human.js'
import { getTrustedSites, trustedSiteFor } from './trusted-sites.js'
import { agentBrowserAutoOtpEnabled, hostTrustedSites } from './link.js'

/**
 * Pace of input: "human" (the default) moves, presses and types as a person does (human.js) so that sites watching
 * for bots take it for one; "fast" is instant, for pages that do not care.
 */
export const PACES = ['human', 'fast']
const humanPace = pace => pace !== 'fast'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
/** Where the pointer is in each tab's viewport (CSS pixels), so the next move starts from there. */
const pointers = new Map()

const frameNumbers = new Map() // tabId → { next, byK: Map(k → frameId), byFrame: Map(frameId → k) }
const inputFrames = new Map() // tabId → latest viewport screenshot that can ground input
function numbering(tabId) {
  let entry = frameNumbers.get(tabId)
  if (!entry) frameNumbers.set(tabId, entry = { next: 1, byK: new Map(), byFrame: new Map() })
  return entry
}
const frameK = (tabId, frameId) => {
  const entry = numbering(tabId)
  if (!entry.byFrame.has(frameId)) { const k = entry.next++; entry.byFrame.set(frameId, k); entry.byK.set(k, frameId) }
  return entry.byFrame.get(frameId)
}
chrome.tabs.onRemoved.addListener(tabId => { frameNumbers.delete(tabId); inputFrames.delete(tabId); pointers.delete(tabId) })

/** The frame and the frame's own reference of a reference. */
function parse(tabId, ref) {
  const match = /^@?(?:f(\d+))?(e\d+)$/.exec(String(ref ?? ''))
  if (!match) throw new Error(`Not a reference: ${ref} (refs look like @e12 or @f1e3, from snapshot or find)`)
  if (!match[1]) return { frameId: 0, local: match[2] }
  const frameId = frameNumbers.get(tabId)?.byK.get(Number(match[1]))
  if (frameId === undefined) throw new Error(`Unknown frame in reference ${ref}: take a snapshot again`)
  return { frameId, local: match[2] }
}
const prefixed = (text, k) => k ? text.replace(/ref=e(\d+)/g, `ref=f${k}e$1`) : text

/** Settle within `ms` or fail: a frame that never answers must not hold the whole call. */
function within(ms, promise, what) {
  let timer
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms / 1000} s (the page may be busy or loading); try again`)), ms) })]).finally(() => clearTimeout(timer))
}

/**
 * The content script into the frames that hold a page, at once: allFrames would also wait for
 * frames that never finish loading (javascript: and about: placeholders, long polls).
 */
async function inject(tabId, frameIds) {
  if (!frameIds) frameIds = (await frames(tabId)).list.map(frame => frame.frameId)
  const run = chrome.scripting.executeScript({ target: { tabId, frameIds }, files: ['content.js'], injectImmediately: true }).catch(error => {
    if (/Cannot access|chrome:\/\/|edge:\/\/|extensions gallery|webstore/i.test(String(error?.message))) throw new Error('The extension may not work on this page (a browser page or a store page): open a website')
    throw error
  })
  await within(10_000, run, 'The page')
}

/** One request to the content script of one frame (injecting it when it is not there yet). */
async function ask(tabId, frameId, message) {
  const send = () => within(20_000, chrome.tabs.sendMessage(tabId, message, { frameId }), 'The page')
  let reply
  try { reply = await send() }
  catch (error) {
    if (!/Receiving end does not exist|Could not establish connection/i.test(String(error?.message))) throw error
    await inject(tabId, [frameId])
    reply = await send()
  }
  if (!reply) throw new Error('The page did not answer (it may be loading); try again')
  if (!reply.ok) throw new Error(reply.error)
  return reply.value
}

/** The tab's frames that hold a page, parents before children. */
async function frames(tabId) {
  const all = (await chrome.webNavigation.getAllFrames({ tabId })) ?? []
  const pages = all.filter(frame => frame.frameId === 0 || (/^https?:/.test(frame.url) && !frame.errorOccurred))
  const ordered = [], visit = parent => { for (const frame of pages.filter(item => item.parentFrameId === parent)) { ordered.push(frame); visit(frame.frameId) } }
  ordered.push(...pages.filter(frame => frame.frameId === 0)); visit(0)
  return { list: ordered, byId: new Map(all.map(frame => [frame.frameId, frame])) }
}

export async function flowInput(tabId, ref, checkUrl, mayType) {
  const { list, byId } = await frames(tabId)
  if (ref) {
    const { frameId, local } = parse(tabId, ref)
    checkUrl(byId.get(frameId)?.url)
    if (mayType) await ask(tabId, frameId, { linxiq: 'checkFlowInput', ref: local })
    return
  }
  if (!mayType) return
  for (const frame of list) {
    if (await ask(tabId, frame.frameId, { linxiq: 'checkFlowInput' })) checkUrl(frame.url)
  }
}

export async function refFrame(tabId, ref) {
  const { frameId } = parse(tabId, ref)
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId })
  if (!frame) throw new Error('输入框所在页面已切换')
  return { ...frame, frameId }
}

export async function flowTargetDocument(tabId, ref, checkUrl, mode = 'verification') {
  const { frameId, local } = parse(tabId, ref)
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId })
  if (!frame?.documentId) throw new Error('输入框已经离开页面')
  checkUrl(frame.url)
  const valid = await ask(tabId, frameId, { linxiq: mode === 'vault' ? 'vaultField' : 'verificationField', ref: local })
  if (!valid) throw new Error(mode === 'vault' ? '这里不能进行保险箱代填' : '请选择验证码输入框')
  return frame
}

export async function markVaultField(tabId, ref) {
  const { frameId, local } = parse(tabId, ref)
  if (!await ask(tabId, frameId, { linxiq: 'vaultField', ref: local, mark: true })) throw new Error('这个输入框不能代填')
}

export async function paymentChallenge(tabId) {
  const { list } = await frames(tabId)
  for (const frame of list) if (await ask(tabId, frame.frameId, { linxiq: 'paymentChallenge' }).catch(() => false)) return true
  return false
}

export async function containsSensitiveInput(tabId) {
  const { list } = await frames(tabId)
  for (const frame of list) if (await ask(tabId, frame.frameId, { linxiq: 'sensitiveInputPresent' })) return true
  return false
}

export function testFlowExpect(tabId, expect, remaining, checkUrl) {
  return within(remaining, (async () => {
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 })
    if (!frame?.documentId) return undefined
    checkUrl(frame.url)
    const send = () => chrome.tabs.sendMessage(tabId, { linxiq: 'flowExpect', expect }, { documentId: frame.documentId })
    let reply
    try { reply = await send() } catch (error) {
      if (!/Receiving end does not exist|Could not establish connection/i.test(String(error?.message))) throw error
      await chrome.scripting.executeScript({ target: { tabId, documentIds: [frame.documentId] }, files: ['content.js'], injectImmediately: true })
      reply = await send()
    }
    return reply?.ok ? reply.value : undefined
  })(), 'The flow check')
}

/** What to say after a listing that stops before the end. */
const moreNote = (shot, region) => `- (more controls than listed: snapshot with offset ${shot.next ?? 600}${region ? ` and ref ${region}` : ''} lists the next ones; snapshot with the ref of a region lists only that region; find looks for one by its words)`

/**
 * The snapshot text of the whole tab: the top page, then each frame (its refs carry the frame). `ref` lists only that
 * element (a region, a dialog, a frame's element); `offset` goes on with a listing that stopped (in the top page, or in
 * the frame of `ref`), and then the other frames, listed with the first part, are left out.
 */
export async function snapshot(tabId, { offset, ref, withDoc = false } = {}) {
  const start = Math.max(0, Math.floor(Number(offset) || 0))
  if (ref) {
    const { frameId, local } = parse(tabId, ref)
    const shot = await ask(tabId, frameId, { linxiq: 'snapshot', ref: local, offset: start })
    const k = frameId === 0 ? 0 : frameK(tabId, frameId)
    const lines = shot.lines.map(line => prefixed(line, k))
    if (shot.truncated) lines.push(moreNote(shot, ref))
    return lines.join('\n') || (start ? '(no more controls in this region)' : '(no controls in this region)')
  }
  const { list } = await frames(tabId)
  await inject(tabId, (start ? list.filter(frame => frame.frameId === 0) : list).map(frame => frame.frameId))
  const sections = []
  let doc
  for (const frame of start ? list.filter(item => item.frameId === 0) : list) {
    let shot
    try { shot = await ask(tabId, frame.frameId, { linxiq: 'snapshot', offset: start }) }
    catch { if (frame.frameId === 0) throw new Error('The page did not answer (it may be loading); try again'); continue }
    const k = frame.frameId === 0 ? 0 : frameK(tabId, frame.frameId)
    if (!k) doc = shot.doc
    if (!k) sections.push(...(shot.lines.length ? shot.lines : [start ? '(no more controls)' : '(no controls; use action "text" to read page text)']))
    else if (shot.lines.length) sections.push(`- frame ${JSON.stringify(shot.title || new URL(shot.url).host)} (f${k}, ${new URL(shot.url).host}):`, ...shot.lines.map(line => `  ${prefixed(line, k)}`))
    if (shot.truncated) sections.push(k ? `  - (more controls than listed: snapshot with the ref of one of this frame's regions lists it; find looks for one by its words)` : moreNote(shot))
  }
  const text = sections.join('\n') || '(no controls on this page; use action "text" to read page text)'
  return withDoc ? { text, doc } : text
}

/** At most this much of a script's result goes back (JSON). */
const SCRIPT_RESULT_CHARS = 100_000
/**
 * A script of the Agent's in the tab's top page (the evaluate action): in a world of its own (`isolated`: it sees and
 * changes the page's document, never the page's own scripts or their variables), or in the page's own (`page`: an
 * Agent browser only, tool.js says). Its code is the body of an async function: `return` gives the result (anything
 * JSON can hold). At most `timeoutMs` (30 s at most) → { result, type } or { error }.
 */
export async function evaluate(tabId, code, { world = 'isolated', timeoutMs = 10_000 } = {}) {
  const ms = Math.min(Math.max(Number(timeoutMs) || 10_000, 100), 30_000)
  return withDebugger(tabId, async send => {
    let contextId
    if (world === 'isolated') {
      const { frameTree } = await send('Page.getFrameTree')
      ;({ executionContextId: contextId } = await send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'linxiq-script', grantUniveralAccess: false }))
    }
    // In a world of its own a form is also sent by a method no listener hears of: what pays is not sent that way either.
    const guard = world === 'isolated' ? `for (const name of ['submit', 'requestSubmit']) { const sent = HTMLFormElement.prototype[name]; if (!sent.linxiq) { HTMLFormElement.prototype[name] = function (...args) {
      const button = this.querySelector('button:not([type=button], [type=reset]), input[type=submit]');
      if (button && /付款|支付|扣款|转账|提交订单|下单|\\bpay\\b|place (your )?order|payment/i.test(button.innerText || button.value || '')) throw new Error('A script may not pay: click the button itself (click with reason), so that the person is asked');
      return sent.apply(this, args) }; HTMLFormElement.prototype[name].linxiq = true } };`.replace(/\n\s*/g, ' ') : ''
    const expression = `(async () => {\n${guard}${code}\n})()`
    const started = Date.now()
    let reply
    try { reply = await send('Runtime.evaluate', { expression, ...(contextId ? { contextId } : {}), awaitPromise: true, returnByValue: true, timeout: ms, userGesture: false, silent: true }) }
    catch (error) {
      if (Date.now() - started >= ms - 50) return { error: `The script ran longer than ${ms} ms and was stopped (timeoutMs, at most 30000)` }
      throw error
    }
    if (reply.exceptionDetails) {
      const detail = reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text ?? 'the script threw'
      return { error: String(detail).split('\n').slice(0, 4).join('\n').slice(0, 1000) }
    }
    const value = reply.result?.value
    const type = reply.result?.type === 'object' && reply.result?.subtype ? reply.result.subtype : reply.result?.type
    let text
    try { text = JSON.stringify(value) } catch { text = undefined }
    if (text !== undefined && text.length > SCRIPT_RESULT_CHARS) return { type, truncated: true, totalChars: text.length, result: text.slice(0, SCRIPT_RESULT_CHARS) }
    return { type, ...(value !== undefined ? { result: value } : {}) }
  })
}

/**
 * After an action: until the page stops changing (content.js quiet), at most `maxMs`. A page that does not answer (it
 * is being replaced by a navigation) is left to the caller, which waits for the next page.
 */
export async function settle(tabId, { quietMs = 150, maxMs = 1500 } = {}) {
  // A page held by a dialog of its own, or too busy to answer, is not waited for longer than the wait itself.
  const answer = ask(tabId, 0, { linxiq: 'quiet', quietMs, maxMs }).catch(() => ({ quiet: false, ms: 0, gone: true }))
  return within(maxMs + 1000, answer, 'The page').catch(() => ({ quiet: false, ms: maxMs + 1000, stuck: true }))
}

/** Elements whose label or text contains every word of `query`, in every frame. */
export async function find(tabId, query) {
  const { list } = await frames(tabId)
  await inject(tabId, list.map(frame => frame.frameId))
  const found = []
  for (const frame of list) {
    let matches
    try { matches = await ask(tabId, frame.frameId, { linxiq: 'find', query }) } catch (error) { if (frame.frameId === 0) throw error; continue }
    const k = frame.frameId === 0 ? 0 : frameK(tabId, frame.frameId)
    for (const match of matches) found.push({ ...match, ref: `@${k ? `f${k}` : ''}${match.ref}`, ...(k ? { frame: `f${k}` } : {}) })
  }
  return found.slice(0, 20)
}

/** The element's center in the tab's viewport: its frame's point plus each frame's offset in its parent. */
async function point(tabId, ref, { scroll = true, spread = false } = {}) {
  const { frameId, local } = parse(tabId, ref)
  const at = await ask(tabId, frameId, { linxiq: 'rect', ref: local, scroll, spread })
  let x = at.x, y = at.y, child = frameId
  if (child !== 0) {
    const { byId } = await frames(tabId)
    while (child !== 0) {
      const parent = byId.get(child)?.parentFrameId
      if (parent === undefined || parent < 0) throw new Error('The frame of this reference is gone; take a snapshot again')
      const token = crypto.randomUUID()
      await ask(tabId, child, { linxiq: 'announce', token })
      const offset = await ask(tabId, parent, { linxiq: 'frameOffset', token })
      x += offset.x; y += offset.y; child = parent
    }
  }
  return { x, y, covered: at.covered, box: at.box && { ...at.box, x: at.box.x + x - at.x, y: at.box.y + y - at.y } }
}

/** How long what covers a target may take to go (a dialog just answered, fading out) before it counts as in the way. */
const COVERED_MS = 2_500
/**
 * The element's point once nothing covers it: what does is given COVERED_MS to go by itself; `covered` still says what
 * is in the way after that, and nothing is sent through it. `until`: one limit for several targets.
 */
async function clearPoint(tabId, ref, options, until = Date.now() + COVERED_MS) {
  for (;;) {
    const at = await point(tabId, ref, options)
    if (!at.covered || Date.now() >= until) return at
    await sleep(100)
  }
}

/**
 * The file field at `path` (element positions from <html>, { shadow } steps into a shadow root) in the debugger's
 * DOM: in the top document, or in the one frame document at `url` (frames of the same process are in the tree).
 */
function fileFieldNode(root, top, url, path) {
  const documents = []
  const collect = node => {
    if (node.contentDocument) { if (!top && node.contentDocument.documentURL === url) documents.push(node.contentDocument); collect(node.contentDocument) }
    for (const child of [...(node.shadowRoots ?? []), ...(node.children ?? [])]) collect(child)
  }
  if (top) documents.push(root); else collect(root)
  const found = documents.map(document => {
    let node = (document.children ?? []).find(child => child.nodeType === 1)
    for (const step of path) {
      if (!node) return undefined
      const list = step.shadow ? (node.shadowRoots ?? []).find(shadow => shadow.shadowRootType !== 'user-agent')?.children : node.children
      node = (list ?? []).filter(child => child.nodeType === 1)[step.index]
    }
    const attributes = node?.attributes ?? [] // [name, value, name, value, …]
    const type = attributes.find((name, index) => index % 2 === 0 && name.toLowerCase() === 'type' && String(attributes[index + 1]).toLowerCase() === 'file')
    return node?.nodeName === 'INPUT' && type ? node.nodeId : undefined
  }).filter(Boolean)
  return found.length === 1 ? found[0] : undefined
}

/**
 * Files into a file field of the page without the system's file dialog (paths on this computer; linxiq checked
 * that the person here may read them and that its owner allows files). `ref` is the field itself (the snapshot lists
 * the page's file fields, hidden ones too) or a control that opens the file picker, such as an "Upload" button: the
 * picker is intercepted and the files go into its field. → { files: [{ name, size }], via: "field" | "picker" }, or
 * { picker: false } when clicking opened no picker the page lets the debugger take (a picker of its own, or none).
 */
export async function upload(tabId, ref, files) {
  const { frameId, local } = parse(tabId, ref)
  const field = await ask(tabId, frameId, { linxiq: 'fileInput', ref: local })
  if (field.fileInput) {
    if (!field.multiple && files.length > 1) throw new Error('This file field takes one file')
    if (!field.path) throw new Error('The file field is not part of the page; take a snapshot again')
    const done = () => ask(tabId, frameId, { linxiq: 'fileInputDone', token: field.token })
    try {
      await withDebugger(tabId, async send => {
        const { root } = await send('DOM.getDocument', { depth: -1, pierce: true })
        const nodeId = fileFieldNode(root, frameId === 0, field.url, field.path)
        if (!nodeId) throw new Error('The file field is in a part of the page the debugger cannot reach (another site\'s frame); upload with the page\'s upload button instead')
        await send('DOM.setFileInputFiles', { files, nodeId })
      })
    } catch (error) { await done().catch(() => {}); throw error }
    return { files: await done(), via: 'field' }
  }
  // A control that opens the picker: intercept the picker, click the control, put the files into the picker's field.
  const at = await clearPoint(tabId, ref)
  if (at.covered) throw new Error(`Another element covers the target (${at.covered}); nothing was clicked. Close it first, then upload again`)
  return withDebugger(tabId, async send => {
    await send('Page.setInterceptFileChooserDialog', { enabled: true })
    const opened = nextEvent(tabId, 'Page.fileChooserOpened', 6_000)
    try {
      await mouseClick(tabId, at)
      const chooser = await opened.promise
      if (!chooser) return { picker: false }
      if (chooser.mode === 'selectSingle' && files.length > 1) throw new Error('The page\'s file picker takes one file')
      if (chooser.backendNodeId === undefined) return { picker: false }
      await send('DOM.setFileInputFiles', { files, backendNodeId: chooser.backendNodeId })
      return { files: files.map(path => ({ name: path.split(/[\\/]/).pop() })), via: 'picker' }
    } finally {
      opened.cancel()
      await send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {})
    }
  })
}

/**
 * Input that opens a dialog of the page (alert, confirm, prompt) does not answer until the dialog is answered: it counts
 * as done once the dialog shows (tool.js then reports the dialog; dialog answers it).
 */
async function untilDialog(tabId, work) {
  const dialog = nextEvent(tabId, 'Page.javascriptDialogOpening', 120_000)
  const done = work()
  done.catch(() => {})
  try { await Promise.race([done, dialog.promise.then(params => params ? undefined : done)]) }
  finally { dialog.cancel() }
}

/**
 * A page that takes longer than this to take one input event is not keeping up with a person's pace (a tab the
 * browser put to sleep, a page busy with its own work): the rest goes in at once rather than one slow event at a time.
 */
const SLOW_INPUT_MS = 600
/** `send`, timed: `slow` turns true once one command took longer than SLOW_INPUT_MS. */
function timedSend(send) {
  const timed = async (method, params) => {
    const started = Date.now()
    try { return await send(method, params) } finally { if (Date.now() - started > SLOW_INPUT_MS) timed.slow = true }
  }
  timed.slow = false
  return timed
}

/** The pointer to `to` in the tab's viewport: along a person's path from where it was (pace human), else at once. */
async function moveTo(tabId, send, to, { pace, button, buttons = 0 } = {}) {
  const held = buttons ? { button, buttons } : {}
  let at
  if (humanPace(pace)) {
    const from = pointers.get(tabId) ?? human.restingPoint(await viewport(tabId).catch(() => undefined))
    const move = timedSend(send)
    for (const { x, y, wait } of human.pointerPath(from, to)) {
      await sleep(wait)
      await move('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, ...held })
      pointers.set(tabId, at = { x, y })
      if (move.slow) break
    }
  }
  if (at?.x !== to.x || at?.y !== to.y) await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: to.x, y: to.y, ...held })
  pointers.set(tabId, { x: to.x, y: to.y })
}
const BUTTONS = { left: 1, right: 2, middle: 4 }

async function mouseClick(tabId, { x, y }, { clickCount = 1, button = 'left' } = {}, pace) {
  const slow = humanPace(pace)
  await untilDialog(tabId, () => withDebugger(tabId, async send => {
    await moveTo(tabId, send, { x, y }, { pace })
    if (slow) await sleep(human.settleMs())
    for (let count = 1; count <= clickCount; count++) {
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons: BUTTONS[button], clickCount: count })
      if (slow) await sleep(human.holdMs())
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: count })
      if (slow && count < clickCount) await sleep(human.betweenClicksMs())
    }
  }))
}

/** What a dialog opening says, for the tool's answer. */
const dialogOf = params => ({ type: params.type, message: String(params.message ?? '').slice(0, 500), ...(params.type === 'prompt' ? { defaultPrompt: String(params.defaultPrompt ?? '') } : {}) })

/** The tab's removal (chrome.tabs.onRemoved), within `ms`: { promise → true | false, cancel }. */
function removal(tabId, ms) {
  let listener, timer
  const promise = new Promise(resolve => {
    listener = id => { if (id === tabId) resolve(true) }
    chrome.tabs.onRemoved.addListener(listener)
    timer = setTimeout(() => resolve(false), ms)
  })
  const cancel = () => { chrome.tabs.onRemoved.removeListener(listener); clearTimeout(timer) }
  return { promise: promise.finally(cancel), cancel }
}

/**
 * Close a tab, watching for the page's "Leave site?": the browser shows it and waits for the answer before the tab
 * goes (chrome.tabs.remove does not answer meanwhile), so the debugger is attached first and the dialog is answered
 * with dialog. → { closed: true } | { dialog } (the tab stays until it is answered) | { closed: false } (not gone in
 * time) | { unseen: true } (a dialog opened earlier, while the extension was not watching, holds the page).
 */
export async function closeTab(tabId, ms = 8000) {
  const gone = removal(tabId, ms)
  let watched = false
  try {
    return await withDebugger(tabId, async () => {
      watched = true
      const dialog = nextEvent(tabId, 'Page.javascriptDialogOpening', ms)
      chrome.tabs.remove(tabId).catch(() => {})
      try { return await Promise.race([gone.promise.then(closed => ({ closed })), dialog.promise.then(params => params ? { dialog: dialogOf(params) } : { closed: false })]) }
      finally { dialog.cancel() }
    })
  } catch (error) {
    if (error instanceof DialogUnseen) return { unseen: true }
    if (watched) throw error
    // The debugger cannot attach here (a browser page, DevTools open): close without watching.
    chrome.tabs.remove(tabId).catch(() => {})
    return { closed: await gone.promise }
  } finally { gone.cancel() }
}

/**
 * Leaving the page (open another address in the tab, back, forward, reload) while watching for its "Leave site?":
 * `work` runs with the debugger attached, and when the dialog shows the answer is { dialog } at once (dialog answers
 * it; leaving goes on after accept). A tab the debugger cannot attach to leaves unwatched.
 */
export async function leaving(tabId, work) {
  let watched = false
  try {
    return await withDebugger(tabId, async () => {
      watched = true
      const dialog = nextEvent(tabId, 'Page.javascriptDialogOpening', 120_000)
      const done = work()
      done.catch(() => {})
      try { return await Promise.race([done, dialog.promise.then(params => params ? { dialog: dialogOf(params) } : done)]) }
      finally { dialog.cancel() }
    })
  } catch (error) {
    if (watched || error instanceof DialogUnseen) throw error
    return work()
  }
}

/** Whether a dialog that opened while the extension was not watching holds the tab (the debugger tells within 4 s). */
export async function heldByDialog(tabId) {
  try { await withDebugger(tabId, async () => {}); return false }
  catch (error) { return error instanceof DialogUnseen }
}

/** Answer the page's own dialog: accept (OK) or not (Cancel), with text for a prompt. */
export function answerDialog(tabId, accept = true, text) {
  return withDebugger(tabId, send => send('Page.handleJavaScriptDialog', { accept: accept !== false, ...(typeof text === 'string' ? { promptText: text } : {}) }))
}

/** How a click is made: clickCount 1–3 (2 is a double-click), button left, right or middle. */
export function clickOptions({ clickCount, button } = {}) {
  const count = clickCount === undefined ? 1 : Number(clickCount)
  if (!Number.isInteger(count) || count < 1 || count > 3) throw new Error('clickCount is 1, 2 (double-click) or 3 (triple-click)')
  const which = button === undefined ? 'left' : String(button)
  if (!['left', 'right', 'middle'].includes(which)) throw new Error('button is left, right or middle')
  return { clickCount: count, button: which }
}

/**
 * A right-click opens the page's own menu; the browser's own menu, which only the desktop could answer, is held back
 * (content.js). → a note when the page has no menu of its own there.
 */
async function withContextMenu(tabId, frameId, options, work) {
  if (options.button !== 'right') { await work(); return undefined }
  const token = await ask(tabId, frameId, { linxiq: 'armContextMenu' })
  await work()
  await new Promise(resolve => setTimeout(resolve, 100))
  const seen = await ask(tabId, frameId, { linxiq: 'contextMenuSeen', token }).catch(() => undefined)
  if (seen && !seen.seen) return 'The page saw no right-click there.'
  if (seen && !seen.pageHandled) return 'The page has no menu of its own there (the browser\'s own menu was not opened; it only offers what the browser does, such as copy or save).'
  return undefined
}

/** A click on a target that stays covered is not sent: it would land on what covers it (another day of a date picker, a modal). */
export async function click(tabId, ref, options = {}) {
  const how = clickOptions(options)
  const at = await clearPoint(tabId, ref, { spread: humanPace(options.pace) })
  if (at.covered) throw new Error(`Another element covers the target (${at.covered}); nothing was clicked. Close it first (press Escape or click its close button), then click again`)
  const note = await withContextMenu(tabId, parse(tabId, ref).frameId, how, () => mouseClick(tabId, at, how, options.pace))
  return note ? { note } : {}
}
/**
 * What an input about to be sent would pay (content.js paying): { label, amount?, order?, box? } with the box in the
 * tab's viewport, or null. at: { ref }, { x, y } in the tab's viewport, or { pressed: true, space } for a key.
 */
export async function payTarget(tabId, at) {
  let frameId = 0, offset = { x: 0, y: 0 }, found
  if (at.ref !== undefined) {
    const { frameId: own, local } = parse(tabId, at.ref)
    found = await ask(tabId, frameId = own, { linxiq: 'paying', ref: local })
    if (found && own !== 0) { const spot = await point(tabId, at.ref, { scroll: false }).catch(() => undefined); if (spot?.box) found.box = spot.box }
  } else {
    // Down to the frame the point, or the focus, is in.
    for (let depth = 0; depth < 8; depth++) {
      const here = at.pressed ? { active: true } : { x: at.x - offset.x, y: at.y - offset.y }
      const inside = await ask(tabId, frameId, { linxiq: 'frameUnder', ...here })
      const child = inside && await childAt(tabId, frameId, inside)
      if (!child) { found = await ask(tabId, frameId, { linxiq: 'paying', ...(at.pressed ? { pressed: true, space: at.space === true } : here) }); break }
      frameId = child; offset = { x: offset.x + inside.x, y: offset.y + inside.y }
    }
    if (found?.box) found.box = { ...found.box, x: found.box.x + offset.x, y: found.box.y + offset.y }
  }
  // A payment service in a frame of the shop's page: what it costs may be said outside.
  if (found && !found.amount && frameId !== 0) found.amount = await ask(tabId, 0, { linxiq: 'amountHere' }).catch(() => undefined) ?? undefined
  return found ?? null
}
async function childAt(tabId, parent, inside) {
  for (const frame of (await frames(tabId)).list.filter(item => item.frameId !== 0 && item.parentFrameId === parent)) {
    try {
      const token = crypto.randomUUID()
      await ask(tabId, frame.frameId, { linxiq: 'announce', token })
      const at = await ask(tabId, parent, { linxiq: 'frameOffset', token })
      if (Math.abs(at.x - inside.x) < 1 && Math.abs(at.y - inside.y) < 1) return frame.frameId
    } catch { /* a frame that does not answer is not the one */ }
  }
  return undefined
}
/** The page as the person is shown it before they decide: the visible part with the button marked, small enough to send along; undefined when nothing can be captured. */
export async function payShot(tab, box) {
  const [url, state] = [await captureTab(tab, 85), await viewport(tab.id)]
  for (const [widest, quality] of [[1400, 0.75], [1200, 0.6], [900, 0.5]]) {
    const { data } = await edited(url, state.width, { marks: box ? [{ ...box, ref: '要点的按钮' }] : [], widest, quality })
    if (data.length <= PAY_SHOT_CHARS) return data
  }
  return undefined
}
/** As much as the Server takes (base64). */
const PAY_SHOT_CHARS = 540_000
/** From a script of the Agent's on: a program's clicks on buttons that pay do nothing on this page (content.js). */
export async function guardScripts(tabId) {
  const { list } = await frames(tabId)
  await inject(tabId, list.map(frame => frame.frameId))
  await Promise.all(list.map(frame => ask(tabId, frame.frameId, { linxiq: 'guardScripts' }).catch(error => { if (frame.frameId === 0) throw error })))
}
export async function scriptsHeld(tabId) { return await ask(tabId, 0, { linxiq: 'scriptsHeld' }).catch(() => 0) }

export async function hover(tabId, ref, { pace } = {}) {
  const at = await point(tabId, ref, { spread: humanPace(pace) })
  await withDebugger(tabId, send => moveTo(tabId, send, at, { pace }))
}

/** A drag is one gesture in a single viewport, with no scrolling between its endpoints. */
export async function drag(tabId, ref, toRef, { pace } = {}) {
  if (!ref || !toRef || ref === toRef) throw new Error('drag needs distinct source and destination refs')
  const until = Date.now() + COVERED_MS
  const from = await clearPoint(tabId, ref, { scroll: false }, until)
  const to = await clearPoint(tabId, toRef, { scroll: false }, until)
  if (from.covered || to.covered) throw new Error('A drag target is covered; no drag was sent')
  await dragPoints(tabId, from, to, pace)
}

async function dragPoints(tabId, from, to, pace) {
  if (humanPace(pace)) return humanDrag(tabId, from, to)
  await withDebugger(tabId, async send => {
    const { cssVisualViewport: view } = await send('Page.getLayoutMetrics')
    if (!view || [from, to].some(p => !(p.x >= 0 && p.x < view.clientWidth && p.y >= 0 && p.y < view.clientHeight))) {
      throw new Error('Both drag targets must be visible in the same viewport')
    }
    const mouse = (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', { type, x, y, ...extra })
    await mouse('mouseMoved', from.x, from.y)
    await mouse('mousePressed', from.x, from.y, { button: 'left', buttons: 1, clickCount: 1 })
    let x = from.x, y = from.y
    let moved = false
    try {
      for (let step = 1; step <= 8; step++) {
        x = from.x + (to.x - from.x) * step / 8
        y = from.y + (to.y - from.y) * step / 8
        await mouse('mouseMoved', x, y, { button: 'left', buttons: 1 })
      }
      moved = true
    } finally {
      const release = mouse('mouseReleased', x, y, { button: 'left', buttons: 0, clickCount: 1 })
      if (moved) await release
      else await release.catch(() => {})
    }
  })
}

/** A drag as a hand makes it: to the source, press, a short hold, along a path with the button down, a pause, release. */
async function humanDrag(tabId, from, to) {
  await withDebugger(tabId, async send => {
    const { cssVisualViewport: view } = await send('Page.getLayoutMetrics')
    if (!view || [from, to].some(p => !(p.x >= 0 && p.x < view.clientWidth && p.y >= 0 && p.y < view.clientHeight))) {
      throw new Error('Both drag targets must be visible in the same viewport')
    }
    await moveTo(tabId, send, from, { pace: 'human' })
    await sleep(human.settleMs())
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 })
    let moved = false
    try {
      await sleep(human.holdMs() + 60)
      await moveTo(tabId, send, to, { pace: 'human', button: 'left', buttons: 1 })
      await sleep(human.settleMs())
      moved = true
    } finally {
      const at = pointers.get(tabId) ?? to
      const release = send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', buttons: 0, clickCount: 1 })
      if (moved) await release
      else await release.catch(() => {})
    }
  })
}

const PER_KEY_MAX = 1000
/**
 * Pace human without perKey: a text is typed when that takes about TYPE_MS, hurried to FASTEST of a person's usual
 * waits at most (a quick typist's) and Chinese by its initials where needed; a longer one is pasted, as a person does
 * with a text they have. Key by key, 60 Chinese characters took 54 s and 260 two minutes.
 */
const TYPE_MS = 3_000
const FASTEST = 0.6
/** Typing stops here whatever the page makes of it, and the rest goes in at once. */
const TYPE_LIMIT_MS = 5_000
/** No text of more characters than this is typed within TYPE_MS: pasted without working its typing out. */
const TYPED_MAX = 60
const MAC = /mac/i.test(globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || '')
const ENTER = { key: 'Enter', code: 'Enter', keyCode: 13, shift: false }, TAB = { key: 'Tab', code: 'Tab', keyCode: 9, shift: false }
const SHIFT_KEY = { key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 }

/** One key down and up as a hand presses it: held `dwell` ms, Shift held around it when the character needs one. */
async function humanKey(send, { key, code, keyCode, shift }, text, dwell, wait = sleep) {
  if (shift) { await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...SHIFT_KEY, modifiers: 8 }); await wait(human.duration(Math.random, 45, 0.4, 15, 160)) }
  const modifiers = shift ? 8 : 0
  await send('Input.dispatchKeyEvent', { type: text === undefined ? 'rawKeyDown' : 'keyDown', key, code, windowsVirtualKeyCode: keyCode, modifiers,
    ...(text === undefined ? {} : { text, unmodifiedText: human.unshifted(text) }) })
  await wait(dwell)
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, modifiers })
  if (shift) { await wait(human.duration(Math.random, 30, 0.4, 10, 120)); await send('Input.dispatchKeyEvent', { type: 'keyUp', ...SHIFT_KEY, modifiers: 0 }) }
}

// The US key a Chinese input method's full-width punctuation is typed on (the key event the page sees with it).
const IME_KEYS = { '，': ',', '。': '.', '；': ';', '：': ':', '！': '!', '？': '?', '、': '\\', '“': '"', '”': '"', '‘': "'", '’': "'", '（': '(', '）': ')',
  '《': '<', '》': '>', '【': '[', '】': ']', '…': '^', '—': '_' }

/**
 * Characters an input method composes, typed through it: the letters of each word go into a composition (key 229,
 * Process) and Space commits the word; full-width punctuation goes straight in. The page sees composition events as
 * from a person's input method. → how many characters went in: all, or those before `until`.
 */
async function compose(send, run, length, { wait, until, initials }) {
  const late = () => Date.now() > until
  for (let at = 0; at < run.length;) {
    if (late()) return at
    const character = run[at]
    if (human.imePunctuation(character)) {
      const on = human.keyOf(IME_KEYS[character] ?? ',') ?? human.keyOf(',')
      await wait(human.keyRhythm(character, run[at - 1], length).gap)
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Process', code: on.code, windowsVirtualKeyCode: 229 })
      await send('Input.insertText', { text: character })
      await wait(human.keyRhythm(character, run[at - 1], length).dwell)
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: on.key, code: on.code, windowsVirtualKeyCode: on.keyCode })
      at++
      continue
    }
    let end = at
    while (end < run.length && human.composed(run[end])) end++
    for (const word of human.compositionPlan(run.slice(at, end).join(''), Math.random, { initials })) {
      if (late()) return at
      let typed = ''
      for (const letter of word.letters) {
        // Over time in the middle of a word: the word is committed now.
        if (typed && late()) break
        const { dwell, gap } = human.keyRhythm(letter, typed.at(-1), length)
        await wait(gap)
        const code = `Key${letter.toUpperCase()}`
        await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Process', code, windowsVirtualKeyCode: 229 })
        typed += letter
        await send('Input.imeSetComposition', { text: typed, selectionStart: typed.length, selectionEnd: typed.length })
        await wait(dwell)
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: letter, code, windowsVirtualKeyCode: letter.toUpperCase().charCodeAt(0) })
      }
      // Space takes the first candidate: the word replaces its letters.
      const { dwell, gap } = human.keyRhythm(' ', 'x', length)
      await wait(gap)
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Process', code: 'Space', windowsVirtualKeyCode: 229 })
      await send('Input.insertText', { text: word.text })
      await wait(dwell)
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 })
      at += [...word.text].length
    }
  }
  return run.length
}

/**
 * A text typed as a person types it: each key with its rhythm (human.keyRhythm), Chinese through an input method.
 * `wait` makes its waits, `until` is when the rest goes in at once, `initials` how Chinese is typed (typingOf).
 */
async function typeHuman(untimed, text, { wait = sleep, until = Infinity, initials = false } = {}) {
  const characters = [...text]
  const send = timedSend(untimed)
  let previous
  for (let at = 0; at < characters.length;) {
    // The page takes keys slower than a person types them, or the time is up: the rest at once.
    if (send.slow || Date.now() > until) { await untimed('Input.insertText', { text: characters.slice(at).join('') }); return }
    const character = characters[at]
    if (human.composed(character) || human.imePunctuation(character)) {
      let end = at
      while (end < characters.length && (human.composed(characters[end]) || human.imePunctuation(characters[end]))) end++
      at += await compose(send, characters.slice(at, end), characters.length, { wait, until, initials })
      previous = characters[at - 1]
      continue
    }
    const { dwell, gap } = human.keyRhythm(character, previous, characters.length)
    await wait(gap)
    if (character === '\n' || character === '\r') await humanKey(send, ENTER, '\r', dwell, wait)
    else if (character === '\t') await humanKey(send, TAB, undefined, dwell, wait)
    else if (character >= ' ') {
      const key = human.keyOf(character)
      if (key) await humanKey(send, key, character, dwell, wait)
      // No key types it (an emoji, an accented letter): it comes through the input method, as Chinese does (a key
      // event 229 first, so fields that only take typed text take it too).
      else {
        await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Process', code: '', windowsVirtualKeyCode: 229 })
        await send('Input.insertText', { text: character })
        await wait(dwell)
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Process', code: '', windowsVirtualKeyCode: 229 })
      }
    }
    previous = character; at++
  }
}

/** How a text is typed within TYPE_MS ({ speed, initials }), or undefined for one to paste: the typing itself, with its waits added up instead of waited. */
export async function typingOf(text) {
  if ([...text].length > TYPED_MAX) return undefined
  for (const initials of [false, true]) {
    let natural = 0
    await typeHuman(async () => {}, text, { initials, wait: async ms => { natural += ms } })
    if (natural * FASTEST <= TYPE_MS) return { speed: Math.min(1, TYPE_MS / natural), initials }
  }
  return undefined
}

/** A text put in as a person does it within a few seconds: typed, or pasted when typing it would take longer. */
async function enterHuman(send, text) {
  const typing = await typingOf(text)
  if (!typing) return pasteLike(send, text)
  return typeHuman(send, text, { initials: typing.initials, wait: ms => sleep(ms * typing.speed), until: Date.now() + TYPE_LIMIT_MS })
}

/** A long text inserted at once after a brief natural pause (without firing Ctrl/Meta+V, which reads the OS clipboard on Windows). */
async function pasteLike(send, text) {
  await sleep(human.settleMs())
  await send('Input.insertText', { text })
  await sleep(human.duration(Math.random, 80, 0.3, 40, 200))
}

/** One character typed as a key: a key down carrying its text (letters, digits, Chinese alike), then up. */
async function typeCharacter(send, character) {
  if (character === '\n' || character === '\r') return keyEvents(send, 'Enter')
  if (character === '\t') return keyEvents(send, 'Tab')
  if (character < ' ') return undefined
  const upper = character.toUpperCase()
  const code = /^[A-Z]$/.test(upper) ? `Key${upper}` : /^[0-9]$/.test(character) ? `Digit${character}` : character === ' ' ? 'Space' : undefined
  const keyCode = /^[A-Z0-9 ]$/.test(upper) ? upper.charCodeAt(0) : undefined
  const which = { key: character, ...(code ? { code } : {}), ...(keyCode ? { windowsVirtualKeyCode: keyCode } : {}) }
  await send('Input.dispatchKeyEvent', { type: 'keyDown', ...which, text: character, unmodifiedText: character })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', ...which })
  return undefined
}

/**
 * Replace the field's text (append: add to it) by typing, as a person would; the value is read back (secrets hidden).
 * perKey types one key at a time, with a key event for each character, for fields that check every one (code boxes
 * split into one field per digit, masked inputs): slower, and focus may move on to the next field as the page wants.
 */
export async function fill(tabId, ref, text, { append = false, perKey = false, pace, allowPrivate = false } = {}) {
  const { frameId, local } = parse(tabId, ref)
  // The owner's explicit handoff and vault fill have already checked their own target.
  if (!allowPrivate) {
    let trustedOtp = false
    const codeText = String(text ?? '').trim()
    if (/^\d{4,8}$/.test(codeText)) {
      const emptyOrReplace = !append || !String(await ask(tabId, frameId, { linxiq: 'value', ref: local }).catch(() => '') ?? '').trim()
      if (emptyOrReplace) {
        const autoAgentOtp = agentBrowserAutoOtpEnabled()
        const sites = [...new Set([...await getTrustedSites(), ...hostTrustedSites()])]
        if (autoAgentOtp || sites.length) {
          const [top, field] = await Promise.all([0, frameId].map(id => chrome.webNavigation.getFrame({ tabId, frameId: id })))
          const sameHttpsOrigin = (() => {
            try {
              const a = new URL(String(top?.url ?? '')), b = new URL(String(field?.url ?? ''))
              return a.protocol === 'https:' && b.protocol === 'https:' && a.origin === b.origin
            } catch { return false }
          })()
          if (autoAgentOtp) {
            trustedOtp = sameHttpsOrigin
          } else {
            trustedOtp = sameHttpsOrigin && trustedSiteFor(top?.url, sites) && trustedSiteFor(field?.url, sites)
          }
        }
      }
    }
    await ask(tabId, frameId, { linxiq: 'checkFlowInput', ref: local, trustedOtp })
  }
  if (perKey && [...text].length > PER_KEY_MAX) throw new Error(`perKey types at most ${PER_KEY_MAX} characters`)
  const slow = humanPace(pace)
  const at = await clearPoint(tabId, ref, { spread: slow })
  if (at.covered) throw new Error(`Another element covers the field (${at.covered}); nothing was filled`)
  if (!perKey) {
    const typed = await ask(tabId, frameId, { linxiq: 'fillTyped', ref: local, text, append })
    if (typed.handled) return typed.value
  }
  await mouseClick(tabId, at, {}, pace)
  if (slow) {
    // As a person: the click put the caret in the field; what is there is selected with the keyboard and typed over.
    await ask(tabId, frameId, { linxiq: 'prepareFill', ref: local, append, select: false })
    const current = await ask(tabId, frameId, { linxiq: 'value', ref: local }).catch(() => '')
    await withDebugger(tabId, async send => {
      if (!append && (Array.isArray(current) ? current.length : current)) {
        await sleep(human.settleMs())
        await humanCombo(send, MAC ? 'meta+a' : 'ctrl+a')
        if (!text) await humanCombo(send, 'Backspace')
      }
      if (!text) return
      if (perKey) await typeHuman(send, text)
      else await enterHuman(send, text)
    })
    const value = await ask(tabId, frameId, { linxiq: 'value', ref: local })
    // Nothing reached the field (the keys went elsewhere, the page dropped them): filled at once instead, as pace
    // fast does, and refused if even that changes nothing.
    if (!text || !unchanged(current, value, text)) return value
    const again = await fillAtOnce(tabId, frameId, local, text, { append, perKey })
    if (unchanged(current, again, text)) throw new Error(`Typing did not reach the field (it still reads ${JSON.stringify(again)}): see what the page shows, a dialog or another field holding the keys, before retrying`)
    return again
  }
  return fillAtOnce(tabId, frameId, local, text, { append, perKey })
}
/** A field's value (readValue's) after typing `text` is the one it had before, and not because it already held `text`. */
function unchanged(before, after, text) {
  const same = Array.isArray(before) ? JSON.stringify(before) === JSON.stringify(after) : before === after
  return same && after !== text && after !== `(hidden: ${text.length} characters)`
}
/** The field filled as pace fast does: the text inserted at once (one key at a time with perKey). */
async function fillAtOnce(tabId, frameId, local, text, { append, perKey }) {
  await ask(tabId, frameId, { linxiq: 'prepareFill', ref: local, append })
  await withDebugger(tabId, async send => {
    if (text && perKey) {
      if (!append) await keyEvents(send, 'Delete')
      for (const character of text) { await typeCharacter(send, character); await new Promise(resolve => setTimeout(resolve, 12)) }
    } else if (text) {
      await send('Input.insertText', { text })
      // Widgets that react to typing on key events (12306's station search) see a key go up too.
      await keyEvents(send, 'End')
    } else if (!append) await keyEvents(send, 'Delete')
  })
  return ask(tabId, frameId, { linxiq: 'value', ref: local })
}

export async function setChecked(tabId, ref, wanted, { pace } = {}) {
  const { frameId, local } = parse(tabId, ref)
  const read = () => ask(tabId, frameId, { linxiq: 'checked', ref: local })
  if (await read() !== wanted) {
    await click(tabId, ref, { pace })
    if (await read() !== wanted) throw new Error('The checkbox state was not confirmed; read it before retrying')
  }
  return wanted
}
export function select(tabId, ref, option) { const { frameId, local } = parse(tabId, ref); return ask(tabId, frameId, { linxiq: 'select', ref: local, option: Array.isArray(option) ? option : String(option ?? '') }) }
export function focus(tabId, ref) { const { frameId, local } = parse(tabId, ref); return ask(tabId, frameId, { linxiq: 'focus', ref: local }) }
export function controlEnabled(tabId, ref) { const { frameId, local } = parse(tabId, ref); return ask(tabId, frameId, { linxiq: 'controlEnabled', ref: local }) }
export function selectText(tabId, ref, text) { const { frameId, local } = parse(tabId, ref); return ask(tabId, frameId, { linxiq: 'selectText', ref: local, text }) }
export function readValue(tabId, ref) { const { frameId, local } = parse(tabId, ref); return ask(tabId, frameId, { linxiq: 'value', ref: local }) }
/**
 * The text of the page (or of one element): at most `maxChars` (20000) from `offset` → { text, total, offset }; the
 * caller says when it is cut (total beyond what was read) and where to read on.
 */
export async function readText(tabId, ref, { offset, maxChars } = {}) {
  const { frameId, local } = ref ? parse(tabId, ref) : { frameId: 0, local: undefined }
  const reply = await ask(tabId, frameId, { linxiq: 'text', ...(local ? { ref: local } : {}), offset, maxChars })
  return typeof reply === 'string' ? { text: reply, total: reply.length, offset: 0 } : reply
}
/**
 * Scroll the page (or one scrollable control): pace human turns the wheel over it, a notch at a time (the page sees
 * wheel events, then the scroll), from a spot where nothing inside it would take the wheel instead; pace fast, or
 * where no such spot is in view (a control in another frame, one out of view), it scrolls at once. → its position.
 */
export async function scroll(tabId, direction, { ref, amount, pace } = {}) {
  const frame = ref ? parse(tabId, ref) : { frameId: 0 }
  const instant = () => ask(tabId, frame.frameId, { linxiq: 'scroll', direction, amount, ref: frame.local })
  if (!humanPace(pace) || frame.frameId !== 0) return instant()
  const size = amount === undefined ? 600 : Number(amount)
  if (!Number.isFinite(size) || size <= 0 || size > 100000) throw new Error('scroll amount must be greater than 0 and at most 100000 CSS pixels')
  const spot = await ask(tabId, 0, { linxiq: 'wheelSpot', ref: frame.local, near: pointers.get(tabId) })
  if (!spot) return instant()
  const position = () => ask(tabId, 0, { linxiq: 'scrollPosition', ref: frame.local })
  const horizontal = direction === 'left' || direction === 'right'
  const signed = direction === 'up' || direction === 'left' ? -size : size
  let sent = 0
  await withDebugger(tabId, async send => {
    await moveTo(tabId, send, spot, { pace })
    const wheel = timedSend(send)
    for (const { delta, wait } of human.wheelSteps(signed)) {
      if (wheel.slow) break
      await sleep(wait)
      await wheel('Input.dispatchMouseEvent', { type: 'mouseWheel', x: spot.x, y: spot.y, deltaX: horizontal ? delta : 0, deltaY: horizontal ? 0 : delta })
      sent += Math.abs(delta)
    }
  })
  // The page took the wheel slower than a person turns it: the rest at once.
  if (sent < size) return ask(tabId, 0, { linxiq: 'scroll', direction, amount: size - sent, ref: frame.local })
  // The browser scrolls smoothly after the last notch: wait until it stops.
  let last = await position()
  for (let check = 0; check < 12; check++) {
    await sleep(80)
    const now = await position()
    if (now.x === last.x && now.y === last.y && check >= 2) break
    last = now
  }
  return last
}
export function key(tabId, combination, { pace } = {}) {
  return untilDialog(tabId, () => withDebugger(tabId, send => humanPace(pace) ? humanCombo(send, combination) : keyEvents(send, combination)))
}

/** Wait for text on the page, a URL fragment, a CSS selector, or the load; at most `ms`. */
export async function waitFor(tabId, condition, ms = 10_000) {
  const wanted = Object.fromEntries(Object.entries(condition ?? {}).filter(([, value]) => value !== undefined).slice(0, 1))
  if (!Object.keys(wanted).length) throw new Error('waitFor takes one of text, gone, url, selector, load')
  const deadline = Date.now() + Math.min(Math.max(ms, 0), 30_000)
  while (Date.now() < deadline) {
    // A navigation replaces the page (and its content script) meanwhile: keep asking.
    if (await ask(tabId, 0, { linxiq: 'test', condition: wanted }).catch(() => false)) return true
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  return false
}

const CAPTURE_MS = 4_000

/**
 * The visible part of the tab (the shown tab of its window) as a JPEG data URL. A window covered by others is not
 * drawn on Windows, and the browser's capture then never answers: after a moment the debugger captures the page
 * itself, so a call never waits forever (nor the session's calls after it).
 */
export async function captureTab(tab, quality = 70) {
  let timer
  const late = new Promise(resolve => { timer = setTimeout(() => resolve(null), CAPTURE_MS) })
  const url = await Promise.race([chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality }).catch(() => null), late]).finally(() => clearTimeout(timer))
  if (url) return url
  let data
  try { data = await within(CAPTURE_MS, withDebugger(tab.id, async send => (await send('Page.captureScreenshot', { format: 'jpeg', quality, fromSurface: true })).data), 'The capture') }
  catch { throw new Error('The browser draws nothing for this tab now (its window is covered by other windows or minimized), so it cannot be captured; snapshot and text still read the page. Ask the user to bring the browser window forward if you need to see it.') }
  return `data:image/jpeg;base64,${data}`
}

/** The highest full-page screenshot (pixels of the image): past a graphics card's largest texture the browser draws the page's top again instead of the rest. */
const FULL_PAGE_MAX = 16_000

/**
 * Background-only CDP screenshot for an arbitrary tab (`screenshot({ tabId })`, P3-2).
 * NEVER calls `chrome.tabs.captureVisibleTab` and NEVER activates or focuses the tab.
 */
export async function backgroundScreenshot(tab, { fullPage = false, quality = 70 } = {}) {
  return withDebugger(tab.id, async send => {
    if (tab.frozen) {
      await send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {})
    }
    if (fullPage) {
      const size = await viewport(tab.id).catch(() => undefined)
      try {
        return await within(CAPTURE_MS * 2, wholePage(send, size?.dpr ?? 1), 'The background capture')
      } catch {
        throw new Error('该后台标签页当前无法渲染完整画面（可能所在窗口已最小化）；请改用 snapshot({ tabId }) 或 text({ tabId }) 读取内容，或还原浏览器窗口后再截图。')
      }
    }
    try {
      const { data } = await within(
        CAPTURE_MS,
        send('Page.captureScreenshot', { format: 'jpeg', quality, fromSurface: true }),
        'The background capture',
      )
      return { data }
    } catch {
      throw new Error('该后台标签页当前无法截取画面（可能所在窗口已最小化或未绘制 surface）；请改用 snapshot({ tabId }) 或 text({ tabId }) 读取页面，或取消最小化后再试。')
    }
  })
}

/**
 * The visible part of the tab (it must be the shown tab of its window), or with fullPage the whole page, also where it
 * scrolls in a box of its own → { data, note? }: a JPEG (base64), and what the picture leaves out.
 */
export async function screenshot(tab, { fullPage = false } = {}) {
  if (!fullPage) {
    const url = await captureTab(tab, 70)
    return { data: url.slice(url.indexOf(',') + 1) }
  }
  return withDebugger(tab.id, async send => {
    const size = await steadyViewport(tab.id)
    let laidOut = false
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const area = await ask(tab.id, 0, { linxiq: 'areaStart' }).catch(() => null)
        if (!area) return wholePage(send, size?.dpr ?? 1)
        // Drawn at another size than the page has (a viewport someone else emulates): laid out at that size meanwhile.
        if (attempt === 2) {
          laidOut = true
          await send('Emulation.setDeviceMetricsOverride', { width: area.width, height: area.height, deviceScaleFactor: 0, mobile: false })
        }
        try {
          const shot = await wholeArea(tab.id, send, area)
          if (shot) return shot
        } finally { await ask(tab.id, 0, { linxiq: 'areaEnd' }).catch(() => {}) }
      }
    } finally { if (laidOut) await send('Emulation.clearDeviceMetricsOverride').catch(() => {}) }
    throw new Error('The page kept changing its size during the capture; wait for it to settle, then take the screenshot again')
  })
}

/** The viewport once it keeps its size: the browser's bar that comes with the debugger pushes the page down for a moment. */
async function steadyViewport(tabId) {
  let last = await viewport(tabId).catch(() => undefined)
  for (let check = 0; last && check < 10; check++) {
    await sleep(120)
    const now = await viewport(tabId).catch(() => undefined)
    if (now?.height === last.height && now.width === last.width) return now
    last = now
  }
  return last
}

const cutNote = (total, shown) => `The page is ${Math.round(total)} pixels high: this shows its first ${Math.round(shown)}. For the rest, scroll there and take a screenshot, or read it with text.`

/** The whole page: at the screen's own pixels, or at CSS pixels where that would be too high. */
async function wholePage(send, dpr) {
  const { cssContentSize: size, cssLayoutViewport: view } = await send('Page.getLayoutMetrics')
  const tall = size && size.height * dpr > FULL_PAGE_MAX, height = tall ? Math.min(size.height, FULL_PAGE_MAX) : undefined
  // Nothing beyond the viewport: asked for more than is drawn, the browser repeats the page's top below it.
  const beyond = !size || !view || size.height > view.clientHeight || size.width > view.clientWidth
  const { data } = await send('Page.captureScreenshot', { format: 'jpeg', quality: 70, captureBeyondViewport: beyond, fromSurface: true,
    ...(tall ? { clip: { x: 0, y: 0, width: size.width, height, scale: Math.min(1, 1 / dpr) } } : {}) })
  return { data, ...(tall && size.height > height ? { note: cutNote(size.height, height) } : {}) }
}

/**
 * The page with the box it scrolls in (content.js areaStart) opened out: what is above and beside the box once, the
 * box's content from top to bottom a screenful at a time, then what is below the box. At most CSS pixels. Undefined
 * when the first capture is not the size the page said it has.
 */
async function wholeArea(tabId, send, { box, width, height, hidden, background }) {
  const down = Math.min(hidden, FULL_PAGE_MAX - height), below = box.y + box.height
  let canvas, context, unit, scale, now
  // Part of a capture (CSS pixels of the viewport), drawn `to` rows from the top of the picture.
  const draw = (image, x, y, w, h, to) => {
    if (w < 1 || h < 1) return
    const top = Math.round(to * unit), bottom = Math.round((to + h) * unit)
    context.drawImage(image, x * scale, y * scale, w * scale, h * scale, Math.round(x * unit), top, Math.round(w * unit), bottom - top)
  }
  for (let top = 0; ; top = Math.min(top + box.height, down)) {
    const first = top === 0, last = top >= down
    now = await ask(tabId, 0, { linxiq: 'areaAt', top, first, last })
    const { data } = await within(CAPTURE_MS, send('Page.captureScreenshot', { format: 'jpeg', quality: 90, fromSurface: true }), 'The capture')
    const image = await createImageBitmap(await (await fetch(`data:image/jpeg;base64,${data}`)).blob())
    if (first) {
      scale = image.width / width; unit = Math.min(scale, 1)
      if (Math.abs(image.height / scale - height) > 2) { image.close(); return undefined }
      canvas = new OffscreenCanvas(Math.round(width * unit), Math.round((height + down) * unit)); context = canvas.getContext('2d')
      context.imageSmoothingQuality = 'high'
      context.fillStyle = background; context.fillRect(0, 0, canvas.width, canvas.height)
      draw(image, 0, 0, width, below, 0)
      draw(image, 0, below, width, height - below, below + down)
    } else draw(image, box.x, box.y, box.width, box.height, box.y + now.top)
    image.close()
    if (last) break
  }
  const note = hidden > down ? cutNote(height + hidden, height + down)
    : now.hidden > hidden + box.height / 2 ? 'The page loaded more as it was scrolled: this shows what it had at first.' : undefined
  return { data: await base64(await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.7 })), ...(note ? { note } : {}) }
}

/** Base64 of a blob. */
async function base64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  return btoa(binary)
}

/** The widest a marked screenshot is sent (pixels): a high-density screen's capture is two or three times wider. */
const MARKED_WIDTH = 1600

/**
 * A capture of the visible part (a data URL, `width` CSS pixels wide) as a JPEG (base64): cropped to `box` (CSS
 * pixels of the viewport) and with `marks` (boxes with their references) drawn on it. With marks it is drawn at CSS
 * pixels (at most MARKED_WIDTH wide), not the screen's own: the boxes and labels say what is there, the extra
 * pixels of a high-density screen only make it larger (3584 pixels and 1.5 MB on a Retina MacBook).
 */
async function edited(url, width, { box, marks, widest = MARKED_WIDTH, quality = 0.8 } = {}) {
  const bitmap = await createImageBitmap(await (await fetch(url)).blob())
  const scale = bitmap.width / width
  let left = 0, top = 0, right = bitmap.width, bottom = bitmap.height
  if (box) {
    left = Math.max(0, Math.floor(box.x * scale)); top = Math.max(0, Math.floor(box.y * scale))
    right = Math.min(bitmap.width, Math.ceil((box.x + box.width) * scale)); bottom = Math.min(bitmap.height, Math.ceil((box.y + box.height) * scale))
    if (right - left < 1 || bottom - top < 1) throw new Error('The element is not in view; take a snapshot again')
  }
  // Pixels of the image for one pixel of the capture, and for one CSS pixel of the page.
  const shrink = marks ? Math.min(1, 1 / scale, widest / (right - left)) : 1
  const unit = scale * shrink
  const canvas = new OffscreenCanvas(Math.max(1, Math.round((right - left) * shrink)), Math.max(1, Math.round((bottom - top) * shrink)))
  const context = canvas.getContext('2d')
  context.imageSmoothingQuality = 'high'
  context.drawImage(bitmap, left, top, right - left, bottom - top, 0, 0, canvas.width, canvas.height)
  bitmap.close()
  if (marks?.length) {
    const size = Math.max(10, Math.round(11 * unit))
    context.font = `bold ${size}px sans-serif`
    context.lineWidth = Math.max(1, Math.round(1.5 * unit))
    for (const mark of marks) {
      const x = mark.x * unit, y = mark.y * unit, label = mark.ref
      context.strokeStyle = '#e5484d'
      context.strokeRect(x, y, mark.width * unit, mark.height * unit)
      const labelWidth = context.measureText(label).width + size * 0.5
      const labelY = Math.max(0, y - size - 2)
      context.fillStyle = '#e5484d'
      context.fillRect(x, labelY, labelWidth, size + 2)
      context.fillStyle = '#ffffff'
      context.fillText(label, x + size * 0.25, labelY + size - 1)
    }
  }
  return { data: await base64(await canvas.convertToBlob({ type: 'image/jpeg', quality })) }
}

/** One element of the page, scrolled into view, as a JPEG (base64); clipped: it is larger than the visible part. */
export async function elementScreenshot(tab, ref) {
  const at = await point(tab.id, ref)
  if (!at.box) throw new Error('The page did not give the element\'s box (it may be loading); try again')
  const state = await viewport(tab.id), box = at.box
  const { data } = await edited(await captureTab(tab, 85), state.width, { box })
  const clipped = box.x < -1 || box.y < -1 || box.x + box.width > state.width + 1 || box.y + box.height > state.height + 1
  return { data, ...(clipped ? { clipped: true } : {}) }
}

/**
 * The visible part with each visible control of the top page boxed and labeled with its reference (e12, for @e12), for
 * pages the snapshot names little (icons, drawn apps) → { data, marks: [{ ref, role, name }] }.
 */
export async function markedScreenshot(tab) {
  const found = await ask(tab.id, 0, { linxiq: 'marks' })
  const { data } = await edited(await captureTab(tab, 85), found.width, { marks: found.marks })
  return { data, marks: found.marks.map(mark => ({ ref: `@${mark.ref}`, role: mark.role, ...(mark.name ? { name: mark.name } : {}) })) }
}

/**
 * Errors of the page's own scripts (uncaught exceptions, rejected promises), seen by listeners in the page itself (the
 * extension's own world does not see them): watchErrors puts them there before an input, errorsSince reads them after.
 * The listeners keep nothing in the page: each error goes to the content script (content.js) as a DOM event whose name
 * is random, so the page finds no linxiq object or marker. The top page only; a new page starts without them.
 */
function pageErrorRecorder(name) {
  const post = entry => { try { document.dispatchEvent(new CustomEvent(name, { detail: JSON.stringify(entry) })) } catch { /* the page is going */ } }
  addEventListener('error', event => {
    if (!(event instanceof ErrorEvent)) return
    post({ message: String(event.message || 'Script error').slice(0, 300), ...(event.filename ? { source: `${String(event.filename).split(/[?#]/)[0].slice(0, 160)}:${event.lineno}` } : {}) })
  }, true)
  addEventListener('unhandledrejection', event => { const reason = event.reason; post({ message: `Unhandled promise rejection: ${String(reason?.message ?? reason).slice(0, 280)}` }) })
}
/** The random name of the error events, one for this run of the extension. */
const ERROR_EVENT = crypto.randomUUID().replaceAll('-', '').replace(/^\d+/, '')
export async function watchErrors(tabId) {
  try {
    const { armed } = await ask(tabId, 0, { linxiq: 'armPageErrors', name: ERROR_EVENT })
    if (!armed) await within(3000, chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, world: 'MAIN', injectImmediately: true, func: pageErrorRecorder, args: [ERROR_EVENT] }), 'The page')
  } catch { /* a page without them (a browser page, one still loading) */ }
}
export async function errorsSince(tabId, since) { return (await ask(tabId, 0, { linxiq: 'pageErrors', since }).catch(() => undefined)) ?? [] }

const viewport = tabId => ask(tabId, 0, { linxiq: 'viewport' })
const sameViewport = (a, b) => Object.keys(a).every(key => a[key] === b[key])
const INPUT_FRAME_MS = 30_000
const CAPTURE_ATTEMPTS = 3

/** Target the tab itself, so a change of the active window cannot substitute another tab's pixels. */
export async function captureInputFrame(tabId) {
  inputFrames.delete(tabId)
  const state = await viewport(tabId)
  if (!(state.width > 0 && state.height > 0) || state.scale !== 1 || state.offsetX !== 0 || state.offsetY !== 0) {
    throw new Error('A viewport screenshot for input needs a visible, unpinched tab')
  }
  // A page still scrolling or settling (smooth scroll, a banner sliding in) moves under the capture: wait a
  // moment and take it again, a few times, before giving up.
  let before = state
  for (let attempt = 1; ; attempt++) {
    const { data } = await within(CAPTURE_MS, withDebugger(tabId, send =>
      send('Page.captureScreenshot', { format: 'jpeg', quality: 80, fromSurface: true, captureBeyondViewport: false })), 'The capture')
    const after = await viewport(tabId)
    if (data && sameViewport(before, after)) {
      const captureId = crypto.randomUUID()
      inputFrames.set(tabId, { captureId, time: Date.now(), state: before })
      return { data, captureId, width: before.width, height: before.height }
    }
    if (attempt >= CAPTURE_ATTEMPTS) throw new Error('The page kept moving during capture. Wait for it to settle, then take another viewport screenshot.')
    await new Promise(resolve => setTimeout(resolve, 400))
    before = await viewport(tabId)
    if (!(before.width > 0 && before.height > 0) || before.scale !== 1 || before.offsetX !== 0 || before.offsetY !== 0) {
      throw new Error('A viewport screenshot for input needs a visible, unpinched tab')
    }
  }
}

/** A frame can ground one gesture on its own tab, document and viewport. */
/** check({ x, y }): asked with a click's place before it is sent; it throws where the click may not go. */
export async function actOnFrame(tabId, captureId, from, to, { check, ...options } = {}) {
  const how = clickOptions(options)
  const frame = inputFrames.get(tabId)
  if (!frame || frame.captureId !== captureId || Date.now() - frame.time > INPUT_FRAME_MS) {
    throw new Error('The input screenshot expired or was already used. Take another viewport screenshot.')
  }
  const pointFrom = point => {
    if (!point || ![point.x, point.y].every(value => Number.isFinite(value) && value >= 0 && value < 1)) {
      throw new Error('Point coordinates must be fractions in [0, 1) of the viewport screenshot')
    }
    return { x: point.x * frame.state.width, y: point.y * frame.state.height }
  }
  const start = pointFrom(from), end = to === undefined ? undefined : pointFrom(to)
  if (!sameViewport(frame.state, await viewport(tabId)) || inputFrames.get(tabId) !== frame) {
    throw new Error('The tab, page position or viewport changed. Take another viewport screenshot.')
  }
  inputFrames.delete(tabId)
  if (!end) await check?.(start)
  if (end) await dragPoints(tabId, start, end, options.pace)
  else return withContextMenu(tabId, 0, how, () => mouseClick(tabId, start, how, options.pace))
  return undefined
}

const KEYS = {
  enter: ['Enter', 'Enter', 13, '\r'], tab: ['Tab', 'Tab', 9], escape: ['Escape', 'Escape', 27], esc: ['Escape', 'Escape', 27], backspace: ['Backspace', 'Backspace', 8], delete: ['Delete', 'Delete', 46],
  arrowup: ['ArrowUp', 'ArrowUp', 38], arrowdown: ['ArrowDown', 'ArrowDown', 40], arrowleft: ['ArrowLeft', 'ArrowLeft', 37], arrowright: ['ArrowRight', 'ArrowRight', 39],
  up: ['ArrowUp', 'ArrowUp', 38], down: ['ArrowDown', 'ArrowDown', 40], left: ['ArrowLeft', 'ArrowLeft', 37], right: ['ArrowRight', 'ArrowRight', 39],
  home: ['Home', 'Home', 36], end: ['End', 'End', 35], pageup: ['PageUp', 'PageUp', 33], pagedown: ['PageDown', 'PageDown', 34], space: [' ', 'Space', 32, ' '],
}
const MODIFIERS = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 }
const MODIFIER_KEYS = { alt: ['Alt', 'AltLeft', 18], ctrl: ['Control', 'ControlLeft', 17], control: ['Control', 'ControlLeft', 17], shift: ['Shift', 'ShiftLeft', 16], meta: ['Meta', 'MetaLeft', 91], cmd: ['Meta', 'MetaLeft', 91], command: ['Meta', 'MetaLeft', 91] }
// Editing shortcuts are browser commands: a key event alone does not run them.
const COMMANDS = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo', y: 'redo' }

/** A key or combination such as Enter, ctrl+a, shift+Tab, or a modifier alone: what is pressed. */
function combinationOf(combination) {
  const parts = String(combination ?? '').split('+').map(part => part.trim()).filter(Boolean)
  if (!parts.length) throw new Error('press needs a key, for example Enter or ctrl+a')
  const last = parts.at(-1)
  if (parts.length === 1 && MODIFIER_KEYS[last.toLowerCase()]) {
    const [key, code, keyCode] = MODIFIER_KEYS[last.toLowerCase()]
    return { lone: { key, code, keyCode }, held: [], modifiers: 0 }
  }
  let modifiers = 0
  const held = []
  for (const part of parts.slice(0, -1)) {
    const bit = MODIFIERS[part.toLowerCase()]
    if (!bit) throw new Error(`Unknown modifier ${part}`)
    modifiers |= bit
    const [key, code, keyCode] = MODIFIER_KEYS[part.toLowerCase()]
    held.push({ key, code, keyCode, bit })
  }
  const named = KEYS[last.toLowerCase()]
  let key, code, keyCode, text
  if (named) [key, code, keyCode, text] = named
  else if (last.length === 1) { key = last; const upper = last.toUpperCase(); code = /[A-Z]/.test(upper) ? `Key${upper}` : /[0-9]/.test(last) ? `Digit${last}` : undefined; keyCode = upper.charCodeAt(0); text = last }
  else if (/^f([1-9]|1[0-2])$/i.test(last)) { key = last.toUpperCase(); code = key; keyCode = 111 + Number(last.slice(1)) }
  else throw new Error(`Unknown key ${last}`)
  const typed = text !== undefined && (modifiers & ~8) === 0
  const command = (modifiers & (2 | 4)) && last.length === 1 ? COMMANDS[last.toLowerCase()] : undefined
  return { held, modifiers, main: { key, code, keyCode, typed, text, command } }
}

/** The combination at once: one key event carrying its modifiers (pace fast). */
async function keyEvents(send, combination) {
  const { lone, modifiers, main } = combinationOf(combination)
  if (lone) {
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: lone.key, code: lone.code, windowsVirtualKeyCode: lone.keyCode })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: lone.key, code: lone.code, windowsVirtualKeyCode: lone.keyCode })
    return
  }
  const { key, code, keyCode, typed, text, command } = main
  await send('Input.dispatchKeyEvent', { type: typed ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode, modifiers, ...(typed ? { text, unmodifiedText: text } : {}), ...(command ? { commands: [command] } : {}) })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, modifiers })
}

/**
 * The combination as a hand presses it (pace human): each modifier down in turn, the key held a moment, then up in
 * reverse. `during` (with run false) replaces what the key does while it is held (a paste's text, pasteLike).
 */
async function humanCombo(send, combination, { run = true, during } = {}) {
  const { lone, held, main } = combinationOf(combination)
  if (lone) { await humanKey(send, { ...lone, shift: false }, undefined, human.duration(Math.random, 80, 0.3, 40, 200)); return }
  let modifiers = 0
  for (const modifier of held) {
    modifiers |= modifier.bit
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: modifier.key, code: modifier.code, windowsVirtualKeyCode: modifier.keyCode, modifiers })
    await sleep(human.duration(Math.random, 60, 0.4, 20, 200))
  }
  const { key, code, keyCode, typed, text, command } = main
  await send('Input.dispatchKeyEvent', { type: typed ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode, modifiers,
    ...(typed ? { text, unmodifiedText: text } : {}), ...(command && run ? { commands: [command] } : {}) })
  if (during) await during()
  await sleep(human.duration(Math.random, 80, 0.3, 40, 200))
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, modifiers })
  for (const modifier of [...held].reverse()) {
    await sleep(human.duration(Math.random, 35, 0.4, 10, 150))
    modifiers &= ~modifier.bit
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: modifier.key, code: modifier.code, windowsVirtualKeyCode: modifier.keyCode, modifiers })
  }
}
