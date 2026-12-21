import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

/** Time that passes by itself: every timer runs as soon as nothing else is left to do, the clock standing at its moment. */
function quickTime(t) {
  const real = { setTimeout, clearTimeout, now: Date.now }
  let now = real.now(), next = 1, over = false
  const timers = new Map()
  const pump = () => setImmediate(() => {
    if (over) return
    const first = [...timers].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0]
    if (first) { timers.delete(first[0]); now = Math.max(now, first[1].at); first[1].run() }
    pump()
  })
  globalThis.setTimeout = (run, ms = 0, ...args) => { const id = next++; timers.set(id, { at: now + ms, run: () => run(...args) }); return id }
  globalThis.clearTimeout = id => timers.delete(id)
  Date.now = () => now
  pump()
  t.after(() => { over = true; Object.assign(globalThis, { setTimeout: real.setTimeout, clearTimeout: real.clearTimeout }); Date.now = real.now })
}

// The browser as page.js sees it: `page.answer` is the content script, `page.command` the debugger.
const page = {}
const listener = { addListener() {}, removeListener() {} }
globalThis.chrome = {
  tabs: { onRemoved: listener, sendMessage: async (tabId, message) => ({ ok: true, value: await page.answer(message) }) },
  debugger: { onEvent: listener, onDetach: listener, attach: async () => {}, detach: async () => {}, sendCommand: async (target, method, params) => (await page.command(method, params)) ?? {} },
  webNavigation: { getAllFrames: async () => [{ frameId: 0, parentFrameId: -1, url: 'https://example.test/' }] },
  scripting: { executeScript: async () => [] },
}
const { click, drag, fill, screenshot, upload } = await import('../products/linxiq-browser/src/page.js')

