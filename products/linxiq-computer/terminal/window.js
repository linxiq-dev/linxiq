/**
 * The terminal window (docs: 灵栖下一版总方案 四): shells on the account's other computers, a tab each, over the same
 * encrypted links as everything else (link.terminal, host.js there). The page (ui/) only draws; what is typed and shown
 * goes through here, with what has to outlive a broken connection: up to where the page has it, and what was typed and not
 * yet heard of there.
 *
 *   page → linxiq   { ready } (for linxiq-pages, which keeps it) | { hello } (a page that shows nothing yet) | { new: deviceId } | { again: tab } | { size: tab, cols, rows } | { type: tab, text } | { seen: tab, at } |
 *                   { close: tab, sure? } | { closeAll: true } | { focus }, and { closing } from the window itself
 *   linxiq → page   { tabs: [{ tab, deviceId, name, state, text?, way? }], show? } | { out: tab, data } | { clear: tab, missed } | { busy: tab, name, all? } | { deaf }
 *   state           opening (text: what it waits for) | open | away (the connection broke; it is being made again) | over | failed
 */
import { dirname, join } from 'node:path'
import { KEEP_MS } from './host.js'

const ID = 'terminal'
/** The window's page beside the runtime (build.mjs builds it). */
export const terminalPage = () => join(dirname(process.argv[1] ?? '.'), 'terminal', 'ui', 'index.html')
const PIPELINED = 64 * 1024
const WAITS = [300, 1000, 2000, 4000, 8000]
/** What may be put right by connecting anew. */
const BROKEN = /^(?:TRANSPORT_CLOSED|CLIENT_CLOSED|CONNECTION_CLOSED|RPC_TIMEOUT|TIMEOUT|OFFLINE|CONNECTION_LOST|FAILED)$|closed|timed out|not connected|disconnect/i
const OLD = new Set(['METHOD_NOT_FOUND', 'UNSUPPORTED_METHOD'])
const HAN = /\p{Script=Han}/u
const WAY = { LAN: '直连', P2P: '直连', TURN: '经服务器转发', Relay: '经服务器转发' }

/**
 * @param {{ pages: object, file: () => string, log?: (line: string) => void, now?: () => number, wait?: (ms: number) => Promise<void>,
 *   link: { find(deviceId: string): Promise<{ deviceId: string, name: string, online: boolean }>, connect(deviceId: string): Promise<{ client: object }>,
 *     allow?(deviceId: string, waitMs: number): Promise<object> } }} options   allow: asks the person at a computer one helps for a terminal (link.assist ask)
 */
