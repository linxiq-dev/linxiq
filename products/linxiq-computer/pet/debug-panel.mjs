#!/usr/bin/env node
/**
 * 小糯米's debug panel (development): starts her on this computer from a built linxiq-pet and serves a page on
 * 127.0.0.1 that plays any of her clips on the desktop — through the transition clips or straight, once or looping —
 * pauses, steps frame by frame, changes the speed, makes her walk or run a stretch (right is the screen's right), run
 * off the screen, or drop from a height (the window moves: what clips alone do not
 * show), and shows what she is doing.
 *
 *   node products/linxiq-computer/pet/debug-panel.mjs [--bin <linxiq-pet>] [--assets <dir with clips.json>] [--port 47960]
 *
 * --bin defaults to pet/target/release/linxiq-pet(.exe) (cargo build --release); --assets to the frames linxiq
 * downloaded (macOS ~/.local/share/linxiq/pet/<version>, Windows %ProgramData%\linxiq\pet\<version>). Switch the
 * linxiq pet off while debugging, or there are two of her. Ctrl-C closes her.
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import http from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const arg = name => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined }
const exe = process.platform === 'win32' ? 'linxiq-pet.exe' : 'linxiq-pet'
const bin = arg('--bin') ?? join(here, 'target', 'release', exe)
const framesHome = process.platform === 'win32' ? join(process.env.ProgramData ?? 'C:\\ProgramData', 'linxiq', 'pet') : join(homedir(), '.local', 'share', 'linxiq', 'pet')
const assets = arg('--assets') ?? (() => { try { return join(framesHome, JSON.parse(readFileSync(join(framesHome, 'current.json'), 'utf8')).version) } catch { return undefined } })()
const port = Number(arg('--port') ?? 47960)
if (!existsSync(bin)) { console.error(`No linxiq-pet at ${bin}: cargo build --release in products/linxiq-computer/pet, or --bin`); process.exit(2) }
if (!assets || !existsSync(join(assets, 'clips.json'))) { console.error('No character frames: switch 小糯米 on in linxiq once (it downloads them), or --assets'); process.exit(2) }
const meta = JSON.parse(readFileSync(join(assets, 'clips.json'), 'utf8'))
const clips = Object.entries(meta.clips).map(([id, c]) => ({ id, name: c.name ?? id, start: c.start, end: c.end, loop: c.loop === true, frames: c.n, fps: c.fps ?? 12, cycle: c.cycle ?? null }))

// Her, with her stdin for commands; her latest state from her debug answers. When she goes (goodbye from her menu,
// or she ended), she is started again a moment later: debugging goes on, and her entrance plays again.
let pet = null, state = null, waiting = [], closing = false
function start() {
  pet = spawn(bin, ['--assets', assets, '--prefs', JSON.stringify({ x: 600 })], { stdio: ['pipe', 'pipe', 'inherit'] })
  readline.createInterface({ input: pet.stdout }).on('line', line => {
    let message; try { message = JSON.parse(line) } catch { return }
    if (message.type === 'debug') { state = { ...message.state, bubble: message.bubble ?? null, window: message.window ?? null }; for (const done of waiting.splice(0)) done() }
  })
  pet.on('exit', code => {
    if (closing) return process.exit(0)
    console.log(`linxiq-pet exited (${code}): starting her again`)
    state = null
    setTimeout(start, 1000)
  })
}
start()
const send = message => { try { pet.stdin.write(JSON.stringify(message) + '\n') } catch {} }
const fresh = () => new Promise(resolve => { waiting.push(resolve); send({ type: 'debug' }); setTimeout(resolve, 600) })
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { closing = true; send({ type: 'close' }); setTimeout(() => process.exit(0), 300) })

const COMMANDS = new Set(['debug-play', 'debug-pause', 'debug-step', 'debug-rate', 'debug-walk', 'debug-leave', 'debug-drop', 'debug-home', 'debug-off', 'debug', 'act', 'say'])
http.createServer(async (req, res) => {
  const reply = (status, body, type = 'application/json; charset=utf-8') => { res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body) }
  if (req.method === 'GET' && req.url === '/') return reply(200, PAGE, 'text/html; charset=utf-8')
  if (req.method === 'GET' && req.url === '/clips') return reply(200, JSON.stringify(clips))
  if (req.method === 'GET' && req.url === '/state') { await fresh(); return reply(200, JSON.stringify(state)) }
  if (req.method === 'POST' && req.url === '/cmd') {
    let body = ''
    for await (const chunk of req) { body += chunk; if (body.length > 10_000) return reply(413, '{}') }
    let message; try { message = JSON.parse(body) } catch { return reply(400, '{"error":"not JSON"}') }
    if (!COMMANDS.has(message?.type)) return reply(400, '{"error":"unknown command"}')
    send(message)
    return reply(200, '{"ok":true}')
  }
  reply(404, '{}')
}).listen(port, '127.0.0.1', () => console.log(`小糯米调试面板: http://127.0.0.1:${port}/  (frames ${assets})`))

const PAGE = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>小糯米动作调试</title>
<style>
  :root { --bg: #fbf8f6; --panel: #ffffff; --fg: #3d2f2f; --muted: #8a7b7b; --line: #eadfdc; --accent: #d9708a; --accent-soft: #fbe7ec; --now: #2f8f6b; }
  @media (prefers-color-scheme: dark) { :root { --bg: #1d1a1b; --panel: #262223; --fg: #f1e9e9; --muted: #a8999a; --line: #3a3334; --accent: #e88aa1; --accent-soft: #3a2a2f; --now: #5cc59b; } }
  * { box-sizing: border-box }
  body { margin: 0; font: 14px/1.5 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; color: var(--fg); background: var(--bg) }
  header { position: sticky; top: 0; z-index: 2; background: var(--bg); padding: 14px 16px 10px; border-bottom: 1px solid var(--line) }
  h1 { font-size: 16px; margin: 0 0 8px; display: flex; gap: 10px; align-items: baseline }
  h1 small { font-weight: 400; color: var(--muted); font-size: 12px }
  .now { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 13px; margin-bottom: 10px }
  .now b { font-weight: 600 } .now .dot { color: var(--now) } .now .off { color: var(--muted) }
  .bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center }
  button { font: inherit; border: 1px solid var(--line); background: var(--panel); color: var(--fg); border-radius: 8px; padding: 5px 10px; cursor: pointer }
  button:hover { border-color: var(--accent) } button.on { background: var(--accent-soft); border-color: var(--accent); color: var(--accent) }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff }
  button:disabled { opacity: .42; cursor: not-allowed; border-style: dashed } button:disabled:hover { border-color: var(--line) }
  .sep { width: 1px; height: 22px; background: var(--line); margin: 0 4px }
  label { display: inline-flex; gap: 5px; align-items: center; font-size: 13px; color: var(--muted); cursor: pointer }
  main { padding: 12px 16px 40px }
  h2 { font-size: 13px; color: var(--muted); font-weight: 600; margin: 18px 0 8px }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 8px }
  .clip { text-align: left; padding: 8px 10px; border-radius: 10px; display: flex; flex-direction: column; gap: 2px }
  .clip .top { display: flex; justify-content: space-between; gap: 6px } .clip .id { font-weight: 700; color: var(--accent) }
  .clip .name { font-weight: 600 } .clip .meta { font-size: 12px; color: var(--muted) }
  .clip.playing { border-color: var(--now); box-shadow: 0 0 0 1px var(--now) inset }
  .clip.playing .id::after { content: " ▶"; color: var(--now) }
  .hint { font-size: 12px; color: var(--muted); margin-top: 8px }
  .err { color: #c0392b }
</style>
</head>
<body>
<header>
  <h1>小糯米动作调试 <small id="conn">连接中…</small></h1>
  <div class="now" id="now"></div>
  <div class="bar">
    <button id="pause" class="primary">暂停</button>
    <button id="prev" title="←">◀ 上一帧</button>
    <button id="next" title="→">下一帧 ▶</button>
    <span class="sep"></span>
    <span id="rates"></span>
    <span class="sep"></span>
    <label><input type="checkbox" id="loop"> 循环播放</label>
    <label><input type="checkbox" id="raw"> 直接播放（不走过渡）</label>
    <span class="sep"></span>
    <button id="off">退出调试，恢复自主行为</button>
  </div>
  <div class="bar" style="margin-top:6px">
    <span class="hint" style="margin:0">真实测试：</span>
    <button id="home" title="她走到屏幕边上就走不动了：先放回中间">回到屏幕中间</button>
    <span class="sep"></span>
    <button data-walk="-1">向左走一段</button>
    <button data-walk="1">向右走一段</button>
    <button data-walk="-1" data-run>向左跑一段</button>
    <button data-walk="1" data-run>向右跑一段</button>
    <button data-walk="-1" data-far="1200">向左走一长段</button>
    <button data-walk="1" data-far="1200">向右走一长段</button>
    <span class="sep"></span>
    <button id="drop150">从 150 点高处掉下</button>
    <button id="drop400">从 400 点高处掉下</button>
  </div>
  <div class="bar" style="margin-top:6px">
    <span class="hint" style="margin:0">退场（跑出屏幕后点「回到屏幕中间」让她回来）：</span>
    <button data-leave="-1">向左跑出屏幕</button>
    <button data-leave="1">向右跑出屏幕</button>
  </div>
  <div class="hint" id="missing"></div>
  <div class="hint">点下面的动作，她在桌面上演。空格暂停 / 继续，← → 逐帧。默认先走过渡动作到这个动作的起始姿势，再播一遍。</div>
</header>
<main id="clips"></main>
<script>
const $ = id => document.getElementById(id)
const POSES = { stand: '站', sit: '坐', lie: '躺', walk: '走', lift: '拎起', fall: '下落', empty: '不在' }
const STRIDE = c => /^(walk|run)_/.test(c.id)
const GROUPS = [
  ['走路、跑步（一整段：转身、迈步、停下、转回；中间那段循环）', STRIDE],
  ['站着', c => c.start === 'stand' && c.end === 'stand' && !STRIDE(c)],
  ['坐着、躺着', c => c.start === c.end && (c.start === 'sit' || c.start === 'lie')],
  ['拎起、下落', c => (c.start === c.end && (c.start === 'lift' || c.start === 'fall')) || c.id === 'fall_land'],
  ['姿势过渡', c => c.start !== c.end && c.start !== 'empty' && c.end !== 'empty' && c.id !== 'fall_land'],
  ['出场、退场', c => c.start === 'empty' || c.end === 'empty'],
]
let clips = [], state = null, rate = 1
const cmd = message => fetch('/cmd', { method: 'POST', body: JSON.stringify(message) }).then(() => poll())
async function load() {
  clips = await (await fetch('/clips')).json()
  availability()
  $('clips').replaceChildren(...GROUPS.map(([title, test]) => {
    const list = clips.filter(test)
    if (!list.length) return document.createTextNode('')
    const section = document.createElement('section')
    const h = document.createElement('h2'); h.textContent = title + '（' + list.length + '）'
    const grid = document.createElement('div'); grid.className = 'grid'
    for (const c of list) {
      const b = document.createElement('button'); b.className = 'clip'; b.dataset.id = c.id
      b.innerHTML = '<span class="top"><span class="id"></span><span class="meta"></span></span><span class="name"></span><span class="meta pose"></span>'
      b.querySelector('.id').textContent = c.id
      b.querySelector('.top .meta').textContent = c.frames + ' 帧' + (c.loop ? ' · 循环' : '') + (c.cycle ? ' · 循环段 ' + c.cycle[0] + '–' + (c.cycle[1] - 1) : '')
      b.querySelector('.name').textContent = c.name
      b.querySelector('.pose').textContent = (POSES[c.start] ?? c.start) + ' → ' + (POSES[c.end] ?? c.end) + ' · ' + (c.frames / c.fps).toFixed(1) + ' 秒'
      b.onclick = () => cmd({ type: 'debug-play', clip: c.id, loop: $('loop').checked, raw: $('raw').checked })
      grid.append(b)
    }
    section.append(h, grid)
    return section
  }))
}
function render() {
  if (!state) { $('now').innerHTML = '<span class="err">没有拿到她的状态</span>'; return }
  const c = clips.find(c => c.id === (state.shown?.[0] ?? state.clip))
  const debug = state.debug
  const paused = debug?.paused === true
  const parts = [
    '<span>' + (debug ? '<b class="dot">● 调试中</b>' : '<b class="off">○ 自主行为</b>') + '</span>',
    '<span>姿势 <b>' + (POSES[state.pose] ?? state.pose) + '</b></span>',
    '<span>动作 <b>' + (c ? c.id + ' ' + c.name : '—') + '</b></span>',
    '<span>帧 <b>' + (state.shown ? (state.shown[1] + 1) + ' / ' + (state.frames ?? '?') : '—') + '</b></span>',
    '<span>速度 <b>' + (debug?.rate ?? 1) + '×</b></span>',
    '<span>' + (paused ? '<b>已暂停</b>' : (state.clip ? '播放中' : '停在最后一帧')) + '</span>',
    '<span>任务 ' + state.task + '</span>',
  ]
  if (state.bubble) parts.push('<span>气泡「' + state.bubble.replace(/[<&]/g, '') + '」</span>')
  if (state.note) parts.push('<span class="err">没走成：' + state.note.replace(/[<&]/g, '') + '</span>')
  $('now').innerHTML = parts.join('')
  $('pause').textContent = paused ? '继续' : '暂停'
  for (const b of document.querySelectorAll('.clip')) b.classList.toggle('playing', b.dataset.id === (state.shown?.[0] ?? state.clip))
  for (const b of document.querySelectorAll('#rates button')) b.classList.toggle('on', Number(b.dataset.rate) === (debug?.rate ?? 1))
}
async function poll() {
  try { state = await (await fetch('/state')).json(); $('conn').textContent = '已连接（127.0.0.1）' } catch { state = null; $('conn').textContent = '连不上面板服务' }
  render()
}
$('rates').replaceChildren(...[0.25, 0.5, 1, 2].map(r => { const b = document.createElement('button'); b.dataset.rate = r; b.textContent = r + '×'; b.onclick = () => { rate = r; cmd({ type: 'debug-rate', rate: r }) }; return b }))
$('pause').onclick = () => cmd({ type: 'debug-pause', paused: !(state?.debug?.paused === true) })
$('prev').onclick = () => cmd({ type: 'debug-step', delta: -1 })
$('next').onclick = () => cmd({ type: 'debug-step', delta: 1 })
$('off').onclick = () => cmd({ type: 'debug-off' })
// The clips each test needs: a button without them is greyed out (not generated yet).
const NEEDS = b => b.dataset.walk ? [(b.hasAttribute('data-run') ? 'run_' : 'walk_') + (Number(b.dataset.walk) > 0 ? 'R' : 'L')]
  : b.dataset.leave ? ['run_' + (Number(b.dataset.leave) > 0 ? 'R' : 'L')] : []
function availability() {
  const have = new Set(clips.map(c => c.id)), missing = new Set()
  for (const b of document.querySelectorAll('[data-walk],[data-leave]')) {
    const lack = NEEDS(b).filter(id => !have.has(id))
    b.disabled = lack.length > 0
    b.title = lack.length ? '还没生成：' + lack.join('、') : ''
    for (const id of lack) missing.add(id)
  }
  $('missing').textContent = missing.size ? '灰色按钮的动作还没生成（' + [...missing].join('、') + '）。' : ''
}
$('home').onclick = () => cmd({ type: 'debug-home' })
for (const b of document.querySelectorAll('[data-walk]')) b.onclick = () => cmd({ type: 'debug-walk', dir: Number(b.dataset.walk), run: b.hasAttribute('data-run'), far: b.dataset.far ? Number(b.dataset.far) : undefined })
for (const b of document.querySelectorAll('[data-leave]')) b.onclick = () => cmd({ type: 'debug-leave', dir: Number(b.dataset.leave) })
$('drop150').onclick = () => cmd({ type: 'debug-drop', height: 150 })
$('drop400').onclick = () => cmd({ type: 'debug-drop', height: 400 })
document.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT') return
  if (e.key === ' ') { e.preventDefault(); $('pause').click() }
  if (e.key === 'ArrowLeft') { e.preventDefault(); $('prev').click() }
  if (e.key === 'ArrowRight') { e.preventDefault(); $('next').click() }
})
load().then(poll)
setInterval(poll, 250)
</script>
</body>
</html>`
