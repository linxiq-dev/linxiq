/** The page of the terminal window (../window.js): draws the tabs and what the shells show, and passes on what is typed. */
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'

const mac = /Mac/.test(navigator.platform)
const $ = id => document.getElementById(id)
const send = message => window.ipc?.postMessage(JSON.stringify(message))
const make = (name, props = {}, ...children) => { const node = Object.assign(document.createElement(name), props); node.append(...children); return node }
const cross = () => { const box = make('span'); box.innerHTML = '<svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>'; return box.firstChild }

const dark = matchMedia('(prefers-color-scheme: dark)')
const colours = () => dark.matches
  ? { background: '#12151c', foreground: '#e4e4e7', cursor: '#e4e4e7', cursorAccent: '#12151c', selectionBackground: '#3b4a6b', black: '#272c37', red: '#f87171', green: '#4ade80', yellow: '#facc15', blue: '#7aa2ff', magenta: '#c4a1ff', cyan: '#38d3ea', white: '#d4d4d8', brightBlack: '#8b8f9c', brightRed: '#fca5a5', brightGreen: '#86efac', brightYellow: '#fde047', brightBlue: '#a5c0ff', brightMagenta: '#dcc6ff', brightCyan: '#7ce6f5', brightWhite: '#ffffff' }
  : { background: '#ffffff', foreground: '#18181b', cursor: '#18181b', cursorAccent: '#ffffff', selectionBackground: '#c7d7fe', black: '#18181b', red: '#c81e1e', green: '#15803d', yellow: '#a16207', blue: '#1d4ed8', magenta: '#7e22ce', cyan: '#0e7490', white: '#71717a', brightBlack: '#52525b', brightRed: '#dc2626', brightGreen: '#16a34a', brightYellow: '#b45309', brightBlue: '#2563eb', brightMagenta: '#9333ea', brightCyan: '#0891b2', brightWhite: '#27272a' }

const screens = new Map()
const remembered = () => { try { return Number(localStorage.getItem('font')) } catch { return 0 } }
let list = [], current, deaf = false, font = remembered() || 13

function screenOf(tab) {
  let own = screens.get(tab)
  if (own) return own
  const term = new Terminal({ allowProposedApi: true, fontSize: font, lineHeight: 1.2, scrollback: 10_000, cursorBlink: false, macOptionIsMeta: false, theme: colours(), minimumContrastRatio: 4.5,
    fontFamily: mac ? '"SF Mono", Menlo, "PingFang SC", monospace' : '"Cascadia Mono", Consolas, "Microsoft YaHei UI", monospace' })
  const fit = new FitAddon()
  term.loadAddon(fit); term.loadAddon(new Unicode11Addon()); term.unicode.activeVersion = '11'
  // A link opens with the key held: a click alone belongs to the program in the terminal.
  term.loadAddon(new WebLinksAddon((event, url) => { if (mac ? event.metaKey : event.ctrlKey) window.open(url) }))
  const note = make('div', { className: 'note', hidden: true }), box = make('div', { className: 'term' }), root = make('section', { className: 'screen' }, note, box)
  $('screens').append(root)
  term.open(box)
  own = { tab, term, fit, note, root, size: '' }
  screens.set(tab, own)
  term.onData(text => { if (!deaf) send({ type: tab, text }) })
  term.onTitleChange(title => { own.title = title.replace(/\s+/g, ' ').trim().slice(0, 60); bar() })
  term.attachCustomKeyEventHandler(event => key(own, event))
  return own
}

/** The window's own keys. The rest goes to the shell. */
function key({ term }, event) {
  if (event.type !== 'keydown') return true
  const held = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey, name = event.key.toLowerCase()
  const stop = () => { event.preventDefault(); return false }
  if (!held) return true
  if (mac && name === 'k') { term.clear(); return stop() }
  if (mac && name === 't' || !mac && event.shiftKey && name === 't') { $('add').click(); return stop() }
  if (mac && name === 'w' || !mac && event.shiftKey && name === 'w') { send({ close: current }); return stop() }
  if (['=', '+', '-', '0'].includes(name)) { resizeFont(name === '0' ? 13 : font + (name === '-' ? -1 : 1)); return stop() }
  if (/^[1-9]$/.test(name) && (mac || event.altKey)) { const to = list[Number(name) - 1]; if (to) show(to.tab); return stop() }
  if (mac) return true
  // Windows: Ctrl+C copies what is selected, else it is the shell's; Ctrl+V pastes.
  if (name === 'c' && (event.shiftKey || term.hasSelection())) { if (term.hasSelection()) { document.execCommand('copy'); term.clearSelection() } return stop() }
  if (name === 'v') return false
  return true
}
function resizeFont(to) {
  font = Math.max(9, Math.min(28, to))
  try { localStorage.setItem('font', font) } catch { /* for this window only */ }
  for (const { term } of screens.values()) term.options.fontSize = font
  fitted()
}
function fitted() {
  const own = screens.get(current)
  if (!own) return
  const size = own.fit.proposeDimensions()
  if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) return
  const cols = Math.max(2, size.cols), rows = Math.max(1, size.rows), said = `${cols}x${rows}`
  if (own.size === said) return
  own.size = said
  own.term.resize(cols, rows)
  send({ size: own.tab, cols, rows })
}
function show(tab) {
  current = tab
  for (const own of screens.values()) own.root.classList.toggle('on', own.tab === tab)
  bar(); fitted()
  screens.get(tab)?.term.focus()
}

