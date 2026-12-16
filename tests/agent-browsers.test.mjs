import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentBrowsers, agentLaunchArgs, agentName } from '../products/linxiq-computer/agent-browsers.js'
import { BrowserHub, browsersFile } from '../products/linxiq-computer/browsers.js'
import { browserNetworkArgs, checkBrowserNetwork, matchProxyChallenge, probeBrowserProxy } from '../products/linxiq-computer/browser-network.js'

/** A linxiq home, the shipped extension (version `version`), and an AgentBrowsers with fakes for the browser side. */
function setup(t, { installed = ['edge', 'chrome'], version = '0.8.6' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'lx-agent-browsers-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const source = join(home, 'shipped')
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, 'manifest.json'), JSON.stringify({ version }))
  writeFileSync(join(source, 'background.js'), '// worker')
  const running = new Set(), launched = [], installs = [], setups = []
  const agents = new AgentBrowsers({
    home, token: () => 't'.repeat(43), source: () => source, installed: brand => installed.includes(brand),
    connected: id => running.has(id),
    waitFor: async id => { await new Promise(resolve => setTimeout(resolve, 20)); running.add(id); return true },
    launch: (brand, args) => launched.push({ brand, args }),
    install: async options => { installs.push(options); running.add(`chrome-${options.profile}`); return {} },
    // Edge's one-time setup: the browser records developer mode in Secure Preferences.
    setup: async ({ data }) => {
      setups.push(data)
      mkdirSync(join(data, 'Default'), { recursive: true })
      writeFileSync(join(data, 'Default', 'Secure Preferences'), JSON.stringify({ extensions: { ui: { developer_mode: true } } }))
    },
  })
  return { home, agents, running, launched, installs, setups }
}

test('an Agent browser: created with a name of its own, found by name or title, named Agent·<name>', t => {
  const { agents } = setup(t)
  const made = agents.create({ name: '  小红书 ' })
  assert.match(made.id, /^agent-[0-9a-f]{6}$/)
  assert.deepEqual({ name: made.name, brand: made.brand, title: made.title, browser: made.browser, running: made.running },
    { name: '小红书', brand: 'edge', title: 'Agent·小红书', browser: `edge-${made.id}`, running: false })
  for (const which of ['小红书', 'Agent·小红书', made.id, made.browser]) assert.equal(agents.find(which)?.id, made.id, which)
  assert.throws(() => agents.create({ name: '小红书' }), { code: 'ALREADY_EXISTS' })
  for (const bad of ['', '   ', 'a/b', 'a\\b', 'x'.repeat(25), 'bell\u0007']) assert.throws(() => agents.create({ name: bad }), { code: 'INVALID_ARGUMENT' }, bad)
  assert.throws(() => agents.create({ name: 'Brave', brand: 'brave' }), { code: 'INVALID_ARGUMENT' })
  assert.equal(agents.create({ name: '工作', brand: 'chrome' }).brand, 'chrome')
  assert.deepEqual(agents.list().map(item => item.name), ['小红书', '工作'])
  assert.equal(agentName('小红书号2'), '小红书号2')
  assert.equal(agentName(' 小红书\t号3 '), '小红书 号3')
})

test('without Edge an Agent browser is Chrome; with neither it is refused', t => {
  assert.equal(setup(t, { installed: ['chrome'] }).agents.create({ name: 'a' }).brand, 'chrome')
  assert.throws(() => setup(t, { installed: [] }).agents.create({ name: 'a' }), { code: 'BROWSER_NOT_INSTALLED' })
  assert.throws(() => setup(t, { installed: ['chrome'] }).agents.create({ name: 'a', brand: 'edge' }), { code: 'BROWSER_NOT_INSTALLED' })
})

