import test from 'node:test'
import assert from 'node:assert/strict'
import { get as httpGet, request } from 'node:http'
import { once } from 'node:events'
import { createLocalMcpGateway } from '../products/linxiq-computer/mcp-gateway.js'
import { bindPluginHostToMcpGateway } from '../products/linxiq-computer/plugins/mcp-provider.js'

const listChanged = 'notifications/tools/list_changed'
const contextChanged = 'notifications/resources/updated'
async function openStream(gw) {
  const req = httpGet(gw.url, { headers: { accept: 'text/event-stream' } })
  const [res] = await once(req, 'response')
  const events = res[Symbol.asyncIterator]()
  let pending = '', serial = 0
  // A control event on the same ordered SSE stream marks completion. Never rely on
  // sleeping for "long enough" to count notifications.
  return {
    close: () => { res.destroy(); req.destroy() },
    async drain() {
      const fence = 'fixture://catalog-fence/' + (++serial)
      gw.notifyResourceUpdated(fence)
      const methods = []
      while (true) {
        let boundary
        while ((boundary = pending.indexOf('\n\n')) !== -1) {
          const raw = pending.slice(0, boundary)
          pending = pending.slice(boundary + 2)
          const line = raw.split('\n').find(v => v.startsWith('data: '))
          if (!line) continue
          const event = JSON.parse(line.slice(6))
          if (event.params?.uri === fence) return methods
          methods.push(event.method)
        }
        const {done, value} = await events.next()
        if (done) throw new Error('Unexpected end of SSE stream')
        pending += value.toString()
      }
    },
  }
}
async function rpc(gw, name) {
  const req = request(gw.url, { method: 'POST', headers: { 'content-type':'application/json' } })
  const response = once(req, 'response')
  req.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{}}}))
  const [res] = await response
  let text = ''
  for await (const chunk of res) text += chunk
  return JSON.parse(text)
}
const plugin = id => ({id, state:'ready', enabled:true, version:'1.0.0', accessRevision:'boot/1',
  tools:[{name:'read',scope:'read',effect:'read'}],
  liveTools:[{name:'read',description:'Fixture',inputSchema:{type:'object',properties:{a:{type:'string'},b:{type:'number'}}},annotations:{readOnlyHint:true}}],
  instructions:'Fixture instructions'})
test('real provider + SSE gateway: stable three-plugin resync is silent; semantic changes are not', {timeout:8000}, async () => {
  const gw = await createLocalMcpGateway()
  const sse = await openStream(gw)
  try {
    let installed = ['alpha','beta','gamma'].map(plugin)
    let leaseChecks = 0
    const bridge = bindPluginHostToMcpGateway({pluginHost:{status:async()=>({installed: structuredClone(installed)}),call:async()=>({result:{content:[]}})}, gateway:gw, getLease:()=>{ leaseChecks++; return null }, leasePublicKeys:{fixture:'unused'}})
    await bridge.sync()
    assert.equal((await sse.drain()).filter(x=>x===listChanged).length,3)
    installed[0].liveTools[0].inputSchema.properties = {b:{type:'number'},a:{type:'string'}}
    installed[0].lastSeenAt = Date.now()
    await bridge.sync()
    assert.deepEqual(await sse.drain(),[])
    assert.equal(leaseChecks,6)
    installed[0].liveTools[0].annotations.readOnlyHint=false
    await bridge.sync()
    assert.deepEqual(await sse.drain(),[listChanged])
    assert.equal((await gw.listTools()).find(t=>t.name==='link_alpha_read').annotations.readOnlyHint,false)
    installed[0].tools[0].scope='other'
    await bridge.sync()
    assert.deepEqual(await sse.drain(),[listChanged])
    installed[0].accessRevision='boot/2'
    await bridge.sync()
    assert.deepEqual(await sse.drain(),[listChanged])
    installed[0].version='1.0.1'
    await bridge.sync()
    assert.deepEqual(await sse.drain(),[listChanged])
    // Same mapped name / schema but a different raw RPC route.
    installed[0].liveTools[0].name='alpha_read'
    await bridge.sync()
    assert.deepEqual(await sse.drain(),[listChanged])
    // Same declaration from manifest fallback vs runtime discovery.
    installed[0].tools = structuredClone(installed[0].liveTools)
    installed[0].liveTools = []
    await bridge.sync()
    assert.deepEqual(await sse.drain(),[listChanged])
    installed[0].liveTools = structuredClone(installed[0].tools)
    await bridge.sync()
    assert.deepEqual(await sse.drain(),[listChanged])
    installed[0].instructions='Other context'
    await bridge.sync()
    assert.deepEqual(await sse.drain(),[contextChanged])
    installed[0].enabled=false
    await bridge.sync()
    assert.deepEqual(await sse.drain(),[listChanged,contextChanged])
    assert.ok(!(await gw.listTools()).some(t=>t.name==='link_alpha_read'))
    installed[0].enabled=true
    await bridge.sync()
    assert.deepEqual(await sse.drain(),[listChanged,contextChanged])
  } finally { sse.close(); await gw.close() }
})

test('same catalog always replaces the live call closure', {timeout:8000}, async () => {
  const gw = await createLocalMcpGateway()
  const sse = await openStream(gw)
  const calls = []
  try {
    const registration = {id:'alpha',tools:[{name:'read',inputSchema:{type:'object'}}]}
    gw.registerPlugin({...registration,call:async()=>{calls.push('first'); return {content:[]}}})
    await sse.drain()
    assert.deepEqual((await rpc(gw,'link_alpha_read')).result.content,[])
    gw.registerPlugin({...registration,call:async()=>{calls.push('second');return {content:[{type:'text',text:'second'}]}}})
    assert.deepEqual(await sse.drain(),[])
    assert.equal((await rpc(gw,'link_alpha_read')).result.content[0].text,'second')
    assert.deepEqual(calls,['first','second'])
  } finally { sse.close(); await gw.close() }
})

test('an older status response cannot resurrect a plugin removed by a newer sync', {timeout:8000}, async () => {
  const gw = await createLocalMcpGateway()
  try {
    let status=async()=>({installed:[plugin('alpha')]})
    const bridge=bindPluginHostToMcpGateway({pluginHost:{status:()=>status()},gateway:gw})
    await bridge.sync()
    const old = Promise.withResolvers()
    status=()=>old.promise
    const late=bridge.sync()
    status=async()=>({installed:[]})
    await bridge.sync()
    old.resolve({installed:[plugin('alpha')]})
    await late
    assert.deepEqual(bridge.activePlugins(),[])
    assert.ok(!(await gw.listTools()).some(t=>t.name==='link_alpha_read'))
  } finally { await gw.close() }
})
