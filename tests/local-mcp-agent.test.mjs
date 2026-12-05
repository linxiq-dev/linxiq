import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'

function client(input, output) {
  const waiting = new Map(), notes = []
  createInterface({ input: output }).on('line', line => {
    const message = JSON.parse(line)
    if (message.id === undefined) { notes.push(message.method); return }
    waiting.get(message.id)?.(message)
    waiting.delete(message.id)
  })
  let next = 1
  const request = (method, params) => new Promise(resolve => {
    const id = next++
    waiting.set(id, resolve)
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  return { request, notes }
}

test('the tools offer intent and goals only while Jev is on here, and tell the Agent when that changes', async t => {
  const input = new PassThrough(), output = new PassThrough()
  const computer = { deviceId: 'pc', name: 'HOME-PC', platform: 'win32', online: true,
    describe: { product: 'linxiq', appVersion: '0.10.22', connectors: [{ type: 'computer', tools: ['computer'] }] } }
  const controller = {
    devices: async () => [computer],
    tools: async () => ({ tools: [{ name: 'computer', description: 'Operate the desktop.',
      inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['click', 'list_windows'] }, args: { type: 'object', properties: {} } } } }] }),
    resolve: async () => computer, call: async () => ({}),
  }
  const state = { on: false }
  const jev = { status: () => state.refused ? { enabled: false, reason: 'check-failed', check: { ok: false, error: 'Jev API returned HTTP 451', failure: 'region' } } : ({ enabled: state.on, reason: state.on ? null : 'off' }), check: async () => jev.status(), store: () => ({ read: () => ({}) }) }
  const served = serveLocalMcp({ controller, version: 'test', jev, preview: { open: async () => ({}) }, input, output })
  t.after(() => { input.end(); return served })
  const { request, notes } = client(input, output)

  const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cursor-vscode', version: '1' } })
  assert.doesNotMatch(init.result.instructions, /Codex/)
  const tool = async () => (await request('tools/list', {})).result.tools.find(item => item.name === 'link_computer')
  const off = await tool()
  assert.equal(off.inputSchema.properties.args.properties.intent, undefined)
  assert.deepEqual(off.inputSchema.properties.action.enum, ['click', 'list_windows'])
  assert.doesNotMatch(off.description, /Jev/)
  assert.match((await request('tools/call', { name: 'link_devices', arguments: {} })).result.content[0].text, /Jev 增强：未开启（用户关闭了它）/)

  state.refused = true
  assert.match((await request('tools/call', { name: 'link_devices', arguments: {} })).result.content[0].text, /决策服务拒绝了这个地区的请求（HTTP 451）：请用户换一个能访问海外的代理/)
  state.refused = false
  state.on = true
  const devices = await request('tools/call', { name: 'link_devices', arguments: { refresh: true } })
  assert.match(devices.result.content[0].text, /Jev 增强：已开启/)
  assert.ok(notes.includes('notifications/tools/list_changed'))
  const on = await tool()
  assert.ok(on.inputSchema.properties.args.properties.intent)
  assert.ok(on.inputSchema.properties.action.enum.includes('find'))
})

test('`linxiq mcp` without --as gives the Agent a sign-in of its own, named after what it says it is', async t => {
  const home = mkdtempSync(join(tmpdir(), 'linxiq-mcp-launch-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  // The runtime as it ships (the Remote SDK is bundled by build.mjs).
  execFileSync(process.execPath, ['products/linxiq-computer/build.mjs', '--out', join(home, 'app', 'linxiq.mjs')], { stdio: 'ignore' })
  const child = spawn(process.execPath, [join(home, 'app', 'linxiq.mjs'), 'mcp'], { env: { ...process.env, LINXIQ_HOME: join(home, 'data'), JEV_API_KEY: '' }, stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(() => child.kill())
  const { request } = client(child.stdin, child.stdout)
  const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Test Agent', version: '1' } })
  assert.equal(init.result.serverInfo.name, 'linxiq')
  const devices = await request('tools/call', { name: 'link_devices', arguments: {} })
  assert.match(devices.result.content[0].text, /connect --as test-agent/)
  child.stdin.end()
})
