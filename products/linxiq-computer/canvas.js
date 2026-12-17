/**
 * The canvas: this computer's screen as a place Agents draw on (link_canvas). What can be there:
 *
 *   text | card   a card beside the window the person looks at: one sentence, or Markdown with tables, charts and boxes to tick
 *   draw          strokes on what is there: a ring, a branch with words, a light, a cover (canvas/marks.js); they go with their window
 *   free          anything a web page can draw, without a frame, in a sandbox without files and network (pages/src/free.html)
 *   steps         a lesson: one place after the other lights up, the next when the person has clicked the one before
 *   live          another computer of the account, its picture twice a second
 *   gadget        a small tool the person pinned, by its name
 *
 * and with each: up to three buttons or one line of input, whose answer comes back. The windows are linxiq-pages'
 * (company/pages.js).
 *
 *   { …, id?, wait? }     show it; the same id again: the same thing, new content ({ id, data }: only new data for a drawing)
 *   { id, wait }          the answer, also one given while nobody waited
 *   { id, close: true }   take it back; { gadget, close: true }: a tool of its own is pinned no longer
 *   {}                    this Agent's: on the screen, waiting, answered
 *   { id: "person", wait } what the person says next on the canvas they unfolded (canvas/boards.js), with what they drew
 *
 * A card is the person's: it stays when its Agent goes, and over a restart of linxiq, until the person answers or closes
 * it. The answer goes to whoever waits; with nobody waiting to the Agent itself where linxiq can reach it (deliver), else it
 * is kept a week for it (told once with that Agent's next call here, and given again to every { id, wait }, so an answer lost
 * on the way is not lost). At most five cards are on the screen; the next one waits for a place (one more is kept for
 * linxiq's own urgent ones). Everything belongs to the Agent (its device ID) that put it up.
 *
 * linxiq itself puts cards up with put(): a piece of work waits for the person (company/); they are not kept here.
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'
import { createGadgets } from './canvas/gadgets.js'
import { cardOf } from './canvas/markdown.js'
import { MOST as STROKES, strokesOf } from './canvas/marks.js'
import { agentLook } from './look.js'

export const ON_SCREEN = 5
/** Drawings on the screen at once, whoever put them up. */
export const DRAWINGS = 8
/** Strokes of so many matters at once: more point at nothing. */
const STROKED = 6
/** Cards of one Agent that may wait for a place, and answers kept. */
const QUEUED = 5
const ANSWERS = 50
const KEEP_MS = 7 * 24 * 60 * 60_000
const WAIT_MAX_S = 600
/** How long an answered card says so before it goes. */
const DONE_MS = 2_500
/** Strokes go by themselves after this; a lesson's step that is not found is told its Agent after this. */
const STROKES_MS = 10 * 60_000
const LOST_MS = 10_000
/** A drawing moves by itself for this long. */
const MOVES_MS = 30_000
/** How long after a drawing came up its picture is taken for the Agent: its first frames are there. */
const LOOK_MS = 700
const LIMITS = { text: 400, card: 8_000, free: 1024 * 1024, button: 24, ask: 60, id: 64, near: 120, data: 512 * 1024 }
/** An answer is told to the conversation that asked; after this, to any of that Agent's (the one that asked may be over). */
const OTHERS_MS = 10 * 60_000
/** How much of a typed answer the card shows when it says it has it. */
const SAID = 60
const RECENT = 40
/** How often files nothing shows any more are looked for. */
const SWEEP_MS = 60 * 60_000
export const LIBRARIES = ['three', 'd3', 'echarts', 'mermaid', 'rough', 'lottie']
/** The nine places of a display. */
const SPOTS = { 左上: [0, 0], 上: [.5, 0], 右上: [1, 0], 左: [0, .5], 中间: [.5, .5], 右: [1, .5], 左下: [0, 1], 下: [.5, 1], 右下: [1, 1],
  'top-left': [0, 0], top: [.5, 0], 'top-right': [1, 0], left: [0, .5], center: [.5, .5], right: [1, .5], 'bottom-left': [0, 1], bottom: [.5, 1], 'bottom-right': [1, 1] }

const place = { anyOf: [{ type: 'string', maxLength: LIMITS.near }, { type: 'object', additionalProperties: false, properties: { pid: { type: 'integer' }, window_id: { type: 'integer' } }, required: ['window_id'] }] }
const PROPERTIES = {
  id: { type: 'string', minLength: 1, maxLength: LIMITS.id, description: 'Your name for this matter: the same id again changes what is there.' },
  text: { type: 'string', minLength: 1, maxLength: LIMITS.text, description: 'One to three short sentences.' },
  card: { type: 'string', minLength: 1, maxLength: LIMITS.card, description: 'Markdown: headings, tables, "[ ] a box to tick", ![](name of an asset), and code blocks: 图表 (JSON: {"第一集":24,"第二集":21} or {type:"line"|"bar"|"pie", x, y} or ECharts options), 进度 ("配音 80%" a line), diff.' },
  draw: { description: `Strokes, up to ${STROKES}: “verb “control” your words” or “verb @x,y your words” (no quotes around @x,y). Verbs: 圈 circle, 指 point, 划 underline, 框 box, 号 step (numbers itself), 写 text, 换 replace (your words over what stands there), 亮 spotlight, 遮 cover, 连 link (“A” 到 “B”). Place: a control's name in quotes as it reads there, or unquoted @x,y or @x,y,width,height in pixels of that window's latest screenshot (read the window with get_window_state first).`,
    anyOf: [{ type: 'string', maxLength: 4000 }, { type: 'array', minItems: 1, maxItems: STROKES, items: { anyOf: [{ type: 'string', maxLength: 400 }, { type: 'object' }] } }] },
  free: { type: 'string', minLength: 1, maxLength: LIMITS.free, description: 'HTML with its scripts and styles: anything, drawn on the bare screen without a frame. See the description.' },
  buttons: { type: 'array', maxItems: 3, items: { type: 'string', minLength: 1, maxLength: LIMITS.button }, description: 'Up to three answers, the likeliest first.' },
  ask: { type: 'string', maxLength: LIMITS.ask, description: 'One line of input; this is its hint. Never ask for a password or a code.' },
  near: { description: 'The window it is about: the app\'s name or part of its title, or { pid, window_id } (default: the one in front).', ...place },
  at: { description: 'Where, for a card or a drawing: one of 左上 上 右上 左 中间 右 左下 下 右下 (top-left … bottom-right) of the display; { on: "a control\'s name" } beside it, going with its window; { x, y } in pixels of the window\'s latest screenshot, over it and going with it; { board: "project", x?, y? } on that canvas, not on the screen.',
    anyOf: [{ type: 'string', maxLength: 40 }, { type: 'object' }] },
  size: { description: 'Of a drawing: [width, height], "screen" (the whole display) or "all" (every display). Left out: as large as its content.', anyOf: [{ type: 'array', minItems: 2, maxItems: 2, items: { type: 'number' } }, { type: 'string', enum: ['screen', 'all'] }] },
  assets: { type: 'object', description: 'Pictures, films, models it uses: { "cover.png": "https://… | a file\'s path on that computer (where you may read files)" }; in a drawing linxiq:cover.png, in a card ![](cover.png).', additionalProperties: { type: 'string' } },
  data: { description: 'Data for a drawing (linxiq.onData gets it). With the id alone: only the data changes, nothing is drawn anew.' },
  steps: { type: 'array', minItems: 1, maxItems: 30, description: 'A lesson: [{ on: "导出", say: "点这里" }, …].', items: { type: 'object', additionalProperties: false, properties: { on: { type: 'string', maxLength: 200 }, role: { type: 'string', maxLength: 60 }, say: { type: 'string', maxLength: 120 }, near: place }, required: ['on', 'say'] } },
  live: { type: 'string', maxLength: 120, description: 'Another computer of the account: its picture, kept current.' },
  gadget: { type: 'string', maxLength: 40, description: 'A small tool that is pinned, by its name; with close: true one of yours is pinned no longer.' },
  keep: { description: '"pin": it is a small tool worth keeping, under its id; "board": on the canvas only, not on the screen; a number: gone after so many seconds.', anyOf: [{ type: 'string', enum: ['pin', 'board'] }, { type: 'number', minimum: 1, maximum: 86_400 }] },
  moves: { type: 'number', minimum: 0, maximum: 600, description: 'Seconds a drawing may move by itself (default 30; then it stands still until it is pressed). 0: for as long as it is there; only for something the person watches.' },
  wait: { type: 'number', minimum: 0, maximum: WAIT_MAX_S, description: 'Seconds to wait for the person\'s answer.' },
  look: { type: 'boolean', description: 'true: a picture of how it came out (a drawing\'s first picture always comes).' },
  close: { type: 'boolean', description: 'With id: take it back.' },
}
export const LINK_CANVAS = {
  description: [
    'Draw on the person\'s screen. The whole screen is a canvas: say one sentence, mark places in their apps, put up a card, or draw anything a web page can draw, without a frame. Use it for: work that is finished (what, and where it is), a choice you need, something that went wrong, showing how or where to do something; and whatever they ask you to draw or show. Not for progress or chatter.',
    'Shortest first. { "text": "两张封面都画好了，用哪张？", "buttons": ["第一张", "第二张"], "wait": 300 } · { "near": "封面.fig", "draw": ["圈 “标题” 标题再大一号", "指 “导出” 改完从这里导出"] } · { "card": "## 标题越小，点的人越少\\n| 期数 | 点击率 |\\n|---|---|\\n| 第三集 | 3.9% |\\n\\n[ ] 顺手把第四集也改了", "buttons": ["照这样改", "先不动"] } · { "free": "<canvas id=c></canvas><script>…</script>", "size": [320, 340], "at": "右下" }.',
    'free: HTML, transparent where you draw nothing; the mouse goes through everywhere but buttons, inputs, links and elements with data-hit (data-keys when it wants the keyboard). Libraries are there, no network is: <script src="linxiq:three"> (THREE with OrbitControls, GLTFLoader), linxiq:d3, linxiq:echarts, linxiq:mermaid, linxiq:rough, linxiq:lottie; pictures and films through assets. In it: linxiq.answer(value) gives the person\'s choice back (only right after they pressed there, one answer a press), linxiq.onData(fn) gets data, linxiq.save(value) / linxiq.load() keep its state, await linxiq.file(name) reads an asset, linxiq.dark says whether the surroundings are dark. Colours that fit: var(--card) var(--ink) var(--quiet) var(--soft) var(--button) var(--from) var(--to). You get a picture of it and its script errors: look, and fix it before you go on.',
    'The answer comes with wait, or later with { id, wait }, or with your next call here. No answer is not a yes. Only the person can press anything here. They can also unfold the canvas, draw on it and speak to you: { "id": "person", "wait": 600 } waits for that. Leave to pay, publish or delete, and anything with a password, does not go this way: it goes through linxiq\'s own.',
    'The same matter keeps its id, so it changes instead of a second one appearing; close: true takes back what no longer matters. Call it with nothing to see what of yours is up and what was answered.',
  ].join(' '),
  inputSchema: { type: 'object', additionalProperties: false, properties: PROPERTIES },
}

