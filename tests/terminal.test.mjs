import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'
import { createTerminals as created, shellOf } from '../products/linxiq-computer/terminal/host.js'
import { createTerminalWindow } from '../products/linxiq-computer/terminal/window.js'
import { foreignMethodAllowed } from '../products/linxiq-computer/peer-grant.js'
import { abilityOf } from '../products/linxiq-computer/agent-scopes.js'

const posix = { skip: process.platform === 'win32' && 'a POSIX shell' }
const until = async (check, what = 'timed out', ms = 10_000) => { for (const end = Date.now() + ms; ;) { const value = await check(); if (value) return value; if (Date.now() > end) throw new Error(typeof what === 'function' ? what() : what); await new Promise(resolve => setTimeout(resolve, 10)) } }
/** Every terminal a test opened ends with it, also one that failed. */
const all = new Set()
const createTerminals = options => { const made = created(options); all.add(made); return made }
afterEach(() => { for (const one of all) one.endAll(); all.clear() })
const plainShell = () => ({ file: '/bin/sh', args: [] })

/** A window's end of one terminal, without a window: what it shows, and what is said when it is over. */
function viewer(terminals, { deviceId = 'mac', acks = true } = {}) {
  const view = { text: '', at: 0, over: undefined, own: undefined, n: 0 }
  view.on = connectionId => ({ deviceId, connectionId, send: async ({ id, at, data, over }) => {
    if (data) { const bytes = Buffer.from(data, 'base64'); assert.equal(at, view.at, 'nothing is left out or sent twice'); view.at += bytes.length; view.text += bytes.toString('utf8'); if (acks) try { terminals.ack({ ...view.own, at: view.at }, { deviceId }) } catch { /* over */ } }
    if (over) view.over = over
    assert.ok(id)
  } })
  view.open = async (size = { cols: 100, rows: 30 }) => { view.own = await terminals.open(size, view.on('c1')); return view }
  view.type = text => terminals.input({ ...view.own, n: ++view.n, text }, { deviceId })
  return view
}

test('a terminal: what is typed runs, its size and Chinese are right, and its end is told', posix, async () => {
  const told = [], terminals = createTerminals({ shell: plainShell, told: event => told.push(event) })
  const view = await viewer(terminals).open()
  view.type('echo 中文-$((6*7)); stty size; echo $TERM\r')
  await until(() => /中文-42\r\n30 100\r\nxterm-256color/.test(view.text), () => view.text)
  terminals.resize({ ...view.own, cols: 70, rows: 20 }, { deviceId: 'mac' })
  view.type('stty size\r')
  await until(() => /20 70/.test(view.text), () => view.text)
  assert.deepEqual(await terminals.busy(view.own, { deviceId: 'mac' }), { name: null })
  view.type('sleep 20\r')
  await until(async () => (await terminals.busy(view.own, { deviceId: 'mac' })).name === 'sleep')
  view.type('\x03'); view.type('exit 3\r')
  await until(() => view.over)
  assert.deepEqual(view.over, { exit: 3 })
  assert.deepEqual(terminals.list(), [])
  assert.deepEqual(told, ['opened', 'closed'])
})

test('the connection breaks: the program goes on, and the window comes back to where it was', posix, async () => {
  const terminals = createTerminals({ shell: plainShell })
  const view = await viewer(terminals).open()
  view.type('echo before; (sleep 0.3; echo while-away) \r')
  await until(() => /before\r\n/.test(view.text))
  terminals.peerClosed('c1')
  assert.deepEqual(terminals.list().map(item => item.seen), [false])
  await new Promise(resolve => setTimeout(resolve, 600))
  assert.doesNotMatch(view.text, /\r\nwhile-away/)
  const back = terminals.attach({ ...view.own, from: view.at }, view.on('c2'))
  assert.equal(back.from, view.at); assert.equal(back.typed, 1); assert.equal(back.missed, undefined)
  await until(() => /while-away\r\n/.test(view.text), () => view.text)
  // What was on its way when it broke is sent again, and typed once.
  assert.deepEqual(terminals.input({ ...view.own, n: 1, text: 'echo twice\r' }, { deviceId: 'mac' }), { typed: 1 })
  view.type('echo once\r')
  await until(() => /once\r\n/.test(view.text))
  assert.doesNotMatch(view.text, /twice/)
  terminals.close(view.own, { deviceId: 'mac' })
})

test('nobody comes back: the terminal ends after a while', posix, async () => {
  const terminals = createTerminals({ shell: plainShell, keepMs: 80 })
  const view = await viewer(terminals).open()
  terminals.peerClosed('c1')
  await until(() => !terminals.list().length)
  assert.throws(() => terminals.attach({ ...view.own, from: 0 }, view.on('c2')), { code: 'TERMINAL_GONE' })
})