/** A page with one field; what the debugger sends is kept in `sent` as [method, params]. */
function field(value = '', { covered = () => undefined } = {}) {
  const sent = []
  let composing = '', selected = false
  const put = text => { if (selected) { value = ''; selected = false } composing = ''; value += text }
  page.command = (method, params) => {
    sent.push([method, params])
    if (method === 'Input.insertText') put(params.text)
    else if (method === 'Input.imeSetComposition') { if (selected) { value = ''; selected = false } composing = params.text }
    else if (method === 'Input.dispatchKeyEvent' && params.commands?.includes('selectAll')) selected = true
    else if (method === 'Input.dispatchKeyEvent' && params.type === 'keyDown' && params.text) put(params.text === '\r' ? '\n' : params.text)
    else if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1000, clientHeight: 700 } }
    return undefined
  }
  page.answer = ({ linxiq }) => ({ rect: () => ({ x: 100, y: 100, ...(covered() ? { covered: covered() } : {}) }), viewport: () => ({ width: 1000, height: 700 }),
    fillTyped: () => ({ handled: false }), value: () => value + composing, fileInput: () => ({ fileInput: false }) })[linxiq]?.() ?? true
  return { sent, get value() { return value + composing } }
}
const pressed = sent => sent.filter(([method, params]) => method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed').length
const keysDown = sent => sent.filter(([method, params]) => method === 'Input.dispatchKeyEvent' && /down/i.test(params.type)).length
const composed = sent => sent.filter(([method]) => method === 'Input.imeSetComposition').length
const CHINESE = '今天整理了厨房的收纳，把常用的锅和调料放在伸手就能拿到的地方，做饭顺手了很多。'

test('a fill at a person\'s pace takes a few seconds whatever the text is', async t => {
  quickTime(t)
  for (const text of [CHINESE.slice(0, 4), CHINESE.slice(0, 12), CHINESE.slice(0, 20), CHINESE.repeat(2).slice(0, 60), CHINESE.repeat(7).slice(0, 260), CHINESE.repeat(20),
    'someone@example.test', 'The quick brown fox jumps over the lazy dog. '.repeat(6), 'one\ntwo\n三\n']) {
    const it = field('what was there'), started = Date.now()
    assert.equal(await fill(1, '@e1', text, { pace: 'human' }), text)
    const seconds = (Date.now() - started) / 1000
    assert.ok(seconds < 8, `${[...text].length} characters took ${seconds} s`)
    assert.equal(it.value, text)
  }
})

test('a short text is still typed, Chinese through the input method; a long one is pasted in one piece', async t => {
  quickTime(t)
  const short = field()
  await fill(1, '@e1', '你好世界', { pace: 'human' })
  assert.ok(composed(short.sent) >= 4, 'composed letter by letter')
  assert.ok(short.sent.some(([method, params]) => method === 'Input.dispatchKeyEvent' && params.windowsVirtualKeyCode === 229))
  const started = Date.now(), word = field()
  await fill(1, '@e1', 'hello', { pace: 'human' })
  assert.equal(keysDown(word.sent), 5)
  assert.ok(Date.now() - started > 700, 'at a person\'s rhythm')
  const long = field()
  await fill(1, '@e1', CHINESE, { pace: 'human' })
  assert.deepEqual(long.sent.filter(([method]) => method === 'Input.insertText').map(([, params]) => params.text), [CHINESE])
  assert.equal(composed(long.sent), 0)
  assert.equal(long.sent.some(([method, params]) => method === 'Input.dispatchKeyEvent' && String(params.key).toLowerCase() === 'v' && (params.modifiers & 6)), false, 'pasteLike must never fire Ctrl/Meta+V and leak OS clipboard')
})

test('a page that takes every key slowly gets the rest of the text at once', async t => {
  quickTime(t)
  const it = field(), command = page.command
  page.command = async (method, params) => { if (method.startsWith('Input.dispatchKey') || method === 'Input.imeSetComposition') await new Promise(resolve => setTimeout(resolve, 400)); return command(method, params) }
  const started = Date.now(), text = CHINESE.slice(0, 9)
  assert.equal(await fill(1, '@e1', text, { pace: 'human' }), text)
  assert.ok(Date.now() - started < 12_000, `${Date.now() - started} ms`)
  assert.equal(it.value, text)
})

test('perKey types every character at a person\'s pace however long it takes, and pace fast inserts at once', async t => {
  quickTime(t)
  const digits = '0123456789'.repeat(8), slow = field(), started = Date.now()
  await fill(1, '@e1', digits, { pace: 'human', perKey: true })
  assert.equal(keysDown(slow.sent), digits.length)
  assert.ok(Date.now() - started > 8_000)
  const fast = field(), from = Date.now()
  await fill(1, '@e1', CHINESE, { pace: 'fast' })
  assert.equal(fast.value, CHINESE)
  assert.equal(composed(fast.sent), 0)
  assert.ok(Date.now() - from < 100)
})

test('what covers a target and goes by itself (a dialog fading out) is waited for', async t => {
  quickTime(t)
  const acts = { click: () => click(1, '@e1', { pace: 'fast' }), fill: () => fill(1, '@e1', '标题', { pace: 'fast' }), drag: () => drag(1, '@e1', '@e2', { pace: 'fast' }), upload: () => upload(1, '@e1', ['/Users/me/a.txt']) }
  for (const [name, act] of Object.entries(acts)) {
    const gone = Date.now() + 800, it = field('', { covered: () => Date.now() < gone ? '确定' : undefined })
    await act()
    assert.ok(Date.now() >= gone, name)
    assert.equal(pressed(it.sent), 1, name)
  }
})

test('a dialog that stays is never clicked through, and said after a moment', async t => {
  quickTime(t)
  const acts = { 'nothing was clicked': () => click(1, '@e1'), 'nothing was filled': () => fill(1, '@e1', '标题'), 'no drag was sent': () => drag(1, '@e1', '@e2'), 'then upload again': () => upload(1, '@e1', ['/Users/me/a.txt']) }
  for (const [said, act] of Object.entries(acts)) {
    const it = field('', { covered: () => '确定要删除吗' }), started = Date.now()
    await assert.rejects(act(), error => error.message.includes(said))
    const waited = Date.now() - started
    assert.ok(waited >= 2_000 && waited <= 3_500, `${said}: ${waited} ms`)
    assert.ok(!it.sent.some(([method]) => method.startsWith('Input.')), said)
  }
})

/** Pictures as page.js uses them: what was drawn, as [from y, height, to y] in pixels of the capture and the picture. */
function drawing(t, { width, height }) {
  const pictures = []
  const before = { createImageBitmap: globalThis.createImageBitmap, OffscreenCanvas: globalThis.OffscreenCanvas }
  globalThis.createImageBitmap = async () => ({ width, height: typeof height === 'function' ? height() : height, close() {} })
  globalThis.OffscreenCanvas = class {
    constructor(w, h) { Object.assign(this, { width: w, height: h, drawn: [] }); pictures.push(this) }
    getContext() { return { fillRect() {}, drawImage: (image, sx, sy, sw, sh, dx, dy, dw, dh) => this.drawn.push({ sx, sy, sw, sh, dx, dy, dw, dh }) } }
    convertToBlob() { return new Blob(['picture']) }
  }
  t.after(() => Object.assign(globalThis, before))
  return pictures
}
const jpeg = { data: Buffer.from('jpeg').toString('base64') }

test('a full-page screenshot of a page that scrolls in a box: the bars once, the box from top to bottom', async t => {
  quickTime(t)
  const pictures = drawing(t, { width: 2000, height: 1400 }), asked = []
  const area = { box: { x: 120, y: 50, width: 880, height: 610 }, width: 1000, height: 700, hidden: 1500, background: '#fff' }
  page.command = () => jpeg
  page.answer = message => {
    asked.push(message)
    if (message.linxiq === 'areaStart') return area
    if (message.linxiq === 'areaAt') return { top: message.top, hidden: 1500 }
    return { width: 1000, height: 700, dpr: 2 }
  }
  const shot = await screenshot({ id: 1 }, { fullPage: true })
  assert.equal(Buffer.from(shot.data, 'base64').toString(), 'picture')
  assert.equal(shot.note, undefined)
  const [picture] = pictures
  assert.deepEqual([picture.width, picture.height], [1000, 2200])
  const [above, below, ...box] = picture.drawn
  assert.deepEqual([above.dx, above.dy, above.dw, above.dh], [0, 0, 1000, 660])
  assert.deepEqual([below.sy, below.dy, below.dh], [1320, 2160, 40], 'what is under the box, under its content')
  // Only the box's own columns go on below, each piece where the last one ended or before.
  let end = 660
  for (const piece of box) { assert.deepEqual([piece.dx, piece.dw], [120, 880]); assert.ok(piece.dy <= end); end = piece.dy + piece.dh }
  assert.equal(end, 2160)
  const steps = asked.filter(message => message.linxiq === 'areaAt')
  assert.deepEqual(steps.map(({ top, first, last }) => [top, first, last]), [[0, true, false], [610, false, false], [1220, false, false], [1500, false, true]])
  assert.equal(asked.at(-1).linxiq, 'areaEnd', 'the page is put back')
})

test('a full-page screenshot puts the page back when it fails, stops at a height and says so, and starts again when the page was still moving', async t => {
  quickTime(t)
  let captured = 600
  const pictures = drawing(t, { width: 1000, height: () => captured }), asked = []
  const area = { box: { x: 0, y: 0, width: 1000, height: 700 }, width: 1000, height: 700, hidden: 90_000, background: '#fff' }
  page.command = () => { if (asked.filter(name => name === 'areaStart').length === 2) captured = 700; return jpeg }
  page.answer = ({ linxiq, top }) => { asked.push(linxiq); return linxiq === 'areaStart' ? area : linxiq === 'areaAt' ? { top, hidden: 90_000 } : { width: 1000, height: 700, dpr: 1 } }
  const shot = await screenshot({ id: 1 }, { fullPage: true })
  assert.deepEqual([pictures.length, pictures[0].height], [1, 16_000])
  assert.match(shot.note, /90700 pixels high: this shows its first 16000/)
  assert.deepEqual(asked.filter(name => /Start|End/.test(name)), ['areaStart', 'areaEnd', 'areaStart', 'areaEnd'])
  asked.length = 0
  page.command = () => { throw new Error('the tab is gone') }
  await assert.rejects(screenshot({ id: 1 }, { fullPage: true }), /the tab is gone/)
  assert.equal(asked.at(-1), 'areaEnd')
})

test('an ordinary page is captured whole as before; one too high for the browser is cut and said, not repeated', async t => {
  quickTime(t)
  let content = 2506, captured
  page.command = (method, params) => { if (method === 'Page.getLayoutMetrics') return { cssContentSize: { width: 1000, height: content }, cssLayoutViewport: { clientWidth: 1000, clientHeight: 700 } }; captured = params; return jpeg }
  page.answer = ({ linxiq }) => linxiq === 'areaStart' ? null : { width: 1000, height: 700, dpr: 2 }
  assert.deepEqual(await screenshot({ id: 1 }, { fullPage: true }), { data: jpeg.data })
  assert.equal(captured.captureBeyondViewport, true)
  assert.equal(captured.clip, undefined)
  content = 36_600
  assert.match((await screenshot({ id: 1 }, { fullPage: true })).note, /36600 pixels high: this shows its first 16000/)
  assert.deepEqual(captured.clip, { x: 0, y: 0, width: 1000, height: 16_000, scale: 0.5 })
  content = 700
  await screenshot({ id: 1 }, { fullPage: true })
  assert.equal(captured.captureBeyondViewport, false, 'nothing beyond the viewport: asked for, the browser repeats the top')
})

/** A document for content.js: boxes with a place on the page, some in a box that scrolls. */
function contentScript(build) {
  class Element {
    constructor(name, { at, css = {}, scrolls, children = [] }) {
      const declared = new Map(Object.entries(css).map(([key, value]) => [key, [value, '']]))
      Object.assign(this, { localName: name, at, declared, children, scrollTop: 0, scrollLeft: 0, isConnected: true, clientLeft: 0, clientTop: 0, hidden: scrolls ?? 0 })
      for (const child of children) child.parentElement = this
      this.style = {
        getPropertyValue: key => declared.get(key)?.[0] ?? '', getPropertyPriority: key => declared.get(key)?.[1] ?? '',
        setProperty: (key, value, priority = '') => { if (value) declared.set(key, [value, priority]); else declared.delete(key) },
        get cssText() { return [...declared].map(([key, [value, priority]]) => `${key}: ${value}${priority && ' !important'};`).join(' ') }, get length() { return declared.size },
      }
      this.written = this.style.cssText && `/* as written */ ${this.style.cssText}`
    }
    get clientHeight() { return this.at[3] } get clientWidth() { return this.at[2] } get scrollHeight() { return this.at[3] + this.hidden }
    getAttribute(name) { return name === 'style' ? (this.written || null) : null }
    setAttribute(name, value) { this.written = value }
    removeAttribute() { this.written = null }
    scrollTo({ top, left }) { this.scrollTop = Math.min(Math.max(0, top), this.hidden); this.scrollLeft = left }
    querySelectorAll() { return [] }
    getBoundingClientRect() {
      let [x, y, width, height] = this.at
      for (let box = this.parentElement; box && this.style.getPropertyValue('position') !== 'fixed'; box = box.parentElement) y -= box.scrollTop
      return { left: x, top: y, right: x + width, bottom: y + height, width, height }
    }
  }
  const el = (name, options = {}) => new Element(name, options)
  const body = el('body', { at: [0, 0, 1000, 700], children: build(el) }), html = el('html', { at: [0, 0, 1000, 700], children: [body] })
  const all = node => [node, ...node.children.flatMap(all)]
  const order = node => Number(node.style.getPropertyValue('z-index') || 0)
  let listen
  const window = {
    document: { documentElement: html, body, scrollingElement: html, elementFromPoint: (x, y) => all(html).map((node, at) => [node, at]).sort((a, b) => order(a[0]) - order(b[0]) || a[1] - b[1])
      .filter(([node]) => { const r = node.getBoundingClientRect(); return x >= r.left && x < r.right && y >= r.top && y < r.bottom }).at(-1)?.[0], addEventListener() {} },
    innerWidth: 1000, innerHeight: 700, crypto, addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout, requestAnimationFrame: run => setTimeout(run, 1), ShadowRoot: class {}, Element,
    getComputedStyle: node => ({ position: 'static', top: 'auto', bottom: 'auto', overflowY: 'visible', backgroundColor: 'rgba(0, 0, 0, 0)', ...Object.fromEntries([...node.declared].map(([key, [value]]) => [key.replace(/-(.)/g, (_, letter) => letter.toUpperCase()), value])) }),
    chrome: { runtime: { id: 'linxiq', onMessage: { addListener: fn => { listen = fn } } } },
  }
  vm.runInNewContext(readFileSync(new URL('../products/linxiq-browser/src/content.js', import.meta.url), 'utf8'), window)
  const ask = (linxiq, more) => new Promise((resolve, reject) => listen({ linxiq, ...more }, { id: 'linxiq' }, reply => reply.ok ? resolve(reply.value) : reject(new Error(reply.error))))
  return { ask, all: all(html), shown: node => node.style.getPropertyValue('opacity') !== '0' }
}

test('the box a page scrolls in is found, its bars show once, what sticks stays in place, and all is put back', async () => {
  let main, header, footer, sticky, backdrop
  const { ask, all, shown } = contentScript(el => [
    backdrop = el('div', { at: [0, 0, 1000, 700], css: { position: 'fixed', 'z-index': '-1' } }),
    main = el('main', { at: [0, 0, 1000, 700], scrolls: 1800, css: { 'overflow-y': 'auto', 'scroll-snap-type': 'y mandatory' }, children: [
      sticky = el('h3', { at: [0, 50, 1000, 30], css: { position: 'sticky', top: '0px' } }), el('p', { at: [0, 80, 1000, 2420] })] }),
    header = el('header', { at: [0, 0, 1000, 50], css: { position: 'fixed', opacity: '0.9' } }),
    footer = el('footer', { at: [0, 660, 1000, 40], css: { position: 'fixed' } }),
  ])
  main.scrollTop = 300
  const before = all.map(node => [node.written, node.style.cssText])
  const area = await ask('areaStart')
  assert.deepEqual({ ...area.box }, { x: 0, y: 0, width: 1000, height: 700 })
  assert.deepEqual([area.width, area.height, area.hidden], [1000, 700, 1800])
  assert.equal(sticky.style.getPropertyValue('position'), 'relative')
  assert.equal((await ask('areaAt', { top: 0, first: true, last: false })).top, 0)
  assert.deepEqual([shown(header), shown(footer)], [true, false])
  await ask('areaAt', { top: 700, first: false, last: false })
  assert.deepEqual([shown(header), shown(footer), shown(backdrop)], [false, false, true])
  assert.equal((await ask('areaAt', { top: 5000, first: false, last: true })).top, 1800)
  assert.deepEqual([shown(header), shown(footer)], [false, true])
  await ask('areaEnd')
  assert.deepEqual(all.map(node => [node.written, node.style.cssText]), before)
  assert.equal(main.scrollTop, 300)
})

test('no such box: a small one, a page that scrolls itself, or a dialog over it', async () => {
  const main = el => el('main', { at: [0, 0, 1000, 700], scrolls: 1800, css: { 'overflow-y': 'auto' } })
  assert.equal(await contentScript(el => [el('textarea', { at: [0, 0, 300, 80], scrolls: 900, css: { 'overflow-y': 'auto' } })]).ask('areaStart'), null)
  assert.equal(await contentScript(el => [main(el), el('div', { at: [0, 0, 1000, 700], css: { position: 'fixed' } })]).ask('areaStart'), null)
  const scrolling = contentScript(el => [main(el)])
  scrolling.all[0].hidden = 3000
  assert.equal(await scrolling.ask('areaStart'), null)
})
