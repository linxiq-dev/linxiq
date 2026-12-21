/**
 * The page side of the linxiq extension, injected on demand into every frame of a session's tab
 * (chrome.scripting, the extension's isolated world). It reads the page without the debugger:
 * snapshots of the controls with references, find by words, text and values, waiting for a condition,
 * and the geometry the service worker needs to send real input through the debugger.
 *
 * References (e1, e2 …) belong to this frame's document: a WeakRef map in this isolated world, so a
 * navigation ends them. The service worker prefixes them with the frame (f1e3) when the frame is not
 * the top one.
 */
(() => {
  // Once per frame and version: a copy left by an earlier version of the extension (its tabs outlive an update) does
  // not keep this one from answering with what the service worker now asks for.
  const VERSION = 5
  if (globalThis.__linxiqContent >= VERSION) return
  globalThis.__linxiqContent = VERSION

  const refs = new Map() // e<n> → WeakRef(element)
  const ids = new WeakMap() // element → e<n>
  let next = 1
  const refOf = element => {
    let ref = ids.get(element)
    if (!ref) { ref = `e${next++}`; ids.set(element, ref); refs.set(ref, new WeakRef(element)) }
    return ref
  }
  const element = ref => {
    const found = refs.get(String(ref ?? '').replace(/^@/, '').replace(/^f\d+/, ''))?.deref()
    if (!found || !found.isConnected) throw new Error(`Unknown reference ${ref}: take a snapshot (or find) first; references end when the page changes`)
    return found
  }

  const SECRET = 'input[type=password], input[autocomplete~=one-time-code], input[autocomplete~=cc-number], input[autocomplete~=cc-csc], input[autocomplete~=current-password], input[autocomplete~=new-password]'
  const INTERACTIVE = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'tab', 'treeitem', 'listbox', 'gridcell'])
  const CONTEXT = new Set(['heading', 'dialog', 'alertdialog', 'alert'])
  const MAX_LINES = 600
  const SVG_SHAPES = new Set(['rect', 'circle', 'ellipse', 'polygon', 'polyline', 'line', 'path'])
  const TYPED_INPUTS = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'number', 'range'])
  const documentId = Array.from(crypto.getRandomValues(new Uint32Array(3))).join('.')
  let scrollRevision = 0
  addEventListener('scroll', () => { scrollRevision++ }, { capture: true, passive: true })
  const clean = text => String(text ?? '').replace(/\s+/g, ' ').trim()
  const short = (text, limit = 100) => { const value = clean(text); return value.length > limit ? `${value.slice(0, limit - 1)}…` : value }
  const isSvg = el => el.namespaceURI === 'http://www.w3.org/2000/svg'
  const svgText = el => isSvg(el) && el.localName === 'text'
  const svgLocation = el => {
    const { x, y, width, height } = el.getBoundingClientRect()
    return [x, y, width, height].map(Math.round).join(':')
  }

  function role(el) {
    const explicit = el.getAttribute('role')?.split(/\s+/)[0]
    if (explicit) return explicit
    const tag = el.localName, type = (el.getAttribute('type') || '').toLowerCase()
    if (tag === 'a') return el.hasAttribute('href') ? 'link' : ''
    if (tag === 'button' || tag === 'summary') return 'button'
    if (tag === 'input') {
      if (type === 'hidden') return ''
      if (['button', 'submit', 'reset', 'image', 'file'].includes(type)) return 'button'
      if (type === 'checkbox') return 'checkbox'
      if (type === 'radio') return 'radio'
      if (type === 'range') return 'slider'
      if (type === 'number') return 'spinbutton'
      if (type === 'search') return 'searchbox'
      return 'textbox'
    }
    if (tag === 'select') return el.multiple || el.size > 1 ? 'listbox' : 'combobox'
    if (tag === 'option') return 'option'
    if (tag === 'textarea') return 'textbox'
    if (/^h[1-6]$/.test(tag)) return 'heading'
    if (tag === 'dialog') return 'dialog'
    if (el.isContentEditable && el.getAttribute('contenteditable') !== null) return 'textbox'
    return ''
  }

  function labelText(el) {
    const by = el.getAttribute('aria-labelledby')
    if (by) { const text = by.split(/\s+/).map(id => el.ownerDocument.getElementById(id)?.innerText ?? '').join(' '); if (clean(text)) return text }
    const aria = el.getAttribute('aria-label'); if (clean(aria)) return aria
    // A label's own words: a label wrapping the control would also bring the control's text (a list's options).
    if (el.labels?.length) {
      const text = [...el.labels].map(label => { const copy = label.cloneNode(true); copy.querySelectorAll('input, select, textarea, button, option').forEach(node => node.remove()); return copy.textContent }).join(' ')
      if (clean(text)) return text
    }
    return ''
  }
  function nameOf(el, kind) {
    const label = labelText(el); if (label) return label
    if (el.localName === 'input' && ['button', 'submit', 'reset'].includes(el.type)) return el.value
    if (el.localName === 'img') return el.alt
    if (['textbox', 'searchbox', 'combobox', 'spinbutton'].includes(kind)) return el.getAttribute('placeholder') || el.getAttribute('title') || ''
    return (svgText(el) ? el.textContent : el.innerText) || el.getAttribute('title') || el.getAttribute('alt') || el.querySelector?.('img[alt]')?.alt || ''
  }
  function visible(el) {
    const rect = el.getBoundingClientRect()
    if (rect.width < 1 || rect.height < 1) return false
    const style = getComputedStyle(el)
    return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0.05
  }
  const secret = el => el.matches?.(SECRET) || el.dataset?.linxiqVaultFilled === 'true'

  // --- Buttons that pay ---------------------------------------------------------------------------------------------------
  // Pressing one is the person's decision, each time (pay.js): what it says decides. `pays`: the money goes. `orders`: an
  // order is placed or something is bought, which a site may charge at once; only where the page shows an amount.
  // 去支付, 立即购买, 去结算, Buy now lead to a page that asks once more, and are no payment yet.
  const NOT_PAYING = /方式|记录|宝$|密码|设置|教程|帮助|失败|成功|问题|取消|完成|已|未|说明|限额|管理|凭证|稍后|暂不|放弃|返回|查看|history|method|setting|cancel|help|later|failed|success|receipt|back to/i
  const PAYS_ZH = /^(?:同意(?:协议)?(?:并|，)?)?(?:确认无误[，,]?)?(?:确认|确定|立即|马上|现在|继续|免密|安全|一键|极速|直接|开通|续费|购买|订阅|下单|提交(?:订单)?|使用\S{1,10})*(?:并)?(?:付款|支付|扣款|转账|汇款|打款|付钱)(?:[¥￥$]?[\d,.]+元?)?$|^[¥￥]?[\d,.]+元?(?:确认|立即)?(?:付款|支付)$/
  const PAYS_EN = /^(?:pay|pay now|pay with .{1,24}|pay (?:us|hk|nt)?[$€£¥]?\s?[\d,.]+.{0,8}|(?:confirm|review|agree|subscribe|continue|submit|buy|order)(?: and| &) pay.{0,16}|confirm (?:payment|purchase|transfer)|(?:make|submit|send|authorize|complete) (?:a |the |your )?(?:payment|purchase)|send money|place (?:your |my )?order and pay|buy now with 1-click|start subscription)$/i
  const ORDERS_ZH = /^(?:确认|立即|马上|现在|同意(?:协议)?并|继续)*(?:提交订单|下单|确认订单|充值|开通(?:会员)?|续费|订阅|确认购买|转账|提现|兑换|升级套餐|确认转出|发红包|塞钱进红包)(?:[¥￥$]?[\d,.]+元?)?$/
  const ORDERS_EN = /^(?:place (?:your |my )?order|complete (?:your |my )?(?:order|checkout)|confirm order|submit order|subscribe(?: now)?|upgrade(?: now)?|purchase(?: now)?|donate(?: now)?|top up|renew(?: now)?)$/i
  const YES = /^(?:确认|确定|好的|是|是的|同意|继续|提交|ok|okay|yes|confirm|continue|submit)$/i
  const MONEY = /付款|支付|扣款|转账|汇款|打款|提现|\bpay(?:ment)?\b|\bcharged?\b|\btransfer\b/i
  const AMOUNT = /(?:(?:US|HK|NT|A|C|S)?\$|[¥￥€£]|\b(?:RMB|CNY|USD|EUR|GBP|HKD|JPY)\b)\s*\d[\d,]*(?:\s*\.\s*\d{1,2})?|\d[\d,]*(?:\.\d{1,2})?\s*(?:元|\b(?:RMB|CNY|USD|EUR|GBP|HKD)\b)/g
  const DUE = /(?:实付|应付|需付|待付|待支付|还需支付|支付金额|付款金额|转账金额|合计|总计|总价|总额|订单金额|amount due|total due|order total|grand total|total|you(?:'ll)? pay|to pay)[^¥￥$€£\d\n]{0,16}$/i
  const tidy = amount => amount.replace(/\s+/g, '').replace('￥', '¥').replace(/^([A-Z]{3})(?=\d)/, '$1 ').replace(/元$/, ' 元')
  const textOf = el => { const text = el?.innerText ?? el?.textContent ?? ''; return text.length > 40_000 ? text.slice(0, 40_000) : text }
  /** The amount this much of the page speaks of: the one called the total, or the only one there is. */
  function amountIn(text) {
    const all = [...text.matchAll(AMOUNT)].map(match => ({ amount: tidy(match[0]), due: DUE.test(text.slice(Math.max(0, match.index - 32), match.index)) }))
    const due = all.filter(one => one.due)
    if (due.length) return due.at(-1).amount
    return new Set(all.map(one => one.amount)).size === 1 ? all[0].amount : undefined
  }
  /** The amount around a button: the closest part of the page that says one; `limit`: no part longer than this. */
  function amountAround(el, limit) {
    for (let at = el, levels = 0; at && levels < 40; at = at.parentElement ?? at.getRootNode().host, levels++) {
      const text = textOf(at)
      if (text.length > limit) return undefined
      const amount = amountIn(text)
      if (amount) return amount
    }
    return undefined
  }
  /** What pressing this does with the person's money: { label, amount?, order? }, or null. */
  function paying(target) {
    for (let el = target, levels = 0; el instanceof Element && levels < 6 && el !== document.body && el !== document.documentElement; el = el.parentElement ?? el.getRootNode().host, levels++) {
      if (el.matches('input:not([type=button], [type=submit], [type=image], [type=radio], [type=checkbox]), textarea, select')) return null
      const label = clean(nameOf(el, role(el))), tight = label.replace(/\s+/g, '')
      if (!label || label.length > 60 || NOT_PAYING.test(tight)) { if (label.length > 60) return null; continue }
      if (PAYS_ZH.test(tight) || PAYS_EN.test(label)) {
        // The name of a way to pay (a radio button, an entry of a list) is no button.
        if (['radio', 'option', 'tab', 'heading'].includes(role(el))) return null
        return { label: short(label, 40), amount: amountIn(label) ?? amountAround(el, 40_000), box: boxOf(el) }
      }
      if (ORDERS_ZH.test(tight) || ORDERS_EN.test(label)) {
        const amount = amountIn(label) ?? amountAround(el, /订单|下单|order|checkout/i.test(tight) ? 40_000 : 600)
        if (amount) return { label: short(label, 40), amount, order: true, box: boxOf(el) }
      }
      if (YES.test(tight)) {
        // 确定 in a box that speaks of paying an amount.
        const asked = el.closest('dialog, [role=dialog], [role=alertdialog]') ?? smallBox(el)
        const text = asked ? textOf(asked) : ''
        if (text.length < 1200 && MONEY.test(text) && amountIn(text)) return { label: short(label, 40), amount: amountIn(text), box: boxOf(el) }
      }
    }
    return null
  }
  const boxOf = el => { const { x, y, width, height } = el.getBoundingClientRect(); return { x, y, width, height } }
  /** The largest part around a button that is still a box of its own (a few lines). */
  function smallBox(el) {
    let found
    for (let at = el.parentElement; at && at !== document.body; at = at.parentElement) { if (textOf(at).length > 300) break; found = at }
    return found
  }
  const deepAt = (x, y) => { let el = document.elementFromPoint(x, y); while (el?.shadowRoot) { const inner = el.shadowRoot.elementFromPoint(x, y); if (!inner || inner === el) break; el = inner } return el }
  const deepActive = () => { let el = document.activeElement; while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement; return el }
  /** What Enter or Space presses now: the button in focus, or (Enter in a field) the one its form sends with. */
  function pressed(space) {
    const el = deepActive()
    if (!el || el === document.body) return null
    if (el.matches('input:not([type=button], [type=submit], [type=image]), select')) {
      const sends = !space && (el.form?.querySelector('button:not([type=button], [type=reset]), input[type=submit], input[type=image]') ?? null)
      return sends ? paying(sends) : null
    }
    return el.matches('textarea') || el.isContentEditable ? null : paying(el)
  }
  // A script of an Agent's may not press them: from its first one on, a click or a form sent by a program on a button that
  // pays does nothing here, unless somebody pressed something just now (the page's own code may pass a real click on).
  let scripted = false, real = 0
  let activitySentAt = 0
  const reportHumanActivity = event => {
    if (!event.isTrusted) return
    const at = Date.now()
    if (at - activitySentAt < 500) return
    activitySentAt = at
    try { chrome.runtime.sendMessage({ type: 'keepalive-user-activity', at }).catch?.(() => {}) } catch { /* extension context gone */ }
  }
  for (const type of ['mousedown', 'pointerdown', 'touchstart', 'keydown', 'wheel']) addEventListener(type, reportHumanActivity, true)
  function guardScripts() {
    if (scripted) return
    scripted = true
    const held = event => {
      if (event.isTrusted) { real = Date.now(); return }
      if (Date.now() - real < 1500) return
      const at = event.type === 'submit' ? event.submitter ?? event.target?.querySelector?.('button:not([type=button], [type=reset]), input[type=submit]') : event.composedPath?.()[0] ?? event.target
      if (!(at instanceof Element) || !paying(at)) return
      event.preventDefault(); event.stopImmediatePropagation()
      held.count = (held.count ?? 0) + 1
    }
    for (const type of ['click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'touchend', 'keydown', 'keyup', 'submit']) addEventListener(type, held, true)
    guardScripts.held = () => held.count ?? 0
  }

  function valueOf(el, kind) {
    if (secret(el)) return el.value ? '(hidden)' : ''
    if (el.localName === 'select') return [...el.selectedOptions].map(option => option.text).join(', ')
    if (['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider'].includes(kind)) return 'value' in el ? el.value : el.innerText
    return undefined
  }
  function states(el, kind) {
    const out = []
    if (el === el.getRootNode().activeElement) out.push('focused')
    if (kind === 'checkbox' || kind === 'radio' || kind === 'switch') { if (el.checked === true || el.getAttribute('aria-checked') === 'true') out.push('checked') }
    if (kind === 'option') { if (el.selected === true || el.getAttribute('aria-selected') === 'true') out.push('selected') }
    else if (el.getAttribute('aria-selected') === 'true') out.push('selected')
    const expanded = el.getAttribute('aria-expanded'); if (expanded === 'true') out.push('expanded'); else if (expanded === 'false') out.push('collapsed')
    if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') out.push('disabled')
    if (el.required === true) out.push('required')
    if (kind === 'heading') out.push(`level=${el.getAttribute('aria-level') || el.localName.slice(1)}`)
    return out
  }
  /** Something a person can click that declares no control: the top of a pointer area, or a click handler. */
  const SEMANTIC = 'a[href],button,input,select,textarea,summary,label,[role=button],[role=link],[role=option],[role=menuitem],[role=tab],[role=checkbox],[role=radio],[role=combobox],[role=textbox],[role=switch],[role=treeitem],[role=gridcell],[contenteditable]'
  function clickable(el, style) {
    const pointer = style.cursor === 'pointer' && (!el.parentElement || getComputedStyle(el.parentElement).cursor !== 'pointer')
    if (!pointer && !el.hasAttribute('onclick')) return false
    return !el.closest(SEMANTIC) && !el.querySelector(SEMANTIC)
  }

  /** Children including open shadow roots (custom elements' insides). */
  const childrenOf = el => [...(el.shadowRoot ? el.shadowRoot.children : []), ...el.children]

  /**
   * The controls of the page (or of one region, `ref`), MAX_LINES at a time: `offset` is the first line to list, so a
   * long page is read on where the previous listing stopped. Elements keep their references from one listing to the next.
   */
  function snapshot({ offset = 0, ref } = {}) {
    const lines = [], extra = []
    const start = Math.max(0, Math.floor(Number(offset) || 0)), limit = start + MAX_LINES
    let truncated = false
    const walk = (el, depth) => {
      if (lines.length >= limit) { truncated = true; return }
      if (el.localName === 'script' || el.localName === 'style' || el.localName === 'template') return
      const style = getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden' && !el.children.length) return
      const kind = role(el)
      const scrollable = (/^(auto|scroll|overlay)$/.test(style.overflowY) && el.scrollHeight > el.clientHeight) ||
        (/^(auto|scroll|overlay)$/.test(style.overflowX) && el.scrollWidth > el.clientWidth)
      const scrollState = scrollable ? ['scrollable', `scrollY=${Math.round(el.scrollTop)}:${el.scrollHeight - el.clientHeight}`] : []
      let shown = false
      if (kind && (INTERACTIVE.has(kind) || CONTEXT.has(kind)) && visible(el) || kind === 'option' && el.parentElement?.localName === 'select') {
        const name = short(nameOf(el, kind))
        if (INTERACTIVE.has(kind) || name) {
          const value = valueOf(el, kind)
          const tag = el.localName === 'textarea' ? ['tag=textarea']
            : el.localName === 'input' && TYPED_INPUTS.has(el.type) ? [`type=${el.type}`]
            : el.localName === 'select' && el.multiple ? ['multiple'] : []
          const fields = [`ref=${refOf(el)}`, ...tag, ...states(el, kind), ...scrollState, ...(value !== undefined && value !== '' ? [`value=${JSON.stringify(short(value, 80))}`] : [])]
          lines.push(`${'  '.repeat(depth)}- ${kind}${name ? ` ${JSON.stringify(name)}` : ''} [${fields.join(', ')}]`)
          shown = true
          if (kind === 'option' || kind === 'button' && el.localName !== 'div' || kind === 'link' || kind === 'heading') return
        }
      } else if (!kind && extra.length < 200 && clickable(el, style) && visible(el)) {
        const name = short(nameOf(el, ''), 80)
        if (name) { extra.push(`  - clickable ${JSON.stringify(name)} [ref=${refOf(el)}${svgText(el) ? `, bounds=${svgLocation(el)}` : ''}]`); return }
      }
      if (!shown && scrollable && visible(el)) {
        const name = short(labelText(el) || el.title || el.id)
        lines.push(`${'  '.repeat(depth)}- region${name ? ` ${JSON.stringify(name)}` : ''} [ref=${refOf(el)}, ${scrollState.join(', ')}]`)
        shown = true
      }
      if (!kind && svgText(el) && visible(el)) {
        const name = short(nameOf(el, ''))
        if (name) lines.push(`${'  '.repeat(depth)}- text ${JSON.stringify(name)} [ref=${refOf(el)}, bounds=${svgLocation(el)}]`)
        return
      }
      if (!kind && isSvg(el) && SVG_SHAPES.has(el.localName) && extra.length < 200 && visible(el) &&
          !el.closest('defs, clipPath, mask, marker, pattern, symbol')) {
        const name = short(nameOf(el, ''), 80) || el.localName
        extra.push(`  - graphic ${JSON.stringify(name)} [ref=${refOf(el)}, bounds=${svgLocation(el)}]`)
        return
      }
      if (el.localName === 'iframe' || el.localName === 'frame') { lines.push(`${'  '.repeat(depth)}- iframe${el.title ? ` ${JSON.stringify(short(el.title))}` : ''} (its content is listed as a frame below)`); return }
      for (const child of childrenOf(el)) walk(child, depth + (shown ? 1 : 0))
    }
    const root = ref ? element(ref) : document.body
    if (root) walk(root, 0)
    // A later part of a long listing: only its own lines (what follows the controls comes with the last part).
    if (start && truncated) return { lines: lines.slice(start), truncated, offset: start, next: limit, title: document.title, url: location.href }
    lines.splice(0, start)
    if (extra.length) lines.push('- clickable elements without a control role (click by ref):', ...extra)
    // File fields, hidden ones too (pages often hide the real one behind an "Upload" button): upload puts files into them.
    const fileFields = ref ? [] : [...document.querySelectorAll('input[type=file]')].slice(0, 20)
    if (fileFields.length) lines.push('- file fields (upload {ref, files}; a hidden one works too):', ...fileFields.map(el => {
      const name = short(labelText(el) || el.getAttribute('aria-label') || el.title || el.name || el.id, 60)
      const fields = [`ref=${refOf(el)}`, ...(el.accept ? [`accept=${JSON.stringify(el.accept)}`] : []), ...(el.multiple ? ['multiple'] : []), ...(visible(el) ? [] : ['hidden']), ...(el.files?.length ? [`chosen=${JSON.stringify([...el.files].map(file => file.name).join(', ').slice(0, 80))}`] : [])]
      return `  - file${name ? ` ${JSON.stringify(name)}` : ''} [${fields.join(', ')}]`
    }))
    return { lines, truncated, offset: start, ...(truncated ? { next: limit } : {}), title: document.title, url: location.href, doc: documentId }
  }

  /**
   * Until the page stops changing: no change to its document for `quietMs` (default 150), at most `maxMs` (default
   * 1500) → { quiet, ms }. What a click or a key set going (a menu opening, results coming in) is then on the page.
   */
  function quiet({ quietMs = 150, maxMs = 1500 } = {}) {
    const started = performance.now(), wanted = Math.min(Math.max(Number(quietMs) || 150, 50), 2000), most = Math.min(Math.max(Number(maxMs) || 1500, wanted), 10_000)
    return new Promise(resolve => {
      let timer
      const done = value => { observer.disconnect(); clearTimeout(timer); clearTimeout(cap); resolve({ quiet: value, ms: Math.round(performance.now() - started) }) }
      const observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(() => done(true), wanted) })
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true })
      timer = setTimeout(() => done(true), wanted)
      const cap = setTimeout(() => done(false), most)
    })
  }

  /** The visible controls in this frame's viewport with their boxes, for a screenshot that shows their references. */
  function marks() {
    const found = []
    const walk = el => {
      if (found.length >= 150 || ['script', 'style', 'template'].includes(el.localName)) return
      const style = getComputedStyle(el)
      if (style.display === 'none') return
      const kind = role(el)
      const control = kind && INTERACTIVE.has(kind) || !kind && clickable(el, style)
      if (control && visible(el)) {
        const r = el.getBoundingClientRect()
        if (r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight) {
          found.push({ ref: refOf(el), role: kind || 'clickable', name: short(nameOf(el, kind), 60), x: r.left, y: r.top, width: r.width, height: r.height })
          if (['button', 'link', 'option'].includes(kind) || !kind) return
        }
      }
      for (const child of childrenOf(el)) walk(child)
    }
    if (document.body) walk(document.body)
    return { marks: found, width: innerWidth, height: innerHeight }
  }

  // A right-click: the page's own menu opens; the browser's own (which only the desktop reaches) is held back.
  const contextMenus = new Map() // token → { seen, pageHandled }
  function armContextMenu() {
    const token = crypto.randomUUID(), state = { seen: false, pageHandled: false }
    contextMenus.set(token, state)
    const listener = event => { state.seen = true; state.pageHandled = event.defaultPrevented; event.preventDefault() }
    addEventListener('contextmenu', listener, { once: true })
    setTimeout(() => { removeEventListener('contextmenu', listener); contextMenus.delete(token) }, 5000)
    return token
  }

  function find(query) {
    const words = clean(query).toLowerCase().split(' ').filter(Boolean)
    if (!words.length) throw new Error('find needs a query: words of the control\'s label or text')
    const matches = text => { const lower = clean(text).toLowerCase(); return lower && words.every(word => lower.includes(word)) }
    const found = [], seen = new Set()
    const add = (el, kind, name) => { if (seen.has(el)) return; seen.add(el); found.push({ ref: refOf(el), role: kind || 'clickable', name: short(name) }) }
    const walk = el => {
      if (found.length >= 60 || ['script', 'style', 'template'].includes(el.localName)) return
      // Landmarks and other containers (main, region, list…) name whole parts of a page: look inside them.
      const own = role(el), kind = INTERACTIVE.has(own) || CONTEXT.has(own) ? own : ''
      if (kind && visible(el)) {
        const name = nameOf(el, kind)
        if (matches(name) || matches(el.getAttribute?.('placeholder')) || matches(valueOf(el, kind))) add(el, kind, name || el.getAttribute('placeholder') || '')
        if (['button', 'link', 'option', 'heading'].includes(kind)) return
      } else if (!kind && visible(el)) {
        const style = getComputedStyle(el)
        if (clickable(el, style) && matches(nameOf(el, ''))) { add(el, '', nameOf(el, '')); return }
        // Text that names nothing clickable: the element holding it, when no child holds all of it.
        const own = [...el.childNodes].filter(node => node.nodeType === 3).map(node => node.textContent).join(' ')
        if (matches(own) || svgText(el) && matches(nameOf(el, ''))) add(el, 'text', nameOf(el, ''))
      }
      for (const child of childrenOf(el)) walk(child)
    }
    if (document.body) walk(document.body)
    const rank = entry => INTERACTIVE.has(entry.role) || entry.role === 'clickable' ? 0 : entry.role === 'text' ? 2 : 1
    const exact = entry => clean(entry.name).toLowerCase() === words.join(' ') ? 0 : 1
    return found.sort((a, b) => exact(a) - exact(b) || rank(a) - rank(b)).slice(0, 20)
  }

  const CONTROL = 'a[href],button,label,summary,select,input,textarea,[onclick],[role="button"],[role="link"],[role="radio"],[role="checkbox"],[role="switch"],[role="option"],[role="tab"],[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"],[role="treeitem"]'
  const parentOf = node => node.parentElement ?? (node.getRootNode?.() instanceof ShadowRoot ? node.getRootNode().host : null)

  /**
   * Whether what is on top belongs to the same control as the target: the nearest control around it (by
   * tag or role), or the outermost box of its pointer cursor (pages whose script handles the click), holds
   * the target. A modal, a menu or another day of a date picker is a control of its own and still covers.
   */
  function sameControl(el, top) {
    const control = top.closest?.(CONTROL)
    if (control && (control === el || control.contains(el))) return true
    if (getComputedStyle(top).cursor !== 'pointer') return false
    let box = top
    for (let parent = parentOf(box); parent && parent !== document.body && parent !== document.documentElement && getComputedStyle(parent).cursor === 'pointer'; parent = parentOf(parent)) box = parent
    return box.contains(el)
  }

  /**
   * The element's center in this frame's viewport, after scrolling it into view; whether it is covered. `spread`:
   * a point a person would click instead, scattered around the center (pace human, page.js), only where the element
   * itself is under it; the center when no such point is found.
   */
  function rect(ref, scroll = true, spread = false) {
    const el = element(ref)
    if (scroll) el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
    let { x, y, top } = hit(el, scroll)
    // A linked label also delivers input to its control, and so does the control's own visible part drawn
    // over it (a styled radio's text, the icon of a button, the drop zone of a file field).
    const relatedTo = node => node && (node === el || el.contains(node) || [...(el.labels ?? [])].some(label => label.contains(node)) || sameControl(el, node))
    const related = relatedTo(top)
    const covered = top && !related ? short(top.innerText || top.getAttribute('aria-label') || top.localName, 60) : undefined
    const r = el.getBoundingClientRect()
    if (spread && related && r.width >= 8 && r.height >= 8) {
      const normal = () => Math.sqrt(-2 * Math.log(Math.random() || 1e-9)) * Math.cos(2 * Math.PI * Math.random())
      for (let attempt = 0; attempt < 6; attempt++) {
        // Within the middle 70% of the visible box, most often near the center.
        const left = Math.max(r.left, 0), right = Math.min(r.right, innerWidth), upper = Math.max(r.top, 0), lower = Math.min(r.bottom, innerHeight)
        const cx = (left + right) / 2, cy = (upper + lower) / 2, hw = (right - left) * 0.35, hh = (lower - upper) * 0.35
        const px = Math.round(cx + Math.max(-1, Math.min(1, normal() * 0.45)) * hw), py = Math.round(cy + Math.max(-1, Math.min(1, normal() * 0.45)) * hh)
        // Never right on the center: detectors count a click within a few pixels of it as a bot's (a flat field's
        // vertical middle is hit often, so both offsets must be small to be refused).
        if (Math.abs(px - cx) < 6 && Math.abs(py - cy) < 6) continue
        if (relatedTo(deepest(px, py))) { x = px; y = py; break }
      }
    }
    return { x, y, box: { x: r.left, y: r.top, width: r.width, height: r.height }, ...(covered ? { covered } : {}) }
  }
  /** The element at a point, into open shadow roots. */
  function deepest(x, y) {
    let top = document.elementFromPoint(x, y)
    while (top?.shadowRoot) {
      const inner = top.shadowRoot.elementFromPoint(x, y)
      if (!inner || inner === top) break
      top = inner
    }
    return top
  }

  /** The element's center and what is on top there. */
  function hit(el, scroll) {
    const r = el.getBoundingClientRect()
    if (r.width < 1 || r.height < 1) throw new Error('The element has no size on the page (hidden); take a snapshot again')
    const x = r.left + r.width / 2, y = r.top + r.height / 2
    if (!scroll && (x < 0 || x >= innerWidth || y < 0 || y >= innerHeight)) throw new Error('Both drag targets must be visible in the same viewport')
    let top = document.elementFromPoint(x, y)
    while (top?.shadowRoot) {
      const inner = top.shadowRoot.elementFromPoint(x, y)
      if (!inner || inner === top) break
      top = inner
    }
    return { x, y, top }
  }

  // Which iframe of this document a child frame is: the child posts a token to its parent (this frame),
  // whose iframe element has that window as contentWindow, cross-origin included. The token is a bare random UUID,
  // so the page's own listeners see nothing that names linxiq.
  const probes = new Map() // token → iframe element
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  addEventListener('message', event => {
    const token = event.data
    if (typeof token !== 'string' || !UUID.test(token) || !event.source) return
    const frame = [...document.querySelectorAll('iframe, frame')].find(item => item.contentWindow === event.source)
    if (!frame) return
    probes.set(token, frame)
    if (probes.size > 50) probes.delete(probes.keys().next().value)
  })
  async function frameOffset(token) {
    for (let i = 0; i < 20 && !probes.has(token); i++) await new Promise(resolve => setTimeout(resolve, 25))
    const frame = probes.get(token); probes.delete(token)
    if (!frame) throw new Error('The frame was not found in its parent page')
    return insideOf(frame)
  }
  /** Where the inside of an iframe element begins in this document's viewport. */
  function insideOf(frame) {
    const r = frame.getBoundingClientRect(), style = getComputedStyle(frame)
    return { x: r.left + frame.clientLeft + parseFloat(style.paddingLeft), y: r.top + frame.clientTop + parseFloat(style.paddingTop) }
  }

  function focus(ref) {
    const el = element(ref)
    if (el.matches(':disabled, [aria-disabled="true"]') || typeof el.focus !== 'function') throw new Error('This control cannot be focused')
    el.focus()
    if (el.getRootNode().activeElement !== el) throw new Error('The requested control did not receive focus')
    return el
  }

  function selectText(ref, text) {
    const el = element(ref)
    if (secret(el)) throw new Error('Text selection in a secret field is unavailable')
    if (!el.isContentEditable && !['text', 'search', 'url', 'tel', 'textarea'].includes(el.type)) throw new Error('Text selection requires an editable text field')
    focus(ref)
    const input = !el.isContentEditable
    const value = input ? el.value : el.textContent
    const start = text === undefined ? 0 : value.indexOf(text)
    if (start < 0 || text !== undefined && (!text || value.indexOf(text, start + 1) >= 0)) throw new Error('Use text that appears once in the field, or omit it to select all')
    const end = text === undefined ? value.length : start + text.length
    if (input) {
      el.setSelectionRange(start, end)
      if (el.selectionStart !== start || el.selectionEnd !== end) throw new Error('The selection was not confirmed')
    } else {
      const range = document.createRange()
      if (text === undefined) range.selectNodeContents(el)
      else {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
        let offset = 0, node, started = false
        while ((node = walker.nextNode())) {
          const next = offset + node.length
          if (!started && start <= next) { range.setStart(node, start - offset); started = true }
          if (end <= next) { range.setEnd(node, end - offset); break }
          offset = next
        }
      }
      const selection = el.getRootNode().getSelection?.() ?? getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
      if (text !== undefined && selection.toString() !== text) throw new Error('The selection was not confirmed')
    }
    return true
  }

  // select false (pace human): the field keeps the caret where the click put it; page.js selects with the keyboard.
  function prepareFill(ref, append, select = true) {
    const el = element(ref)
    if (el.matches(':disabled, [aria-disabled="true"], [readonly]')) throw new Error('The field is disabled or read-only')
    if (document.activeElement !== el) el.focus()
    if (append) { if (el.setSelectionRange && typeof el.value === 'string') el.setSelectionRange(el.value.length, el.value.length); return true }
    if (!select) return true
    if (typeof el.select === 'function') el.select()
    else if (el.isContentEditable) { const range = document.createRange(); range.selectNodeContents(el); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range) }
    return true
  }
  function checkFlowInput(ref, trustedOtp = false) {
    if (!ref && !document.hasFocus()) return false
    const el = ref ? element(ref) : document.activeElement
    if (!el) return false
    if (!el.matches('input, textarea, [contenteditable], [role="textbox"]')) return true
    const wording = [nameOf(el), el.getAttribute('placeholder'), el.getAttribute('name'), el.id].join(' ')
    const hardSensitive = el.matches('input[type=password], [autocomplete*="password" i], [autocomplete*="cc-" i], [data-linxiq-vault-filled=true]') ||
      /密码|支付|银行卡|卡号|password|passcode|payment|credit.?card|card.?number|cvv|cvc|\bcard\b.*security.?code|security.?code.*\bcard\b|[34][ -]?digit(?:s)?[ -]?security.?code/i.test(wording)
    const cardSecurityCode = /安全码|security.?code/i.test(wording) && !otpSecurityCode(el, wording)
    const sensitive = hardSensitive || cardSecurityCode
    if (trustedOtp && !sensitive && verificationField(el)) return true
    if (sensitive || secret(el) || verificationField(el) || /密码|验证码|动态码|安全码|卡号|password|passcode|one[ -]?time[ -]?(?:code|password)|verification[ -]?code|\botp\b/i.test(wording)) {
      throw new Error('需要本人填写密码、验证码或支付信息')
    }
    return true
  }
  function otpSecurityCode(el, wording) {
    return el.matches('[autocomplete~=one-time-code]') ||
      el.matches('input[inputmode=numeric][maxlength="6"]') ||
      /6[ -]?digit(?:s)?[ -]?security[ -]?code|6位(?:登录)?安全码/i.test(wording)
  }
  function verificationField(el) {
    const wording = [nameOf(el, 'textbox'), el.id, el.name, el.getAttribute('placeholder')].join(' ')
    return el.matches('input, textarea') && (el.matches('[autocomplete~=one-time-code]') || el.matches('input[inputmode=numeric][maxlength="6"]') ||
      /验证码|动态码|verification[ -]?code|one[ -]?time[ -]?code|\botp\b|6[ -]?digit(?:s)?[ -]?security[ -]?code|6位(?:登录)?安全码/i.test(wording))
  }
  function fillTyped(ref, text, append) {
    const el = element(ref)
    if (!(el instanceof HTMLInputElement) || !TYPED_INPUTS.has(el.type)) return { handled: false }
    if (append && text === '') { focus(ref); return { handled: true, value: el.value } }
    if (append || el.matches(':disabled, [aria-disabled="true"], [readonly]')) throw new Error('This field must be editable and filled as a whole')
    // Let the browser parse and check the value without changing the live field first.
    const probe = el.cloneNode()
    probe.value = text
    if (text !== '' && (!probe.validity.valid || !probe.value ||
        ['number', 'range'].includes(el.type) && probe.valueAsNumber !== Number(text))) {
      throw new Error(`Invalid value for the ${el.type} field. Use the field's native format and allowed range.`)
    }
    if (el.type === 'range' && text === '') throw new Error('A slider needs a numeric value')
    const wanted = probe.value
    el.value = wanted
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    if (!el.isConnected || el.value !== wanted) throw new Error('The page did not retain the field value; read the field before retrying')
    return { handled: true, value: el.value }
  }
  function readValue(ref) {
    const el = element(ref)
    if (secret(el)) return el.value ? `(hidden: ${el.value.length} characters)` : ''
    if (el instanceof HTMLSelectElement && el.multiple) return [...el.selectedOptions].map(option => clean(option.text))
    return 'value' in el && typeof el.value === 'string' ? el.value : clean(el.innerText ?? el.textContent)
  }
  function select(ref, wanted) {
    const el = element(ref)
    if (!(el instanceof HTMLSelectElement)) throw new Error('Not a list with options: for a custom drop-down, click it, then click the option (snapshot or find shows its ref)')
    const multiple = Array.isArray(wanted), options = [...el.options]
    if (el.matches(':disabled, [aria-disabled="true"]')) throw new Error('The list is disabled')
    if (multiple && (!el.multiple || wanted.length < 1 || wanted.length > 100 || wanted.some(value => typeof value !== 'string'))) {
      throw new Error('values needs 1–100 strings and a multi-select list')
    }
    const selected = new Set((multiple ? wanted : [wanted]).map(value => {
      const matches = options.filter(item => item.value === value || item.label === value || clean(item.text) === clean(value))
      if (!matches.length) throw new Error(`No option ${JSON.stringify(value)}: ${options.map(item => clean(item.text)).slice(0, 20).join(', ')}`)
      if (multiple && matches.length !== 1) throw new Error(`Ambiguous option ${JSON.stringify(value)}`)
      const option = matches[0]
      if (option.disabled || option.closest('optgroup:disabled')) throw new Error('The option is disabled')
      return option
    }))
    if (multiple) for (const option of options) option.selected = selected.has(option)
    else el.selectedIndex = options.indexOf(selected.values().next().value)
    el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }))
    const actual = [...el.selectedOptions]
    if (!el.isConnected || actual.length !== selected.size || actual.some(option => !selected.has(option))) {
      throw new Error('The page did not retain the selection; read the list before retrying')
    }
    return multiple ? actual.map(option => clean(option.text)) : clean(actual[0].text)
  }
  const checked = ref => { const el = element(ref); return 'checked' in el ? el.checked : el.getAttribute('aria-checked') === 'true' }
  function test(condition) {
    if (condition.text !== undefined) return (document.body?.innerText ?? '').includes(String(condition.text))
    if (condition.url !== undefined) return location.href.includes(String(condition.url))
    if (condition.selector !== undefined) return Boolean(document.querySelector(String(condition.selector)))
    if (condition.load !== undefined) return document.readyState === 'complete'
    if (condition.gone !== undefined) return !(document.body?.innerText ?? '').includes(String(condition.gone))
    throw new Error('waitFor takes one of text, gone, url, selector, load')
  }
  function scroll(direction, amount = 600, ref) {
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100000) throw new Error('scroll amount must be greater than 0 and at most 100000 CSS pixels')
    const dx = direction === 'left' ? -amount : direction === 'right' ? amount : 0
    const dy = direction === 'up' ? -amount : direction === 'down' || !direction ? amount : 0
    const target = ref ? element(ref) : window
    target.scrollBy({ left: dx, top: dy, behavior: 'instant' })
    return target === window ? { x: scrollX, y: scrollY } : { x: target.scrollLeft, y: target.scrollTop }
  }
  const scrollPosition = ref => { const target = ref ? element(ref) : null; return target ? { x: target.scrollLeft, y: target.scrollTop } : { x: scrollX, y: scrollY } }
  /**
   * Where a wheel over the page scrolls `ref` (or the page itself, without it) and nothing inside: the element under
   * the point has no scrollable box of its own between it and the target. The pointer's spot (`near`) when it is
   * one, else a spot in view; null when none is (page.js then scrolls without the wheel).
   */
  function wheelSpot(ref, near) {
    const page = document.scrollingElement ?? document.documentElement
    const target = ref ? element(ref) : page
    const scroller = node => {
      for (let n = node; n && n !== document.documentElement && n !== document.body; n = n.parentElement) {
        if (n === target) return n
        const style = getComputedStyle(n)
        if (/(auto|scroll|overlay)/.test(style.overflowY + style.overflowX) && (n.scrollHeight > n.clientHeight + 1 || n.scrollWidth > n.clientWidth + 1)) return n
      }
      return page
    }
    const r = ref ? target.getBoundingClientRect() : { left: 0, top: 0, right: innerWidth, bottom: innerHeight }
    const left = Math.max(r.left, 0) + 4, right = Math.min(r.right, innerWidth) - 4, upper = Math.max(r.top, 0) + 4, lower = Math.min(r.bottom, innerHeight) - 4
    if (right <= left || lower <= upper) return null
    const spots = near && near.x >= left && near.x <= right && near.y >= upper && near.y <= lower ? [{ x: Math.round(near.x), y: Math.round(near.y) }] : []
    for (let n = 0; n < 8; n++) spots.push({ x: Math.round(left + (right - left) * (0.2 + 0.6 * Math.random())), y: Math.round(upper + (lower - upper) * (0.2 + 0.6 * Math.random())) })
    return spots.find(spot => { const el = deepest(spot.x, spot.y); return el && scroller(el) === target }) ?? null
  }

  // A full-page screenshot where the page scrolls inside a box of its own, with fixed bars around it: page.js takes the
  // box a screenful at a time and joins the pictures. Meanwhile the bars over the box show once (those at its bottom on
  // the last screenful, the others on the first) and what sticks inside it stays where it belongs in the content.
  let area // { el, left, top, overlays: [{ el, last }], styles: Map(element → { attribute, css, properties: Map(name → [value, priority]) }), timer }
  const within = (el, node) => { for (let n = node; n; n = parentOf(n)) if (n === el) return true; return false }
  /** Every element, open shadow roots included. */
  function* everyElement(root = document.documentElement) { yield root; for (const child of childrenOf(root)) yield* everyElement(child) }
  /** The part of a box that shows, in whole pixels, as { x, y, width, height }. */
  function shownBox(r) {
    const x = Math.ceil(Math.max(0, r.left)), y = Math.ceil(Math.max(0, r.top))
    return { x, y, width: Math.floor(Math.min(innerWidth, r.right)) - x, height: Math.floor(Math.min(innerHeight, r.bottom)) - y }
  }
  function clientBox(el) {
    const r = el.getBoundingClientRect(), left = r.left + el.clientLeft, top = r.top + el.clientTop
    return shownBox({ left, top, right: left + el.clientWidth, bottom: top + el.clientHeight })
  }
  /** The box most of the page scrolls in, or undefined where the page itself scrolls, nothing does, or a dialog covers it. */
  function mainScroller() {
    const page = document.scrollingElement ?? document.documentElement, pageHides = page.scrollHeight - innerHeight
    if (pageHides > innerHeight / 10) return undefined
    let best
    for (const el of everyElement()) {
      if (el === page || el.scrollHeight - el.clientHeight <= Math.max(1, pageHides) || el.clientHeight < innerHeight * 0.3 || el.clientWidth < innerWidth * 0.3) continue
      if (!/^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY) || el.localName === 'textarea') continue
      const box = clientBox(el)
      if (box.width < 1 || box.height < 1 || best && box.width * box.height <= best.size) continue
      const spots = [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]
      if (spots.filter(([x, y]) => within(el, deepest(box.x + box.width * x, box.y + box.height * y))).length < 3) continue
      best = { el, box, size: box.width * box.height }
    }
    return best
  }
  function restyle(el, properties) {
    let saved = area.styles.get(el)
    if (!saved) area.styles.set(el, saved = { attribute: el.getAttribute('style'), css: el.style.cssText, properties: new Map() })
    for (const [name, value] of Object.entries(properties)) {
      if (!saved.properties.has(name)) saved.properties.set(name, [el.style.getPropertyValue(name), el.style.getPropertyPriority(name)])
      if (value === undefined) { const [before, priority] = saved.properties.get(name); el.style.setProperty(name, before, priority) }
      else el.style.setProperty(name, value, 'important')
    }
  }
  function areaStart() {
    areaEnd()
    const found = mainScroller()
    if (!found) return null
    const { el, box } = found
    area = { el, left: el.scrollLeft, top: el.scrollTop, overlays: [], styles: new Map(), timer: 0 }
    const sticking = []
    for (const node of everyElement()) {
      const { position, top, bottom } = getComputedStyle(node)
      if (position === 'sticky') { if (node !== el && within(el, node) && (top !== 'auto' || bottom !== 'auto')) sticking.push(node); continue }
      if (position !== 'fixed' && (position !== 'absolute' || within(el, node)) || within(node, el)) continue
      const r = node.getBoundingClientRect()
      const over = shownBox({ left: Math.max(r.left, box.x), top: Math.max(r.top, box.y), right: Math.min(r.right, box.x + box.width), bottom: Math.min(r.bottom, box.y + box.height) })
      // Over the content, not a background behind it.
      if (over.width < 1 || over.height < 1 || !within(node, deepest(over.x + over.width / 2, over.y + over.height / 2))) continue
      area.overlays.push({ el: node, last: r.top >= box.y + box.height / 2 })
    }
    restyle(el, { 'scroll-behavior': 'auto', 'scroll-snap-type': 'none' })
    for (const node of sticking) restyle(node, { position: 'relative', top: 'auto', bottom: 'auto' })
    for (const { el: node } of area.overlays) restyle(node, { transition: 'none' })
    const solid = node => { const color = node && getComputedStyle(node).backgroundColor; return color && !/^(transparent|rgba\(.*, 0\))$/.test(color) ? color : undefined }
    return { box, width: innerWidth, height: innerHeight, hidden: el.scrollHeight - el.clientHeight, background: solid(document.body) ?? solid(document.documentElement) ?? '#fff' }
  }
  /** The box scrolled to `top`, its overlays as this screenful has them, once drawn: → where it is and how much it hides now. */
  async function areaAt(top, { first, last }) {
    if (!area?.el.isConnected) throw new Error('The page changed while it was captured; take the screenshot again')
    clearTimeout(area.timer)
    // Given back even when the rest never comes (the extension stopped).
    area.timer = setTimeout(areaEnd, 20_000)
    const { el, overlays } = area
    el.scrollTo({ top, left: area.left, behavior: 'instant' })
    for (const overlay of overlays) restyle(overlay.el, { opacity: (overlay.last ? last : first) ? undefined : '0' })
    const frame = () => new Promise(resolve => { requestAnimationFrame(resolve); setTimeout(resolve, 100) })
    await frame(); await frame()
    // Pictures that load as they come into view.
    const box = clientBox(el)
    for (let wait = 0; wait < 10 && [...el.querySelectorAll('img')].some(img => {
      const r = img.getBoundingClientRect()
      return !img.complete && r.bottom > box.y && r.top < box.y + box.height
    }); wait++) await new Promise(resolve => setTimeout(resolve, 100))
    return { top: el.scrollTop, hidden: el.scrollHeight - el.clientHeight }
  }
  function areaEnd() {
    if (!area) return true
    const { el, left, top, styles, timer } = area
    clearTimeout(timer)
    for (const [node, { attribute, css, properties }] of styles) {
      for (const [name, [value, priority]] of properties) node.style.setProperty(name, value, priority)
      // As the page wrote it, unless the page changed it meanwhile (or its policy refuses the attribute).
      if (attribute === null) { if (!node.style.length) node.removeAttribute('style') }
      else if (node.style.cssText === css) { node.setAttribute('style', attribute); if (node.style.cssText !== css) node.style.cssText = css }
    }
    el.scrollTo({ left, top, behavior: 'instant' })
    area = undefined
    return true
  }

  // The page's own script errors (page.js installs the listeners in the page's world, which posts each error to this
  // world as a DOM event of a random name): the latest 20 of this document, with when they came.
  let errorBridge
  const pageErrors = []
  function armPageErrors(name) {
    if (errorBridge) return { armed: true }
    errorBridge = name
    document.addEventListener(name, event => {
      try { pageErrors.push({ ...JSON.parse(String(event.detail)), at: Date.now() }) } catch { return }
      if (pageErrors.length > 20) pageErrors.shift()
    }, true)
    return { armed: false }
  }
  const pageErrorsSince = since => pageErrors.filter(entry => entry.at >= since).slice(-5).map(({ at: _at, ...entry }) => entry)

  const uploads = new Map() // token → the file field of an upload in progress
  let recording = false
  function recordInteraction(event) {
    if (!recording || !event.isTrusted || !(event.target instanceof Element)) return
    const el = event.target.closest('input,textarea,select,[contenteditable],button,a[href],[role],summary')
    if (!el || secret(el) || verificationField(el) || el.matches('input[type=file]')) return
    const kind = role(el), name = short(nameOf(el, kind), 180)
    if (!name) return
    let action
    if (event.type === 'click' && ['button', 'link', 'menuitem', 'tab'].includes(kind)) action = 'click'
    else if (event.type === 'change') {
      if (kind === 'checkbox' || kind === 'radio') action = el.checked ? 'check' : 'uncheck'
      else if (el.localName === 'select') action = 'select'
      else if (['textbox', 'searchbox', 'spinbutton'].includes(kind)) action = 'fill'
    }
    if (action) void chrome.runtime.sendMessage({ type: 'recorded-input', action, target: { role: kind, name, exact: true } }).catch(() => {})
  }
  addEventListener('click', recordInteraction, true)
  addEventListener('change', recordInteraction, true)

  const handlers = {
    recordFlow: message => { recording = message.enabled === true; return true },
    snapshot: message => snapshot({ offset: message.offset, ref: message.ref }),
    marks: () => marks(),
    armContextMenu: () => armContextMenu(),
    contextMenuSeen: message => { const state = contextMenus.get(String(message.token)); contextMenus.delete(String(message.token)); return state ?? { seen: false, pageHandled: false } },
    find: message => find(message.query),
    rect: message => rect(message.ref, message.scroll !== false, message.spread === true),
    armPageErrors: message => armPageErrors(String(message.name)),
    pageErrors: message => pageErrorsSince(Number(message.since) || 0),
    announce: message => { parent.postMessage(String(message.token), '*'); return true },
    frameOffset: message => frameOffset(message.token),
    focus: message => { focus(message.ref); return true },
    selectText: message => selectText(message.ref, message.text),
    prepareFill: message => prepareFill(message.ref, message.append, message.select !== false),
    checkFlowInput: message => checkFlowInput(message.ref, message.trustedOtp === true),
    verificationField: message => verificationField(element(message.ref)),
    vaultField: message => {
      const el = element(message.ref)
      if (verificationField(el) || !el.matches('input:not([type=file], [type=hidden], [type=checkbox], [type=radio]), textarea')) return false
      if (message.mark) { el.dataset.linxiqVaultFilled = 'true'; el.style.setProperty('-webkit-text-security', 'disc', 'important') }
      return true
    },
    sensitiveInputPresent: () => [...document.querySelectorAll(SECRET)].some(el => el.value),
    paymentChallenge: () => {
      const text = document.body?.innerText ?? ''
      return [...document.querySelectorAll('input')].some(el => verificationField(el) && visible(el)) ||
        /3-D Secure|3D Secure|请在.{0,12}银行.{0,12}确认|请.{0,12}扫码支付|请在手机上确认支付/i.test(text)
    },
    // pay.js: what the target of an input would pay, with its place in this frame; null: nothing.
    paying: message => {
      if (message.pressed) return pressed(message.space)
      if (message.ref) {
        const el = element(message.ref), { x, y, width, height } = el.getBoundingClientRect()
        return paying(el) ?? paying(deepAt(x + width / 2, y + height / 2))
      }
      return paying(deepAt(message.x, message.y))
    },
    // The frame at a point, or the one in focus: where its inside begins here (as frameOffset says of each frame).
    frameUnder: message => { const el = message.active ? deepActive() : deepAt(message.x, message.y); return el?.matches?.('iframe, frame') ? insideOf(el) : null },
    amountHere: () => amountIn(textOf(document.body)) ?? null,
    guardScripts: () => { guardScripts(); return true },
    scriptsHeld: () => guardScripts.held?.() ?? 0,
    fillTyped: message => fillTyped(message.ref, message.text, message.append),
    value: message => readValue(message.ref),
    // A part of the text (maxChars from offset) and how long the whole is, so a long page is read on, never cut silently.
    text: message => {
      const el = message.ref ? element(message.ref) : document.body
      const all = el?.innerText ?? el?.textContent ?? ''
      const offset = Math.min(Math.max(0, Math.floor(Number(message.offset) || 0)), all.length)
      const limit = Math.min(Math.max(1, Math.floor(Number(message.maxChars) || 20000)), 100000)
      return { text: all.slice(offset, offset + limit), total: all.length, offset }
    },
    select: message => select(message.ref, message.option),
    checked: message => checked(message.ref),
    controlEnabled: message => {
      const el = element(message.ref)
      return visible(el) && !el.matches(':disabled, [aria-disabled="true"]')
    },
    test: message => test(message.condition),
    flowExpect: message => Object.fromEntries(Object.entries(message.expect).map(([key, value]) => [key, test({ [key]: value })])),
    quiet: message => quiet(message),
    scroll: message => scroll(message.direction, message.amount, message.ref),
    scrollPosition: message => scrollPosition(message.ref),
    wheelSpot: message => wheelSpot(message.ref, message.near),
    areaStart: () => areaStart(),
    areaAt: message => areaAt(message.top, message),
    areaEnd: () => areaEnd(),
    viewport: () => ({ documentId, url: location.href, width: innerWidth, height: innerHeight, scrollX, scrollY, scrollRevision,
      scale: visualViewport?.scale ?? 1, offsetX: visualViewport?.offsetLeft ?? 0, offsetY: visualViewport?.offsetTop ?? 0, dpr: devicePixelRatio }),
    page: () => ({ title: document.title, url: location.href }),
    // upload: where the file field is in this document (element positions from <html>, through open shadow roots),
    // for the debugger to find it in its own copy of the DOM; then what it holds. Nothing is written into the page.
    fileInput: message => {
      const el = element(message.ref)
      if (!(el instanceof HTMLInputElement) || el.type !== 'file') return { fileInput: false }
      const path = []
      for (let node = el; node !== document.documentElement;) {
        const parent = node.parentNode
        if (parent instanceof ShadowRoot) { path.unshift({ shadow: true, index: [...parent.children].indexOf(node) }); node = parent.host; continue }
        if (!(parent instanceof Element)) return { fileInput: true, path: null, multiple: el.multiple, accept: el.accept }
        path.unshift({ index: [...parent.children].indexOf(node) }); node = parent
      }
      const token = crypto.randomUUID()
      uploads.set(token, el)
      return { fileInput: true, token, path, url: location.href, multiple: el.multiple, accept: el.accept }
    },
    fileInputDone: message => {
      const el = uploads.get(String(message.token))
      uploads.delete(String(message.token))
      return el ? [...el.files].map(file => ({ name: file.name, size: file.size })) : []
    },
  }
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || typeof message?.linxiq !== 'string' || !handlers[message.linxiq]) return false
    Promise.resolve().then(() => handlers[message.linxiq](message)).then(value => respond({ ok: true, value }), error => respond({ ok: false, error: error?.message ?? String(error) }))
    return true
  })
})()