test('typed things that arrive in another order are typed in theirs', posix, async () => {
  const terminals = createTerminals({ shell: plainShell }), view = await viewer(terminals).open(), to = { deviceId: 'mac' }
  assert.deepEqual(terminals.input({ ...view.own, n: 2, text: 'o abc' }, to), { typed: 0 })
  assert.deepEqual(terminals.input({ ...view.own, n: 3, text: 'def\r' }, to), { typed: 0 })
  assert.deepEqual(terminals.input({ ...view.own, n: 1, text: 'ech' }, to), { typed: 3 })
  await until(() => /\nabcdef\r\n/.test(view.text), () => view.text)
  terminals.endAll()
})

test('a window that does not keep up holds the program back; nobody looking does not', posix, async () => {
  let session
  const terminals = createTerminals({ shell: plainShell, told: (event, terminal) => { if (event === 'opened') session = terminal } })
  const slow = viewer(terminals, { acks: false })
  await slow.open()
  slow.type('head -c 6000000 /dev/zero | tr "\\0" x; echo; echo DONE\r')
  await until(() => slow.at > 400_000)
  await new Promise(resolve => setTimeout(resolve, 400))
  assert.ok(slow.at < 1_000_000, `${slow.at} sent without a word of it being seen`)
  terminals.peerClosed('c1')
  await until(() => session?.at > 6_000_000, 'the detached terminal did not finish writing')
  const back = terminals.attach({ ...slow.own, from: slow.at }, { deviceId: 'mac', connectionId: 'c2', send: async () => {} })
  assert.ok(back.at > 6_000_000, 'it went on'); assert.ok(back.missed > 0, 'what did not fit is said to be missing')
  assert.ok(back.at - back.from <= 2 * 1024 * 1024)
  terminals.endAll()
})

test('a terminal is its own window’s: another device, or a wrong key, gets nothing of it', posix, async () => {
  const terminals = createTerminals({ shell: plainShell }), view = await viewer(terminals).open()
  assert.throws(() => terminals.attach({ ...view.own, from: 0 }, { ...view.on('x'), deviceId: 'other' }), { code: 'TERMINAL_GONE' })
  assert.throws(() => terminals.input({ id: view.own.id, key: 'guess', n: 1, text: 'x' }, { deviceId: 'mac' }), { code: 'TERMINAL_GONE' })
  terminals.endAll('other'); assert.equal(terminals.list().length, 1)
  terminals.endAll('mac'); assert.equal(terminals.list().length, 0)
  await until(() => view.over); assert.deepEqual(view.over, { ended: true })
})

test('which shell: the person’s own; none for an account nobody signs in to', () => {
  const unix = shell => shellOf({ platform: 'linux', env: {}, user: () => ({ shell }), exists: path => ['/bin/bash', '/usr/bin/fish', '/bin/sh'].includes(path) })
  assert.deepEqual(unix('/usr/bin/fish'), { file: '/usr/bin/fish', args: ['-l'] })
  assert.deepEqual(unix('/gone/zsh'), { file: '/bin/bash', args: ['-l'] })
  assert.throws(() => unix('/usr/sbin/nologin'), { code: 'TERMINAL_NO_ACCOUNT' })
  const windows = exists => shellOf({ platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, exists }).file
  assert.match(windows(() => true), /pwsh\.exe$/); assert.match(windows(() => false), /v1\.0\\powershell\.exe$/)
})

test('who may: a connection from outside the account only with commands granted; a narrowed Agent not without them', () => {
  const grant = (kind, commands) => ({ kind, permissions: { mode: 'control', files: true, commands, agents: true } })
  for (const kind of ['assist', 'organization']) { assert.equal(foreignMethodAllowed('link.terminal', grant(kind, true)), true); assert.equal(foreignMethodAllowed('link.terminal', grant(kind, false)), false) }
  assert.equal(abilityOf('link.terminal', { op: 'open' }), 'command')
})

