/**
 * show_card on this computer: the DivKit cards Agents put anywhere on its screen (the computer connector's
 * show_card tool, the same parameters as DSH's show_card with target "screen:<this computer>"), shown by
 * linxiq-card (card/), one window each, on top. Issue #44's card semantics: a button is `card-action`
 * (name and parameters) or `reply` (a sentence), and goes back to the Agent that showed the card.
 *
 *   { id?, title?, card | patch, placement?, wait? }   show, or update (card replaces, patch changes elements by id)
 *   { id, close: true }                                close
 *   { id, wait }                                       wait for this card's next button or close
 *   → { id, shown | patched | closed, rect?, action? | reply? | closedBy? | timeout? }
 *
 * dismissAfter: seconds after which the card goes by itself (0 or absent: it stays until closed); each call that
 * gives it starts the count again. A wait then answers { closed: true, closedBy: "timeout" }.
 * Images: https:// addresses load directly on this computer (and data: ones); nothing is fetched ahead.
 *
 * placement: { x, y } a point of the screen as fractions (0–1), `anchor` the card's point put there (top-left,
 * top, top-right, left, center, right, bottom-left, bottom, bottom-right), `width` in logical pixels (200–1200).
 * wait: seconds (at most 600) to wait for the person's button or close. Every button gets a sequence number
 * (`seq`) and stays here (the last 20): a wait answers the first one after `after` (default: after the last one
 * answered), so a caller that passes the last `seq` it handled loses no button when an answer is lost on the
 * way (DSH's background wait does). Card ids belong to the Agent that showed them.
 *
 * Checked here before anything is shown: at most 256 KB; no password input; actions only `linxiq://card-action`,
 * `linxiq://reply` and DivKit's own (`div-action://`): a card cannot open an address or a page on this computer.
 * (DSH checks its cards fully against the #44 contract before they come here.)
 */
import { desktopSession, desktopSpawn } from '../../core/shared/desktop-spawn.js'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import readline from 'node:readline'

const MAX_BYTES = 256 * 1024
const WAIT_MAX_S = 600
const KEPT = 20
const EXE = process.platform === 'win32' ? 'linxiq-card.exe' : 'linxiq-card'

export const SHOW_CARD = {
  description: [
    'Show a DivKit card anywhere on this computer\'s screen, on top of everything (a notice, progress, a choice or a short form for the person here); the person\'s button comes back to you.',
    'card: DivKit data { templates?, card: { log_id, variables?, states } } (or its JSON string); patch: { changes: [{ id, items }] } changes elements of an open card by id; close: true with id closes it.',
    'placement: { x, y } fractions of the screen (0–1), anchor: which point of the card goes there (top-left … bottom-right, center; default bottom-right corner), width in pixels (200–1200, default 380). The height follows the content.',
    'Buttons: action url "linxiq://card-action?name=<name>&<param>=<value>" or "linxiq://reply?text=<text>"; no other address opens. wait: seconds (max 600) to wait for the person\'s button or ×; without wait the call returns at once and { id, wait } waits later.',
    'dismissAfter: seconds until the card goes by itself (default: it stays until closed). Images may be https:// addresses, loaded directly.',
    'The card shows which Agent sent it; the person can close it. It does not appear in screenshots of this computer.',
  ].join(' '),
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: {
      id: { type: 'string', minLength: 1, maxLength: 128, description: 'Card id (yours): update it with card or patch, close it, or wait on it.' },
      title: { type: 'string', maxLength: 200 },
      from: { type: 'string', maxLength: 40, description: 'Who the card is from, shown before your own name (an assistant\'s name).' },
      card: { type: ['object', 'string'], description: 'DivKit payload { templates?, card: { log_id, variables?, states } } or its JSON string.' },
      patch: { type: ['object', 'string'], description: 'DivKit patch { changes: [{ id, items }] } for an open card.' },
      placement: {
        type: 'object', additionalProperties: false,
        properties: {
          x: { type: 'number', minimum: 0, maximum: 1 }, y: { type: 'number', minimum: 0, maximum: 1 },
          anchor: { type: 'string', enum: ['top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right'] },
          width: { type: 'number', minimum: 200, maximum: 1200 },
        },
      },
      close: { type: 'boolean' },
      dismissAfter: { type: 'number', minimum: 0, maximum: 86400, description: 'Seconds until the card goes by itself; 0 keeps it until closed. Counted from this call.' },
      wait: { type: 'number', minimum: 0, maximum: WAIT_MAX_S, description: 'Seconds to wait for the person\'s button or close.' },
      after: { type: 'integer', minimum: 0, description: 'With wait: answer the first button after this seq (the last one you handled); default after the last one answered.' },
    },
  },
}

const json = (value, label) => {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch (error) { throw new Error(`${label} is not valid JSON: ${error.message}`) }
}

