import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { agentLinkProxy, createAgentLinks, isNotPassedOn } from '../products/linxiq-computer/agent-links.js'
import { OwnerControl } from '../products/linxiq-computer/control.js'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

/** A LinkController as the Agent's processes use it. */
function fakeLink(log) {
  return {
    status: () => ({ serverUrl: 'https://remote.example' }),
    devices: async options => { log.push(['devices', options]); return [{ deviceId: 'pc', name: 'TOWER-PC' }] },
    resolve: async name => ({ deviceId: 'pc', name }),
    describe: async (id, opts) => { log.push(['describe', id, opts]); return { product:'linxiq' } },
    tools: async (id, connector, opts) => { log.push(['tools', id, opts]); return { tools: [{ name: `${connector}-tool` }] } },
    call: (deviceId, connector, name, args, options) => {
      log.push(['call', name, options.meta ?? null])
      if (name !== 'slow') return Promise.resolve({ content: [{ type: 'text', text: 'done' }] })
      return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => { log.push(['cancelled']); reject(new Error('cancelled')) }))
    },
    connect: async () => ({ client: { rpc: async (method, params) => ({ method, params }) } }),
    drop: deviceId => log.push(['drop', deviceId]),
    close: async () => log.push(['closed']),
  }
}

function setup({ idleMs } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'linxiq-agent-links-'))
  const log = [], opened = []
  const links = createAgentLinks({ baseHome: base, idleMs,
    readSettings: file => file.includes(join('agents', 'codex')) ? { controller: { server: 'https://remote.example', name: 'pc-codex' } } : null,
    createLink: async options => { opened.push(options); return fakeLink(log) },
    serverRequest: async (link, method, path) => ({ method, path }) })
  const home = join(base, 'agents', 'codex')
  return { base, home, log, opened, links }
}

test('one link per Agent serves all its processes, with the Agent\'s own sign-in', async t => {
  const { base, home, log, opened, links } = setup()
  t.after(() => { links.close(); rmSync(base, { recursive: true, force: true }) })
  const proxies = [1, 2, 3].map(() => agentLinkProxy({ serverUrl: 'https://remote.example', request: (params, signal) => links.handle({ agent: 'codex', home, ...params }, signal) }))
  await Promise.all(proxies.map(proxy => proxy.devices({ describe: true, describeTimeoutMs: 1500 })))
  assert.equal(opened.length, 1, 'three processes, one link')
  assert.deepEqual(opened[0], { home, server: 'https://remote.example', name: 'pc-codex', agent: 'codex' })
  assert.deepEqual(log[0], ['devices', { describe: true, describeTimeoutMs: 1500 }])
  assert.deepEqual(await proxies[0].tools('pc', 'computer'), { tools: [{ name: 'computer-tool' }] })
  assert.equal((await proxies[1].call('pc', 'computer', 'computer', { action: 'list_windows' }, { meta: { m: 1 } })).content[0].text, 'done')
  assert.deepEqual(log.at(-1), ['call', 'computer', { m: 1 }])
  assert.deepEqual(await (await proxies[2].connect('pc')).client.rpc('link.flows', { action: 'list' }), { method: 'link.flows', params: { action: 'list' } })
  await assert.rejects((await proxies[2].connect('pc')).client.rpc('link.conventions', { action: 'get' }), error => /Not a request/.test(error.message) && isNotPassedOn(error))
  await assert.rejects((await proxies[2].connect('pc')).client.rpc('deviceTools/screenOpen', {}), error => /Not a request/.test(error.message) && isNotPassedOn(error))
  assert.deepEqual(await proxies[0].server('GET', '/api/v1/feedback'), { method: 'GET', path: '/api/v1/feedback' })
  assert.equal(proxies[0].status().serverUrl, 'https://remote.example')
  // Signed in again: the next call opens a link with the new sign-in.
  await proxies[0].close()
  assert.ok(log.some(entry => entry[0] === 'closed'))
  await proxies[1].resolve('TOWER-PC')
  assert.equal(opened.length, 2)
})