/** The window, its page played by the test, and the computer it reaches: real shells over links that can be cut. */
function bench({ open, lose = () => false } = {}) {
  const terminals = createTerminals({ shell: plainShell }), links = new Map(), said = [], lines = []
  let serial = 0, spec, shown = false, off = false
  const link = { find: async id => ({ deviceId: id, name: 'SERVER-1', online: true }), async connect(id) {
    if (off) throw Object.assign(new Error('closed'), { code: 'TRANSPORT_CLOSED' })
    if (links.has(id)) return links.get(id)
    const events = [], closes = [], to = { deviceId: 'mac', connectionId: `c${++serial}`, send: async data => { if (!lose(data)) for (const hear of events) hear({ event: 'link.terminal', data }) } }
    const client = { onEvent: hear => events.push(hear), onClose: hear => closes.push(hear), getStats: () => ({ mode: 'P2P' }), rpc: async (method, { op, ...rest }) => {
      assert.equal(method, 'link.terminal')
      await new Promise(resolve => setTimeout(resolve, Math.random() * 8))
      if (links.get(id)?.client !== client) throw Object.assign(new Error('closed'), { code: 'TRANSPORT_CLOSED' })
      if (op === 'open' && open) return open()
      return terminals[op](rest, to)
    } }
    links.set(id, { client, cut() { links.delete(id); terminals.peerClosed(to.connectionId); for (const hear of closes) hear() } })
    return links.get(id)
  } }
  const pages = { open: async given => { spec = given; shown = true; setTimeout(() => spec.heard({ hello: true }), 5) }, isOpen: () => shown, send: (_id, message) => { if (shown) { said.push(message); hear(message) } }, close: () => { shown = false; spec.closed('host') } }
  const page = { text: '', tabs: [], busy: undefined, cleared: 0 }, sized = new Set()
  const hear = message => {
    if (message.tabs) { page.tabs = message.tabs; for (const { tab } of message.tabs) if (!sized.has(tab)) { sized.add(tab); queueMicrotask(() => spec.heard({ size: tab, cols: 90, rows: 25 })) } }
    if (message.out) { page.text += Buffer.from(message.data, 'base64').toString('utf8'); spec.heard({ seen: message.out, at: message.at }) }
    if (message.busy) page.busy = message
  }
  const window = createTerminalWindow({ pages, link, file: () => '/ui/index.html', log: line => lines.push(line), wait: ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 40))) })
  return { terminals, window, page, said, lines, again: () => { page.text = ''; spec.heard({ hello: true }) }, isOpen: () => shown, state: () => page.tabs[0]?.state, say: message => spec.heard(message), cut: (ms = 150) => { off = true; for (const one of [...links.values()]) one.cut(); setTimeout(() => { off = false }, ms) } }
}