test('Edge starts with its own data folder and the extension, no sync, no window for an Agent, a blank one for the person', async t => {
  const { home, agents, launched, setups, running } = setup(t)
  const made = agents.create({ name: '小红书' })
  // Two calls at once start it once.
  const [first, second] = await Promise.all([agents.open('小红书'), agents.open(made.id)])
  assert.deepEqual(first, { opened: true, connected: true, browser: made.browser })
  assert.equal(second, first)
  assert.equal(launched.length, 1)
  const data = join(home, 'agent-browsers', made.id), extension = join(home, 'browsers', made.browser)
  assert.deepEqual(launched[0], { brand: 'edge', args: [`--user-data-dir=${data}`, `--load-extension=${extension}`, '--no-first-run', '--no-default-browser-check', '--disable-sync', '--silent-debugger-extension-api', '--disable-features=msImplicitSignin,msEdgeMacImplicitSignin', '--no-startup-window'] })
  // Set up once (developer mode) before its first start; not again.
  assert.deepEqual(setups, [data])
  const link = JSON.parse(readFileSync(join(extension, 'link.json'), 'utf8'))
  assert.deepEqual(link, { token: 't'.repeat(43), brand: 'edge', profile: made.id, profileName: '小红书', agent: true })
  assert.equal(JSON.parse(readFileSync(join(extension, 'manifest.json'), 'utf8')).version, '0.8.6')
  // Running: the person's 打开 asks for a window in it; an Agent's open does nothing.
  assert.deepEqual(await agents.open('小红书'), { opened: false, connected: true, browser: made.browser })
  assert.equal(launched.length, 1)
  await agents.open('小红书', { window: true })
  assert.deepEqual(launched[1].args.slice(-1), ['about:blank'])
  assert.deepEqual(agentLaunchArgs({ brand: 'chrome', data: 'd', extension: 'e', window: true }), ['--user-data-dir=d', '--no-first-run', '--no-default-browser-check', '--disable-sync', '--silent-debugger-extension-api', 'about:blank'])
  assert.deepEqual(agentLaunchArgs({ brand: 'edge', data: 'd', extension: 'e', window: true, extra: ['--remote-debugging-port=0'] }).slice(-2), ['--remote-debugging-port=0', 'about:blank'])
  running.clear()
  await agents.open('小红书')
  assert.equal(setups.length, 1, 'set up once')
  await assert.rejects(agents.open('没有这个'), { code: 'BROWSER_NOT_FOUND' })
})

test('Chrome gets the extension through its extensions page once, then starts with its data folder only', async t => {
  const { home, agents, launched, installs, running } = setup(t)
  const made = agents.create({ name: '工作', brand: 'chrome' })
  const opened = await agents.open('工作')
  assert.equal(opened.installed, true)
  assert.equal(installs.length, 1)
  assert.deepEqual({ brand: installs[0].brand, profile: installs[0].profile, profileName: installs[0].profileName, link: installs[0].link },
    { brand: 'chrome', profile: made.id, profileName: '工作', link: { agent: true } })
  installs[0].launch()
  assert.equal(launched[0].args.at(-1), 'about:blank')
  assert.ok(!launched[0].args.some(arg => arg.startsWith('--load-extension')))
  // Chrome records the unpacked extension in the profile: the next start needs no setup.
  const data = join(home, 'agent-browsers', made.id), extension = join(home, 'browsers', made.browser)
  mkdirSync(join(data, 'Default'), { recursive: true })
  writeFileSync(join(data, 'Default', 'Secure Preferences'), JSON.stringify({ extensions: { settings: { mfacepnecfamadkniiklkokeihlijbba: { path: extension, state: 1 } } } }))
  running.clear()
  assert.equal((await agents.open('工作')).connected, true)
  assert.equal(installs.length, 1)
  assert.deepEqual(launched.at(-1).args, [`--user-data-dir=${data}`, '--no-first-run', '--no-default-browser-check', '--disable-sync', '--silent-debugger-extension-api', '--no-startup-window'])
})

test('removing an Agent browser is refused while it runs, then takes its folders and sign-ins', async t => {
  const { home, agents, running } = setup(t)
  const made = agents.create({ name: '小红书号2' })
  await agents.open(made.id)
  const data = join(home, 'agent-browsers', made.id)
  mkdirSync(join(data, 'Default'), { recursive: true })
  writeFileSync(join(data, 'Default', 'Cookies'), 'signed in')
  assert.throws(() => agents.remove('小红书号2'), { code: 'BROWSER_RUNNING' })
  assert.deepEqual(agents.closed(), [])
  running.clear()
  assert.deepEqual(agents.closed(), [{ id: made.browser, brand: 'edge', profile: made.id, profileName: '小红书号2', name: 'Agent·小红书号2', agent: true }])
  assert.deepEqual(agents.remove('Agent·小红书号2'), { removed: made.id, name: '小红书号2' })
  assert.equal(existsSync(data), false)
  assert.equal(existsSync(join(home, 'browsers', made.browser)), false)
  assert.deepEqual(agents.list(), [])
})