/** What a card may hold here (see the module notes); throws with the reason. */
export function checkCard(data) {
  if (!data || typeof data !== 'object' || !data.card || !Array.isArray(data.card.states) || !data.card.states.length) throw new Error('card needs { card: { log_id, states: [...] } }')
  if (Buffer.byteLength(JSON.stringify(data)) > MAX_BYTES) throw new Error(`card is larger than ${MAX_BYTES / 1024} KB`)
  const walk = (node, path) => {
    if (Array.isArray(node)) { node.forEach((item, i) => walk(item, `${path}/${i}`)); return }
    if (!node || typeof node !== 'object') return
    if (node.type === 'input' && /password/i.test(String(node.keyboard_type ?? ''))) throw new Error(`${path}: password inputs are not allowed in cards`)
    for (const [key, value] of Object.entries(node)) {
      if (key === 'url' && typeof value === 'string') {
        if (!/^(linxiq:\/\/(card-action|reply)\?|div-action:\/\/)/.test(value) && !value.startsWith('@{')) throw new Error(`${path}/url: only linxiq://card-action, linxiq://reply and div-action:// actions (got ${value.slice(0, 60)})`)
      }
      walk(value, `${path}/${key}`)
    }
  }
  walk(data.card, '/card')
  if (data.templates) walk(data.templates, '/templates')
}

/** A DivKit patch applied to card data: elements with the change's id replaced by its items. */
export function patchCard(data, patch) {
  if (!Array.isArray(patch?.changes)) throw new Error('patch needs { changes: [{ id, items }] }')
  const next = structuredClone(data)
  const replace = node => {
    if (!node || typeof node !== 'object') return
    for (const key of ['items', 'states', 'cases']) {
      if (!Array.isArray(node[key])) continue
      node[key] = node[key].flatMap(item => {
        const change = patch.changes.find(c => c?.id && item?.id === c.id)
        if (change) return Array.isArray(change.items) ? change.items : []
        replace(item); replace(item?.div); return [item]
      })
    }
    for (const key of ['div', 'content']) if (node[key] && typeof node[key] === 'object') {
      const change = patch.changes.find(c => c?.id && node[key].id === c.id)
      if (change && Array.isArray(change.items) && change.items.length) node[key] = change.items[0]; else replace(node[key])
    }
  }
  for (const state of next.card.states) replace(state)
  return next
}

/** A button's url as what the Agent hears: { action: { name, params } } or { reply }. */
export function cardAction(url) {
  let parsed; try { parsed = new URL(url) } catch { return null }
  if (parsed.protocol !== 'linxiq:') return null
  const params = Object.fromEntries(parsed.searchParams)
  if (parsed.hostname === 'reply') return { reply: params.text ?? '' }
  if (parsed.hostname === 'card-action') { const { name = '', bot: _bot, busy: _busy, ...rest } = params; return { action: { name, params: rest } } }
  return null
}

export function cardBinary(env = process.env) {
  if (env.LINXIQ_CARD_BIN && existsSync(env.LINXIQ_CARD_BIN)) return env.LINXIQ_CARD_BIN
  const program = process.argv[1] ? dirname(process.argv[1]) : process.cwd()
  return [join(program, EXE), join(program, '..', '..', 'products', 'linxiq-computer', 'card', 'target', 'release', EXE)].find(existsSync)
}

/**
 * The cards of this computer. They are in screen captures like any window (the Agent and a remote viewer see
 * what the person sees).
 */