export function createTerminalWindow({ pages, file, link, log = () => {}, now = Date.now, wait = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const tabs = new Map()
  /** Connections heard already: what comes over one is for the tabs on it. */
  const heard = new WeakSet()
  let early = []
  let count = 0, deaf = false, focus = false

  const tell = message => pages.send(ID, message)
  const draw = show => tell({ tabs: [...tabs.values()].map(({ tab, deviceId, name, state, text, way }) => ({ tab, deviceId, name, state, ...(text ? { text } : {}), ...(way ? { way } : {}) })), ...(show ? { show } : {}) })
  const set = (tab, state, text) => { Object.assign(tab, { state, text }); draw() }
  const ask = (tab, op, params = {}, timeoutMs = 15_000) => tab.remote.client.rpc('link.terminal', { op, id: tab.id, key: tab.key, ...params }, undefined, { timeoutMs })

  function words(error, name) {
    if (OLD.has(error?.code)) return `${name} 上的灵栖还没有终端，更新那台电脑上的灵栖就有了`
    if (HAN.test(error?.message ?? '')) return error.message
    log(`terminal: ${error?.code ?? ''} ${error?.message}`)
    return `没能连上 ${name}，再试一次`
  }

  async function connected(tab) {
    const remote = await link.connect(tab.deviceId)
    if (!heard.has(remote.client)) {
      heard.add(remote.client)
      remote.client.onEvent(({ event, data }) => {
        if (event !== 'link.terminal') return
        const own = [...tabs.values()].find(tab => tab.id === data?.id && tab.remote?.client === remote.client)
        if (own) return shown(own, data)
        // What a shell shows first may be here before the answer that says which terminal it is.
        if ([...tabs.values()].some(tab => tab.state === 'opening') && early.length < 200) early.push(data)
      })
      remote.client.onClose(() => { for (const own of tabs.values()) if (own.remote?.client === remote.client) away(own) })
    }
    tab.remote = remote
    try { tab.way = WAY[remote.client.getStats?.().mode] } catch { /* not known */ }
  }
  /** Something the terminal shows, in its place: the same once more is left out. */
  function shown(tab, { at, data, over }) {
    if (data !== undefined) {
      const bytes = Buffer.from(data, 'base64')
      if (at + bytes.length <= tab.at) return
      // Something before it did not come: from there again.
      if (at > tab.at) return void fetch(tab)
      const fresh = at < tab.at ? bytes.subarray(tab.at - at) : bytes
      tab.at = at + bytes.length
      tell({ out: tab.tab, at: tab.at, data: fresh === bytes ? data : fresh.toString('base64') })
    }
    if (over) set(tab, 'over', over.ended ? '那台电脑结束了这个终端' : over.exit ? `已退出（${over.exit}）` : '已退出')
  }

  /** Once for a gap: what is on its way meanwhile comes again with it. */
  async function fetch(tab) {
    if (tab.fetching || tab.state !== 'open') return
    tab.fetching = true
    try {
      const back = await ask(tab, 'attach', { from: tab.at })
      if (back.missed) { tab.at = back.from; tell({ clear: tab.tab, missed: back.missed }); redraw(tab) }
      tab.acked = back.from
    } catch (error) { log(`terminal: ${error?.code ?? ''} ${error?.message}`) } finally { tab.fetching = false }
  }
  async function open(tab) {
    set(tab, 'opening')
    try {
      await connected(tab)
      const made = await tab.remote.client.rpc('link.terminal', { op: 'open', cols: tab.cols, rows: tab.rows }, undefined, { timeoutMs: 30_000 })
      if (!tabs.has(tab.tab)) { void tab.remote.client.rpc('link.terminal', { op: 'close', id: made.id, key: made.key }, undefined, { timeoutMs: 5000 }).catch(() => {}); return }
      Object.assign(tab, { id: made.id, key: made.key, at: 0, acked: 0, n: 0, typed: 0, sent: [], size: `${tab.cols}x${tab.rows}` })
      set(tab, 'open')
      const first = early.filter(data => data.id === tab.id)
      early = early.filter(data => data.id !== tab.id)
      for (const data of first) shown(tab, data)
      if (tab.size !== `${tab.cols}x${tab.rows}`) sized(tab)
      flush(tab)
    } catch (error) {
      if (!tabs.has(tab.tab)) return
      const asked = error?.code === 'PERMISSION_DENIED' && link.allow ? await allowed(tab) : undefined
      if (!tabs.has(tab.tab)) return
      if (asked === true) return open(tab)
      set(tab, 'failed', asked ?? words(error, tab.name))
    }
  }
  /** Somebody this computer helps allows a terminal when asked: waits for what they say. → true, or why not, or nothing where it is not theirs to say */
  async function allowed(tab) {
    set(tab, 'opening', `已经请 ${tab.name} 那边的人允许，等他点一下“允许”…`)
    for (;;) {
      let said
      try { said = await link.allow(tab.deviceId, 50_000) } catch { return undefined }
      if (said?.granted) return true
      if (said?.refused) return `${tab.name} 那边的人没有允许打开终端`
      if (said?.unsupported) return `服务器还不能当场加终端。请对方打开灵栖的“远程协助”，勾上“终端”，再发一次新的临时密码`
      if (said?.view) return '这次协助只能看，不能打开终端'
      if (!said?.waiting || !tabs.has(tab.tab)) return undefined
    }
  }
  /** The connection broke: the shell goes on over there; back to it, for as long as it is kept. */
  async function away(tab) {
    if (tab.state !== 'open') return
    set(tab, 'away')
    const until = now() + KEEP_MS
    for (let tries = 0; tabs.has(tab.tab) && tab.state === 'away'; tries++) {
      await wait(WAITS[Math.min(tries, WAITS.length - 1)])
      if (!tabs.has(tab.tab)) return
      try {
        await connected(tab)
        const back = await ask(tab, 'attach', { from: tab.at })
        if (back.missed) { tab.at = back.from; tell({ clear: tab.tab, missed: back.missed }) }
        tab.acked = back.from
        tab.sent = tab.sent.filter(item => item.n > back.typed)
        set(tab, 'open')
        if (back.missed) redraw(tab); else sized(tab)
        for (const item of tab.sent) typed(tab, item)
        flush(tab)
        return
      } catch (error) {
        if (error?.code === 'TERMINAL_GONE') return set(tab, 'over', '断开太久，那边的终端已经结束了')
        if (error?.code && !BROKEN.test(error.code) && !BROKEN.test(error.message ?? '')) log(`terminal: ${error.code} ${error.message}`)
        if (now() > until) return set(tab, 'over', '一直没能连回去，那边的终端已经结束了')
      }
    }
  }
  const sized = tab => { tab.size = `${tab.cols}x${tab.rows}`; void ask(tab, 'resize', { cols: tab.cols, rows: tab.rows }).catch(() => {}) }
  /** A full-screen program draws itself anew when its window changes size. */
  function redraw(tab) { void ask(tab, 'resize', { cols: tab.cols, rows: Math.max(1, tab.rows - 1) }).then(() => sized(tab)).catch(() => {}) }

  function typed(tab, item) {
    ask(tab, 'input', { n: item.n, text: item.text }).then(({ typed: upTo }) => {
      tab.typed = Math.max(tab.typed, upTo)
      tab.sent = tab.sent.filter(other => other.n > tab.typed)
      flush(tab)
    }, error => { if (error?.code === 'TERMINAL_GONE' && tab.state === 'open') set(tab, 'over', error.message) })
  }
  /** Goes on its way at once; with much of it (a long paste) not yet heard of there, the rest waits. */
  function flush(tab) {
    while (tab.state === 'open' && tab.waiting && tab.sent.reduce((sum, item) => sum + item.text.length, 0) < PIPELINED) {
      let cut = Math.min(tab.waiting.length, 16 * 1024)
      // Not through the middle of a character of two halves.
      if (cut < tab.waiting.length && /[\uD800-\uDBFF]/.test(tab.waiting[cut - 1])) cut--
      const item = { n: ++tab.n, text: tab.waiting.slice(0, cut) }
      tab.waiting = tab.waiting.slice(cut)
      tab.sent.push(item)
      typed(tab, item)
    }
  }
  function seen(tab, at) {
    if (!(at > tab.acked) || tab.state !== 'open') return
    clearTimeout(tab.acking)
    const say = () => { tab.acked = at; void ask(tab, 'ack', { at }).catch(() => {}) }
    if (at - tab.acked > 64 * 1024) say(); else { tab.acking = setTimeout(say, 500); tab.acking.unref?.() }
  }
  function drop(tab) {
    tabs.delete(tab.tab); clearTimeout(tab.acking)
    if (tab.id && (tab.state === 'open' || tab.state === 'away')) void ask(tab, 'close', {}, 5000).catch(() => {})
  }
  async function close(tab, sure) {
    if (!sure && tab.state === 'open') {
      const { name } = await ask(tab, 'busy', {}, 8000).catch(() => ({ name: null }))
      if (name && tabs.has(tab.tab)) return tell({ busy: tab.tab, name })
    }
    drop(tab)
    if (tabs.size) draw(); else pages.close(ID)
  }
  /** The whole window: at once when nothing runs in it. */
  async function leave() {
    const open = [...tabs.values()].filter(tab => tab.state === 'open')
    const names = (await Promise.all(open.map(tab => ask(tab, 'busy', {}, 4000).catch(() => ({ name: null }))))).map(({ name }) => name)
    const first = names.findIndex(Boolean)
    if (first < 0) { pages.close(ID); return }
    tell({ busy: open[first].tab, name: [...new Set(names.filter(Boolean))].join('、'), all: true })
  }
  function add(device) {
    const tab = { tab: ++count, deviceId: device.deviceId, name: device.name, state: 'opening', cols: 80, rows: 24, at: 0, acked: 0, n: 0, typed: 0, sent: [], waiting: '' }
    tabs.set(tab.tab, tab)
    draw(tab.tab)
    return tab
  }

  async function heardFrom(message) {
    if (message?.closing) return leave()
    if (message?.closeAll) return pages.close(ID)
    if (typeof message?.focus === 'boolean') { focus = message.focus; return }
    const of = key => tabs.get(message[key])
    if (message?.hello) {
      if (deaf) tell({ deaf })
      draw([...tabs.keys()].at(-1))
      // The page came up anew (linxiq-pages went and is back): what its terminals showed is fetched again.
      for (const tab of tabs.values()) if (tab.state === 'open' && tab.at > 0) { tab.at = 0; void fetch(tab) }
      return
    }
    if (typeof message?.new === 'string') { add(await link.find(message.new)); return }
    const tab = of('size') ?? of('type') ?? of('seen') ?? of('close') ?? of('again')
    if (!tab) return
    if ('size' in message) {
      const cols = Math.max(2, Math.min(1000, message.cols | 0)), rows = Math.max(1, Math.min(500, message.rows | 0)), first = !tab.begun
      Object.assign(tab, { cols, rows, begun: true })
      // A shell starts in a window that has its size: nothing it draws first is drawn twice.
      if (first) void open(tab); else if (tab.state === 'open' && tab.size !== `${cols}x${rows}`) sized(tab)
    } else if ('type' in message) {
      // What an Agent's real keyboard input puts here is not the person's (own-ui.js).
      if (deaf || typeof message.text !== 'string' || tab.state === 'over' || tab.state === 'failed') return
      tab.waiting += message.text; flush(tab)
    } else if ('seen' in message) seen(tab, message.at)
    else if ('close' in message) await close(tab, message.sure === true)
    else if (tab.state === 'failed' || tab.state === 'over') { tell({ clear: tab.tab }); void open(tab) }
  }

  return {
    /** A terminal on that computer: a tab of its own in the one window. */
    async open(deviceId) {
      const device = await link.find(deviceId)
      if (device.online === false) throw new Error(`${device.name} 不在线`)
      add(device)
      await pages.open({ id: ID, kind: 'company', title: '灵栖终端', file: file(), asks: true, aside: true, heard: message => void heardFrom(message).catch(error => log(`terminal: ${error.stack ?? error}`)),
        closed: () => { focus = false; for (const tab of [...tabs.values()]) drop(tab) } })
      return { deviceId: device.deviceId, name: device.name }
    },
    /** While an Agent's real input is under way nothing typed here counts (company/pages.js deaf). */
    deaf(on) { deaf = on; if (pages.isOpen(ID)) tell({ deaf }) },
    isOpen: () => pages.isOpen(ID),
    /** The person types in it: an Esc is the program's in there, not for what is drawn on the screen. */
    typing: () => focus && pages.isOpen(ID),
    count: () => tabs.size,
    close() { for (const tab of [...tabs.values()]) drop(tab); pages.close(ID) },
  }
}
