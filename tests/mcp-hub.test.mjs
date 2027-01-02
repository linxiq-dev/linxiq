import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runMcpHub } from '../products/linxiq-computer/mcp-hub.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const native = join(root, 'products/linxiq-computer/mcp/target/release', process.platform === 'win32' ? 'linxiq-mcp.exe' : 'linxiq-mcp')
function folder(t) {
  const home = mkdtempSync(join(tmpdir(), 'lx-hub-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  return home
}
async function until(check, what) {
  for (let i = 0; i < 3000; i++) { const value = await check(); if (value) return value; await delay(20) }
  throw new Error(`timed out: ${what}`)
}

/** A hub in this process whose sessions answer each line with who they are. */
async function hub(t, options = {}) {
  const home = folder(t), ended = []
  let count = 0
  const running = runMcpHub({ home, key: 'codex-1', version: '1.0.0', idleMs: 150, ...options, session: async ({ input, output }) => {
    const number = ++count
    for await (const line of createInterface({ input })) {
      if (line === 'throw') throw new Error('this session only')
      output.write(`${number}:${line}\n`)
    }
    output.write(`${number}:bye\n`)
    ended.push(number)
  } })
  const file = join(home, 'mcp-hub', 'codex-1.json')
  const { pipe, token } = await until(() => existsSync(file) && JSON.parse(readFileSync(file, 'utf8')), 'the hub')
  const dial = async hello => { const socket = connect(pipe); await once(socket, 'connect'); socket.on('error', () => {}); socket.write(JSON.stringify(hello) + '\n'); return socket }
  const session = async id => {
    const up = await dial({ token, session: id, side: 'in' }), down = await dial({ token, session: id, side: 'out' })
    const lines = createInterface({ input: down })[Symbol.asyncIterator]()
    assert.equal((await lines.next()).value, '{"ready":true}')
    return { up, down, say: text => up.write(text + '\n'), next: async () => (await lines.next()).value }
  }
  return { running, file, ended, token, dial, session, starts: () => count }
}

test('sessions share the process and nothing else, and the hub ends after the last one', async t => {
  const { running, file, ended, session } = await hub(t)
  const one = await session('a'), two = await session('b')
  one.say('hello'); two.say('hi')
  assert.deepEqual([await one.next(), await two.next()], ['1:hello', '2:hi'])
  // One that fails leaves the other alone.
  one.say('throw')
  assert.equal(await one.next(), undefined)
  two.say('still here')
  assert.equal(await two.next(), '2:still here')
  // The Agent's end of the input: what the session still says arrives.
  two.up.end()
  assert.equal(await two.next(), '2:bye')
  assert.equal(await two.next(), undefined)
  assert.deepEqual(ended, [2])
  await running
  assert.equal(existsSync(file), false)
})

test('a session ends with its window, whichever of its two connections is gone first', async t => {
  const { running, ended, session } = await hub(t)
  const one = await session('a'), two = await session('b')
  one.say('hello'); two.say('hi')
  await one.next(); await two.next()
  one.down.destroy()
  await until(() => ended.includes(1), 'the session whose output went')
  two.up.destroy()
  await until(() => ended.includes(2), 'the session whose input went')
  await running
})

test('a connection without the token, or a second one for the same side, gets no session', { timeout: 15_000 }, async t => {
  const { running, token, dial, starts, ended } = await hub(t, { pairMs: 5000, idleMs: 800 })
  const sockets = []
  t.after(() => { for (const s of sockets) s.destroy() })
  const track = async hello => { const s = await dial(hello); sockets.push(s); return s }
  // A genuinely rejected half closes before the unrelated 5-second pairing
  // deadline. Merely waiting for close could accidentally pass unauthorized
  // halves that were accepted and discarded later.
  const rejected = async socket => {
    socket.resume()
    if (!socket.destroyed) await once(socket, 'close', { signal: AbortSignal.timeout(2500) })
  }
  for (const [i, bad] of [
    { token: 'wrong', side: 'in' }, { side: 'out' },
    { token, session: '../x', side: 'in' }, { token, side: 'both' },
  ].entries()) {
    const id = bad.session ?? 'x' + i
    // A complementary legitimate half exposes erroneous acceptance: the
    // unauthorized input must never create a ready session or invoke a handler.
    // For an unauthorized output, send it before any valid input. A bad half accepted into
    // the pairing queue would now linger for pairMs and fail the prompt-close oracle.
    const other = bad.side === 'out' ? null : await track({ token, session: id, side: 'out' })
    let received = ''
    other?.on('data', chunk => { received += chunk.toString() })
    const invalid = await track({ session: id, ...bad })
    await rejected(invalid)
    assert.equal(starts(), 0, 'invalid half must not start a handler')
    assert.doesNotMatch(received, /"ready":true/)
    other?.destroy()
  }
  const first = await track({ token, session: 'y', side: 'in' })
  const duplicate = await track({ token, session: 'y', side: 'in' })
  await rejected(duplicate)
  assert.equal(starts(), 0)
  // The first allowed half must remain paired with the one legitimate output.
  // Rejecting duplicates must not discard or replace it.
  const out = await track({ token, session: 'y', side: 'out' })
  const lines = createInterface({ input: out })[Symbol.asyncIterator]()
  async function next() {
    let timer
    return Promise.race([lines.next(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('fixture response timeout')), 2500) })]).finally(() => clearTimeout(timer))
  }
  assert.equal((await next()).value, '{"ready":true}')
  assert.equal(starts(), 1)
  first.write('hello\n')
  assert.equal((await next()).value, '1:hello')
  first.end()
  assert.equal((await next()).value, '1:bye')
  assert.deepEqual(ended, [1])
  await running
})

