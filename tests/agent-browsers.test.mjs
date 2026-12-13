import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentBrowsers, agentLaunchArgs, agentName } from '../products/linxiq-computer/agent-browsers.js'
import { BrowserHub, browsersFile } from '../products/linxiq-computer/browsers.js'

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