function bar() {
  const many = name => list.filter(item => item.name === name).length > 1
  $('tabs').replaceChildren(...list.map(item => {
    const own = screens.get(item.tab), order = many(item.name) ? ` ${list.filter(other => other.name === item.name).indexOf(item) + 1}` : ''
    const shut = make('button', { title: '关闭', onclick: event => { event.stopPropagation(); send({ close: item.tab }) } }, cross())
    const tab = make('div', { className: 'tab', title: own?.title ? `${item.name} · ${own.title}` : item.name, onmousedown: event => { if (event.button === 1) send({ close: item.tab }); else if (event.target.closest('button') === null) { event.preventDefault(); show(item.tab) } } }, make('i'), make('b', { textContent: item.name + order }), shut)
    tab.setAttribute('role', 'tab'); tab.setAttribute('aria-selected', String(item.tab === current)); tab.dataset.state = item.state
    return tab
  }))
  const item = list.find(other => other.tab === current)
  $('way').textContent = item?.state === 'open' ? item.way ?? '' : ''
  document.title = item ? `${item.name} · 灵栖终端` : '灵栖终端'
}
function say(own, text, ...buttons) {
  own.note.hidden = !text
  if (text) own.note.replaceChildren(make('span', { textContent: text }), ...buttons.map(([label, done, plain]) => make('button', { textContent: label, className: plain ? 'plain' : '', onclick: done })))
}
function told(item) {
  const own = screenOf(item.tab)
  own.state = item.state
  own.term.options.cursorBlink = item.state === 'open'
  if (item.state === 'opening') say(own, item.text ?? `正在连接 ${item.name}…`)
  else if (item.state === 'away') say(own, '连接断了，正在接回来。里面的程序没有停。')
  else if (item.state === 'failed') say(own, item.text, ['再试一次', () => send({ again: item.tab })])
  else if (item.state === 'over') say(own, `${item.text ?? '已退出'}。`, ['重新打开', () => send({ again: item.tab })], ['关闭', () => send({ close: item.tab }), true])
  else if (!own.asking) say(own, '')
}

const bytes = text => Uint8Array.from(atob(text), letter => letter.charCodeAt(0))
window.linxiq = { receive(message) {
  if (message.tabs) {
    const before = new Map(list.map(item => [item.tab, item]))
    list = message.tabs
    for (const own of [...screens.values()]) if (!list.some(item => item.tab === own.tab)) { own.term.dispose(); own.root.remove(); screens.delete(own.tab) }
    for (const item of list) { const old = before.get(item.tab); if (!old || old.state !== item.state || old.text !== item.text) told(item) }
    if (message.show || !list.some(item => item.tab === current)) show(message.show ?? list.at(-1)?.tab); else bar()
  } else if (message.out) {
    const own = screens.get(message.out)
    own?.term.write(bytes(message.data), () => send({ seen: own.tab, at: message.at }))
  } else if (message.clear) {
    const own = screens.get(message.clear)
    own?.term.reset()
    if (message.missed) own?.term.write(`\x1b[2m（断开期间的输出太多，前面 ${(message.missed / 1048576).toFixed(1)} MB 没有留下来）\x1b[0m\r\n`)
  } else if (message.busy) {
    const own = screens.get(message.busy)
    if (!own) return
    const done = () => { own.asking = false; say(own, ''); own.term.focus() }
    own.asking = true
    show(message.busy)
    say(own, `${message.name} 还在运行，关掉${message.all ? '窗口' : '这个终端'}会结束它。`, [message.all ? '关掉窗口' : '关掉', () => send(message.all ? { closeAll: true } : { close: own.tab, sure: true })], ['先留着', done, true])
  } else if ('deaf' in message) deaf = message.deaf
} }

$('add').onclick = () => { const item = list.find(other => other.tab === current); if (item) send({ new: item.deviceId }) }
new ResizeObserver(() => fitted()).observe($('screens'))
dark.addEventListener('change', () => { for (const { term } of screens.values()) term.options.theme = colours() })
document.fonts?.ready.then(() => { for (const own of screens.values()) own.size = ''; fitted() })
addEventListener('focus', () => { send({ focus: true }); screens.get(current)?.term.focus() })
addEventListener('blur', () => send({ focus: false }))
send({ ready: true })
send({ hello: true })
if (document.hasFocus()) send({ focus: true })
