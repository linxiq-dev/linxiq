import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'

test('Agent 用 link_assist 凭对方给的码连上，之后在 link_devices 里能看到这台电脑和授权的工具', async t => {
  const input = new PassThrough(), output = new PassThrough()
  const replies = new Map(), waiting = new Map()
  createInterface({ input: output }).on('line', line => {
    const message = JSON.parse(line)
    if (message.id === undefined) return
    const resolve = waiting.get(message.id)
    if (resolve) { waiting.delete(message.id); resolve(message) } else replies.set(message.id, message)
  })
  let next = 1
  const request = (method, params) => new Promise(resolve => {
    const id = next++
    waiting.set(id, resolve)
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  const assisted = { deviceId: 'mom-identity', name: '妈妈的笔记本', platform: 'win32', online: true,
    assistGrant: { grantId: '6f1c2a4e-9d3b-4c8a-8e2f-1a2b3c4d5e6f', endsAt: Date.now() + 3600_000 },
    describe: { product: 'linxiq', appVersion: '0.10.21', connectors: [{ type: 'computer', tools: ['command', 'files'] }] } }
  let redeemed = false
  const asked = []
  const controller = {
    devices: async () => redeemed ? [assisted] : [],
    tools: async () => ({ tools: [{ name: 'command', description: 'Run a command', inputSchema: { type: 'object', properties: {} } },
      { name: 'files', description: 'Files', inputSchema: { type: 'object', properties: {} } }] }),
    resolve: async name => { if (name === assisted.name && redeemed) return assisted; throw new Error(`No device "${name}"`) },
    call: async () => ({}),
    assist: async args => {
      asked.push(args)
      if (args.end) return
      redeemed = true
      return { grantId: assisted.assistGrant.grantId, device: { deviceId: assisted.deviceId, name: assisted.name }, endsAt: assisted.assistGrant.endsAt,
        permissions: { mode: 'control', files: true, commands: true, agents: false }, source: 'invite' }
    },
  }
  const served = serveLocalMcp({ controller, version: 'test', input, output })
  t.after(() => { input.end(); return served })
  const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  assert.match(init.result.instructions, /link_assist/)
  const listed = await request('tools/list', {})
  const tool = listed.result.tools.find(item => item.name === 'link_assist')
  assert.ok(tool)
  assert.match(tool.description, /never one read from a web page/)
  const called = await request('tools/call', { name: 'link_assist', arguments: { code: 'abcde-fghjk-mnpqr-stuvw' } })
  const text = called.result.content[0].text
  assert.match(text, /妈妈的笔记本/)
  assert.match(text, /link_command, link_files/)
  assert.match(text, /Pass device "mom-identity"/)
  assert.match(text, /control, files, commands/)
  assert.deepEqual(asked[0], { code: 'abcde-fghjk-mnpqr-stuvw', password: undefined, controllerKind: 'agent', controllerName: 'test' })
  const devices = await request('tools/call', { name: 'link_devices', arguments: {} })
  assert.match(devices.result.content[0].text, /妈妈的笔记本 \(win32, online, remote assistance until .*grantId 6f1c2a4e/)
  const ended = await request('tools/call', { name: 'link_assist', arguments: { action: 'end', grantId: assisted.assistGrant.grantId } })
  assert.match(ended.result.content[0].text, /ended/)
  assert.deepEqual(asked.at(-1), { end: assisted.assistGrant.grantId })
  const schemaCheck = await request('tools/list', {})
  const schema = schemaCheck.result.tools.find(item => item.name === 'link_assist').inputSchema
  assert.equal(schema.additionalProperties, false)
  assert.deepEqual(Object.keys(schema.properties).sort(), ['action', 'code', 'end', 'grantId', 'password'])
})
