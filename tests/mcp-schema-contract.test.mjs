import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createLocalMcpGateway } from '../products/linxiq-computer/mcp-gateway.js'
import { createMcpDeviceTools } from '../products/linxiq-computer/mcp-device-tools.js'
import {
  ASSIST_TOOL_SCHEMA, SERVICES_TOOL_SCHEMA, STORAGE_TOOL_SCHEMA,
  createLinkServicesCoreTool, createLinkStorageCoreTool,
} from '../products/linxiq-computer/mcp-core-tools.js'
import { SERVICES_TOOL } from '../products/linxiq-computer/services-tool.js'

const here = dirname(fileURLToPath(import.meta.url))
const manifestPath = [
  process.env.LINXIQ_REMOTE_DIR && resolve(process.env.LINXIQ_REMOTE_DIR, 'products/remote-server/src/contracts/mcp-manifest.ts'),
  resolve(here, '../../linxiq-remote/products/remote-server/src/contracts/mcp-manifest.ts'),
  resolve(here, '../../linxiq-remote-full/products/remote-server/src/contracts/mcp-manifest.ts'),
].find(p => p && existsSync(p))
if (!manifestPath) throw new Error('Cannot locate linxiq-remote mcp-manifest.ts; set LINXIQ_REMOTE_DIR')
const { BUILTIN_MCP_TOOLS } = await import(pathToFileURL(manifestPath).href)

const manifestByName = name => {
  const found = BUILTIN_MCP_TOOLS.find(t => t.name === name)
  assert.ok(found, `mcp-manifest.ts must declare ${name}`)
  return found
}