test('the window: typing through a broken connection loses nothing and types nothing twice', posix, async () => {
  const at = bench()
  await at.window.open('srv')
  await until(() => at.state() === 'open')
  assert.equal(at.page.tabs[0].way, '直连')
  at.say({ type: 1, text: 'cat > /dev/null; echo\r' })
  at.say({ type: 1, text: 'stty size\r' })
  at.say({ type: 1, text: '\x04' })
  // Wait for cat to exit before checking the continuous echo. Otherwise the shell's prompt may split 0,1,… .
  await until(() => /stty size[\s\S]*[$#%] ?$/.test(at.page.text))
  let typed = ''
  for (let i = 0; i < 120; i++) { const text = `${i},`; typed += text; at.say({ type: 1, text }); if (i === 40 || i === 80) at.cut(60); if (i % 10 === 0) await new Promise(resolve => setTimeout(resolve, 12)) }
  await until(() => at.state() === 'open' && at.page.text.replace(/[\s\r\n]/g, '').includes(typed.slice(0, -1)), () => `${at.state()} ${at.page.text.slice(-600)}`)
  at.window.close()
  await until(() => !at.terminals.list().length)
})

test('the window: a long paste arrives whole, with its characters of two halves', posix, async () => {
  const at = bench()
  await at.window.open('srv'); await until(() => at.state() === 'open')
  const line = '灵栖🀄'.repeat(300)
  at.say({ type: 1, text: 'stty -echo -icanon; head -c 1440000 | shasum | cut -c1-8; stty sane\r' })
  await new Promise(resolve => setTimeout(resolve, 300))
  const text = line.repeat(480), { createHash } = await import('node:crypto')
  assert.equal(Buffer.byteLength(text), 1_440_000)
  at.say({ type: 1, text })
  const sum = createHash('sha1').update(text).digest('hex').slice(0, 8)
  await until(() => at.page.text.includes(sum), () => `${sum} not in ${at.page.text.slice(-300)}`, 20_000)
  at.window.close()
})

test('the window: it asks before a running program ends, and says what is wrong in words', posix, async () => {
  const at = bench()
  await at.window.open('srv'); await until(() => at.state() === 'open')
  at.say({ type: 1, text: "tail -f /dev/null | (echo u''p; cat)\r" })
  await until(() => /\nup\r\n/.test(at.page.text), () => at.page.text)
  at.say({ close: 1 })
  await until(() => at.page.busy)
  assert.ok(at.page.busy.name); assert.ok(at.isOpen())
  at.say({ close: 1, sure: true })
  await until(() => !at.isOpen())
  await until(() => !at.terminals.list().length)

  const old = bench({ open: () => { throw Object.assign(new Error('Unknown method'), { code: 'METHOD_NOT_FOUND' }) } })
  await old.window.open('srv'); await until(() => old.state() === 'failed')
  assert.equal(old.page.tabs[0].text, 'SERVER-1 上的灵栖还没有终端，更新那台电脑上的灵栖就有了')
  const off = bench({ open: () => { throw Object.assign(new Error('SERVER-1 没有打开「允许终端」'), { code: 'TERMINAL_OFF' }) } })
  await off.window.open('srv'); await until(() => off.state() === 'failed')
  assert.match(off.page.tabs[0].text, /没有打开「允许终端」/)
  const odd = bench({ open: () => { throw Object.assign(new Error('boom at 0x1'), { code: 'WEIRD' }) } })
  await odd.window.open('srv'); await until(() => odd.state() === 'failed')
  assert.equal(odd.page.tabs[0].text, '没能连上 SERVER-1，再试一次'); assert.match(odd.lines.join('\n'), /boom/)
})

test('the window: what the shell says first is shown, also when it is here before the answer; a piece that is lost is fetched', posix, async () => {
  const at = bench()
  await at.window.open('srv')
  await until(() => /[$#%] ?$/.test(at.page.text.replace(/\x1b\[[?0-9;]*[a-z]/gi, '')), () => JSON.stringify(at.page.text))
  let lost = 0
  const leaky = bench({ lose: data => data.data !== undefined && Buffer.from(data.data, 'base64').includes('needle') && ++lost === 1 })
  await leaky.window.open('srv'); await until(() => leaky.state() === 'open')
  leaky.say({ type: 1, text: "echo nee''dle\r" }); await until(() => lost === 1)
  leaky.say({ type: 1, text: 'echo after\r' })
  await until(() => /needle\r\n[^]*\nafter\r\n/.test(leaky.page.text), () => JSON.stringify(leaky.page.text))
  assert.equal(leaky.page.text.match(/\nneedle\r\n/g).length, 1)
})

test('the window: its page comes up anew with what the terminals showed', posix, async () => {
  const at = bench()
  await at.window.open('srv'); await until(() => at.state() === 'open')
  at.say({ type: 1, text: "echo ear''lier\r" }); await until(() => /\nearlier\r\n/.test(at.page.text))
  at.again()
  await until(() => /\nearlier\r\n/.test(at.page.text), () => JSON.stringify(at.page.text))
  at.say({ type: 1, text: "echo la''ter\r" })
  await until(() => /\nlater\r\n/.test(at.page.text), () => JSON.stringify(at.page.text))
  assert.equal(at.page.text.match(/\nearlier\r\n/g).length, 1)
})

test('the window closes at once when nothing runs in it, and asks when something does; pressed anyway, it goes', posix, async () => {
  const at = bench()
  await at.window.open('srv'); await until(() => at.state() === 'open')
  at.say({ new: 'srv' }); await until(() => at.page.tabs.length === 2 && at.page.tabs.every(tab => tab.state === 'open'))
  at.say({ type: 2, text: "tail -f /dev/null | (echo u''p; cat)\r" })
  await until(() => /\nup\r\n/.test(at.page.text), () => at.page.text)
  at.say({ closing: true })
  await until(() => at.page.busy)
  assert.deepEqual([at.page.busy.busy, at.page.busy.all, at.isOpen()], [2, true, true])
  at.say({ closeAll: true })
  await until(() => !at.isOpen()); await until(() => !at.terminals.list().length)
  const idle = bench()
  await idle.window.open('srv'); await until(() => idle.state() === 'open')
  idle.say({ closing: true }); await until(() => !idle.isOpen())
})

test('the window: while the person types in it an Esc is the shell’s', posix, async () => {
  const at = bench()
  await at.window.open('srv'); await until(() => at.state() === 'open')
  assert.equal(at.window.typing(), false)
  at.say({ focus: true }); assert.equal(at.window.typing(), true)
  at.say({ focus: false }); assert.equal(at.window.typing(), false)
  at.say({ focus: true }); at.window.close(); assert.equal(at.window.typing(), false)
})

test('the window: what an Agent’s keyboard input puts in it is not typed', posix, async () => {
  const at = bench()
  await at.window.open('srv'); await until(() => at.state() === 'open')
  at.window.deaf(true); at.say({ type: 1, text: 'echo agent\r' })
  at.window.deaf(false); at.say({ type: 1, text: 'echo person\r' })
  await until(() => /\nperson\r\n/.test(at.page.text), () => at.page.text)
  assert.doesNotMatch(at.page.text, /agent/)
  at.window.close()
})
