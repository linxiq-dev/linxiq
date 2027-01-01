import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createMcpDeviceTools } from '../products/linxiq-computer/mcp-device-tools.js'
import { createLocalMcpGateway, runStdioBridge } from '../products/linxiq-computer/mcp-gateway.js'

const schemas = {
  computer: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] },
  command: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  files: { type: 'object', properties: { action: { type: 'string' }, path: { type: 'string' } }, required: ['action'] },
  browser: { type: 'object', properties: { session: { type: 'string' }, action: { type: 'string' } }, required: ['session', 'action'] },
  canvas: { type: 'object', properties: {} },
}

test('the sole gateway retains real device tools and their session semantics without retired surfaces', async t => {
  const calls = []
  const subscriptions = []
  const resourceListeners = new Map()
  let previewsClosed = 0
  const describe = {
    product: 'linxiq', machineId: 'machine-qa', appVersion: '1.0.0',
    browsers: [{ id: 'edge', name: 'Edge', version: '1.0.0', connector: 'browser:edge' }],
    connectors: [{ type: 'computer', tools: ['computer', 'command', 'files', 'canvas'] }, { type: 'plugin:notes', tools: ['notes_look'], resources: true }],
  }
  const computer = { deviceId: 'pc-1', name: 'QA-PC', online: true, platform: 'darwin', describe }
  const controller = {
    async devices({ onDescribed } = {}) { onDescribed?.(computer); return [computer] },
    async resolve(name) { if (name !== 'QA-PC' && name !== 'pc-1') throw new Error('not found'); return computer },
    async describe() { return describe },
    async tools(deviceId, route) {
      assert.equal(deviceId, 'pc-1')
      const names = route === 'computer' ? ['computer', 'command', 'files', 'canvas'] : route === 'plugin:notes' ? ['notes_look'] : ['browser']
      return { tools: names.map(name => ({ name, description: name, inputSchema: schemas[name] ?? { type: 'object', properties: {} } })) }
    },
    async call(deviceId, connector, name, args, options) {
      calls.push({ deviceId, connector, name, args, options })
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, command: args.command }) }] }
    },
    async resources(deviceId, connector, method, params) {
      assert.equal(deviceId, 'pc-1')
      assert.equal(connector, 'plugin:notes')
      if (method === 'resources/list') return { resources: [{ uri: 'notes:///acct/one', name: 'Synthetic note', mimeType: 'text/plain' }] }
      if (method === 'resources/read') return { contents: [{ uri: 'notes:///acct/one', mimeType: 'text/plain', text: `read:${params.uri}` }] }
      throw new Error(`unexpected resource method: ${method}`)
    },
    async subscribeResource(sessionId, deviceId, connector, uri) {
      subscriptions.push({ action: 'subscribe', sessionId, deviceId, connector, uri })
      return {}
    },
    async unsubscribeResource(sessionId, deviceId, connector, uri) {
      subscriptions.push({ action: 'unsubscribe', sessionId, deviceId, connector, uri })
      return {}
    },
    onResourceNotification(sessionId, listener) {
      resourceListeners.set(sessionId, listener)
      return () => resourceListeners.delete(sessionId)
    },
    async endOperator() {},
    async browserOpen() { return { connected: true } },
    async flows() { return { flows: [] } },
    async secrets() { return { secrets: [] } },
    async here() { return { machineId: 'machine-qa', started: false } },
  }
  const sessionTools = createMcpDeviceTools({
    controller, version: '1.0.0-test', masterName: 'QA-PC', masterId: 'machine-qa',
    previewFactory: () => ({ close() { previewsClosed++ } }),
  })
  const root = mkdtempSync(join(tmpdir(), 'lxq-device-gateway-'))
  const gateway = await createLocalMcpGateway({ dataDir: join(root, 'data'), driveDir: join(root, 'drive'), sessionTools, version: '1.0.0-test' })
  t.after(async () => { await gateway.close(); rmSync(root, { recursive: true, force: true }) })

  const input = new PassThrough(), output = new PassThrough()
  const lines = []
  const completed = Promise.withResolvers()
  output.on('data', chunk => {
    for (const line of String(chunk).split('\n')) if (line.trim()) {
      const message = JSON.parse(line)
      lines.push(message)
      if ([4, 5, 6, 7].every(id => lines.some(item => item.id === id))) completed.resolve()
    }
  })
  const bridge = runStdioBridge({ dataDir: join(root, 'data'), input, output })
  const send = (id, method, params) => input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  send(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Claude Code', version: '1' } })
  send(2, 'tools/list', {})
  send(3, 'tools/call', { name: 'link_devices', arguments: {} })
  send(4, 'tools/call', { name: 'link_command', arguments: { device: 'QA-PC', command: 'printf QA_OK', task: '验证命令通道' } })
  send(5, 'resources/list', {})
  send(6, 'resources/subscribe', { uri: 'notes://pc-1/acct/one' })
  send(7, 'resources/read', { uri: 'notes://pc-1/acct/one' })
  await completed.promise
  input.end()
  await bridge

  const byId = id => lines.find(message => message.id === id)
  assert.equal(byId(1).result.serverInfo.name, 'linxiq')
  const names = byId(2).result.tools.map(tool => tool.name)
  for (const name of ['link_devices', 'link_computer', 'link_command', 'link_files', 'link_browser', 'link_preview', 'link_flows', 'link_secrets', 'link_services', 'link_canvas', 'link_notes_look']) assert.ok(names.includes(name), name)
  for (const name of ['link_conventions', 'link_agent', 'link_ssh']) assert.ok(!names.includes(name), name)
  const devices = byId(3).result.content.map(part => part.text).join('\n')
  assert.match(devices, /QA-PC/)
  assert.match(devices, /QA-PC\/Edge/)
  assert.equal(byId(4).result.isError, undefined)
  assert.match(byId(4).result.content[0].text, /QA_OK/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].deviceId, 'pc-1')
  assert.equal(calls[0].connector, 'computer')
  assert.equal(calls[0].name, 'command')
  assert.equal(calls[0].args.command, 'printf QA_OK')
  assert.ok(calls[0].options.requestId)
  assert.equal(calls[0].options.meta['linxiq.com/operator'].task, '验证命令通道')
  assert.ok(byId(5).result.resources.some(item => item.uri === 'linxiq://context'))
  assert.ok(byId(5).result.resources.some(item => item.uri === 'notes://pc-1/acct/one'))
  assert.deepEqual(byId(6).result, {})
  assert.equal(byId(7).result.contents[0].text, 'read:notes://pc-1/acct/one')
  assert.equal(byId(7).result.contents[0].uri, 'notes://pc-1/acct/one')
  assert.equal(subscriptions.filter(item => item.action === 'subscribe').length, 1)
  assert.equal(subscriptions.filter(item => item.action === 'unsubscribe').length, 1)
  assert.equal(subscriptions[0].sessionId, subscriptions[1].sessionId)
  assert.equal(resourceListeners.size, 0, 'closing stdio releases this session listener')
  assert.equal(previewsClosed, 1, 'DELETE closes this session preview')

  await assert.rejects(sessionTools.call('other', 'other-agent', 'link_conventions', {}), /not available/)
})