test('an abandoned unpaired connection releases only its own timer; the real pairing deadline still closes a waiting half', { timeout: 8000 }, async t => {
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout, pairMs = 7000
  const waitingTimers = new Map()
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms !== pairMs) return realSet(fn, ms, ...args)
    const token = {}; waitingTimers.set(token, () => fn(...args)); return token
  })
  t.mock.method(globalThis, 'clearTimeout', timer => {
    if (waitingTimers.delete(timer)) return
    return realClear(timer)
  })
  const h = await hub(t, { pairMs, idleMs: 500 })
  const abandoned = await h.dial({ token: h.token, session: 'abandoned', side: 'out' })
  t.after(() => abandoned.destroy())
  await until(() => waitingTimers.size === 1, 'pair timer started')
  abandoned.destroy()
  await h.running
  assert.equal(waitingTimers.size, 0, 'closed half must not keep the process alive')
  assert.equal(h.starts(), 0)

  const h2 = await hub(t, { pairMs, idleMs: 500 })
  const waiting = await h2.dial({ token: h2.token, session: 'waiting', side: 'in' })
  t.after(() => waiting.destroy()); waiting.resume()
  await until(() => waitingTimers.size === 1, 'real deadline scheduled')
  const [id, fire] = waitingTimers.entries().next().value
  waitingTimers.delete(id)
  const closed = once(waiting, 'close', { signal: AbortSignal.timeout(2500) })
  fire()
  await closed
  await h2.running
  assert.equal(h2.starts(), 0, 'an expired half never starts a session')
  assert.equal(waitingTimers.size, 0)
})

/** linxiq as linxiq-mcp finds it, with sessions that say which process and which opening they had. */
function fakeRuntime(t) {
  const home = folder(t), script = join(home, 'linxiq.mjs')
  const write = version => writeFileSync(script, `
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const command = process.argv[2], option = name => process.argv[process.argv.indexOf(name) + 1]
async function session({ input = process.stdin, output = process.stdout, caller = process.pid } = {}) {
  let client = 'nobody', opened = false
  for await (const line of createInterface({ input })) {
    const { id, method, params } = JSON.parse(line)
    if (method === 'initialize') { client = params.clientInfo.name; output.write(JSON.stringify({ jsonrpc: '2.0', id, result: { version: '${version}' } }) + '\\n') }
    else if (method === 'notifications/initialized') opened = true
    else if (method === 'die') process.kill(process.pid, 'SIGKILL')
    else if (method !== 'wait') output.write(JSON.stringify({ jsonrpc: '2.0', id, result: { pid: process.pid, caller, client, opened, command, version: '${version}', size: params?.text?.length } }) + '\\n')
  }
  appendFileSync(${JSON.stringify(join(home, 'ended'))}, client + '\\n')
}
if (command === 'mcp') await session()
else if (process.env.HUB_FAILS) process.exit(2)
else { const { runMcpHub } = await import(${JSON.stringify(new URL('../products/linxiq-computer/mcp-hub.js', import.meta.url).href)}); await runMcpHub({ home: process.env.LINXIQ_HOME, key: option('--key'), version: '${version}', idleMs: 400, session }) }
process.exit(0)
`)
  write('1')
  const agent = (args = ['--as', 'codex'], env = {}) => {
    const child = spawn(native, args, { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, LINXIQ_HOME: home, LINXIQ_MCP_NODE: process.execPath, LINXIQ_MCP_SCRIPT: script, LINXIQ_MCP_WAIT: '60', ...env } })
    t.after(() => child.kill('SIGKILL'))
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    let id = 0
    const send = (method, params, request = true) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...(request ? { id: ++id } : {}), method, params }) + '\n')
    const next = async () => JSON.parse((await lines.next()).value)
    return { child, send, next, ask: async (method, params) => { send(method, params); return (await next()).result },
      open: async name => { send('initialize', { clientInfo: { name } }); await next(); send('notifications/initialized', undefined, false) } }
  }
  return { home, write, agent }
}
const built = { skip: existsSync(native) ? false : 'cargo build --release in products/linxiq-computer/mcp first' }