/** One plain line or text of at most `most` characters: control, direction and invisible characters out, ends trimmed. */
const JOINER = String.fromCodePoint(0x200d)
const plain = (value, most, lines = false) => [...String(value ?? '').replace(/\r\n?|[\p{Zl}\p{Zp}]/gu, '\n').replace(/\t/g, ' ')
  .replace(/[\p{Cf}\u007f-\u009f]/gu, c => c === JOINER ? c : '').replace(lines ? /[\u0000-\u0009\u000b-\u001f]/g : /[\u0000-\u001f]+/g, lines ? '' : ' ').trim()].slice(0, most).join('')
const readable = text => /[\p{L}\p{N}\p{P}\p{S}]/u.test(text)
const SECRET = /密码|口令|验证码|password|passcode|verification code|\bOTP\b/i

/** A card's words, buttons and line of input as they may be shown; throws with the reason. */
export function noteOf({ text, buttons, ask }, { most = LIMITS.text, longer = 'say it shorter, or use card' } = {}) {
  const note = text === undefined ? {} : { text: plain(text, most + 1, true).replace(/\n{3,}/g, '\n\n') }
  if (text !== undefined && !readable(note.text)) throw new Error('text: what should it say?')
  if (text !== undefined && [...note.text].length > most) throw new Error(`text: at most ${most} characters; ${longer}`)
  if (buttons !== undefined) {
    if (!Array.isArray(buttons) || buttons.length > 3) throw new Error('buttons: up to three')
    note.buttons = buttons.map(name => plain(name, LIMITS.button + 1))
    if (note.buttons.some(name => [...name].length > LIMITS.button)) throw new Error(`buttons: at most ${LIMITS.button} characters each; the rest belongs in the text`)
    if (note.buttons.some(name => !readable(name)) || new Set(note.buttons).size !== note.buttons.length) throw new Error('buttons: each needs words of its own')
    if (!note.buttons.length) delete note.buttons
  }
  if (ask !== undefined) {
    note.ask = plain(ask, LIMITS.ask)
    if (SECRET.test(note.ask) || SECRET.test(note.text ?? '')) throw new Error('ask: nothing here asks for a password or a code; let the person sign in themselves (handoff)')
  }
  return note
}

const html = text => String(text).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
/** Words and buttons under a drawing, in it. */
const below = ({ text, buttons }) => !text && !buttons ? '' : `
<div style="width:max-content;max-width:100%;margin-top:12px;padding:12px 16px;border-radius:18px;background:var(--card);color:var(--ink);box-shadow:0 6px 24px rgba(27,42,74,.2)">${text ? `<div style="white-space:pre-wrap">${html(text)}</div>` : ''}${buttons ? `<div style="display:flex;gap:8px;${text ? 'margin-top:10px' : ''}">${buttons.map((name, at) => `<button onclick="linxiq.answer({__button:this.textContent})" style="padding:6px 16px;border-radius:11px;font-weight:600;${at ? 'background:var(--soft)' : 'background:var(--button);color:#fff'}">${html(name)}</button>`).join('')}</div>` : ''}</div>`

/**
 * @param {{ pages: ReturnType<typeof import('./company/pages.js').createPages>, folder?: string, before?: string,
 *   locate?: (op: object | undefined, point: object) => Promise<object | undefined>, names?: (window: object, name: string) => Promise<string[]>,
 *   colors?: (window: object, at: number[]) => Promise<{ ground?: string, ink?: string } | undefined>, picture?: (file: string, part?: number[]) => object | undefined,
 *   libraries?: (name: string) => string | undefined, assets?: ReturnType<typeof import('./canvas/assets.js').createAssets>,
 *   boards?: object, watch?: (device: string, owner: string, frame: (image: string) => void) => { stop: () => void, look: () => void }, deliver?: (item: object, said: string) => Promise<boolean>,
 *   refused?: (owner: string) => boolean, pinned?: (how: 'tool' | 'state') => void, log?: (line: string) => void, clock?: () => number, doneMs?: number, lookMs?: number }} options
 *   folder: where what is up, answers and gadgets are kept; before: the file notes were kept in until 0.10.23; locate: pointer.js;
 *   names: what a window has that reads like a name; colors: what stands at a place; picture: a PNG file, or a part of it, as an image for the
 *   Agent; libraries: a drawing library's file; watch: frames of another computer's screen, as far as `owner` may see it, and its window (look) when the
 *   person presses the picture; deliver: an answer to its Agent
 *   where it can be reached now; refused: the person does not want this Agent to draw here; pinned:
 *   a tool was pinned or unpinned, or only keeps something new
 */