test('a running device call can be cancelled without closing stdio or waiting for the call first', async t => {
  const started = Promise.withResolvers(), answered = Promise.withResolvers()
  const describe = { product: 'linxiq', machineId: 'machine-cancel', appVersion: '1.0.0', connectors: [{ type: 'computer', tools: ['command'] }] }
  const computer = { deviceId: 'pc-cancel', name: 'QA-CANCEL', online: true, describe }
  const controller = {
    async devices({ onDescribed } = {}) { onDescribed?.(computer); return [computer] },
    async resolve() { return computer },
    async describe() { return describe },
    async tools() { return { tools: [{ name: 'command', description: 'command', inputSchema: schemas.command }] } },
    async call(deviceId, connector, name, args, options) {
      started.resolve()
      return new Promise(resolve => options.signal.addEventListener('abort', () => resolve({ content: [{ type: 'text', text: 'cancelled by QA' }] }), { once: true }))
    },
    async endOperator() {},
  }
  const sessionTools = createMcpDeviceTools({ controller, version: '1.0.0-test' })
  const root = mkdtempSync(join(tmpdir(), 'lxq-cancel-gateway-'))
  const gateway = await createLocalMcpGateway({ dataDir: join(root, 'data'), driveDir: join(root, 'drive'), sessionTools })
  t.after(async () => { await gateway.close(); rmSync(root, { recursive: true, force: true }) })
  const input = new PassThrough(), output = new PassThrough()
  output.on('data', chunk => {
    for (const line of String(chunk).split('\n')) {
      if (!line.trim()) continue
      const message = JSON.parse(line)
      if (message.id === 2) answered.resolve(message)
    }
  })
  const bridge = runStdioBridge({ dataDir: join(root, 'data'), input, output })
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'qa-cancel' } } }) + '\n')
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'link_command', arguments: { device: 'QA-CANCEL', command: 'wait' } } }) + '\n')
  await started.promise
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2, reason: 'QA cancellation' } }) + '\n')
  const response = await answered.promise
  assert.match(response.result.content[0].text, /cancelled|Cancelled/i)
  input.end()
  await bridge
})

