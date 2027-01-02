import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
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

const describe = name => ({ product: 'linxiq', appVersion: '0.10.22', connectors: [{ type: 'computer', tools: ['computer', name] }] })
const tool = name => ({ name, description: `On ${name}.`, inputSchema: { type: 'object', properties: {} } })

test('link_devices answers within its budget while a computer is still connecting, and takes it in when it answers', async t => {
  const input = new PassThrough(), output = new PassThrough()
  const fast = { deviceId: 'fast', name: 'TOWER-PC', platform: 'win32', online: true }
  const slow = { deviceId: 'slow', name: 'gcp-tw', platform: 'linux', online: true }
  let answerSlow
  const slowAnswered = new Promise(resolve => { answerSlow = resolve })
  const controller = {
    // As the SDK does: in-time descriptions in the list, a late one through onDescribed when it comes.
    devices: async ({ describeTimeoutMs, onDescribed } = {}) => {
      assert.ok(describeTimeoutMs <= 1_500, 'the list asks for the descriptions within its budget')
      onDescribed?.({ ...fast, describe: describe('command') })
      void slowAnswered.then(() => onDescribed?.({ ...slow, describe: describe('files') }))
      await delay(describeTimeoutMs)
      return [{ ...fast, describe: describe('command') }, { ...slow, describeError: 'The device did not describe itself in time' }]
    },
    tools: async deviceId => ({ tools: [tool('computer'), tool(deviceId === 'fast' ? 'command' : 'files')] }),
    resolve: async name => name === 'TOWER-PC' ? fast : slow, call: async () => ({}),
  }
  const served = serveLocalMcp({ controller, version: 'test', preview: { open: async () => ({}) }, input, output })
  t.after(() => { input.end(); return served })
  const { request, notes } = client(input, output)
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  await request('tools/list', {})

  const started = performance.now()
  const listed = await request('tools/call', { name: 'link_devices', arguments: { refresh: true } })
  const took = performance.now() - started
  assert.ok(took < 2_500, `answered in ${Math.round(took)} ms`)
  assert.match(listed.result.content[0].text, /TOWER-PC/)
  assert.doesNotMatch(listed.result.content[0].text, /gcp-tw \(linux/)
  // A successful authoritative directory contains both computers; the slow
  // one is not a verified callable row. Expose partial metadata without
  // conflating unknown capabilities with offline membership.
  const partial = listed.result._meta?.['linxiq.com/discovery']
  assert.equal(partial?.incomplete, true)
  assert.equal(partial.complete, false)
  assert.equal(partial.pendingDeviceCount, 1)
  assert.deepEqual(partial.unreachableDevices.map(({name, deviceId}) => ({name, deviceId})), [{name:'gcp-tw', deviceId:'slow'}])
  assert.match(listed.result.content[0].text, /discovery is incomplete/i)
  assert.match(listed.result.content[0].text, /gcp-tw \[linux\].*reported online.*not verified/i)
  const partialTools = (await request('tools/list', {})).result
  assert.deepEqual(partialTools._meta?.['linxiq.com/discovery'], partial)
  assert.ok(partialTools.tools.some(item => item.name === 'link_command'))
  assert.ok(!partialTools.tools.some(item => item.name === 'link_files'))

  // The slow computer answers later: it joins the list behind, and the Agent is told the tools changed.
  const before = notes.filter(note => note === 'notifications/tools/list_changed').length
  answerSlow()
  for (let i = 0; i < 40 && notes.filter(note => note === 'notifications/tools/list_changed').length === before; i++) await delay(25)
  assert.ok(notes.filter(note => note === 'notifications/tools/list_changed').length > before, 'told the tools changed')
  const convergedTools = (await request('tools/list', {})).result
  assert.ok(convergedTools.tools.some(item => item.name === 'link_files'))
  const converged = (await request('tools/call', { name: 'link_devices', arguments: {} })).result
  assert.match(converged.content[0].text, /gcp-tw \(linux/)
  assert.equal(converged._meta?.['linxiq.com/discovery'], undefined)
  assert.equal(convergedTools._meta?.['linxiq.com/discovery'], undefined)
  assert.doesNotMatch(converged.content[0].text, /discovery is incomplete/i)
})

test('a newer authority list removes a pending member; its old describe cannot restore the row or a route', async t => {
  const input = new PassThrough(), output = new PassThrough()
  const fast = {deviceId:'fast', name:'FAST', platform:'darwin', online:true, describe:describe('command')}
  const pending = {deviceId:'gone', name:'GONE', platform:'linux', online:true}
  let removed = false, lateDescribe, dispatched = 0, now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const served = serveLocalMcp({version:'test',input,output,controller:{
    devices:async ({onDescribed} = {}) => {
      onDescribed?.(fast)
      if (removed) return [fast]
      lateDescribe = onDescribed
      return [fast, {...pending, describeError:'The device did not describe itself in time'}]
    },
    tools:async id=>({tools:[tool('computer'),tool(id==='fast'?'command':'files')]}),
    resolve:async name=>{
      if(name==='GONE') throw Object.assign(new Error('Membership no longer present'),{code:'DEVICE_REVOKED'})
      return fast
    },
    call:async()=>{dispatched++;return {content:[{type:'text',text:'ok'}]}},
  }})
  t.after(()=>{input.end();return served})
  const {request} = client(input,output)
  await request('initialize',{clientInfo:{name:'test',version:'1'}})
  await request('tools/list',{})
  const old = (await request('tools/call',{name:'link_devices',arguments:{}})).result
  assert.equal(old._meta?.['linxiq.com/discovery'].unreachableDevices[0].deviceId,'gone')
  assert.doesNotMatch(old.content[0].text,/GONE \(linux/)
  removed=true;now+=10_000
  const verified = (await request('tools/call',{name:'link_devices',arguments:{refresh:true}})).result
  assert.equal(verified._meta?.['linxiq.com/discovery'], undefined)
  assert.doesNotMatch(verified.content[0].text,/GONE/)
  lateDescribe?.({...pending, describe:describe('files')})
  await delay(100)
  const latest = (await request('tools/call',{name:'link_devices',arguments:{}})).result
  assert.doesNotMatch(latest.content[0].text,/GONE/)
  assert.equal(latest._meta?.['linxiq.com/discovery'],undefined)
  assert.ok(!(await request('tools/list',{})).result.tools.some(t=>t.name==='link_files'))
  const denied=(await request('tools/call',{name:'link_command',arguments:{device:'GONE',command:'echo fixture',task:'fixture'}})).result
  assert.equal(denied.isError,true)
  assert.equal(dispatched,0)
})

test('a computer whose tool list does not come in time keeps the tools it offered last time', async t => {
  const input = new PassThrough(), output = new PassThrough()
  const pc = { deviceId: 'pc', name: 'TOWER-PC', platform: 'win32', online: true, describe: describe('command') }
  let stall = false
  const controller = {
    devices: async () => [pc],
    tools: async () => { if (stall) await new Promise(() => {}); return { tools: [tool('computer'), tool('command')] } },
    resolve: async () => pc, call: async () => ({}),
  }
  const served = serveLocalMcp({ controller, version: 'test', preview: { open: async () => ({}) }, input, output })
  t.after(() => { input.end(); return served })
  const { request } = client(input, output)
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  assert.ok((await request('tools/list', {})).result.tools.some(item => item.name === 'link_command'))
  stall = true
  await delay(5_100) // past the gap between Server lookups
  const started = performance.now()
  await request('tools/call', { name: 'link_devices', arguments: { refresh: true } })
  assert.ok(performance.now() - started < 2_500)
  assert.ok((await request('tools/list', {})).result.tools.some(item => item.name === 'link_command'), 'kept from last time')
})

test('link_devices says what only the person at a computer can fix', async t => {
  const input = new PassThrough(), output = new PassThrough()
  const mac = { deviceId: 'mac', name: 'MacBook', platform: 'darwin', online: true,
    describe: { ...describe('mac_tool'), problems: [{ id: 'screen-recording', text: '没有允许灵栖录制屏幕，远程画面打不开', fix: '在这台 Mac 上打开“系统设置 → 隐私与安全性 → 屏幕录制”，允许“灵栖”' }] } }
  const controller = { devices: async () => [mac], tools: async () => ({ tools: [tool('computer')] }), resolve: async () => mac, call: async () => ({}) }
  const served = serveLocalMcp({ controller, version: 'test', preview: { open: async () => ({}) }, input, output })
  t.after(() => { input.end(); return served })
  const { request } = client(input, output)
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  const text = (await request('tools/call', { name: 'link_devices', arguments: { refresh: true } })).result.content[0].text
  assert.match(text, /MacBook \(darwin[^\n]*\n {2}需要本人处理：没有允许灵栖录制屏幕，远程画面打不开（在这台 Mac 上打开/)
})

test('a tool of a newer linxiq there, which this one does not know, is listed and called', async t => {
  const input = new PassThrough(), output = new PassThrough(), called = []
  const pc = { deviceId: 'pc', name: 'TOWER-PC', platform: 'win32', online: true, describe: { product: 'linxiq', appVersion: '9.0.0',
    connectors: [{ type: 'computer', tools: ['computer', 'printers', 'devices', 'agent', 'Bad Name'] }, { type: 'plugin:demo', tools: ['demo_read'] }] } }
  const offered = { computer: ['computer', 'printers', 'devices', 'agent', 'Bad Name', 'browser', 'demo_read'], 'plugin:demo': ['demo_read'] }
  const controller = { devices: async () => [pc], tools: async (deviceId, connector) => ({ tools: offered[connector].map(tool) }), resolve: async () => pc,
    call: async (deviceId, connector, name) => { called.push([connector, name]); return { content: [{ type: 'text', text: 'done' }] } } }
  const served = serveLocalMcp({ controller, version: 'test', input, output })
  t.after(() => { input.end(); return served })
  const { request } = client(input, output)
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  await request('tools/call', { name: 'link_devices', arguments: {} })
  const names = (await request('tools/list', {})).result.tools.map(item => item.name)
  assert.ok(names.includes('link_printers'))
  // Not one by the name of a tool linxiq has here, nor one of a browser that a computer claims.
  assert.deepEqual(names.filter(name => ['link_devices', 'link_agent', 'link_browser', 'link_Bad Name'].includes(name)), ['link_devices'])
  assert.equal(names.length, new Set(names).size)
  assert.equal((await request('tools/call', { name: 'link_printers', arguments: { device: 'TOWER-PC' } })).result.content[0].text, 'done')
  assert.deepEqual(called, [['computer', 'printers']])
})

test('resources are listed over all the pages of a plugin', async t => {
  const input = new PassThrough(), output = new PassThrough(), cursors = []
  const pc = { deviceId: 'pc', name: 'TOWER-PC', platform: 'win32', online: true, describe: { product: 'linxiq', appVersion: '1.0.0', connectors: [{ type: 'plugin:demo', tools: [], resources: {} }] } }
  const controller = { devices: async () => [pc], tools: async () => ({ tools: [] }), resolve: async () => pc, call: async () => ({}),
    resources: async (deviceId, connector, method, { cursor }) => {
      cursors.push(cursor)
      const page = Number(cursor ?? 1), field = method === 'resources/list' ? { resources: [{ uri: `demo:///${page}` }] } : { resourceTemplates: [{ uriTemplate: `demo:///t${page}/{id}` }] }
      // Its last page names itself again: not asked for ever.
      return { ...field, nextCursor: String(Math.min(3, page + 1)) }
    } }
  const served = serveLocalMcp({ controller, version: 'test', input, output })
  t.after(() => { input.end(); return served })
  const { request } = client(input, output)
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  assert.deepEqual((await request('resources/list', {})).result.resources.slice(0, 3).map(item => item.uri), ['demo://pc/1', 'demo://pc/2', 'demo://pc/3'])
  assert.deepEqual((await request('resources/templates/list', {})).result.resourceTemplates.slice(0, 3).map(item => item.uriTemplate), ['demo://pc/t1/{id}', 'demo://pc/t2/{id}', 'demo://pc/t3/{id}'])
  assert.ok(cursors.length <= 8)
})

test('a plugin whose list never ends is not listed for ever', async t => {
  const input = new PassThrough(), output = new PassThrough()
  const pc = { deviceId: 'pc', name: 'TOWER-PC', platform: 'win32', online: true, describe: { product: 'linxiq', appVersion: '1.0.0', connectors: [{ type: 'plugin:demo', tools: [], resources: {} }, { type: 'plugin:full', tools: [], resources: {} }] } }
  let pages = 0, over = false
  t.after(() => { over = true })
  const controller = { devices: async () => [pc], tools: async () => ({ tools: [] }), resolve: async () => pc, call: async () => ({}),
    resources: async (deviceId, connector) => {
      await new Promise(resolve => setImmediate(resolve))
      if (connector === 'plugin:full') return { resources: Array.from({ length: 4_000 }, (_, i) => ({ uri: `full:///${i}` })), nextCursor: 'more' }
      return { resources: [], ...(over ? {} : { nextCursor: String(++pages) }) }
    } }
  const served = serveLocalMcp({ controller, version: 'test', input, output })
  t.after(() => { input.end(); return served })
  const { request } = client(input, output)
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  const { result } = await Promise.race([request('resources/list', {}), new Promise((_, reject) => setTimeout(() => reject(new Error(`no answer after ${pages} pages`)), 5_000))])
  assert.equal(result.resources.length, 5_000)
})

test('a change that could not be looked at is looked at with the next call', async t => {
  const input = new PassThrough(), output = new PassThrough()
  const pc = { deviceId: 'pc', name: 'TOWER-PC', platform: 'win32', online: true, describe: { product: 'linxiq', appVersion: '1.0.0', connectors: [{ type: 'computer', tools: ['computer'] }] } }
  let announce, looked = 0, now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const controller = { devices: async () => { looked++; return [pc] }, tools: async () => ({ tools: [tool('computer')] }), resolve: async () => pc, call: async () => ({}),
    onResourceNotification: listener => { announce = listener; return () => {} }, describe: async () => { throw new Error('the link broke') } }
  const served = serveLocalMcp({ controller, version: 'test', input, output })
  t.after(() => { input.end(); return served })
  const { request } = client(input, output)
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  await request('tools/list', {})
  const before = looked
  announce({ deviceId: 'pc', method: 'notifications/tools/list_changed' })
  await new Promise(resolve => setTimeout(resolve, 400))
  now += 10_000
  await request('tools/list', {})
  assert.equal(looked, before + 1)
})

test('控制器长时间重连时，刷新快速返回缓存并标明在线状态未核实', async t => {
  const input = new PassThrough(), output = new PassThrough()
  let reconnect = false
  const node = { deviceId: 'mac', name: 'Mac', platform: 'darwin', online: true, describe: describe('command') }
  const controller = {
    devices: async () => reconnect ? await new Promise(() => {}) : [node],
    tools: async () => ({ tools: [tool('command')] }),
  }
  const served = serveLocalMcp({ controller, version: 'test', input, output })
  t.after(() => { input.end(); return served })
  const { request } = client(input, output)
  await request('tools/call', { name: 'link_devices', arguments: {} })
  reconnect = true
  await delay(5100)
  const start = Date.now()
  const result = (await request('tools/call', { name: 'link_devices', arguments: { refresh: true } })).result
  assert.ok(Date.now() - start < 3000)
  assert.match(result.content[0].text, /离线缓存，设备在线状态未核实/)
  assert.match(result.content[0].text, /Mac/)
  assert.equal(result.isError, true)
  const partial = result._meta?.['linxiq.com/discovery']
  assert.equal(partial?.incomplete, true)
  assert.equal(partial.complete, false)
  assert.equal(typeof partial.error, 'string')
  assert.doesNotMatch(result.content[0].text, /reported online/)
})

test('a slow peer does not gate a usable first catalog or healthy built-in dispatch', async t => {
  const input = new PassThrough(), output = new PassThrough()
  const fast = { deviceId: 'fast', name: 'FAST', online: true, describe: describe('command') }
  const slow = { ...fast, deviceId: 'slow', name: 'SLOW' }
  const held = Promise.withResolvers()
  let sends = 0
  const controller = {
    devices: async () => [fast, slow],
    tools: async id => id === 'slow' ? held.promise : { tools: [tool('command')] },
    resolve: async () => fast,
    call: async () => { sends++; return { content: [{ type: 'text', text: 'ok' }] } },
  }
  const served = serveLocalMcp({ controller, version: 'test', input, output })
  t.after(() => { held.resolve({ tools: [] }); input.end(); return served })
  const { request } = client(input, output)
  await request('initialize', { clientInfo: { name: 'test', version: '1' } })
  const t0 = performance.now()
  const listed = await request('tools/list', {})
  assert.ok(performance.now() - t0 < 500, 'need not await unrelated tool list')
  assert.ok(listed.result.tools.some(tool => tool.name === 'link_command'))
  assert.equal(listed.result._meta['linxiq.com/discovery'].incomplete, true)
  const t1 = performance.now()
  const result = await request('tools/call', { name: 'link_command', arguments: { device: 'FAST', command: 'echo ok' } })
  assert.ok(performance.now() - t1 < 500, 'need not await unrelated tool list')
  assert.equal(result.result.content[0].text, 'ok')
  assert.equal(sends, 1)
})

test('a tools_changed event hides a stale plugin before delayed rediscovery; late old answers cannot revive it', async t => {
  const input = new PassThrough(), output = new PassThrough()
  const plugin = 'notes_read'
  const pc = { deviceId: 'pc', name: 'PC', online: true, describe: { ...describe('command'),
    connectors: [...describe('command').connectors, { type: 'plugin:notes', tools: [plugin] }] } }
  const gone = describe('command'), slow = Promise.withResolvers()
  const schemaCalls = [], describeCalls = []
  let signalEvent, changed = false, dispatched = 0
  const controller = {
    devices: async () => [pc, { ...pc, deviceId:'gone', name:'GONE', online:false }],
    tools: async (id, route, opts) => { schemaCalls.push({id,opts}); return { tools: [tool(route === 'plugin:notes' ? plugin : 'command')] } },
    describe: async (id,opts) => { describeCalls.push({id,opts}); return changed ? slow.promise : pc.describe },
    resolve: async () => pc,
    call: async () => { dispatched++; return { content: [{ type:'text',text:'ok' }] } },
    onResourceNotification(listener) { signalEvent = listener; return () => {} },
  }
  const served = serveLocalMcp({ controller, version:'test', input, output })
  t.after(() => { slow.resolve(gone); input.end(); return served })
  const { request, notes } = client(input, output)
  await request('initialize', {clientInfo:{name:'test',version:'1'}})
  assert.ok((await request('tools/list',{})).result.tools.some(t => t.name === 'link_'+plugin))
  changed = true
  signalEvent({ deviceId: 'pc', method: 'notifications/tools/list_changed' })
  assert.ok(!(await request('tools/list',{})).result.tools.some(t => t.name === 'link_'+plugin))
  const rejected = await request('tools/call',{name:'link_'+plugin,arguments:{device:'PC'}})
  assert.equal(rejected.result.isError,true)
  assert.equal(dispatched,0)
  slow.resolve(gone)
  await delay(400)
  assert.ok(!(await request('tools/list',{})).result.tools.some(t => t.name === 'link_'+plugin))
  assert.ok(notes.includes('notifications/tools/list_changed'))
  assert.ok(describeCalls.some(({id,opts})=>id==='pc' && opts?.background===true))
  assert.ok(schemaCalls.some(({id,opts})=>id==='pc' && opts?.quiet===true && opts.background===true))
  assert.ok(schemaCalls.every(({id,opts})=>id!=='gone' && opts?.background===true))
})

test('explicit directory refresh can recheck an online schema; offline cached plugin cannot persist', async t => {
  const input = new PassThrough(), output = new PassThrough(), called = []
  const host = { deviceId:'pc', name:'PC', online:true, describe:describe('command') }
  const peer = { deviceId:'peer', name:'PEER', online:true, describe:{ ...describe('files'),
    connectors:[{type:'plugin:notes',tools:['notes_read']}] } }
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const served = serveLocalMcp({ version:'test', input, output, controller:{
    devices:async () => [host, peer],
    tools:async (id,route,opts) => { called.push([id,opts?.background]); return {tools:[tool(route==='plugin:notes'?'notes_read':'command')]} },
  } })
  t.after(() => { input.end(); return served })
  const {request} = client(input, output)
  await request('initialize', {clientInfo:{name:'test',version:'1'}})
  assert.ok((await request('tools/list',{})).result.tools.some(t=>t.name==='link_notes_read'))
  peer.online=false
  now+=2_000
  called.length=0
  await request('tools/call',{name:'link_devices',arguments:{refresh:true}})
  assert.deepEqual(called,[['pc',false]])
  assert.ok(!(await request('tools/list',{})).result.tools.some(t=>t.name==='link_notes_read'))
})


test('unverified local schema is incomplete while a healthy peer is still usable', async t => {
  const input = new PassThrough(), output = new PassThrough(), calls = []
  const here = {deviceId:'local', name:'LOCAL', online:true, describe:describe('command')}
  const peer = {deviceId:'peer', name:'PEER', online:true, describe:describe('command')}
  let unavailable=true, now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const served=serveLocalMcp({version:'test',input,output,controller:{
    devices:async()=>[here,peer],
    tools:async id=>{
      if (id==='local' && unavailable) throw Object.assign(Error('unverified local schema'),{code:'LOCAL_SCHEMA_UNAVAILABLE'})
      return {tools:[tool('command')]}
    },
    resolve:async name=>name==='PEER'?peer:here,
    call:async id=>{calls.push(id);return {content:[{type:'text',text:'ok'}]}},
  }})
  t.after(()=>{input.end();return served})
  const {request}=client(input,output)
  await request('initialize',{clientInfo:{name:'test',version:'1'}})
  const listing=(await request('tools/list',{})).result
  assert.equal(listing._meta['linxiq.com/discovery'].complete,false)
  assert.ok(listing._meta['linxiq.com/discovery'].unreachableDevices.some(d=>d.deviceId==='local'))
  const deviceList = (await request('tools/call',{name:'link_devices',arguments:{}})).result
  assert.deepEqual(deviceList._meta?.['linxiq.com/discovery'], listing._meta['linxiq.com/discovery'])
  assert.match(deviceList.content[0].text, /LOCAL.*reported online.*not verified/i)
  assert.match(deviceList.content[0].text, /PEER/)
  assert.equal((await request('tools/call',{name:'link_command',arguments:{device:'PEER',command:'echo ok',task:'test'}})).result.content[0].text,'ok')
  assert.deepEqual(calls,['peer'])
  now+=2_000; unavailable=false
  await request('tools/call',{name:'link_devices',arguments:{refresh:true}})
  const refreshed=(await request('tools/list',{})).result
  assert.equal(refreshed._meta?.['linxiq.com/discovery']?.complete??true,true)
})