test('the windows of one Agent share a process; another Agent has its own', built, async t => {
  const { home, agent } = fakeRuntime(t)
  const one = agent(), two = agent(), other = agent(['mcp', '--as', 'claude-code'])
  await one.open('window one'); await two.open('window two'); await other.open('other')
  const [a, b, c] = [await one.ask('who'), await two.ask('who'), await other.ask('who')]
  assert.equal(a.pid, b.pid)
  assert.notEqual(a.pid, c.pid)
  assert.deepEqual([a.client, b.client, a.command, a.opened], ['window one', 'window two', 'mcp-hub', true])
  // Who asks is the program each window started, not the process they share.
  assert.deepEqual([a.caller, b.caller, c.caller], [one, two, other].map(item => item.child.pid))
  assert.equal((await one.ask('who', { text: 'x'.repeat(1_400_000) })).size, 1_400_000)
  two.child.stdin.end()
  const [code] = await once(two.child, 'exit')
  assert.equal(code, 0)
  await until(() => existsSync(join(home, 'ended')) && readFileSync(join(home, 'ended'), 'utf8').includes('window two'), 'the end of the session')
  assert.equal((await one.ask('who')).pid, a.pid)
  one.child.kill('SIGKILL')
  await until(() => readFileSync(join(home, 'ended'), 'utf8').includes('window one'), 'the session of a killed window')
})

test('when the shared process goes away the session goes on in a new one, and only what ran is answered with an error', built, async t => {
  const { write, agent } = fakeRuntime(t)
  const one = agent()
  await one.open('codex app')
  const before = await one.ask('who')
  one.send('wait')
  write('2')
  one.send('die', undefined, false)
  const lost = await one.next()
  assert.match(lost.error.message, /look at the result before doing it again/)
  one.send('who')
  assert.equal((await one.next()).method, 'notifications/tools/list_changed')
  const after = (await one.next()).result
  assert.notEqual(after.pid, before.pid)
  assert.deepEqual([after.version, after.client, after.opened], ['2', 'codex app', true])
})

test('linxiq that does not come back in time: the Agent is told so, and goes on when it is there again', built, async t => {
  const { home, agent } = fakeRuntime(t), script = join(home, 'linxiq.mjs')
  const one = agent(['--as', 'codex'], { LINXIQ_MCP_AGAIN: '5' })
  await one.open('codex app')
  renameSync(script, script + '.away')
  one.send('die', undefined, false)
  await new Promise(resolve => setTimeout(resolve, 500))
  // Asked while it is away: answered after the time it may take, and at once from then on.
  one.send('who')
  assert.match((await one.next()).error.message, /not running.*Nothing was sent/)
  const began = Date.now()
  one.send('who')
  assert.match((await one.next()).error.message, /not running/)
  assert.ok(Date.now() - began < 1_000)
  assert.equal(one.child.exitCode, null)
  renameSync(script + '.away', script)
  assert.equal((await one.next()).method, 'notifications/tools/list_changed')
  const { client, opened } = await one.ask('who')
  assert.deepEqual([client, opened], ['codex app', true])
})

test('windows opened together, and those that lose their process together, start one', built, async t => {
  const { agent } = fakeRuntime(t), windows = Array.from({ length: 6 }, () => agent())
  await Promise.all(windows.map((one, index) => one.open(`window ${index}`)))
  const pids = async () => new Set((await Promise.all(windows.map(one => one.ask('who')))).map(answer => answer.pid))
  assert.equal((await pids()).size, 1)
  windows[0].send('die', undefined, false)
  await Promise.all(windows.map(async one => assert.equal((await one.next()).method, 'notifications/tools/list_changed')))
  assert.equal((await pids()).size, 1)
})

test('a shared process that cannot start is not waited for', built, async t => {
  const { agent } = fakeRuntime(t), began = Date.now()
  const one = agent(['--as', 'codex'], { HUB_FAILS: '1' })
  assert.equal((await one.ask('who')).command, 'mcp')
  assert.ok(Date.now() - began < 30_000)
})

test('without an Agent name, or told not to share, it is linxiq mcp itself', built, async t => {
  const { agent } = fakeRuntime(t)
  for (const one of [agent([]), agent(['--as', 'codex'], { LINXIQ_MCP_HUB: '0' }), agent(['mcp', '--as', 'codex', '--verbose'])]) {
    assert.equal((await one.ask('who')).command, 'mcp')
    one.child.stdin.end()
    assert.equal((await once(one.child, 'exit'))[0], 0)
  }
})
