import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'

function serve(t) {
  const input = new PassThrough(), output = new PassThrough()
  const pc = { deviceId: 'pc', name: 'TOWER-PC', platform: 'win32', online: true, describe: { product: 'linxiq', appVersion: '0.10.23', connectors: [{ type: 'computer', tools: ['computer', 'command'] }] } }
  const sessions = []
  const controller = { devices: async () => [pc], resolve: async () => pc,
    tools: async () => ({ tools: [{ name: 'command', description: 'Command.', inputSchema: { type: 'object', properties: { command: { type: 'string' } } } }] }),
    call: async (_device, _connector, _tool, _input, { meta }) => { sessions.push(meta['linxiq.com/operator'].session); return { content: [{ type: 'text', text: 'ok' }] } } }
  const served = serveLocalMcp({ controller, version: 'test', preview: { open: async () => ({}) }, input, output })
  t.after(() => { input.end(); return served })
  const waiting = new Map(); let next = 1
  createInterface({ input: output }).on('line', line => { const m = JSON.parse(line); waiting.get(m.id)?.(m) })
  const request = (method, params) => new Promise(resolve => { const id = next++; waiting.set(id, resolve); input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  const command = conversation => request('tools/call', { name: 'link_command', arguments: { device: 'TOWER-PC', command: 'echo', ...(conversation ? { conversation } : {}) } })
  return { request, command, sessions }
}

test('an Agent\'s calls with and without its conversation id are one operator on the computer', async t => {
  const { request, command, sessions } = serve(t)
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  await command({ id: 'chat-1', title: '复测' })
  await command()
  await command({ id: 'chat-1' })
  assert.equal(new Set(sessions).size, 1, `sessions ${sessions}`)
  // A second conversation of the same Agent is another operator; a call naming none goes on with the last one.
  await command({ id: 'chat-2' })
  await command()
  assert.equal(new Set(sessions).size, 2)
  assert.equal(sessions.at(-1), sessions.at(-2))
})

test('calls made before the Agent names its conversation are that conversation\'s', async t => {
  const { request, command, sessions } = serve(t)
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  await command()
  await command({ id: 'chat-1' })
  await command()
  assert.equal(new Set(sessions).size, 1, `sessions ${sessions}`)
})