/** Minimal JSON-Schema checker covering the keywords used in mcp-manifest.ts inputSchemas. */
function validateSchema(schema, value, path = '$') {
  const errors = []
  if (!schema || typeof schema !== 'object') return errors
  if (schema.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return [`${path} must be object`]
    for (const req of schema.required ?? []) if (!(req in value)) errors.push(`${path}.${req} is required`)
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(value)) if (!Object.hasOwn(schema.properties ?? {}, k)) errors.push(`${path}.${k} is not allowed`)
    }
    for (const [k, sub] of Object.entries(schema.properties ?? {})) {
      if (k in value && value[k] !== undefined) errors.push(...validateSchema(sub, value[k], `${path}.${k}`))
    }
    return errors
  }
  if (schema.type === 'string' && typeof value !== 'string') errors.push(`${path} must be string`)
  if (schema.type === 'integer' && (!Number.isInteger(value))) errors.push(`${path} must be integer`)
  if (schema.type === 'integer' && schema.minimum !== undefined && value < schema.minimum) errors.push(`${path} below minimum`)
  if (schema.type === 'integer' && schema.maximum !== undefined && value > schema.maximum) errors.push(`${path} above maximum`)
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path} not in enum`)
  return errors
}

test('契约一致性：link_storage / link_services / link_assist 的 inputSchema 与 mcp-manifest.ts 深度一致', () => {
  assert.deepEqual(STORAGE_TOOL_SCHEMA, manifestByName('link_storage').inputSchema)
  assert.deepEqual(SERVICES_TOOL_SCHEMA, manifestByName('link_services').inputSchema)
  assert.deepEqual(ASSIST_TOOL_SCHEMA, manifestByName('link_assist').inputSchema)
  assert.deepEqual(SERVICES_TOOL.inputSchema, manifestByName('link_services').inputSchema)

  // Representative valid samples pass; undeclared keys and invalid enums fail on BOTH schemas identically.
  const storageSamples = [
    { action: 'write', path: 'a/b.txt', content: 'hi', baseRev: 0 },
    { op: 'list' },
    { action: 'restore', path: 'a.txt', rev: 3, baseRev: 4 },
    { action: 'write', path: 'b.bin', content: 'AAE=', encoding: 'base64', baseRev: 1 },
  ]
  for (const sample of storageSamples) {
    assert.deepEqual(validateSchema(STORAGE_TOOL_SCHEMA, sample), [])
    assert.deepEqual(validateSchema(manifestByName('link_storage').inputSchema, sample), [])
  }
  assert.ok(validateSchema(STORAGE_TOOL_SCHEMA, { action: 'nope' }).length > 0)
  assert.ok(validateSchema(STORAGE_TOOL_SCHEMA, { action: 'list', extra: 1 }).length > 0)
  assert.ok(validateSchema(STORAGE_TOOL_SCHEMA, { action: 'write', baseRev: -1 }).length > 0)
})

test('真实 MCP 网关 + mcpDeviceTools + local-mcp：tools/list schema 与 tools/call 分发双向打通', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'linxiq-mcp-contract-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))

  const driveCalls = []
  const objects = new Map([
    ['exists.txt', { path: 'exists.txt', rev: 4, sizeBytes: 2 }],
    ['gone.txt', { path: 'gone.txt', rev: 7, deletedAt: Date.now() }],
  ])
  const v1Drive = async args => {
    driveCalls.push(args)
    if (args.op === 'list') {
      const items = [...objects.values()].filter(o => !args.prefix || o.path.startsWith(args.prefix))
      return { items }
    }
    if (args.op === 'write') {
      if (args.baseRev !== 0 && args.baseRev !== objects.get(args.path)?.rev) {
        throw Object.assign(new Error('conflict'), { code: 'CONFLICT', details: { currentRev: objects.get(args.path)?.rev } })
      }
      objects.set(args.path, { path: args.path, rev: args.baseRev + 1 })
      return { rev: args.baseRev + 1, path: args.path }
    }
    return { ok: true, ...args, bytes: undefined }
  }

  const servicesRegistry = [
    { id: 'svc-local', slug: 'local-app', name: '本机服务', deviceId: 'host-local', host: 'local-app.app.linxiq.com', localPort: 3210, entry: '/', status: 'active' },
    { id: 'svc-remote', slug: 'other-app', name: '远端服务', deviceId: 'host-other', host: 'other-app.app.linxiq.com', localPort: 8080, entry: '/', status: 'active' },
  ]
  const servicesV1Calls = []
  const servicesV1 = async args => {
    servicesV1Calls.push(args)
    if (args.op === 'list') return { items: servicesRegistry }
    return { ok: true, ...args }
  }
  const localWorkbenchCalls = []
  const workbench = {
    list: () => ({ items: [{ id: 'svc-local', key: 'local-app', name: '本机服务', slug: 'local-app' }], reach: 'workbench' }),
    publish: async (params, opts) => { localWorkbenchCalls.push(['publish', params, opts]); return { id: 'svc-new', slug: params.slug ?? 'demo-slug', name: params.name, host: `${params.slug ?? 'demo-slug'}.app.linxiq.com`, url: `https://${params.slug ?? 'demo-slug'}.app.linxiq.com/`, localPort: params.localPort, status: 'connecting' } },
    setPaused: async (which, paused) => { localWorkbenchCalls.push(['setPaused', which, paused]); return { id: 'svc-local', slug: 'local-app', name: '本机服务', host: 'local-app.app.linxiq.com', status: paused ? 'paused' : 'online' } },
    remove: async which => { localWorkbenchCalls.push(['remove', which]); return { removed: which } },
  }
  const accessCalls = []
  const serviceAccess = { call: async args => { accessCalls.push(args); return { status: 200, body: 'pong' } } }
  const forwardedToDevices = []

  const storageTool = createLinkStorageCoreTool({ v1Drive })
  const servicesTool = createLinkServicesCoreTool({
    servicesV1,
    services: () => workbench,
    serviceAccess: () => serviceAccess,
    isLocalDevice: d => d === undefined || d === null || d === '' || ['here', 'MacBook', 'host-local'].includes(String(d)),
    callDevice: async ({ args }) => { forwardedToDevices.push(args); return { content: [{ type: 'text', text: 'device-ok' }] } },
  })

  // Real mcpDeviceTools + local-mcp behind sessionTools for link_assist.
  const assistCalls = []
  const deviceTools = createMcpDeviceTools({
    version: 'test', masterName: 'MacBook', masterId: 'm-local',
    controller: {
      devices: async () => [],
      tools: async () => ({ tools: [] }),
      assist: async args => {
        assistCalls.push(args)
        if (args.end) return { ended: true, grantId: args.end }
        return { grantId: 'g-assist-1', device: { deviceId: 'dev-mom', name: '妈妈的电脑' }, permissions: { mode: 'view', files: false, commands: false, agents: false }, endsAt: Date.now() + 600_000 }
      },
    },
    allowedTools: ['link_assist', 'link_services'],
  })

  const gateway = await createLocalMcpGateway({
    dataDir, driveDir: join(dataDir, 'drive'), port: 0, version: 'test',
    coreTools: [storageTool, servicesTool],
    sessionTools: deviceTools,
  })
  t.after(async () => { await gateway.close() })

  // Plain JSON-over-HTTP MCP calls against /mcp (streamable HTTP also accepts application/json replies).
  let sessionId = ''
  async function rpc(method, params) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: Math.random().toString(36).slice(2), method, params })
    const res = await new Promise((resolve, reject) => {
      const req = httpRequest(gateway.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...(sessionId ? { 'mcp-session-id': sessionId } : {}) },
      }, r => {
        const chunks = []
        r.on('data', c => chunks.push(c))
        r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, text: Buffer.concat(chunks).toString('utf8') }))
        r.on('error', reject)
      })
      req.on('error', reject)
      req.end(body)
    })
    sessionId = res.headers['mcp-session-id'] || sessionId
    if (!res.text) return undefined
    if (String(res.headers['content-type'] || '').includes('text/event-stream')) {
      const line = res.text.split('\n').find(l => l.startsWith('data:'))
      return line ? JSON.parse(line.slice(5).trim()) : undefined
    }
    assert.equal(res.status, 200, res.text)
    return JSON.parse(res.text)
  }
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'contract-test', version: '1' } })
  assert.ok(init.result)

  const listed = (await rpc('tools/list', {})).result.tools
  for (const name of ['link_storage', 'link_services', 'link_assist']) {
    const tool = listed.find(item => item.name === name)
    assert.ok(tool, `gateway tools/list exposes ${name}`)
    assert.deepEqual(tool.inputSchema, manifestByName(name).inputSchema, `${name} inputSchema on live gateway matches mcp-manifest.ts`)
  }

  const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result
  const parseText = res => JSON.parse(res.content[0].text)

  // link_storage: legacy op + canonical action + baseRev rules.
  assert.deepEqual(parseText(await call('link_storage', { action: 'write', path: 'new.txt', content: 'hello', baseRev: 0 })), { rev: 1, path: 'new.txt' })
  const legacyOp = await call('link_storage', { op: 'write', path: 'new2.txt', text: 'legacy', baseRev: 0 })
  assert.equal(legacyOp.isError, undefined)
  assert.equal(driveCalls.at(-1).bytes.toString('utf8'), 'legacy')

  const missingBase = await call('link_storage', { action: 'write', path: 'exists.txt', content: 'overwrite' })
  assert.equal(missingBase.isError, true)
  assert.match(missingBase.content[0].text, /baseRev 为 4/)

  const conflict = await call('link_storage', { action: 'write', path: 'exists.txt', content: 'stale', baseRev: 99 })
  assert.equal(conflict.isError, true)
  assert.match(conflict.content[0].text, /当前版本 baseRev 为 4/)

  await call('link_storage', { action: 'delete', path: 'exists.txt' })
  assert.deepEqual(driveCalls.at(-1), { op: 'delete', path: 'exists.txt', baseRev: 4 })

  const alreadyGone = parseText(await call('link_storage', { action: 'delete', path: 'gone.txt' }))
  assert.equal(alreadyGone.alreadyDeleted, true)

  await call('link_storage', { action: 'restore', path: 'gone.txt', rev: 3 })
  assert.deepEqual(driveCalls.at(-1), { op: 'restore', path: 'gone.txt', baseRev: 7, targetRev: 3 })

  await call('link_storage', { action: 'write', path: 'bin.dat', encoding: 'base64', content: Buffer.from([0, 1, 255]).toString('base64'), baseRev: 0 })
  assert.deepEqual(driveCalls.at(-1).bytes, Buffer.from([0, 1, 255]))

  // link_services: op list legacy raw, action list normalized, publish/pause/delete/call/forward.
  const rawList = parseText(await call('link_services', { op: 'list' }))
  assert.equal(rawList.items.length, 2)
  const normList = parseText(await call('link_services', { action: 'list' }))
  assert.equal(normList.items[0].url, 'https://local-app.app.linxiq.com')
  assert.equal(normList.items[0].localPort, 3210)

  const pub = parseText(await call('link_services', { action: 'publish', name: 'Demo', localPort: 4321, slug: 'demo' }))
  assert.equal(pub.slug, 'demo')
  assert.equal(pub.host, 'demo.app.linxiq.com')
  assert.equal(localWorkbenchCalls[0][1].localPort, 4321)

  await call('link_services', { action: 'pause', serviceId: 'svc-local' })
  assert.deepEqual(localWorkbenchCalls.at(-1), ['setPaused', 'local-app', true])

  await call('link_services', { action: 'delete', serviceId: 'svc-remote' })
  assert.deepEqual(servicesV1Calls.at(-1), { op: 'delete', id: 'svc-remote' })

  const called = parseText(await call('link_services', { action: 'call', slug: 'other-app', method: 'POST', path: '/echo', body: 'ping' }))
  assert.equal(called.status, 200)
  assert.equal(accessCalls[0].target, 'https://other-app.app.linxiq.com')
  assert.equal(accessCalls[0].method, 'POST')

  await call('link_services', { action: 'publish', device: 'HOME-PC', name: 'WinApp', localPort: 8888 })
  assert.equal(forwardedToDevices.length, 1)
  assert.equal(forwardedToDevices[0].device, 'HOME-PC')
  assert.equal(forwardedToDevices[0].localPort, 8888)

  // link_assist through gateway sessionTools -> mcpDeviceTools -> real local-mcp handler.
  const st = await call('link_assist', { action: 'status' })
  assert.match(st.content[0].text, /No active temporary assistances/)
  const conn = await call('link_assist', { action: 'connect', code: 'lxq_ast_abcdefghijklmnop1234' })
  assert.match(conn.content[0].text, /妈妈的电脑/)
  assert.equal(assistCalls.at(-1).controllerKind, 'agent')
  assert.equal(assistCalls.at(-1).controllerName, 'contract-test')
  const ended = await call('link_assist', { action: 'end', grantId: 'g-assist-1' })
  assert.match(ended.content[0].text, /ended/)
  assert.deepEqual(assistCalls.at(-1), { end: 'g-assist-1' })

  await gateway.close()
})
