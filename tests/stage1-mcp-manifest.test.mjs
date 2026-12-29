import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createLocalMcpGateway, mapPluginToolName } from '../products/linxiq-computer/mcp-gateway.js'
import { createMcpDeviceTools } from '../products/linxiq-computer/mcp-device-tools.js'
import { FLOWS_TOOL, SECRETS_TOOL } from '../products/linxiq-computer/local-mcp.js'
import {
  createLinkServicesCoreTool, createLinkStorageCoreTool,
} from '../products/linxiq-computer/mcp-core-tools.js'

const here = dirname(fileURLToPath(import.meta.url))
const manifestPath = [
  process.env.LINXIQ_REMOTE_DIR && resolve(process.env.LINXIQ_REMOTE_DIR, 'products/remote-server/src/contracts/mcp-manifest.ts'),
  resolve(here, '../../linxiq-remote/products/remote-server/src/contracts/mcp-manifest.ts'),
].find(p => p && existsSync(p))
if (!manifestPath) throw new Error('Cannot locate mcp-manifest.ts; set LINXIQ_REMOTE_DIR')
const { BUILTIN_MCP_TOOLS, RETIRED_MCP_TOOLS, pluginMcpToolName } = await import(pathToFileURL(manifestPath).href)

const EXPECTED_16 = [
  'link_assist', 'link_browser', 'link_browser_profiles', 'link_canvas', 'link_command', 'link_computer',
  'link_context', 'link_devices', 'link_feedback', 'link_files', 'link_flows', 'link_plugin_events',
  'link_preview', 'link_secrets', 'link_services', 'link_storage',
].sort()

const stripDescriptions = value => {
  if (Array.isArray(value)) return value.map(stripDescriptions)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'description').map(([k, v]) => [k, stripDescriptions(v)]))
}

const secretsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...SECRETS_TOOL.inputSchema.properties,
    op: { type: 'string', enum: ['status', 'list', 'request', 'run'] },
    action: { type: 'string', enum: ['status', 'list', 'propose', 'request', 'run'] },
  },
}
const flowsSchema = {
  ...FLOWS_TOOL.inputSchema,
  properties: {
    ...FLOWS_TOOL.inputSchema.properties,
    op: { type: 'string', enum: ['list', 'get', 'save', 'delete', 'run'] },
    visibility: { type: 'string', enum: ['private', 'team'] },
    teamId: { type: 'string' },
    baseRev: { type: 'number' },
    flow: { type: 'object' },
    params: { type: 'object' },
  },
  required: [], anyOf: [{ required: ['action'] }, { required: ['op'] }],
}

test('mcp-manifest 声明 1.0 真实 16 个内建工具：link_canvas 未退役、link_env/link_vault 不在网关内建表', () => {
  const names = BUILTIN_MCP_TOOLS.map(t => t.name).sort()
  assert.deepEqual(names, EXPECTED_16)
  assert.equal(new Set(names).size, 16)
  for (const retired of [...RETIRED_MCP_TOOLS, 'link_env', 'link_vault']) {
    assert.ok(!names.includes(retired), `${retired} must not be a builtin 1.0 tool`)
  }
  assert.ok(!RETIRED_MCP_TOOLS.includes('link_canvas'), 'link_canvas must not be retired')
  assert.equal(pluginMcpToolName('wechat', 'wechat_send'), mapPluginToolName('wechat', 'wechat_send'))
  assert.equal(pluginMcpToolName('wechat', 'send'), mapPluginToolName('wechat', 'send'))
  assert.equal(mapPluginToolName('wechat', 'wechat_send'), 'link_wechat_send')
})