test('a newer extension reaches the Agent browsers: the folder gets the files, a running one reloads', async t => {
  const { home, agents, running } = setup(t)
  const made = agents.create({ name: 'a' })
  await agents.open(made.id)
  writeFileSync(join(home, 'shipped', 'manifest.json'), JSON.stringify({ version: '0.8.7' }))
  const reloaded = []
  agents.refresh(id => reloaded.push(id))
  assert.deepEqual(reloaded, [made.browser])
  assert.equal(JSON.parse(readFileSync(join(home, 'browsers', made.browser, 'manifest.json'), 'utf8')).version, '0.8.7')
  running.clear()
  agents.refresh(id => reloaded.push(id))
  assert.equal(reloaded.length, 1, 'nothing newer: nothing reloads')
})

test("the browser hub names an Agent browser by its own name and does not count it among the person's profiles", t => {
  const home = mkdtempSync(join(tmpdir(), 'lx-agent-hub-'))
  const hub = new BrowserHub({ file: browsersFile(home) })
  t.after(() => { hub.close(); rmSync(home, { recursive: true, force: true }) })
  const socket = () => ({ send() {}, close() {} })
  hub.register(socket(), { type: 'hello', token: hub.token(), brand: 'edge', profile: 'Default', profileName: '个人' })
  hub.register(socket(), { type: 'hello', token: hub.token(), brand: 'edge', profile: 'agent-3f9a2c', profileName: '小红书' })
  assert.deepEqual(hub.list().map(item => [item.id, item.name, item.agent ?? false]), [['edge-default', 'Edge', false], ['edge-agent-3f9a2c', 'Agent·小红书', true]])
})

test('per-profile proxy settings validate before launch and an unreachable proxy prevents launch', async t => {
  const { agents, launched } = setup(t)
  const chosen = agents.create({ name: '工作' })
  const other = agents.create({ name: '测试' })
  const network = { mode: 'proxy', url: 'socks5://proxy.example.test:1080' }
  agents.probeProxy = async () => ({ ip: '192.0.2.12' })
  await agents.setNetwork(chosen.id, network)
  assert.equal(agents.find(other.id).network, undefined)
  agents.probeProxy = async () => { throw new Error('模拟代理连接失败') }
  await assert.rejects(agents.open(chosen.id), /模拟代理连接失败/)
  assert.equal(launched.length, 0)
  await agents.open(other.id)
  assert.equal(launched.some(({ args }) => args.some(value => value.startsWith('--proxy-server='))), false)
})

test('proxy launch flags, hostname-based SOCKS probing, and authentication scope are explicit', async () => {
  const http = checkBrowserNetwork({ mode: 'proxy', url: 'http://proxy.example.test:8080', secret: '演示代理' })
  assert.ok(matchProxyChallenge(http, { host: 'proxy.example.test', port: 8080 }))
  assert.equal(matchProxyChallenge(http, { host: 'else.example.test', port: 8080 }), false)
  assert.equal(matchProxyChallenge(http, { host: 'proxy.example.test', port: 9090 }), false)
  assert.throws(() => checkBrowserNetwork({ mode: 'proxy', url: 'https://proxy.example.test' }), /代理地址/)
  assert.equal(checkBrowserNetwork({ mode: 'proxy', url: 'socks5://proxy.example.test', secret: '演示代理' }).secret, '演示代理')
  const socks = checkBrowserNetwork({ mode: 'proxy', url: 'socks5://proxy.example.test:1080' })
  assert.ok(browserNetworkArgs(socks).includes('--webrtc-ip-handling-policy=disable_non_proxied_udp'))
  assert.ok(browserNetworkArgs(socks).some(arg => arg.includes('~NOTFOUND')))
  assert.deepEqual(browserNetworkArgs({ mode: 'direct' })[0], '--no-proxy-server')
  const result = await probeBrowserProxy(socks, 'https://remote.example.test', { request: async config => {
    assert.match(config, /socks5h:\/\/proxy\.example\.test/)
    return '{"ip":"192.0.2.12","country":"JP"}'
  } })
  assert.equal(result.ip, '192.0.2.12')
  assert.equal(result.region, '日本')
})