export function createCanvas({ pages, folder, before, locate = async () => undefined, names = async () => [], colors = async () => undefined, picture = () => undefined, libraries = () => undefined,
  assets, boards, watch, deliver = async () => false, refused = () => false, pinned = () => {}, log = () => {}, clock = Date.now, doneMs = DONE_MS, lookMs = LOOK_MS }) {
  /** key → { key, id, owner, operator?, assistant?, from, part: card | free | steps | live, text?, html?, …, strokes?, at, state: waiting | open | answered, answer?, values?, told?, waiters, heard?, urgent?, turn } */
  const items = new Map()
  /** Answered cards still on the screen, saying so: key → the timer that takes them down. They have their place until then. */
  const leaving = new Map()
  /** What went in the last week, newest first, to be found again. */
  let recent = []
  let closing = false, turns = 0, saving, swept = 0
  /** Agents that wait for the person's next words, or for the answer to something of theirs on a board: { owner, of?, done }. */
  const listening = new Set()
  const file = folder && join(folder, 'items.json')
  const keyOf = (owner, id) => JSON.stringify([owner, id])
  const listed = (state, part) => [...items.values()].filter(item => item.state === state && (part === undefined || (part === 'card') === (item.part !== 'free')))
  const open = () => listed('open', 'card').filter(item => item.part).length + leaving.size
  const markOf = item => `mark:${item.key}`
  const asks = item => Boolean(item.buttons || item.ask !== undefined)
  /** It no longer says that it is answered: true when it did. */
  function settled(key) { clearTimeout(leaving.get(key)); return leaving.delete(key) }

  try {
    const from = file && existsSync(file) ? file : before && existsSync(before) ? before : undefined
    const kept = from ? JSON.parse(readFileSync(from, 'utf8')) : []
    recent = (kept.recent ?? []).filter(one => clock() - one.gone < KEEP_MS)
    for (const saved of Array.isArray(kept) ? kept : kept.items ?? []) {
      if (typeof saved?.owner !== 'string' || typeof saved.id !== 'string' || clock() - saved.at > 4 * KEEP_MS) continue
      const item = { part: 'card', ...saved, key: keyOf(saved.owner, saved.id), state: saved.answer ? 'answered' : 'waiting', waiters: new Set() }
      items.set(item.key, item)
    }
  } catch (error) { log(`canvas: ${error.message}`) }

  const kept = ({ owner, id, from, assistant, part, conversation, text, html, wide, buttons, ask, spot, free, size, data, saved, files, moves, pinned, at, answer, answeredAt, values, told }) =>
    ({ owner, id, from, assistant, part, conversation, text, html, wide, buttons, ask, spot, free, size, data, saved, files, moves, pinned, at, answer, answeredAt, values, told })
  function save() {
    clearTimeout(saving); saving = undefined
    if (!file) return
    for (const item of listed('answered')) if (clock() - item.answeredAt > KEEP_MS) items.delete(item.key)
    for (const item of listed('answered').sort((a, b) => b.answeredAt - a.answeredAt).slice(ANSWERS)) items.delete(item.key)
    // Strokes and lessons belong to their moment; a drawing comes back where it still waits for an answer or is pinned.
    const list = [...items.values()].filter(item => !item.heard && (item.part === 'card' || item.state === 'answered' || item.part === 'free' && (asks(item) || item.pinned || item.values?.length))).map(kept)
    try { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); writeFileAtomic(file, JSON.stringify({ items: list, recent }), 0o600) } catch (error) { log(`canvas: not saved (${error.message})`) }
    if (!assets || clock() - swept < SWEEP_MS) return
    swept = clock()
    assets.sweep(new Set([...boards?.files?.() ?? [], ...[...items.values(), ...recent, ...tools.names().map(tools.get)].flatMap(item => Object.values(item?.files ?? {})).map(path => basename(path))]), clock())
  }
  const soon = () => { saving ??= setTimeout(save, 1_000); saving.unref?.() }
  /** It is gone from the screen; a week long it can be found again. */
  function remember(item) {
    if (item.heard || !['card', 'free'].includes(item.part)) return
    recent = [{ ...kept(item), gone: clock() }, ...recent.filter(one => keyOf(one.owner, one.id) !== item.key)].slice(0, RECENT)
    while (recent.length > 1 && JSON.stringify(recent).length > 6 * 1024 * 1024) recent.pop()
  }

  // --- The windows -------------------------------------------------------------------------------------------------------

  const uses = (item, name) => (item.free ?? item.html ?? '').includes(name) || (name === 'echarts' && Boolean(item.html?.includes('class="chart"')))
  const files = item => ({ ...item.files, ...Object.fromEntries(LIBRARIES.filter(name => uses(item, name)).map(name => [name, libraries(name)]).filter(([, path]) => path)) })
  const color = item => { const { dot, dark } = agentLook(item.from, item.assistant); return [...dot, ...dark] }
  /** Puts it on the screen, or its new content. */
  async function show(item) {
    item.state = 'open'
    const common = { id: item.key, from: item.from, color: color(item), ...(item.seconds ? { seconds: item.seconds } : {}), heard: message => answered(item, message), closed: by => closed(item, by) }
    const line = item.part === 'free'
      ? { ...common, kind: 'free', html: item.free + below(item), files: files(item), ...(item.size ? { size: grown(item) } : {}), ...where(item), ms: (item.moves ?? MOVES_MS / 1000) * 1000,
        ...(item.data !== undefined ? { data: item.data } : {}), ...(item.saved !== undefined ? { state: item.saved } : {}), pinned: Boolean(item.pinned), ...(item.heard ? { pin: false } : {}),
        erred: list => { item.errors = list }, touched: line => void again(item, line) }
      : { ...common, kind: 'card', turn: item.turn, ...(item.html !== undefined ? { html: item.html, files: files(item) } : { text: item.text }), ...(item.wide ? { wide: true } : {}),
        ...(item.buttons ? { buttons: item.buttons } : {}), ...(item.ask !== undefined ? { ask: item.ask } : {}), ...where(item) }
    const shown = await pages.open(line).catch(error => { if (items.get(item.key) === item && item.state === 'open') item.state = 'waiting'; throw error })
    if (shown?.closed === 'stuck') throw new Error(item.part === 'free' ? 'the drawing does not answer (an endless loop?) and was taken down' : 'it did not come up')
    return shown
  }
  /** Puts it up as what it is: a lesson begins, another computer's picture starts to come. */
  async function bring(item, op) {
    if (item.part === 'steps') { item.state = 'open'; return void lesson(item, op).catch(error => log(`canvas: ${error.message}`)) }
    await show(item)
    if (item.part === 'live' && items.get(item.key) === item) Object.assign(item, watch?.(item.live, item.owner, frame => pages.send(item.key, { frame })))
  }
  const grown = item => Array.isArray(item.size) ? [item.size[0], item.size[1] + (item.text ? 48 : 0) + (item.buttons ? 64 : 0)] : item.size
  const where = item => ({ ...(item.near ? { near: item.near } : {}), ...(item.spot ? { spot: item.spot } : {}), ...(item.keep ? { keep: item.keep } : {}), ...(item.over ? { at: item.over } : {}), ...(item.beside ? { beside: item.beside } : {}), ...(item.window ? { window: item.window } : {}) })
  /** Those waiting come up as places get free: linxiq's urgent ones first, then in their order. A place beyond the five is
   *  kept for an urgent one, so that Agents' cards never stand before something that holds work up. */
  function advance() {
    if (closing) return
    const next = listed('waiting', 'card').sort((a, b) => Number(b.urgent ?? false) - Number(a.urgent ?? false) || a.at - b.at)
    while (next.length && open() < ON_SCREEN + Number(next[0].urgent ?? false)) bring(next.shift()).catch(error => log(`canvas: ${error.message}`))
    for (const item of listed('waiting', 'free').slice(0, Math.max(0, DRAWINGS - listed('open', 'free').length))) show(item).catch(error => log(`canvas: ${error.message}`))
  }

  // --- Answers -----------------------------------------------------------------------------------------------------------

  /** What goes on behind it ends: another computer's pictures, a lesson's next step. */
  function still(item) { const stop = item.stop; item.stop = undefined; stop?.() }
  function settle(item, outcome) { for (const done of [...item.waiters]) done(outcome) }
  const saidOf = answer => answer.button ?? answer.reply ?? (answer.value !== undefined ? JSON.stringify(answer.value) : '')
  /** To its Agent itself, where linxiq can reach it now; else it hears it with its next call. */
  function tell(item, answer) {
    if (item.heard || item.owner === 'linxiq') return Promise.resolve(false)
    return Promise.resolve(deliver(item, sentence(item, answer))).catch(error => { log(`canvas: ${error.message}`); return false })
  }
  /** The person's answer: to those who wait, else to its Agent, else kept for it. → whether somebody has it */
  async function finish(item, answer) {
    const waited = item.waiters.size > 0
    pages.close(markOf(item))
    still(item)
    remember(item)
    // Only told something, read and closed: nothing to keep.
    if (answer.closed && !waited && !item.heard && !asks(item) && !item.values?.some(one => !one.told)) { items.delete(item.key); save(); return false }
    Object.assign(item, { state: 'answered', answer, answeredAt: clock(), told: waited })
    if (item.heard) { items.delete(item.key); try { item.heard(answer) } catch (error) { log(`canvas: ${error.message}`) } }
    settle(item, answer)
    save()
    if (waited || answer.closed || !await tell(item, answer)) return waited
    item.told = true
    save()
    return true
  }
  function answered(item, message) {
    if (items.get(item.key) !== item || item.state !== 'open') return
    if (item.part === 'free') return drawn(item, message)
    // An answer to what the card said before it was changed is none to what it says now.
    if (message?.turn !== item.turn) return
    if (item.part === 'live' && message?.button === '__live') return item.look?.()
    const answer = typeof message?.button === 'string' && item.buttons?.includes(message.button) ? { button: message.button }
      : typeof message?.text === 'string' && item.ask !== undefined ? { reply: plain(message.text, 500) } : undefined
    if (!answer) return
    if (Array.isArray(message.ticks)) answer.ticks = message.ticks.slice(0, 100).map(Boolean)
    if (item.pressed?.(answer)) return
    const heard = Boolean(item.heard), waited = item.waiters.size > 0
    const said = saidOf(answer), short = [...said].length > SAID ? `${[...said].slice(0, SAID).join('')}…` : said
    const going = finish(item, answer)
    pages.send(item.key, { done: `已答：${short}${waited || heard ? '' : `。${item.from} 下次用灵栖时会看到`}` })
    void going.then(reached => { if (reached && !waited && !heard && leaving.has(item.key)) pages.send(item.key, { done: `已答：${short}。已经告诉 ${item.from}` }) })
    const timer = setTimeout(() => { leaving.delete(item.key); pages.close(item.key); advance() }, doneMs)
    timer.unref?.()
    leaving.set(item.key, timer)
  }
  /** What a drawing says: a choice, its state, whether it is pinned. It stays up. */
  function drawn(item, message) {
    if (typeof message?.state === 'string') { item.saved = message.state; pages.keep(item.key, { state: message.state }); if (item.pinned) tools.keep(item.pinned, message.state, clock()); return soon() }
    if (typeof message?.pin === 'boolean') { if (message.pin) pin(item); else unpin(item); return pages.send(item.key, { pinned: message.pin }) }
    let value
    try { value = JSON.parse(message?.value) } catch { return }
    if (typeof value?.__button === 'string' && item.buttons?.includes(value.__button)) {
      void finish(item, { button: value.__button })
      pages.close(item.key)
      return advance()
    }
    const waited = item.waiters.size > 0, answer = { value }
    item.values = [...(item.values ?? []).slice(-19), { value, at: clock(), told: waited }]
    settle(item, answer)
    soon()
    if (!waited) void tell(item, answer).then(reached => { if (reached) { item.values.at(-1).told = true; soon() } })
  }
  function closed(item, by) {
    if (item.state === 'answered' && settled(item.key)) return advance()
    if (items.get(item.key) !== item || item.state !== 'open') return
    // Nothing goes on for a card that is not there: no pictures of another computer, no next step.
    still(item)
    if (by === 'crash') { item.state = 'waiting'; return }
    if (by === 'person') void finish(item, { closed: true })
    else if (by !== 'host') {
      // It went by itself: its time was up, its window was closed, or it did not answer any more.
      const why = { time: 'its time was up', gone: 'the window it belonged to was closed', stuck: 'the drawing did not answer any more (an endless loop?) and was taken down' }[by]
      remember(item); pages.close(markOf(item)); settle(item, { gone: why ?? by })
      items.delete(item.key); save()
    }
    advance()
  }
  /** Taken back by its Agent or linxiq. */
  function withdraw(item) {
    items.delete(item.key)
    still(item)
    const up = settled(item.key) || item.state === 'open'
    if (up) { remember(item); pages.close(item.key) }
    pages.close(markOf(item))
    settle(item, { closed: true, by: 'agent' })
    save(); advance()
  }

  /** strokes: new ones come with it. */
  function add(content, strokes = false) {
    const key = keyOf(content.owner, content.id), was = items.get(key)
    let up = settled(key) || was?.state === 'open'
    // Another kind of window under this name: the old one goes.
    if (up && was && (was.part === 'free') !== (content.part === 'free')) { pages.close(key); up = false }
    was?.stop?.()
    // Its strokes were for what it said before.
    if (was?.strokesUp && !strokes) pages.close(markOf(was))
    const item = { key, at: clock(), turn: ++turns, waiters: new Set(), ...content, ...(was?.strokesUp ? { strokesUp: true } : {}) }
    // Changed while it is there: the same place on the screen, the same turn, the same ones waiting.
    if (was && was.state !== 'answered') Object.assign(item, { at: was.at, waiters: was.waiters, saved: content.saved ?? was.saved, pinned: content.pinned ?? was.pinned })
    item.state = up ? 'open' : 'waiting'
    items.set(key, item)
    return item
  }

  function waitFor(item, seconds, signal) {
    const fresh = item.values?.find(one => !one.told)
    if (fresh) { fresh.told = true; soon(); return Promise.resolve({ value: fresh.value }) }
    if (item.state === 'answered') { item.told = true; save(); return Promise.resolve(item.answer) }
    if (!(seconds > 0)) return Promise.resolve({ waiting: true })
    return new Promise(resolve => {
      const done = outcome => { clearTimeout(timer); signal?.removeEventListener('abort', gone); item.waiters.delete(done); resolve(outcome) }
      const gone = () => done({ cancelled: true })
      const timer = setTimeout(() => done({ timeout: true }), Math.min(seconds, WAIT_MAX_S) * 1000)
      item.waiters.add(done)
      signal?.addEventListener('abort', gone, { once: true })
      if (signal?.aborted) gone()
    })
  }

  // --- Places on the screen ------------------------------------------------------------------------------------------------

  /** Where `target` (a stroke's or a drawing's) is. → { at: rectangle, window, pid } or { problem }. */
  async function find(target, near, op) {
    const wanted = { ...target }
    if (!wanted.element_token && !Number.isSafeInteger(wanted.window_id)) {
      const window = await pages.find(near).catch(() => undefined)
      if (!window) return { problem: 'the window to draw in is not on the screen' }
      Object.assign(wanted, { pid: window.pid, window_id: window.window })
    } else if (Number.isSafeInteger(wanted.window_id) && !Number.isSafeInteger(wanted.pid)) wanted.pid = (await pages.find({ window: wanted.window_id }).catch(() => undefined))?.pid
    const { w, h, ...point } = wanted
    const at = await locate(op, point).catch(error => { log(`canvas: ${error.message}`) })
    if (!at) {
      if (!wanted.name && !wanted.element_token && Number.isFinite(wanted.x) && Number.isFinite(wanted.y)) {
        return { problem: 'no screenshot of that window yet for @x,y coordinates; read the window first (get_window_state) or name a control in quotes' }
      }
      const like = wanted.name ? await names({ pid: wanted.pid, window_id: wanted.window_id }, wanted.name).catch(() => []) : []
      return { problem: `${wanted.name ? `“${plain(wanted.name, 40)}”` : 'that place'} was not found in that window${like.length ? `; it has: ${like.map(name => plain(name, 40)).join('、')}` : wanted.name ? '; read the window and draw with @x,y,width,height of its screenshot' : ''}` }
    }
    // Two corners where a size in the screenshot's pixels is given; a bare point gets something to draw around.
    const far = w > 0 && h > 0 ? await locate(op, { ...point, x: point.x + w, y: point.y + h }).catch(() => undefined) : undefined
    const grow = at.w > 1 || far ? 0 : 12
    return { at: far ? [at.x, at.y, far.x - at.x, far.y - at.y] : [at.x - grow, at.y - grow, at.w + 2 * grow, at.h + 2 * grow], window: at.window ?? wanted.window_id, pid: wanted.pid }
  }
  /** The strokes as they are drawn, each where its place is now; what was not found keeps its turn. */
  async function strokes(list, near, op) {
    const drawn = [], missed = []
    let window
    for (const stroke of list) {
      const one = await find(stroke.target, near, op), two = stroke.to && !one.problem ? await find(stroke.to, near, op) : undefined
      const problem = one.problem ?? two?.problem
      if (problem) { missed.push(problem); drawn.push({ ...stroke, lost: true, at: stroke.at ?? [0, 0, 1, 1] }); continue }
      window ??= one.window
      const look = stroke.shape === 'replace' && !stroke.ground ? await colors({ pid: one.pid, window_id: one.window }, one.at).catch(() => undefined) : undefined
      drawn.push({ ...stroke, ...look, lost: false, at: one.at, ...(two ? { place: two.at } : {}) })
    }
    return { drawn, missed, window }
  }
  const strokeLine = (item, window, ms) => ({ id: markOf(item), kind: 'marks', color: color(item), ms, ...(window ? { window } : {}), ...(item.watch ? { watch: item.watch } : {}),
    marks: item.strokes.map(({ shape, at, place, label, n, ground, ink, lost }) => ({ shape, at, ...(place ? { to: place } : {}), ...(label ? shape === 'replace' ? { text: label } : { label } : {}), ...(n ? { n } : {}), ...(ground ? { ground } : {}), ...(ink ? { ink } : {}), ...(lost ? { lost: true } : {}) })),
    touched: line => void again(item, line), heard: message => { if (message?.hit) item.hit?.() },
    closed: () => { item.strokesUp = false; if (!item.part && items.get(item.key) === item) { items.delete(item.key); settle(item, { closed: true }) } } })
  const HUD = { key: 'linxiq-canvas' }
  /** The window strokes or a drawing are in was scrolled, resized or clicked in: they are looked up again. */
  async function again(item, { id, scrolled }) {
    if (items.get(item.key) !== item || item.looking) return
    item.looking = true
    try {
      if (id !== markOf(item)) {
        const found = item.on && await find(item.on, { window: item.window }, HUD)
        if (!found || found.problem || JSON.stringify(found.at) === JSON.stringify(item.beside)) return pages.sure(id)
        item.beside = found.at
        return await show(item)
      }
      // A bare place of a window that was scrolled points at something else now.
      const list = item.strokes.filter(stroke => !scrolled || [stroke.target, ...(stroke.to ? [stroke.to] : [])].every(target => target.name || target.role))
      if (!list.length) return pages.close(id)
      const { drawn } = await strokes(list, { window: item.strokesIn }, HUD)
      if (items.get(item.key) !== item || !item.strokesUp) return
      const same = drawn.length === item.strokes.length && drawn.every((stroke, at) => stroke.lost === Boolean(item.strokes[at].lost) && JSON.stringify(stroke.at) === JSON.stringify(item.strokes[at].at))
      // A cover that lost its place covers the whole window: rather too much than what should not be seen.
      for (const stroke of drawn) if (stroke.lost && stroke.shape === 'cover') { const window = await pages.find({ window: item.strokesIn }).catch(() => undefined); if (window) Object.assign(stroke, { lost: false, at: window.rect }) }
      if (same && !drawn.some(stroke => stroke.shape === 'cover')) return pages.sure(id)
      item.strokes = drawn
      await pages.open(strokeLine(item, item.strokesIn, Math.max(1000, item.strokesUntil - clock())))
    } catch (error) { log(`canvas: ${error.message}`); pages.sure(id) } finally { item.looking = false }
  }
  /** Draws an item's strokes. → what was missed, or throws when nothing of it can be drawn. */
  async function stroke(item, list, near, op, ms = STROKES_MS) {
    const { drawn, missed, window } = await strokes(list, near, op)
    if (drawn.every(one => one.lost)) { item.strokesUp = false; return { missed, none: true } }
    const others = [...items.values()].filter(one => one.strokesUp && one !== item).sort((a, b) => a.strokesUntil - b.strokesUntil)
    for (const one of others.slice(0, Math.max(0, others.length + 1 - STROKED))) pages.close(markOf(one))
    Object.assign(item, { strokes: drawn, strokesIn: window, strokesUntil: clock() + ms })
    item.strokesUp = true
    await pages.open(strokeLine(item, window, ms)).catch(error => { item.strokesUp = false; missed.push(error.message) })
    return { missed, window, none: !item.strokesUp }
  }

  // --- A lesson ----------------------------------------------------------------------------------------------------------

  /** One place after the other: lit, with its words; the next once the person has clicked there. */
  function lesson(item, op) {
    let at = -1, timer
    const over = answer => { clearTimeout(timer); item.stop = undefined; item.hit = undefined; pages.close(markOf(item)); if (items.get(item.key) === item && item.state === 'open') { void finish(item, answer); pages.close(item.key); advance() } }
    item.stop = () => { clearTimeout(timer); item.hit = undefined; pages.close(markOf(item)) }
    item.pressed = ({ button }) => { if (button === '跳过这步') void next(); else over({ step: at + 1, done: false, stopped: true }); return true }
    async function next() {
      clearTimeout(timer)
      if (++at >= item.steps.length) return over({ step: at, done: true })
      const step = item.steps[at], began = clock()
      item.text = `第 ${at + 1} 步，共 ${item.steps.length} 步\n${step.say}`
      item.buttons = at + 1 < item.steps.length ? ['跳过这步', '不学了'] : ['不学了']
      item.turn = ++turns
      await show(item).catch(error => log(`canvas: ${error.message}`))
      const near = step.near ? nearOf(step.near) : item.near
      const look = async () => {
        if (items.get(item.key) !== item || item.steps[at] !== step) return
        const found = await find({ name: step.on, ...(step.role ? { role: step.role } : {}) }, near, op ?? HUD)
        if (found.problem) {
          // The app may still be getting there.
          if (clock() - began > LOST_MS) return over({ step: at + 1, lost: true, why: found.problem })
          timer = setTimeout(() => void look(), 400); timer.unref?.(); return
        }
        item.watch = found.at
        item.hit = () => { item.watch = undefined; pages.close(markOf(item)); timer = setTimeout(() => void next(), 250); timer.unref?.() }
        const drew = await stroke(item, [{ shape: 'spotlight', target: { name: step.on, ...(step.role ? { role: step.role } : {}) }, label: step.say }], { window: found.window }, op ?? HUD)
        if (drew.none) { timer = setTimeout(() => void look(), 400); timer.unref?.() }
      }
      await look()
    }
    return next()
  }

  // --- Gadgets -------------------------------------------------------------------------------------------------------------

  const tools = createGadgets({ folder: folder && join(folder, 'gadgets'), changed: pinned, log, keep: async (name, data) => assets && (await assets.take({ [name]: `data:;base64,${data}` }))[name] })
  /** Pinned under its id, or what it was opened as; a name that is another Agent's tool stays that one's. */
  function pin(item) {
    const wanted = [...(item.pinned ?? plain(item.id, 40))], taken = name => { const tool = tools.get(name); return tool && tool.owner !== item.owner }
    let name = wanted.join('')
    for (let n = 2; taken(name); n++) name = `${wanted.slice(0, 34).join('')} ${n}`
    item.pinned = name
    try { tools.put(item.pinned, { ...kept({ ...item, answer: undefined, values: undefined }), at: clock() }) } catch (error) { log(`canvas: ${error.message}`) }
    soon()
  }
  function unpin(item) { if (item.pinned) tools.drop(item.pinned, clock()); item.pinned = undefined; soon() }

  // --- The person's own words, from the canvas they unfolded ------------------------------------------------------------------

  const spoken = ({ board, text, under, on, value, of }) => [`用户在画布“${board}”上${value !== undefined ? `对“${of ?? '你的东西'}”选了 ${JSON.stringify(value)}` : `对你说：${text || '（只画了几笔）'}`}`,
    under?.app ? `圈住的是 ${under.app} 里的${under.elements?.length ? `“${under.elements.join('、')}”` : '一块'}` : '', on?.length ? `画在这些上面：${on.map(one => one.id ?? one.text ?? one.name ?? one.kind).join('、')}` : ''].filter(Boolean).join('；')
  /** → { told: whether the Agent has it already, name } */
  async function said(owner, message) {
    const artist = artists().find(one => one.owner === owner), id = `said-${(++turns).toString(36)}${clock().toString(36).slice(-4)}`
    const item = { owner, id, from: artist?.from ?? 'Agent', assistant: artist?.assistant, conversation: artist?.conversation, part: 'said', text: message.text ?? message.board, at: clock(), key: keyOf(owner, id), state: 'answered', answeredAt: clock(), answer: message, told: false, waiters: new Set() }
    items.set(item.key, item)
    const waiter = [...listening].find(one => one.owner === owner && (one.of === undefined || message.value !== undefined && message.of === one.of))
    if (waiter) { item.told = true; waiter.done({ id, ...message }) }
    else item.told = await Promise.resolve(deliver(item, `${spoken(message)}${message.picture ? `。图和位置：link_canvas { "id": "${id}" }` : ''}`)).catch(error => { log(`canvas: ${error.message}`); return false })
    save()
    return { told: item.told, name: item.from }
  }
  /** What the person said to `owner` on a board (about `of`, where that is given): the first not told yet, else the next. */
  function spokenTo(owner, of, seconds, signal) {
    const heard = [...items.values()].find(item => item.owner === owner && item.part === 'said' && !item.told && (of === undefined || item.answer.value !== undefined && item.answer.of === of))
    if (heard) { heard.told = true; save(); return Promise.resolve({ id: heard.id, ...heard.answer }) }
    if (!(seconds > 0)) return Promise.resolve({ waiting: true })
    return new Promise(resolve => {
      const one = { owner, of, done: outcome => { clearTimeout(timer); listening.delete(one); signal?.removeEventListener('abort', gone); resolve(outcome) } }, gone = () => one.done({ cancelled: true })
      const timer = setTimeout(() => one.done({ timeout: true }), Math.min(seconds, WAIT_MAX_S) * 1000)
      for (const other of listening) if (other.owner === owner && other.of === of) other.done({ cancelled: true })
      listening.add(one); signal?.addEventListener('abort', gone, { once: true })
      if (signal?.aborted) gone()
    })
  }
  /** Who drew something lately, newest first: { owner, from, color, … } (whom the person's words go to). */
  function artists() {
    const all = [...items.values(), ...recent].filter(item => item.owner !== 'linxiq' && !item.heard).sort((a, b) => (b.gone ?? b.at) - (a.gone ?? a.at)), known = new Map()
    for (const { owner, from, assistant, operator, conversation } of all) if (!known.has(owner) && owner !== 'person') known.set(owner, { owner, from, assistant, operator, conversation, color: color({ from, assistant }) })
    return [...known.values()]
  }

  // --- The tool -----------------------------------------------------------------------------------------------------------

  const nearOf = near => typeof near === 'string' && near.trim() ? { name: plain(near, LIMITS.near) } : Number.isSafeInteger(near?.window_id) ? { window: near.window_id } : undefined
  const summary = item => ({ id: item.id, ...(item.part && item.part !== 'card' ? { kind: item.part } : {}), text: plain(item.text ?? (item.html ?? item.free ?? '').replace(/<(script|style)[\s\S]*?<\/\1>|<[^>]*>/g, ' ').replace(/\s+/g, ' '), 60) })
  const sentence = (item, answer) => item.part === 'said' ? `${spoken(answer)}${answer.picture ? `（图和位置：link_canvas { "id": "${item.id}" }）` : ''}` : `${item.part === 'free' ? '画' : '卡片'}“${plain(item.text ?? summary(item).text, 40) || item.id}”（${item.id}）${answer.closed ? '被关掉了，没有回答'
    : answer.done === true ? '的步骤都做完了' : answer.lost ? `停在第 ${answer.step} 步：${answer.why}` : answer.stopped ? `在第 ${answer.step} 步停下了` : `的回答：${saidOf(answer)}${answer.ticks ? `（勾选：${answer.ticks.map(on => on ? '是' : '否').join('、')}）` : ''}`}`

  async function call(args = {}, { caller, signal, op } = {}) {
    const owner = caller?.deviceId ?? 'local', images = [], reply = value => ({ text: JSON.stringify(value), ...(images.length ? { images } : {}) })
    if (refused(owner)) throw new Error('用户不让你在屏幕上画（他在灵栖托盘里关掉了），有话在对话里说')
    const given = args.id === undefined ? undefined : plain(args.id, LIMITS.id)
    const mine = () => [...items.values()].filter(item => item.owner === owner && !item.heard)
    const kinds = ['text', 'card', 'free', 'steps', 'live', 'gadget'].filter(name => args[name] !== undefined)
    if (!kinds.length && args.draw === undefined) {
      if (given === undefined) {
        if (args.close || args.wait !== undefined || args.data !== undefined) throw new Error('close, wait and data need the id')
        const told = mine().filter(item => item.state === 'answered'), chosen = mine().filter(item => item.state !== 'answered' && item.values?.some(one => !one.told))
        const value = { onScreen: mine().filter(item => item.state === 'open').map(summary), waitingForPlace: mine().filter(item => item.state === 'waiting').map(summary),
          answers: [...told.map(item => ({ ...summary(item), answer: item.answer.picture ? { ...item.answer, picture: `link_canvas { "id": "${item.id}" } shows it` } : item.answer })), ...chosen.flatMap(item => item.values.filter(one => !one.told).map(one => ({ ...summary(item), answer: { value: one.value } })))],
          ...(boards ? { boards: boards.names() } : {}), gadgets: tools.names() }
        for (const item of told) item.told = true
        for (const item of chosen) for (const one of item.values) one.told = true
        if (told.length || chosen.length) save()
        return reply(value)
      }
      if (given === 'person') {
        const { id: which = 'person', ...answer } = await spokenTo(owner, undefined, Number(args.wait), signal)
        return reply({ id: which, answer: pictured(answer, images) })
      }
      const item = items.get(keyOf(owner, given))
      if (!item && boards?.has?.(owner, given)) {
        if (args.close === true) { boards.take(owner, given); return reply({ id: given, closed: true }) }
        if (args.data !== undefined && !boards.feed(owner, given, dataOf(args.data))) throw new Error('data is for a drawing (free)')
        if (args.data !== undefined && !(args.wait > 0)) return reply({ id: given, changed: true })
        const { id: _said, ...answer } = await spokenTo(owner, given, Number(args.wait), signal)
        return reply({ id: given, onCanvas: true, answer })
      }
      if (!item) return reply({ id: given, unknown: true, hint: 'You have nothing with this id here (answers are kept for a week).' })
      if (args.close === true) { withdraw(item); return reply({ id: given, closed: true }) }
      if (args.data !== undefined) {
        if (item.part !== 'free') throw new Error('data is for a drawing (free)')
        item.data = dataOf(args.data)
        pages.keep(item.key, { data: item.data }); pages.send(item.key, { data: item.data }); soon()
        if (args.look) await seen(item, images)
        return reply({ id: given, shown: item.state === 'open', ...(item.errors ? { errors: item.errors } : {}), ...(args.wait > 0 ? { answer: await waitFor(item, Number(args.wait), signal) } : {}) })
      }
      if (args.look) await seen(item, images)
      return reply({ id: given, ...(item.state === 'open' ? { shown: true } : {}), ...(args.wait > 0 || !args.look || item.state === 'answered' || item.values?.some(one => !one.told) ? { answer: pictured(await waitFor(item, Number(args.wait) || 0, signal), images) } : {}), ...(item.saved !== undefined ? { state: JSON.parse(item.saved) } : {}) })
    }
    if (args.close === true && args.gadget !== undefined) {
      const name = plain(args.gadget, 40), tool = tools.get(name)
      if (tool && tool.owner !== owner) throw new Error('that tool is another Agent\'s: the person unpins it themselves')
      tools.drop(name, clock())
      for (const item of mine()) if (item.pinned === name) { item.pinned = undefined; withdraw(item) }
      return reply({ gadget: name, unpinned: Boolean(tool) })
    }
    if (args.close === true) throw new Error('close: true goes with the id only')
    const main = kinds.filter(name => name !== 'text')
    if (main.length > 1) throw new Error(`one of ${main.join(', ')} at a time`)

    let content, part = main[0] ?? (args.text !== undefined ? 'card' : undefined)
    const result = {}
    if (part === 'gadget') {
      const found = tools.get(plain(args.gadget, 40))
      if (!found) throw new Error(`there is no gadget “${plain(args.gadget, 40)}”${tools.names().length ? `; there are: ${tools.names().join('、')}` : ''}`)
      content = { ...found, part: 'free', pinned: found.name }
      for (const key of ['owner', 'at', 'id', 'name', 'told', 'from', 'assistant', 'conversation']) delete content[key]
      if (args.data !== undefined) content.data = dataOf(args.data)
      part = 'free'
    } else if (part === 'steps') content = { part, steps: args.steps.map(step => ({ on: plain(step.on, 200), say: plain(step.say, 120), ...(step.role ? { role: plain(step.role, 60) } : {}), ...(step.near ? { near: step.near } : {}) })), text: '…' }
    else if (part === 'live') content = { part, live: plain(args.live, 120), html: '<img id="live" alt="">', wide: true, ...noteOf({ buttons: args.buttons, ask: args.ask }) }
    else if (part) {
      const words = noteOf({ text: args.text, buttons: args.buttons, ask: args.ask })
      const taken = args.assets === undefined ? {} : await (assets ?? { take: () => { throw new Error('assets are not available here') } }).take(args.assets, signal, { files: caller?.files === true })
      const taboo = Object.keys(taken).find(name => LIBRARIES.includes(name))
      if (taboo) throw new Error(`assets: “${taboo}” is the name of a library here; call the file something else`)
      if (args.card !== undefined) {
        if (SECRET.test(args.ask ?? '')) throw new Error('ask: nothing here asks for a password or a code')
        if ([...args.card].length > LIMITS.card) throw new Error(`card: at most ${LIMITS.card} characters`)
        const card = cardOf(args.card), missing = card.names.filter(name => name !== 'echarts' && !Object.hasOwn(taken, name))
        if (missing.length) throw new Error(`card: ${missing.join(', ')} is not in assets`)
        content = { ...words, part: 'card', text: undefined, html: (words.text ? `<p>${html(words.text).replace(/\n/g, '<br>')}</p>` : '') + card.html, wide: card.wide, files: taken }
      } else if (args.free !== undefined) {
        if (args.ask !== undefined) throw new Error('ask: a drawing has its own input fields')
        if (Buffer.byteLength(args.free) > LIMITS.free) throw new Error('free: at most 1 MB; pictures and films belong in assets')
        if (/type\s*=\s*["']?password/i.test(args.free)) throw new Error('free: nothing here asks for a password')
        content = { ...words, part: 'free', free: args.free, files: taken, ...(args.data !== undefined ? { data: dataOf(args.data) } : {}), ...(args.size !== undefined ? { size: sizeOf(args.size) } : {}), ...(args.moves !== undefined ? { moves: args.moves } : {}) }
      } else content = { ...words, part: 'card' }
    } else if (args.buttons !== undefined || args.ask !== undefined) throw new Error('buttons and ask need words: text, card or free')

    const id = given || `${part === 'free' ? 'drawing' : part ?? 'marks'}-${Math.random().toString(36).slice(2, 8)}`
    result.id = id
    // An Agent's device is called after its computer and its kind (“studio-claude-code”) until the person gives it a name.
    const kind = plain(caller?.assistant ?? op?.assistant, 40), slug = text => String(text ?? '').toLowerCase().replace(/[^a-z\d]+/g, '-')
    const called = slug(kind).length > 2 && slug(caller?.name).endsWith(slug(kind)) ? kind : plain(caller?.name, 40) || 'Agent', from = /^\s*(?:灵栖|linxiq)/i.test(called) ? `Agent“${called}”` : called
    const about = { owner, id, operator: op?.key, from, assistant: caller?.assistant ?? op?.assistant, conversation: op?.conversationId }
    // On a canvas only: kept there, nothing on the screen.
    const board = args.keep === 'board' ? { board: typeof args.at?.board === 'string' ? args.at.board : undefined, ...(typeof args.at === 'object' ? args.at : {}) } : typeof args.at?.board === 'string' ? args.at : undefined
    if (board) {
      if (!boards) throw new Error('canvases are not available here')
      if (!content || !['card', 'free'].includes(part)) throw new Error('on a canvas go text, card and free')
      Object.assign(result, await boards.put({ ...about, ...content, color: color(about) }, board))
      if (Number(args.wait) > 0) { const { id: _said, ...answer } = await spokenTo(owner, id, Number(args.wait), signal); result.answer = answer }
      return reply(result)
    }
    let near = nearOf(args.near)
    // Said, not guessed: the person may have closed that window, and the one in front is another.
    let astray = Boolean(near) && !await pages.find(near).catch(() => undefined)
    if (args.draw !== undefined && astray) { if (!content) throw new Error('near: that window is not on the screen') }
    const spot = typeof args.at === 'string' ? SPOTS[args.at.replace(/^屏幕/, '').trim()] : undefined
    if (typeof args.at === 'string' && !spot) throw new Error(`at: one of ${Object.keys(SPOTS).slice(0, 9).join(' ')}, or { on } or { x, y }`)
    const exact = args.at && typeof args.at === 'object' ? args.at : undefined
    let at
    if (exact) {
      if (!content) throw new Error('at: strokes have their places in draw')
      const target = typeof exact.on === 'string' ? { name: plain(exact.on, 200) } : Number.isFinite(exact.x) && Number.isFinite(exact.y) ? { x: exact.x, y: exact.y } : undefined
      if (!target) throw new Error('at: { on: "a control\'s name" } or { x, y }')
      at = await find(target, near, op)
      if (at.problem) { result.at = at.problem; at = undefined } else if (target.name) Object.assign(content, { beside: at.at, window: at.window, on: target })
      else if (part === 'free') Object.assign(content, { over: [at.at[0] + 12, at.at[1] + 12, 0, 0], window: at.window })
      else Object.assign(content, { near: { rect: at.at } })
    }
    let strokeList
    if (args.draw !== undefined) {
      strokeList = strokesOf(args.draw)
      if (astray) { result.missed = ['near: that window is not on the screen, so nothing is drawn in it']; strokeList = undefined }
    }
    signal?.throwIfAborted()
    let item
    if (content) {
      if (astray) { near = undefined; result.near = 'that window is not on the screen: it goes beside the one in front' }
      const was = items.get(keyOf(owner, id))
      if (!was && content.part !== 'free' && mine().filter(one => one.state === 'waiting').length >= QUEUED) throw new Error(`${QUEUED} of yours already wait for a place on the screen: change or close one of them by its id`)
      if (content.part === 'free' && was?.part !== 'free') {
        const up = listed('open', 'free')
        if (up.filter(one => one.owner === owner).length >= DRAWINGS / 2 || up.length >= DRAWINGS) throw new Error(`${up.length} drawings are on the screen already: change one by its id, close one (${up.filter(one => one.owner === owner).map(one => one.id).join(', ') || 'none is yours'}), or put it on a canvas (keep: "board")`)
      }
      item = add({ ...about, ...content, ...(near && !content.near ? { near } : {}), ...(spot ? { spot } : {}), ...(typeof args.keep === 'number' ? { seconds: args.keep } : {}) }, Boolean(strokeList))
      if (args.keep === 'pin' && part === 'free') { item.pinned = undefined; pin(item); if (item.pinned !== id) result.pinned = item.pinned }
    } else if (strokeList) { item = { ...about, key: keyOf(owner, id), at: clock(), waiters: new Set(), state: 'open' }; const was = items.get(item.key); if (was?.part) item = was; else items.set(item.key, item) }

    // First the strokes' places, so that the card keeps off them; drawn once the card is there.
    if (strokeList) {
      const drew = await stroke(item, strokeList, near ?? (item.window ? { window: item.window } : undefined), op, typeof args.keep === 'number' ? args.keep * 1000 : args.ms ?? STROKES_MS)
      if (drew.missed.length) result.missed = drew.missed
      if (drew.none) pages.close(markOf(item))
      if (drew.none && !content) { if (!item.part) items.delete(item.key); throw new Error(`nothing is drawn: ${drew.missed.join('; ')}`) }
      if (!drew.none) {
        result.drawn = item.strokes.filter(one => !one.lost).length
        item.keep = item.strokes.filter(one => !one.lost).map(one => one.at)
        if (!item.near && drew.window) item.near = { window: drew.window }
      }
    }
    if (content) {
      const card = item.part !== 'free'
      if (item.state === 'open' || !card || open() < ON_SCREEN) {
        try {
          await bring(item, op)
          if (item.state === 'open') result.shown = true
        } catch (error) { if (items.get(item.key) === item) { items.delete(item.key); settle(item, { cancelled: true }) } save(); throw error }
      } else {
        pages.close(markOf(item)); delete result.drawn
        Object.assign(result, { shown: false, waitingForPlace: true, hint: `${ON_SCREEN} cards are on the screen; this one comes up when one of them goes` })
      }
      save()
      // How it came out: an Agent that has seen its drawing hands in a better one.
      if (result.shown && (args.look || part === 'free')) { await seen(item, images); if (item.errors?.length) result.errors = item.errors }
    } else if (args.look) await seen(item, images)
    if (Number(args.wait) > 0) result.answer = await waitFor(item, Number(args.wait), signal)
    else if (content && (asks(item) || /linxiq\.answer/.test(item.free ?? ''))) result.hint ??= `The answer: { "id": "${id}", "wait": 600 }, now or later`
    return reply(result)
  }
  const dataOf = data => { const text = JSON.stringify(data); if (text === undefined || text.length > LIMITS.data) throw new Error(`data: JSON of at most ${LIMITS.data / 1024} KB`); return data }
  const sizeOf = size => { if (size === 'screen' || size === 'all') return size; if (!Array.isArray(size) || size.length !== 2 || !size.every(one => Number.isFinite(one) && one >= 16 && one <= 8000)) throw new Error('size: [width, height], "screen" or "all"'); return size.map(Math.round) }
  /** An answer with a picture of the person's: the picture goes along, not where it lies. */
  function pictured(answer, images) {
    if (!answer?.picture) return answer
    const { picture: shot, ...rest } = answer
    try { const image = picture(shot.path, shot.part); if (image) images.push(image) } catch (error) { log(`canvas: ${error.message}`) }
    return rest
  }
  async function seen(item, images) {
    // Another computer's screen is looked at on that computer, not here.
    if (item.state !== 'open' || item.part === 'live') return
    await new Promise(resolve => setTimeout(resolve, lookMs))
    const path = await pages.picture(item.part ? item.key : markOf(item)).catch(() => undefined)
    if (!path) return
    try { const image = picture(path); if (image) images.push(image) } catch (error) { log(`canvas: ${error.message}`) } finally { rmSync(path, { force: true }) }
  }

  return {
    /** The link_canvas tool: caller { deviceId, name, assistant? } of the controller, op its operator (pointer.js). */
    call,
    /** link_note as it was until 0.10.23, for Agents whose linxiq is older: { text, near, buttons, ask, id, point, wait, close } → its answers. */
    async note(args = {}, options = {}) {
      const { point, ...rest } = args
      const spelled = typeof point === 'string' ? { name: point } : point
      const answer = await call({ ...rest, ...(spelled ? { draw: [{ ...spelled, shape: spelled.shape === 'circle' ? 'circle' : 'point', on: spelled.name ? { ...spelled } : undefined, label: spelled.label }], ms: Math.min(Math.max(Number(spelled.seconds) || 8, 1), 30) * 1000 } : {}) }, options)
      const { answer: said, missed, drawn, ...value } = JSON.parse(answer.text)
      return { ...answer, text: JSON.stringify({ ...value, ...said, ...(spelled ? { pointing: drawn ? true : missed?.[0] ?? 'not yet: nothing is pointed at while the note waits for a place' } : {}), ...(value.answers ? { answers: value.answers.map(({ answer, ...one }) => ({ ...one, ...answer })) } : {}) }) }
    },
    /**
     * A card of linxiq itself: { id, from, text, buttons?, ask?, near?, urgent? }; heard({ button } | { reply } | { closed })
     * once. → take(): takes it back. The same id changes the one there.
     */
    put({ id, from = '灵栖', near, urgent = false, heard, ...content }) {
      const item = add({ owner: 'linxiq', id, part: 'card', from: plain(from, 40), ...noteOf(content), ...(near ? { near } : {}), urgent, heard: heard ?? (() => {}) })
      if (item.state === 'open') show(item).catch(error => log(`canvas: ${error.message}`)); else advance()
      return () => { if (items.get(item.key) === item) withdraw(item) }
    },
    /** A line for an Agent's next call here: answers nobody has told it. */
    news(op) {
      const owner = op?.deviceId ?? 'local'
      if (!op) return undefined
      const own = item => item.owner === owner && (!item.operator || item.operator === op.key || clock() - (item.answeredAt ?? item.values?.at(-1)?.at ?? 0) > OTHERS_MS)
      const said = []
      for (const item of items.values()) {
        if (!own(item)) continue
        for (const one of item.values ?? []) if (!one.told) { one.told = true; said.push(sentence(item, { value: one.value })) }
        if (item.state === 'answered' && !item.told) { item.told = true; said.push(sentence(item, item.answer)) }
      }
      if (!said.length) return undefined
      save()
      return said.join('；')
    },
    /** The person's desktop is there (linxiq started, they signed in): what was kept comes back. */
    ready: advance,
    count: () => [...items.values()].filter(item => item.state !== 'answered' && (item.part || item.strokesUp)).length,
    /** What Esc would take down. */
    drawn: () => [...items.values()].filter(item => item.state === 'open' && (item.strokesUp || item.part === 'steps' || item.part === 'free' && !item.pinned && !asks(item))).length,
    /** Esc: strokes and drawings go, cards and pinned tools stay. → how many went */
    clear() {
      let gone = 0
      for (const item of [...items.values()]) {
        if (item.strokesUp && item.part !== 'steps') { gone++; pages.close(markOf(item)) }
        if (item.part === 'free' && item.state === 'open' && !item.pinned && !asks(item)) { gone++; void finish(item, { closed: true }); pages.close(item.key) }
        if (item.part === 'steps' && item.state === 'open') { gone++; item.pressed?.({ button: '不学了' }) }
      }
      return gone
    },
    /** The tray's 全部收起: as if the person closed each. */
    closeAll() {
      const all = [...items.values()].filter(item => item.state !== 'answered')
      for (const item of all) { const shown = item.state === 'open'; if (item.part === 'steps') still(item); if (!item.part) { pages.close(markOf(item)); items.delete(item.key); continue } void finish(item, { closed: true }); if (shown) pages.close(item.key) }
      return { closed: all.length }
    },
    artists, said,
    recent: () => recent.map(one => ({ ...summary(one), from: one.from, gone: one.gone, owner: one.owner, part: one.part })),
    /** The person takes something back from 最近, or opens a pinned tool. */
    restore({ owner, id, gadget: name }) {
      const found = name ? tools.get(name) : recent.find(one => one.owner === owner && one.id === id)
      if (!found) return false
      const item = add({ ...kept(found), ...(name ? { owner: found.owner ?? 'person', id: found.id ?? name, pinned: name } : {}), answer: undefined, values: undefined, part: name ? 'free' : found.part })
      recent = recent.filter(one => one !== found)
      show(item).catch(error => log(`canvas: ${error.message}`))
      save()
      return true
    },
    gadgets: tools,
    close() { closing = true; if (saving) save(); for (const item of items.values()) { still(item); settle(item, { cancelled: true }) } },
  }
}