test('owner bridge preserves background discovery without treating quiet foreground requests as discovery', async t => {
  const { base, home, log, links } = setup()
  t.after(() => { links.close(); rmSync(base, { recursive:true, force:true }) })
  const proxy = agentLinkProxy({ request: (params, signal) => links.handle({ agent:'codex', home, ...params }, signal) })
  await proxy.devices()
  log.length = 0
  await proxy.describe('pc', {quiet:true})
  await proxy.describe('pc', {quiet:true, background:true})
  await proxy.tools('pc','computer',{background:true})
  await proxy.tools('pc','computer')
  assert.deepEqual(log.map(([op,,opts])=>[op,opts?.background]), [
    ['describe',false], ['describe',true], ['tools',true], ['tools',false],
  ])
})

test('only Agents of this computer, signed in, and a link no session uses closes', async t => {
  const { base, home, log, links } = setup({ idleMs: 100 })
  t.after(() => { links.close(); rmSync(base, { recursive: true, force: true }) })
  await assert.rejects(links.handle({ agent: 'codex', home: join(base, 'elsewhere'), op: 'devices' }), /Not an Agent of this computer/)
  await assert.rejects(links.handle({ agent: '../codex', home, op: 'devices' }), /Not an Agent/)
  await assert.rejects(links.handle({ agent: 'claude', home: join(base, 'agents', 'claude'), op: 'devices' }), error => error.code === 'AGENT_NOT_SIGNED_IN')
  await links.handle({ agent: 'codex', home, op: 'resolve', args: ['TOWER-PC'] })
  assert.equal(links.size, 1)
  await delay(250)
  assert.equal(links.size, 0, 'idle: closed')
  assert.ok(log.some(entry => entry[0] === 'closed'))
})

test('through the control pipe, a call ends when its process lets go of it', { skip: process.platform === 'win32' && 'unix socket paths' }, async t => {
  const { base, home, log, links } = setup()
  const control = new OwnerControl({ home: base, settings: {}, runtime: () => null, agentLink: links.handle })
  control.audit = () => {}
  await control.start()
  t.after(async () => { control.server?.close(); links.close(); rmSync(base, { recursive: true, force: true }) })
  assert.equal(control.status().agentLinks, 1)
  const pipe = join(base, 'control.sock')
  const request = (params, signal) => new Promise((resolve, reject) => {
    const socket = connect(pipe)
    signal?.addEventListener('abort', () => { socket.destroy(); reject(new Error('aborted')) })
    socket.once('connect', () => socket.write(JSON.stringify({ id: 1, method: 'agentLink', params: { agent: 'codex', home, ...params } }) + '\n'))
    createInterface({ input: socket }).once('line', line => { socket.destroy(); const reply = JSON.parse(line); reply.error ? reject(Object.assign(new Error(reply.error), { code: reply.code })) : resolve(reply.result) })
  })
  const proxy = agentLinkProxy({ request })
  assert.equal((await proxy.call('pc', 'computer', 'quick', {})).content[0].text, 'done')
  const stop = new AbortController()
  const slow = proxy.call('pc', 'computer', 'slow', {}, { signal: stop.signal }).catch(error => error)
  await delay(100)
  stop.abort()
  await slow
  await delay(100)
  assert.ok(log.some(entry => entry[0] === 'cancelled'), 'the call was cancelled on the device side')
  await assert.rejects(request({ op: 'devices' }, undefined).then(() => request({ agent: 'claude', op: 'devices' })), /Not an Agent/)
})

test('a request linxiq here is too old to pass on is told apart from one that failed', () => {
  assert.deepEqual([
    Object.assign(new Error('whatever it says'), { code: 'NOT_PASSED_ON' }),
    new Error('Not a request an Agent sends through'), // 0.10.23-rc.34 and before
    new Error('Unknown Agent link request x'),
    Object.assign(new Error('Commands are off'), { code: 'PERMISSION_DENIED' }), new Error('RPC link.agents timed out after 30000ms'), undefined,
  ].map(isNotPassedOn), [true, true, true, false, false, false])
})
