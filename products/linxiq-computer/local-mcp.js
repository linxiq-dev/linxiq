/**
 * The local MCP front for other Agents (Claude Code, Codex, Claude Desktop): one stdio MCP server that
 * aggregates the connectors of every online device in the account (docs/device-connectors.md, 9.3).
 *
 *   link_devices         the account's devices and the connectors each offers
 *   link_<tool>          a connector tool (computer, command, files; browser) with a `device` argument
 *
 * A computer's browsers with the linxiq extension are devices here too, named "<computer>/<browser>" (example-pc/Edge):
 * they are reached through the computer, on its connector browser:<id>.
 *
 * It keeps one controller and its encrypted connections for as long as the Agent runs, so calls after
 * the first reuse them. The tool list follows the devices online; changes send tools/list_changed.
 */
import { createInterface } from 'node:readline'
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { MCP_PROTOCOL_VERSION } from './mcp.js'
import { callAgentTool, describeAgentTool } from './agent-decision.js'
import { randomUUID } from 'node:crypto'
import { stepLabel } from '../../core/device-tools/step-label.js'

const DISCOVERY_TTL_MS = 30_000
/** The first tool list without a saved one: how long to wait for the devices before answering with what is known. */
const FIRST_LIST_WAIT_MS = 5_000
/** How long the list waits for one device's tools before keeping the ones it offered last time. */
const TOOLS_TIMEOUT_MS = 6_000
/** Never ask the Server for the device list more often than this, even when asked to refresh (it rate-limits). */
const LOOKUP_GAP_MS = 5_000
/** The connector of each tool name, so a call works while the device list is unavailable. */
const CONNECTOR_OF = { computer: 'computer', command: 'computer', files: 'computer', browser: 'browser', show_card: 'computer' }
/** show_card keeps DSH's name and target form ("screen:<device>"), so an Agent writes it the same everywhere. */
const SHOW_CARD = 'show_card'
const PREFIX = 'link_'
/**
 * Who calls (linxiq.com/operator): one session per process of this plugin, the Agent application (MCP clientInfo) and
 * its task, shown on the operated computer's screen next to each step.
 */
const TASK = { type: 'string', maxLength: 80, description: '一句话说明你正在做的整件事，会显示在被操作电脑的屏幕上（例如「上传第 3 期视频到抖音草稿箱」）。第一次调用时写，任务变了再写；不写就沿用上一次的。' }
const ASSISTANTS = { 'claude-code': 'Claude Code', 'claude-ai': 'Claude', 'codex-mcp-client': 'Codex', codex: 'Codex', antigravity: 'Antigravity' }
const PREVIEW = 'link_preview'
const previewAddress = url => `linxiq 实时预览 ${url}\n在 Codex 桌面端可用内置浏览器打开此地址，后续操作复用同一个标签页。无法使用内置浏览器时，把链接显示给用户。`
const newer = (a, b) => {
  const parts = value => String(value ?? '').split(/[.-]/).map(part => Number.parseInt(part, 10) || 0)
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0)
  return false
}

/**
 * What an Agent reads: a desktop result repeats its accessibility tree in data (tree_markdown, also inside a
 * run_steps observation) and the window list in an older shape (_legacy_windows). The device keeps them for
 * DSH's decision services; here the copies the text already carries are dropped, which halves a read.
 */
export function compactResult(content) {
  return (content ?? []).map(part => {
    if (part?.type !== 'text' || !part.text?.startsWith('{')) return part
    let value
    try { value = JSON.parse(part.text) } catch { return part }
    const text = typeof value?.text === 'string' ? value.text : ''
    let dropped = false
    const walk = node => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) return node.forEach(walk)
      if ('_legacy_windows' in node) { delete node._legacy_windows; dropped = true }
      if (typeof node.tree_markdown === 'string' && text.includes(node.tree_markdown.trim())) { delete node.tree_markdown; dropped = true }
      for (const child of Object.values(node)) walk(child)
    }
    walk(value?.data)
    return dropped ? { ...part, text: JSON.stringify(value) } : part
  })
}

/**
 * The tools as last seen, kept in the home so an Agent that starts gets its full tool list at once instead of
 * waiting for every device to answer (or getting link_devices alone when one is slow); it is refreshed behind.
 */