test('only the selected Agent browser gets its authenticated SOCKS5 relay', async t => {
  const { agents, launched, running } = setup(t)
  const chosen = agents.create({ name: '测试' }), other = agents.create({ name: '工作' })
  let closed = 0
  agents.probeProxy = async () => ({ ip: '192.0.2.12' })
  agents.createRelay = async network => {
    assert.equal(network.secret, '演示代理')
    return { url: 'socks5://localhost:1081', close: () => { closed++ } }
  }
  await agents.setNetwork(chosen.id, { mode: 'proxy', url: 'socks5://proxy.example.test', secret: '演示代理' })
  await agents.open(chosen.id)
  await agents.open(other.id)
  assert.deepEqual(launched[0].args.filter(flag => flag.startsWith('--proxy-server')), ['--proxy-server=socks5://localhost:1081'])
  assert.ok(!launched[1].args.some(flag => flag.startsWith('--proxy-server')))
  running.delete(chosen.browser)
  agents.refreshRelays()
  await new Promise(resolve => setTimeout(resolve, 3120))
  assert.equal(closed, 1)
  assert.equal(agents.find(other.id).running, true)
})

test('devtools: an Agent browser for Playwright on this computer starts with a debugging port; one running without it starts again only when asked', async t => {
  const { createServer } = await import('node:http')
  const { once } = await import('node:events')
  const home = mkdtempSync(join(tmpdir(), 'lx-agent-devtools-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const source = join(home, 'shipped'); mkdirSync(source, { recursive: true })
  writeFileSync(join(source, 'manifest.json'), JSON.stringify({ version: '0.10.0' })); writeFileSync(join(source, 'background.js'), '// worker')
  // The browser's DevTools as a browser with a debugging port answers it.
  const devtools = createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${devtools.address().port}/devtools/browser/abc` })) })
  devtools.listen(0, '127.0.0.1'); await once(devtools, 'listening'); t.after(() => devtools.close())
  const running = new Set(), launched = [], killed = []
  const agents = new AgentBrowsers({ home, token: () => 't'.repeat(43), source: () => source, installed: () => true,
    connected: id => running.has(id), waitFor: async id => { running.add(id); return true },
    launch: (brand, args) => {
      launched.push(args)
      const data = args.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length)
      if (args.includes('--remote-debugging-port=0')) { mkdirSync(data, { recursive: true }); writeFileSync(join(data, 'DevToolsActivePort'), `${devtools.address().port}\n/devtools/browser/abc\n`) }
    },
    setup: async ({ data }) => { mkdirSync(join(data, 'Default'), { recursive: true }); writeFileSync(join(data, 'Default', 'Secure Preferences'), JSON.stringify({ extensions: { ui: { developer_mode: true } } })) },
    kill: async data => { killed.push(data); running.clear() } })
  const made = agents.create({ name: '测试' })
  // Started now with the port: the address comes back.
  const first = await agents.devtools('测试', { beforeRestart: () => assert.fail('a stopped browser needs no restart reservation') })
  assert.equal(first.url, `ws://127.0.0.1:${devtools.address().port}/devtools/browser/abc`)
  assert.ok(launched.at(-1).includes('--remote-debugging-port=0') && launched.at(-1).includes('--remote-debugging-address=127.0.0.1'))
  // Running with it: the same address, nothing started.
  const count = launched.length
  assert.equal((await agents.devtools(made.id)).url, first.url)
  assert.equal(launched.length, count)
  // Running without it (started as usual): refused unless restart, then its processes end and it starts with it.
  rmSync(join(home, 'agent-browsers'), { recursive: true, force: true })
  const data = launched.at(-1).find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length)
  rmSync(join(data, 'DevToolsActivePort'), { force: true })
  await assert.rejects(agents.devtools('测试'), { code: 'BROWSER_RESTART_NEEDED' })
  await assert.rejects(agents.devtools('测试', { restart: true, beforeRestart: () => { throw new Error('等待本人协助') } }), /等待本人协助/)
  assert.deepEqual(killed, [])
  const again = await agents.devtools('测试', { restart: true })
  assert.equal(again.restarted, true); assert.deepEqual(killed, [data])
  await assert.rejects(agents.devtools('没有'), { code: 'BROWSER_NOT_FOUND' })
  const chrome = agents.create({ name: '新浏览器', brand: 'chrome' })
  agents.install = async options => { options.launch(); running.add(chrome.browser) }
  await agents.devtools(chrome.id, { autoSetup: true })
  assert.equal(launched.at(-1).at(-1), 'about:blank')
  assert.ok(launched.at(-1).includes('--remote-debugging-address=127.0.0.1'))
})

test('the processes of one Agent browser end: those of its data folder only', async () => {
  const { killDataFolder } = await import('../products/linxiq-computer/agent-browsers.js')
  const signals = []
  const ps = ['  101 /Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge --user-data-dir=/u/agent-1 --no-first-run',
    '  102 /Applications/Microsoft Edge.app/Contents/Frameworks/Helper --type=renderer --user-data-dir=/u/agent-1',
    '  103 /Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge --user-data-dir=/u/agent-10 --no-first-run',
    '  104 /Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'].join('\n')
  await killDataFolder('/u/agent-1', { platform: 'darwin', exec: async () => ps, kill: (pid, signal) => { signals.push([pid, signal]); if (signal === 0) throw new Error('gone') } })
  assert.deepEqual(signals.filter(([, signal]) => signal === 'SIGTERM').map(([pid]) => pid), [101, 102])
  const commands = []
  await killDataFolder('C:\\Users\\Alex\\AppData\\Local\\linxiq\\agent-browsers\\agent-1', { platform: 'win32', exec: async (file, args) => { commands.push([file, args.at(-1)]); return '' } })
  assert.equal(commands[0][0], 'powershell.exe')
  assert.match(commands[0][1], /Name = 'msedge\.exe' OR Name = 'chrome\.exe'/)
  assert.match(commands[0][1], /\[regex\]::Escape\('C:\\Users\\Alex\\AppData\\Local\\linxiq\\agent-browsers\\agent-1'\)/)
  assert.ok(commands[0][1].includes('(?:\\s|$)'))
})

test('an Agent browser left running without a window is started again, once for all who wait, with what it had', async t => {
  const { agents, running, launched } = setup(t), made = agents.create({ name: '工作' }), killed = []
  agents.kill = async data => { killed.push(data); running.delete(made.browser) }
  assert.equal(await agents.revive(made.id), false, 'one that does not run is simply opened')
  await agents.open(made.id)
  const before = launched.length
  assert.deepEqual(await Promise.all([agents.revive(made.id), agents.revive(made.id)]), [true, true])
  assert.equal(killed.length, 1); assert.equal(launched.length, before + 1)
  assert.equal(launched.at(-1).args.find(arg => arg.startsWith('--user-data-dir=')), launched[before - 1].args.find(arg => arg.startsWith('--user-data-dir=')))
  assert.equal(agents.find(made.id).running, true)
  assert.ok(!launched.at(-1).args.includes('--no-startup-window'), 'with a window, which keeps it going')
  // One that does not go away is left alone.
  agents.kill = async () => {}
  assert.equal(await agents.revive(made.id), false)
})

test('an Agent browser that does not stay without a window is started with one', async t => {
  const { agents, running, launched } = setup(t), made = agents.create({ name: '工作' }), waits = []
  agents.waitFor = async (id, ms) => { waits.push(ms); const there = !launched.at(-1).args.includes('--no-startup-window'); if (there) running.add(id); return there }
  assert.deepEqual(await agents.open(made.id), { opened: true, connected: true, browser: made.browser })
  assert.deepEqual(launched.slice(-2).map(({ args }) => args.includes('--no-startup-window')), [true, false])
  assert.equal(waits.length, 2)
})