test('per-request signal cancellation during target resolution does not dispatch or cancel other requests', async t => {
  const held = Promise.withResolvers(), resolving = Promise.withResolvers()
  const describe = { product: 'linxiq', connectors: [{ type: 'computer', tools: ['command'] }] }
  const pc = { deviceId:'pc', name:'PC', online:true, describe }
  let sends = 0
  const controller = {
    devices: async () => [pc],
    tools: async () => ({ tools: [{ name:'command', description:'command', inputSchema:schemas.command }] }),
    resolve: async name => { if(name==='hold'){resolving.resolve(); await held.promise}; return pc },
    call: async () => { sends++; return { content: [{ type:'text',text:'ok' }] } },
  }
  const dt = createMcpDeviceTools({ controller, version:'test' })
  t.after(async () => { held.resolve(); await dt.close() })
  const abort = new AbortController()
  const waiting = dt.call('s','agent','link_command',{device:'hold',command:'write'},{requestId:'1',signal:abort.signal})
  await resolving.promise
  abort.abort(new Error('Cancelled: before dispatch'))
  await assert.rejects(waiting,/Cancelled/)
  held.resolve()
  assert.equal((await dt.call('s','agent','link_command',{device:'PC',command:'echo ok'},{requestId:'2'})).content[0].text,'ok')
  assert.equal(sends,1)
})

test('pre-aborted signal does not initiate a session or dispatch any operation', async t => {
  let touched=0
  const dt=createMcpDeviceTools({version:'test',controller:{devices:async()=>{touched++;return []}}})
  t.after(()=>dt.close())
  const abort=new AbortController();abort.abort(new Error('Cancelled'))
  await assert.rejects(dt.call('new','agent','link_command',{device:'x'},{signal:abort.signal,requestId:1}),/Cancelled/)
  assert.equal(touched,0)
})

test('gateway core handlers receive the per-request signal; cancellation leaves the other core operation untouched', async t => {
  const root=mkdtempSync(join(tmpdir(),'lxq-core-abort-'))
  const started=Promise.withResolvers()
  const seen=[]
  const gw=await createLocalMcpGateway({dataDir:join(root,'data'),driveDir:join(root,'drive'),coreTools:[{
    name:'link_qa_core',
    inputSchema:{type:'object',properties:{wait:{type:'boolean'}}},
    async call(args, {requestId, signal}) {
      assert.ok(signal instanceof AbortSignal)
      seen.push({requestId,signal})
      if(!args.wait) return {content:[{type:'text',text:'ok'}]}
      started.resolve()
      return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
    },
  }]})
  t.after(async()=>{await gw.close();rmSync(root,{recursive:true,force:true})})
  const input=new PassThrough(),output=new PassThrough(),replies=new Map()
  output.on('data',chunk=>{for(const line of String(chunk).split('\n'))if(line.trim()){const msg=JSON.parse(line);replies.get(msg.id)?.resolve(msg)}})
  const bridge=runStdioBridge({dataDir:join(root,'data'),input,output})
  function call(id,method,params){const pending=Promise.withResolvers();replies.set(id,pending);input.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');return pending.promise}
  await call(1,'initialize',{clientInfo:{name:'qa-core',version:'1'}})
  const held=call(2,'tools/call',{name:'link_qa_core',arguments:{wait:true}})
  await started.promise
  assert.equal((await call(3,'tools/call',{name:'link_qa_core',arguments:{wait:false}})).result.content[0].text,'ok')
  input.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:2}})+'\n')
  assert.match((await held).result.content[0].text,/Cancelled/)
  assert.equal(seen.length,2)
  assert.equal(seen[0].signal.aborted,true)
  assert.equal(seen[1].signal.aborted,false)
  input.end(); await bridge
})