export function createCards({ home, log = () => {} }) {
  const cards = new Map()   // key (caller + id) → { id, caller, origin, data, placement, actions: [], waiters: Set, rect }
  let host = null, starting = null
  const key = (caller, id) => `${caller?.deviceId ?? 'local'}\u0000${id}`

  function hostProcess() {
    if (host && host.exitCode === null) return Promise.resolve(host)
    starting ??= new Promise((resolve, reject) => {
      const binary = cardBinary()
      if (!binary) { starting = null; return reject(new Error('linxiq-card is not installed on this computer')) }
      // The window's WebView2 data in the person's own folders (a service install's home is SYSTEM's).
      const local = desktopSession()?.localAppData
      const child = desktopSpawn(binary, ['--data', local ? join(local, 'linxiq', 'card-webview') : join(home, 'card-webview')], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: false })
      child.stdin.on('error', () => {})
      child.stderr.on('data', bytes => log(`cards: ${bytes.toString('utf8').trim().slice(0, 300)}`))
      child.once('error', error => { starting = null; reject(error) })
      child.once('exit', () => {
        if (host === child) host = null
        // Its windows went with it: whoever waits hears that the card is gone.
        for (const card of cards.values()) settle(card, { closed: true, closedBy: 'host-exit' })
        cards.clear()
      })
      readline.createInterface({ input: child.stdout }).on('line', line => {
        let message; try { message = JSON.parse(line) } catch { return }
        if (message.type === 'ready') { host = child; starting = null; resolve(child); return }
        const card = [...cards.values()].find(c => c.hostId === message.id)
        if (message.type === 'shown' && card) { card.rect = message.rect; card.shownWaiter?.(); card.shownWaiter = null }
        else if (message.type === 'action' && card) { const heard = cardAction(message.url); if (heard) deliver(card, heard) }
        else if (message.type === 'closed' && card) { cards.delete(card.key); settle(card, { closed: true, closedBy: 'person' }) }
        else if (message.type === 'error') log(`cards: ${message.message}`)
      })
    })
    return starting
  }

  const send = (child, message) => child.stdin.write(JSON.stringify(message) + '\n')

  /** A button: numbered and kept, offered to every wait it is new to. */
  function deliver(card, heard) {
    const entry = { seq: ++card.seq, ...heard }
    card.actions.push(entry); if (card.actions.length > KEPT) card.actions.shift()
    for (const waiter of [...card.waiters]) waiter.offer(entry)
  }

  function settle(card, outcome) { clearTimeout(card.dismissTimer); for (const waiter of [...card.waiters]) waiter.end({ id: card.id, ...outcome }) }

  /** Take a card down (by the Agent, or when its time is up) and tell whoever waits. */
  function closeCard(card, closedBy) {
    if (cards.get(card.key) !== card) return
    cards.delete(card.key)
    if (host) send(host, { type: 'close', id: card.hostId })
    settle(card, { closed: true, closedBy })
  }

  function waitFor(card, seconds, signal, after) {
    const from = Number.isSafeInteger(after) && after >= 0 ? after : card.read
    const answer = entry => { card.read = Math.max(card.read, entry.seq); return { id: card.id, ...entry } }
    const ready = card.actions.find(entry => entry.seq > from)
    if (ready) return Promise.resolve(answer(ready))
    return new Promise(resolve => {
      const done = value => { clearTimeout(timer); signal?.removeEventListener('abort', aborted); card.waiters.delete(waiter); resolve(value) }
      const waiter = { offer: entry => { if (entry.seq > from) done(answer(entry)) }, end: done }
      const timer = setTimeout(() => done({ id: card.id, timeout: true }), Math.min(seconds, WAIT_MAX_S) * 1000)
      const aborted = () => done({ id: card.id, cancelled: true })
      signal?.addEventListener('abort', aborted, { once: true })
      card.waiters.add(waiter)
    })
  }

  async function show(card) {
    const child = await hostProcess()
    const shown = new Promise(resolve => { card.shownWaiter = resolve; setTimeout(resolve, 4000) })
    send(child, { type: 'show', id: card.hostId, origin: card.origin, card: card.data, ...(card.placement ? { placement: card.placement } : {}) })
    await shown
  }

  return {
    /** The show_card tool: `caller` is { deviceId, name } of the controller that calls. */
    async call(args = {}, { caller, signal } = {}) {
      const id = typeof args.id === 'string' && args.id.trim() ? args.id.trim().slice(0, 128) : `card_${Math.random().toString(36).slice(2, 10)}`
      const k = key(caller, id)
      let card = cards.get(k)
      if (args.close === true) {
        if (!card) return { text: JSON.stringify({ id, closed: false }) }
        closeCard(card, 'agent')
        return { text: JSON.stringify({ id, closed: true }) }
      }
      const data = args.card !== undefined ? json(args.card, 'card') : undefined
      const patch = args.patch !== undefined ? json(args.patch, 'patch') : undefined
      if (data === undefined && patch === undefined) {
        if (!card) throw new Error(`No open card "${id}"`)
        if (!(Number(args.wait) > 0)) throw new Error('show_card needs card, patch, close or wait')
        return { text: JSON.stringify(await waitFor(card, Number(args.wait), signal, args.after)) }
      }
      let next = data ?? card?.data
      if (!next) throw new Error(`No open card "${id}" to patch`)
      if (patch !== undefined) next = patchCard(next, patch)
      checkCard(next)
      if (!card) card = { id, key: k, hostId: `${k.length}-${Buffer.from(k).toString('base64url')}`, caller, actions: [], waiters: new Set(), seq: 0, read: 0 }
      // The controller's own name always shows; `from` (an assistant of that DSH) only goes before it.
      const from = typeof args.from === 'string' ? args.from.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 40) : ''
      card.origin = from ? `${from} · ${caller?.name ?? 'Agent'}` : caller?.name ?? 'Agent'
      card.data = next
      if (args.placement !== undefined) card.placement = args.placement
      cards.set(k, card)
      // The Agent decides whether and when the card goes by itself; each call that says so counts anew.
      if (args.dismissAfter !== undefined) {
        clearTimeout(card.dismissTimer)
        const seconds = Math.min(Math.max(Number(args.dismissAfter) || 0, 0), 86400)
        card.dismissAfter = seconds
        if (seconds > 0) { card.dismissTimer = setTimeout(() => closeCard(card, 'timeout'), seconds * 1000); card.dismissTimer.unref?.() }
      }
      await show(card)
      const result = { id, [data !== undefined ? 'shown' : 'patched']: true, ...(card.rect ? { rect: card.rect } : {}), ...(card.dismissAfter ? { dismissAfter: card.dismissAfter } : {}) }
      if (Number(args.wait) > 0) Object.assign(result, await waitFor(card, Number(args.wait), signal, args.after))
      return { text: JSON.stringify(result) }
    },
    close() { host?.stdin.end(); host = null },
  }
}
