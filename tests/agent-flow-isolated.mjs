// Called by ext-test/flow.mjs with its isolated browser, extension build, and local HTTP fixture.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentBrowsers } from '../products/linxiq-computer/agent-browsers.js'
import { resolveToolTarget } from '../products/linxiq-computer/browser-target.js'
import { prepareFlowRunner, runPlaywrightFlow, withFlowNavigation } from '../products/linxiq-computer/playwright-flow.js'

export function isolatedFlowBrowsers({ home, extension, chrome, hub, port }) {
  const children = new Map(), launches = [], stops = []
  async function stop(data) {
    const child = children.get(data)
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    child.kill()
    await exited
  }
  const agents = new AgentBrowsers({
    home, token: () => hub.token(), port: () => port, source: () => extension, installed: () => true,
    connected: id => hub.browsers.has(id), waitFor: (id, ms) => hub.waitFor(id, ms),
    setup: async ({ data }) => {
      // This binary is Chrome for Testing. Stub only Edge's one-time developer-mode setup.
      mkdirSync(join(data, 'Default'), { recursive: true })
      writeFileSync(join(data, 'Default', 'Secure Preferences'), JSON.stringify({ extensions: { ui: { developer_mode: true } } }))
    },
    launch: (_brand, args) => {
      const data = args.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length)
      launches.push({ data, debug: args.includes('--remote-debugging-port=0') && args.includes('--remote-debugging-address=127.0.0.1') })
      children.set(data, spawn(chrome, ['--headless=new', '--disable-background-networking', ...args],
        { stdio: 'ignore', env: { PATH: process.env.PATH } }))
    },
    kill: async data => { stops.push(data); await stop(data) },
  })
  return { agents, launches, stops, close: () => Promise.all([...children.keys()].map(stop)) }
}

export async function checkFlowStartup({ fixture, hub, base, check }) {
  const { agents, launches, stops } = fixture
  const profile = agents.create({ name: '普通启动测试' }), id = profile.browser
  const definition = { name: '读取本机测试页', sites: ['127.0.0.1'], params: [],
    steps: [{ action: 'open', url: base + '/?case=startup' }, { action: 'text', target: { text: '出发地' } }] }
  const session = 'start-replay', handoffSession = 'start-handoff'
  const operator = { id: 'aabbccdd', label: '测试 Agent' }
  async function browserCall(args, options) {
    const message = { jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: {
      name: 'browser', arguments: args, _meta: { 'linxiq.com/operator': operator },
    } }
    const reply = await hub.call(id, 'link.mcp', { connector: 'browser', message }, null, options)
    return JSON.parse(reply.message.result.content[0].text)
  }
  const computer = { deviceId: 'desk-fixture', name: 'DESK-PC' }
  const linker = {
    async resolveBrowser() {
      return { browser: { id, name: profile.title, connector: 'browser:' + id, agent: true }, computer, closed: !agents.find(id).running }
    },
    browserOpen: (_, browser) => agents.open(browser),
  }
  async function run(runner, flow = definition) {
    const args = { action: 'flow', flow, session, runner }
    await resolveToolTarget(linker, 'DESK-PC/' + profile.title, 'browser', 'browser', args)
    const flowTab = (options = {}) => hub.call(id, 'link.flow-tab', { session, operator, ...options }, null)
    const { connection, runner: selected } = await prepareFlowRunner({
      requested: runner, profile: agents.find(id), steps: flow.steps, agentBrowsers: agents,
      borrowing: () => false, restartStatus: () => hub.call(id, 'link.flow-restart', {}, null), flowTab,
    })
    if (!connection) return { ...await browserCall(args), runner: selected }
    try {
      return await withFlowNavigation(connection.page, flow.sites, {}, () => runPlaywrightFlow({
        ...connection, flow, steps: flow.steps, params: {}, ensureTab: () => flowTab({ check: true }),
      }))
    } finally { await connection.close() }
  }

  const before = launches.length
  const ordinary = await run('extension')
  const data = launches.at(-1).data
  check(ordinary.success && ordinary.runner === 'extension' && launches.length === before + 1 && !launches.at(-1).debug,
    'a closed Agent browser starts normally and completes an explicit extension flow')
  if (!ordinary.success) throw new Error(ordinary.error ?? 'isolated extension replay failed')
  const opened = await browserCall({ action: 'open', session: handoffSession, url: base + '/?case=restart-handoff' })
  if (!opened.success) throw new Error(opened.error ?? 'isolated handoff tab did not open')
  const handoff = Promise.withResolvers(), finished = Promise.withResolvers()
  const onEvent = hub.onEvent
  hub.onEvent = (browser, event) => {
    onEvent(browser, event)
    if (browser === id && event.kind === 'handoff') handoff.resolve()
    if (browser === id && event.kind === 'handoff.completed') finished.resolve()
  }
  const cancel = new AbortController()
  const wait = browserCall({ action: 'handoff', session: handoffSession, reason: '测试重启时等待协助' }, { signal: cancel.signal })
  void wait.catch(() => {})
  const timer = setTimeout(() => handoff.reject(new Error('isolated handoff was not published')), 10_000)
  try {
    await handoff.promise
    const fallback = await run()
    check(fallback.success && fallback.runner === 'extension' && stops.length === 0 && !launches.at(-1).debug,
      'a pending handoff in another session makes automatic replay fall back to extension without restarting')
    const error = await run('playwright').then(() => undefined, error => error)
    check(/等待本人协助/.test(error?.message) && stops.length === 0 && !launches.at(-1).debug,
      'a pending handoff makes explicit Playwright report the reason without restarting')
    cancel.abort()
    const finishTimer = setTimeout(() => finished.reject(new Error('isolated handoff did not finish')), 10_000)
    try { await finished.promise } finally { clearTimeout(finishTimer) }
  } finally {
    clearTimeout(timer)
    hub.onEvent = onEvent
    cancel.abort()
    await wait.catch(() => {})
  }
  const result = await run()
  check(result.success && result.runner === 'playwright' && result.completed === 2 &&
    launches.length === before + 2 && launches.at(-1).debug && stops.length === 1 && stops[0] === data,
    'automatic Playwright restarts only the running ordinary Agent browser and completes the flow')
}