test('真实网关 tools/list 与 mcp-manifest.ts 的 16 个内建工具集合、required 与 schema 对齐', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lx-manifest-test-'))
  const computer = {
    deviceId: 'pc-1', name: 'QA-Mac', online: true, platform: 'darwin',
    describe: {
      product: 'linxiq', machineId: 'm-1', appVersion: '1.0.0', vault: { open: true },
      connectors: [{ type: 'computer', tools: ['computer', 'command', 'files', 'services', 'canvas'] }],
    },
  }
  const browserDevice = {
    deviceId: 'pc-1', browser: 'edge', name: 'QA-Mac/Edge', online: true, platform: 'darwin',
    describe: { product: 'linxiq', appVersion: '1.0.0', connectors: [{ type: 'browser', connector: 'browser:edge', tools: ['browser'] }] },
  }
  const toolDefs = {
    computer: { name: 'computer', description: 'computer', inputSchema: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] } },
    command: { name: 'command', description: 'command', inputSchema: { type: 'object', properties: { command: { type: 'string' }, cwd: { type: 'string' } }, required: ['command'] } },
    files: { name: 'files', description: 'files', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['read', 'write', 'list'] }, path: { type: 'string' } }, required: ['action', 'path'] } },
    services: { name: 'services', description: 'services', inputSchema: { type: 'object', properties: {} } },
    browser: { name: 'browser', description: 'browser', inputSchema: { type: 'object', properties: { action: { type: 'string' }, session: { type: 'string' } }, required: ['action'] } },
  }
  const controller = {
    devices: async ({ onDescribed } = {}) => { onDescribed?.(computer); onDescribed?.(browserDevice); return [computer, browserDevice] },
    resolve: async name => (name === 'QA-Mac/Edge' ? browserDevice : computer),
    describe: async () => computer.describe,
    tools: async (id, route) => {
      const map = { computer: ['computer', 'command', 'files', 'services'], 'browser:edge': ['browser'] }
      return { tools: (map[route] ?? []).map(n => toolDefs[n]) }
    },
    flows: async () => ({}), secrets: async () => ({}), services: async () => ({}), assist: async () => ({}),
    browserProfiles: async () => ({}), feedback: async () => ({}), pluginEvents: async () => ({}),
    here: async () => ({ machineId: 'm-1', started: false }),
  }
  const allowed = [
    'link_devices', 'link_computer', 'link_command', 'link_files', 'link_browser', 'link_browser_profiles',
    'link_assist', 'link_preview', 'link_feedback', 'link_flows', 'link_secrets', 'link_services', 'link_canvas', 'link_plugin_events',
  ]
  const dt = createMcpDeviceTools({
    controller, version: '1.0.0', masterName: 'QA-Mac', masterId: 'm-1', allowedTools: allowed,
    previewFactory: () => ({ close: async () => ({}) }),
  })
  const coreTools = [
    { name: 'link_secrets', description: 'secrets', inputSchema: secretsSchema, call: async () => ({ content: [{ type: 'text', text: '{}' }] }) },
    createLinkStorageCoreTool({ v1Drive: async () => ({}) }),
    { name: 'link_flows', description: 'flows', inputSchema: flowsSchema, call: async () => ({ content: [{ type: 'text', text: '{}' }] }) },
    createLinkServicesCoreTool({
      servicesV1: async () => ({}), services: () => undefined, serviceAccess: () => undefined,
      isLocalDevice: () => true, callDevice: async () => ({}), selfLabel: () => 'QA-Mac',
    }),
  ]
  const gateway = await createLocalMcpGateway({ dataDir, port: 0, version: '1.0.0', coreTools, sessionTools: dt })
  t.after(async () => { await gateway.close(); await rm(dataDir, { recursive: true, force: true }) })

  let sessionId = ''
  const rpc = payload => new Promise((resolveRpc, reject) => {
    const body = JSON.stringify(payload)
    const req = httpRequest(gateway.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...(sessionId ? { 'mcp-session-id': sessionId } : {}) },
    }, r => {
      const chunks = []
      r.on('data', c => chunks.push(c))
      r.on('end', () => {
        sessionId = r.headers['mcp-session-id'] || sessionId
        const text = Buffer.concat(chunks).toString('utf8')
        const line = text.split('\n').find(l => l.startsWith('data:'))
        resolveRpc(text ? JSON.parse(line ? line.slice(5) : text) : undefined)
      })
    })
    req.on('error', reject)
    req.end(body)
  })
  await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'manifest-test', version: '1' } } })
  await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })
  const tools = (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })).result.tools
  const liveByName = new Map(tools.map(tool => [tool.name, tool]))
  assert.deepEqual([...liveByName.keys()].sort(), EXPECTED_16)
  for (const retired of [...RETIRED_MCP_TOOLS, 'link_env', 'link_vault']) {
    assert.ok(!liveByName.has(retired), `${retired} must not appear in live tools/list`)
    await assert.rejects(dt.call('s-retired', 'probe', retired, {}), /not available/)
  }

  const manifestByName = new Map(BUILTIN_MCP_TOOLS.map(d => [d.name, d]))
  for (const name of ['link_storage', 'link_services', 'link_secrets', 'link_flows']) {
    assert.deepEqual(liveByName.get(name).inputSchema, manifestByName.get(name).inputSchema, `${name} inputSchema deep-equal`)
  }
  assert.deepEqual(liveByName.get('link_assist').inputSchema, manifestByName.get('link_assist').inputSchema)
  for (const name of ['link_context', 'link_devices', 'link_feedback', 'link_plugin_events', 'link_preview', 'link_canvas', 'link_browser_profiles']) {
    assert.deepEqual(
      stripDescriptions(liveByName.get(name).inputSchema),
      stripDescriptions(manifestByName.get(name).inputSchema),
      `${name} schema structure matches manifest (ignoring localized descriptions)`,
    )
  }
  for (const name of ['link_computer', 'link_command', 'link_files', 'link_browser']) {
    const liveReq = liveByName.get(name).inputSchema.required ?? []
    const manifestReq = manifestByName.get(name).inputSchema.required ?? []
    assert.ok(manifestReq.includes('device'), `${name} requires device`)
    for (const field of manifestReq) assert.ok(liveReq.includes(field), `${name} live required contains ${field}`)
  }
})
