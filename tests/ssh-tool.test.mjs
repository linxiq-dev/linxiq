import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'
import { createSshPage } from '../products/linxiq-computer/ssh-window.js'

function serve(t, controller) {
  const input = new PassThrough(), output = new PassThrough(), waiting = new Map()
  createInterface({ input: output }).on('line', line => { const message = JSON.parse(line); if (message.id !== undefined) waiting.get(message.id)?.(message) })
  let next = 1
  const request = (method, params) => new Promise(resolve => { const id = next++; waiting.set(id, resolve); input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  const served = serveLocalMcp({ controller, version: 'test', input, output })
  t.after(() => { input.end(); return served })
  return request
}

const pc = { deviceId: 'pc-id', name: 'DESK-PC', platform: 'win32', online: true, describe: { product: 'linxiq', machineId: 'machine-pc', connectors: [{ type: 'computer', tools: ['computer'] }] } }

test('link_ssh: a computer\'s public key; deploy asks the person here (the password is theirs to type) and says how it went', async t => {
  const calls = []
  const controller = {
    devices: async () => [pc], resolve: async name => [pc].find(device => device.name === name || device.deviceId === name),
    tools: async () => ({ tools: [] }), call: async () => ({ content: [{ type: 'text', text: '{}' }] }),
    ssh: async (deviceId, params) => { calls.push(['ssh', deviceId, params]); return { publicKey: 'ssh-ed25519 AAAAexample linxiq:DESK-PC', made: false } },
    sshDeployHere: async params => { calls.push(['here', params]); return calls.length > 2 ? { deployed: false } : { deployed: true, added: true, config: 'hk-relay', verified: true, fingerprint: 'SHA256:x' } },
  }
  const request = serve(t, controller)
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex', version: '1' } })
  const listed = (await request('tools/list', {})).result.tools.find(tool => tool.name === 'link_ssh')
  assert.ok(listed, 'offered where this linxiq deploys keys')
  assert.match(listed.description, /never you: do not ask for it/)
  assert.deepEqual(Object.keys(listed.inputSchema.properties), ['action', 'device', 'host', 'port', 'user', 'name', 'reason'])
  assert.ok(!('password' in listed.inputSchema.properties), 'an Agent never passes a password')

  let reply = (await request('tools/call', { name: 'link_ssh', arguments: { action: 'public_key', device: 'DESK-PC' } })).result
  assert.match(reply.content[0].text, /^DESK-PC's public key:\nssh-ed25519 AAAAexample linxiq:DESK-PC$/)
  assert.deepEqual(calls[0], ['ssh', 'pc-id', { action: 'publicKey' }])
  reply = (await request('tools/call', { name: 'link_ssh', arguments: { action: 'deploy', device: 'DESK-PC', host: '203.0.113.10', user: 'root', name: 'hk-relay', reason: '用户说的' } })).result
  assert.match(reply.content[0].text, /^Deployed: the key was added; `ssh hk-relay` reaches it \(the key signed in\)/)
  assert.deepEqual(calls[1], ['here', { device: 'DESK-PC', host: '203.0.113.10', port: undefined, user: 'root', name: 'hk-relay', reason: '用户说的', by: 'Codex' }])
  reply = (await request('tools/call', { name: 'link_ssh', arguments: { action: 'deploy', host: '203.0.113.10', user: 'root' } })).result
  assert.match(reply.content[0].text, /^Not deployed within 3 minutes/)
  // No linxiq here (the control pipe answers nothing): the person deploys it elsewhere.
  controller.sshDeployHere = async () => null
  reply = (await request('tools/call', { name: 'link_ssh', arguments: { action: 'deploy', host: '203.0.113.10', user: 'root' } })).result
  assert.equal(reply.isError, true)
  assert.match(reply.content[0].text, /部署公钥 on any of their computers/)
})

test('部署公钥页：选电脑、填服务器和密码部署；Agent 的请求先填好；出错说人话；查看公钥', async () => {
  const sent = [], deployed = []
  let asked = { request: 'r1', device: 'pc-id', deviceName: 'DESK-PC', host: '203.0.113.10', port: 22, user: 'root', by: 'Codex' }
  const page = createSshPage({
    computers: async () => [{ deviceId: 'mac-id', name: 'MacBook', self: true }, { deviceId: 'pc-id', name: 'DESK-PC', self: false }],
    deploy: async (device, request) => {
      deployed.push([device, request])
      if (request.password === 'wrong') throw Object.assign(new Error('用户名或密码不对'), { code: 'SSH_AUTH_FAILED' })
      if (request.password === 'agent') throw Object.assign(new Error('x'), { code: 'PERMISSION_DENIED' })
      return { added: true, verified: true, fingerprint: 'SHA256:x', config: request.name }
    },
    publicKey: async device => ({ publicKey: `ssh-ed25519 AAAA linxiq:${device}` }),
    prefill: () => asked,
  })
  const view = page.open(message => sent.push(message))
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(sent.at(-1).computers.length, 2)
  assert.equal(sent.at(-1).prefill.by, 'Codex')
  await view.handle({ type: 'deploy', device: 'pc-id', host: '203.0.113.10', port: 22, user: 'root', password: 'wrong' })
  assert.equal(sent.at(-1).error, '用户名或密码不对')
  await view.handle({ type: 'deploy', device: 'pc-id', host: '203.0.113.10', port: 22, user: 'root', password: 'agent' })
  assert.equal(sent.at(-1).error, '这台电脑只接受你本人在灵栖里发起的部署')
  await view.handle({ type: 'deploy', device: 'pc-id', host: '203.0.113.10', port: 22, user: 'root', password: 'right', name: 'hk-relay', request: 'r1' })
  assert.deepEqual(deployed.at(-1), ['pc-id', { host: '203.0.113.10', port: 22, user: 'root', password: 'right', name: 'hk-relay', request: 'r1' }])
  asked = null
  const done = sent.at(-1)
  assert.equal(done.notice, '已把 DESK-PC 的公钥加到 root@203.0.113.10')
  assert.equal(done.result.config, 'hk-relay')
  assert.ok(!JSON.stringify(done).includes('right'), 'the password is not sent back to the window')
  await view.handle({ type: 'publicKey', device: 'mac-id' })
  assert.equal(sent.at(-1).publicKey.publicKey, 'ssh-ed25519 AAAA linxiq:mac-id')
})