function readCatalog(file) {
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    return { at: 0, devices: Array.isArray(saved.devices) ? saved.devices : [], tools: new Map(Array.isArray(saved.tools) ? saved.tools : []) }
  } catch { return { at: 0, devices: [], tools: new Map() } }
}
function writeCatalog(file, catalog) {
  try {
    const tmp = file + '.' + process.pid + '.tmp'
    writeFileSync(tmp, JSON.stringify({ devices: catalog.devices.map(({ deviceId, name, platform, describe, browser, computer }) => ({ deviceId, name, platform, describe, ...(browser ? { browser, computer } : {}) })), tools: [...catalog.tools] }), { mode: 0o600 })
    renameSync(tmp, file)
  } catch {}
}

export function serveLocalMcp({ controller, version, preview, openJevSettings, input = process.stdin, output = process.stdout }) {
  const write = message => output.write(JSON.stringify(message) + '\n')
  const cacheFile = controller.home ? join(controller.home, 'mcp-catalog.json') : null
  let catalog = cacheFile ? readCatalog(cacheFile) : { at: 0, devices: [], tools: new Map() }, sent = null, inflight = null, lastLookup = 0, lastError = null
  const signatureOf = tools => [...tools].map(([name, entry]) => `${name}:${entry.devices.join(',')}:${entry.version ?? ''}`).join(';')
  // Tool calls in flight by the Agent's request id, for notifications/cancelled.
  const calls = new Map()
  const operator = { session: `agent-${randomUUID().slice(0, 8)}`, assistant: undefined, task: undefined }
  // The computers this operator acted on: told it is done when this plugin closes (they let go of its tabs and windows).
  const used = new Set()
  const farewell = () => Promise.race([
    Promise.all([...used].map(deviceId => controller.endOperator?.(deviceId, operator.session).catch(() => {}))),
    new Promise(resolve => setTimeout(resolve, 2_500).unref?.()),
  ])

  /** Online linxiq runtimes, their connectors and each connector tool's schema; one lookup at a time. */
  function discover(force = false) {
    if (!force && Date.now() - catalog.at < DISCOVERY_TTL_MS) return Promise.resolve(catalog)
    if (Date.now() - lastLookup < LOOKUP_GAP_MS) return inflight ?? Promise.resolve(catalog)
    lastLookup = Date.now()
    // The last failure (not signed in, the Server unreachable) is told when there is nothing else to show.
    inflight ??= lookup().then(found => { lastError = null; return found }, error => { lastError = error; throw error }).finally(() => { inflight = null })
    return inflight
  }

  async function lookup() {
    // A device that is online but did not describe itself this time (it just restarted, a slow answer) keeps
    // what it said last; it is still callable and answers for itself.
    const known = new Map(catalog.devices.filter(device => !device.browser).map(device => [device.deviceId, device]))
    const listed = (await controller.devices({ describe: true })).map(device => device.describe || !known.get(device.deviceId)?.describe ? device : { ...device, describe: known.get(device.deviceId).describe })
    // Computers (the linxiq runtime), and the browsers on each (the linxiq extension, through the computer).
    const computers = listed.filter(device => device.describe?.product === 'linxiq')
    const devices = computers.flatMap(computer => [computer, ...(computer.online === false ? [] : (computer.describe.browsers ?? []).map(browser => ({
      deviceId: computer.deviceId, name: `${computer.name}/${browser.name}`, platform: 'browser', online: true, browser: browser.id, computer: computer.name,
      describe: { product: 'linxiq-browser', appVersion: browser.version, connectors: [{ type: 'browser', connector: browser.connector, tools: browser.tools ?? ['browser'] }] },
    })))])
    const tools = new Map()
    // Every device's tool lists at once, each bounded: a slow device keeps the tools it had last time.
    const within = promise => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), TOOLS_TIMEOUT_MS))])
    const lists = await Promise.all(devices.flatMap(device => (device.describe.connectors ?? []).map(async connector => {
      try { return { device, connector, offered: (await within(controller.tools(device.deviceId, connector.connector ?? connector.type))).tools } }
      catch { return { device, connector, offered: null } }
    })))
    for (const { device, connector, offered } of lists) {
      if (!offered) {
        // Its tools as last seen, when the device does not answer the list now.
        for (const [name, entry] of catalog.tools) {
          if (entry.connector !== connector.type || !entry.devices.includes(device.name)) continue
          const current = tools.get(name)
          if (!current) tools.set(name, { ...entry, devices: [device.name] })
          else if (!current.devices.includes(device.name)) current.devices.push(device.name)
        }
        continue
      }
      for (const tool of offered) {
        // Devices of different versions can describe a tool differently: the newest runtime's schema wins.
        const entry = tools.get(tool.name)
        if (!entry || newer(device.describe.appVersion, entry.version)) tools.set(tool.name, { tool, connector: connector.type, version: device.describe.appVersion, devices: [...(entry?.devices ?? []), device.name] })
        else entry.devices.push(device.name)
      }
    }
    // A tool whose devices are offline for a moment stays listed (its schema as last seen): Agents lose a
    // tool that disappears from the list, and the device answers for itself when called.
    for (const [name, entry] of catalog.tools) if (!tools.has(name)) tools.set(name, { ...entry, devices: [] })
    catalog = { at: Date.now(), devices, tools }
    if (cacheFile) writeCatalog(cacheFile, catalog)
    // Tell the Agent when the list differs from the one it was last given (also after a first list answered early).
    if (sent !== null && signatureOf(tools) !== sent) write({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    return catalog
  }

  function listTools() {
    return [
      { name: `${PREFIX}devices`, description: 'List the devices of the linxiq account and the connectors each offers: computer on a linxiq computer, and browser on each of its browsers with the linxiq extension, named <computer>/<browser> (example-pc/Edge). Pass a device name to the other link_* tools.', inputSchema: { type: 'object', properties: { refresh: { type: 'boolean', description: 'Look again now instead of using the list from the last 30 seconds.' } }, additionalProperties: false } },
      ...(preview ? [{ name: PREVIEW, description: '在开始桌面操作前打开只看预览。优先使用已经运行的本机 linxiq，或返回可在 Codex 内置浏览器打开的预览地址。',
        inputSchema: { type: 'object', properties: { device: { type: 'string', description: '电脑名称或设备 ID' } }, required: ['device'], additionalProperties: false } }] : []),
      ...[...catalog.tools].filter(([name]) => name === SHOW_CARD).map(([, { tool, devices }]) => ({
        name: SHOW_CARD,
        description: `On a linxiq computer (${devices.join(', ') || 'none online now'}): ${tool.description}`,
        inputSchema: { ...tool.inputSchema, properties: { target: { type: 'string', description: `"screen:<device>"${devices.length ? `: ${devices.map(d => `screen:${d}`).join(', ')}` : ''}` }, ...(tool.inputSchema?.properties ?? {}) }, required: ['target', ...(tool.inputSchema?.required ?? [])] },
      })),
      ...[...catalog.tools].filter(([name]) => name !== SHOW_CARD).map(([name, entry]) => {
        const { devices } = entry
        const tool = describeAgentTool(entry.tool)
        return {
          name: `${PREFIX}${name}`,
          description: `On a linxiq device (${devices.join(', ') || 'none online now'}): ${tool.description}`,
          inputSchema: { ...tool.inputSchema, properties: { device: { type: 'string', description: devices.length ? `Device name: ${devices.join(', ')}` : 'Device name (none online now; link_devices lists them)' }, ...(tool.inputSchema?.properties ?? {}), task: TASK }, required: ['device', ...(tool.inputSchema?.required ?? [])] },
        }
      }),
    ]
  }

  /** A device by name or ID; a browser by its "<computer>/<browser>" name (or a computer's browser ID after the slash). */
  async function resolveDevice(name) {
    if (String(name).includes('/')) {
      const find = rows => rows.find(row => row.browser && (row.name.toLowerCase() === name.toLowerCase() || `${row.computer}/${row.browser}`.toLowerCase() === name.toLowerCase()))
      const row = find(catalog.devices) ?? find((await discover(true).catch(() => catalog)).devices)
      if (row) return row
      const { computer, browser } = await controller.resolveBrowser?.(name) ?? {}
      if (computer && browser) return { deviceId: computer.deviceId, name: `${computer.name}/${browser.name}`, platform: 'browser', browser: browser.id, computer: computer.name,
        describe: { product: 'linxiq-browser', connectors: [{ type: 'browser', connector: browser.connector, tools: browser.tools ?? ['browser'] }] } }
      throw new Error(`No browser "${name}" is connected now (link_devices lists the browsers as <computer>/<browser>)`)
    }
    return controller.resolve(name)
  }

  async function callTool(name, args = {}, signal) {
    if (name === PREVIEW && preview) {
      if (typeof args.device !== 'string' || !args.device) throw new Error('请指定要预览的电脑')
      const device = await controller.resolve(args.device)
      if (device.harnessVersion || !['darwin', 'win32', 'linux'].includes(device.platform)) throw new Error('请选择装有 linxiq 的电脑')
      if (signal.aborted) throw signal.reason
      const opened = await preview.open(device)
      return { content: [{ type: 'text', text: opened.url ? previewAddress(opened.url) : '已请求本机 linxiq 客户端打开仅查看窗口。' }] }
    }
    if (name === `${PREFIX}devices`) {
      let failure
      const { devices } = await discover(args.refresh === true).catch(error => { failure = lastError = error; return catalog })
      // A list that could not be fetched now is not "all offline": say why, and show the old list only as last seen.
      failure ??= lastError && Date.now() - catalog.at >= DISCOVERY_TTL_MS ? lastError : undefined
      if (failure) {
        const seen = devices.map(device => `${device.name} (${device.platform}): ${(device.describe?.connectors ?? []).map(c => `${c.type}[${c.tools.join(', ')}]`).join(' ')}`)
        return { content: [{ type: 'text', text: `The device list could not be fetched now: ${failure.message}${seen.length ? `\nLast seen (whether they are online now is unknown):\n${seen.join('\n')}` : ''}` }], isError: true }
      }
      const text = devices.length
        ? devices.map(device => `${device.name} (${device.platform}, ${device.online ? 'online' : 'offline'}): ${(device.describe.connectors ?? []).map(c => `${c.type}[${c.tools.join(', ')}]`).join(' ')}`).join('\n')
        : 'No linxiq device is online in this account.'
      return { content: [{ type: 'text', text }] }
    }
    if (name === SHOW_CARD) {
      const { target, ...rest } = args
      if (typeof target !== 'string' || !target.startsWith('screen:') || target.length <= 7) return { content: [{ type: 'text', text: 'target is "screen:<device>", a linxiq computer of the account (link_devices lists them)' }], isError: true }
      args = { device: target.slice(7), ...rest }
    } else if (!name.startsWith(PREFIX)) throw new Error(`Unknown tool ${name}`)
    const toolName = name === SHOW_CARD ? SHOW_CARD : name.slice(PREFIX.length)
    let entry = (await discover().catch(() => catalog)).tools.get(toolName)
    if (!entry) entry = (await discover(true).catch(() => catalog)).tools.get(toolName)
    // A known tool goes ahead without the list (it may be unavailable for a moment); the device answers for itself.
    if (!entry && CONNECTOR_OF[toolName]) entry = { connector: CONNECTOR_OF[toolName], devices: [] }
    if (!entry) return { content: [{ type: 'text', text: `No online device offers ${toolName}.` }], isError: true }
    const { device, task, ...rest } = args
    if (typeof task === 'string' && task.trim()) operator.task = task.trim().slice(0, 80)
    if (typeof device !== 'string' || !device) return { content: [{ type: 'text', text: `device is required: ${entry.devices.join(', ')}` }], isError: true }
    const target = await resolveDevice(device)
    // A tool the device does not offer (commands and files are off until its owner switches them on in the tray).
    const known = target.browser ? target : catalog.devices.find(row => row.deviceId === target.deviceId && !row.browser)
    const offered = known?.describe?.connectors?.flatMap(connector => connector.tools ?? [])
    if (offered?.length && !offered.includes(toolName)) {
      const off = toolName === 'command' || toolName === 'files' ? ` (its owner has not switched ${toolName === 'command' ? 'commands' : 'files'} on in linxiq on that computer)` : ''
      return { content: [{ type: 'text', text: `${target.name ?? device} does not offer ${toolName}${off}. It offers: ${offered.join(', ')}.` }], isError: true }
    }
    const operation = toolName === 'computer' && !signal.aborted ? preview?.begin(target, rest) : undefined
    try {
      const connector = target.browser ? target.describe.connectors[0].connector : entry.connector
      const meta = { 'linxiq.com/operator': { session: operator.session, ...(operator.task ? { task: operator.task } : {}), ...(operator.assistant ? { assistant: operator.assistant } : {}) },
        'linxiq.com/step': { label: stepLabel(toolName === 'command' ? { action: 'command', command: [String(rest.command ?? '').slice(0, 60)] } : toolName === 'files' ? { action: rest.action ?? 'files', name: rest.path } : rest), ...(operator.assistant ? { assistant: operator.assistant } : {}) } }
      used.add(target.deviceId)
      const invoke = input => controller.call(target.deviceId, connector, toolName, input, { signal, meta })
      const result = await callAgentTool({ toolName, args: rest, target, invoke, openJevSettings, signal })
      operation?.finish(signal.aborted ? 'cancelled' : result.isError ? 'failed' : 'returned')
      const content = compactResult(result.content)
      const url = signal.aborted ? undefined : await operation?.link()
      if (url) content.push({ type: 'text', text: previewAddress(url) })
      return { content, ...(result.isError ? { isError: true } : {}) }
    } catch (error) {
      operation?.finish(signal.aborted ? 'cancelled' : 'failed')
      throw error
    }
  }

  async function handle(message) {
    const { id, method, params = {} } = message
    if (id === undefined) {
      if (method === 'notifications/cancelled') calls.get(params?.requestId)?.abort(new Error(String(params?.reason ?? 'Cancelled by the Agent')))
      return
    }
    try {
      if (method === 'initialize') {
        void discover().catch(() => {})
        const client = String(params?.clientInfo?.name ?? '').trim()
        if (client) operator.assistant = ASSISTANTS[client.toLowerCase()] ?? client.slice(0, 40)
        const instructions = 'linxiq: operate the computers and browsers of your account. Call link_devices first.'
          + (preview ? ' 开始桌面操作前调用 link_preview。如果返回本地预览地址，Codex 桌面端可以用内置浏览器打开并复用同一个标签页。' : '')
        return write({ jsonrpc: '2.0', id, result: { protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : MCP_PROTOCOL_VERSION, capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'linxiq', version }, instructions } })
      }
      if (method === 'ping') return write({ jsonrpc: '2.0', id, result: {} })
      if (method === 'tools/list') {
        // The saved list answers at once; a fresh one follows as tools/list_changed when it differs.
        // Without one, wait for the devices at most a few seconds: a slow device must not hold every tool back.
        const looking = discover().catch(() => {})
        if (!catalog.tools.size) await Promise.race([looking, new Promise(resolve => setTimeout(resolve, FIRST_LIST_WAIT_MS))])
        sent = signatureOf(catalog.tools)
        return write({ jsonrpc: '2.0', id, result: { tools: listTools() } })
      }
      if (method === 'tools/call') {
        const cancel = new AbortController()
        calls.set(id, cancel)
        try { return write({ jsonrpc: '2.0', id, result: await callTool(params.name, params.arguments ?? {}, cancel.signal) }) }
        catch (error) { return write({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: cancel.signal.aborted ? `Cancelled: ${cancel.signal.reason?.message ?? ''}` : String(error?.message ?? error) }], isError: true } }) }
        finally { calls.delete(id) }
      }
      write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
    } catch (error) {
      write({ jsonrpc: '2.0', id, error: { code: -32603, message: String(error?.message ?? error) } })
    }
  }

  const lines = createInterface({ input, crlfDelay: Infinity })
  lines.on('line', line => {
    if (!line.trim()) return
    let message
    try { message = JSON.parse(line) } catch { return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) }
    void handle(message)
  })
  return new Promise(done => lines.once('close', () => { void farewell().finally(done) }))
}
