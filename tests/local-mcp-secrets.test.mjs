import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'

function serve(t, controller, options = {}) {
  const input = new PassThrough(), output = new PassThrough(), waiting = new Map()
  createInterface({ input: output }).on('line', line => { const message = JSON.parse(line); if (message.id !== undefined) waiting.get(message.id)?.(message) })
  let next = 1
  const request = (method, params) => new Promise(resolve => { const id = next++; waiting.set(id, resolve); input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  const served = serveLocalMcp({ controller, version: 'test', input, output, ...options })
  t.after(() => { input.end(); return served })
  return request
}

function account(open = true) {
  const calls = []
  const home = { deviceId: 'home-id', name: 'TOWER-PC', platform: 'win32', online: true,
    describe: { product: 'linxiq', machineId: 'machine-home', appVersion: '0.10.23', connectors: [{ type: 'computer', tools: ['computer'] }], ...(open ? { vault: { open: true } } : {}) } }
  const controller = {
    devices: async () => [home],
    tools: async () => ({ tools: [{ name: 'computer', description: 'x', inputSchema: { type: 'object', properties: {} } }] }),
    resolve: async name => [home].find(device => device.name === name || device.deviceId === name),
    call: async () => ({ content: [{ type: 'text', text: '{}' }] }),
    secrets: async (deviceId, params) => {
      calls.push({ deviceId, params })
      if (params.action === 'list') return { device: 'TOWER-PC', commands: false, secrets: [{ id: 's1', name: 'openai', kind: 'api-key', hosts: ['api.openai.com'], command: false }] }
      return { status: 200, headers: {}, body: '{"ok":true}' }
    },
  }
  return { controller, calls }
}

test('link_secrets lists what can be used where the vault is open, never a value', async t => {
  const { controller, calls } = account()
  const request = serve(t, controller, { masterId: 'machine-home' })
  const list = (await request('tools/call', { name: 'link_secrets', arguments: { action: 'list' } })).result.content[0].text
  assert.match(list, /usable on TOWER-PC \(commands are off there: requests only\):\n- openai \(api-key\): requests to api\.openai\.com/)
  const answer = (await request('tools/call', { name: 'link_secrets', arguments: { action: 'request', secret: 'openai', method: 'POST', url: 'https://api.openai.com/v1/x', headers: { Authorization: 'Bearer {{secret}}' }, body: { a: 1 } } })).result
  assert.deepEqual(JSON.parse(answer.content[0].text), { status: 200, headers: {}, body: '{"ok":true}' })
  assert.deepEqual(calls.at(-1), { deviceId: 'home-id', params: { action: 'request', secret: 'openai', method: 'POST', url: 'https://api.openai.com/v1/x', headers: { Authorization: 'Bearer {{secret}}' }, body: { a: 1 } } })
})

test('with the vault open nowhere, link_secrets says so', async t => {
  const { controller } = account(false)
  const request = serve(t, controller, { masterId: 'machine-home' })
  const result = (await request('tools/call', { name: 'link_secrets', arguments: { action: 'list' } })).result
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /not open on any computer/)
})
