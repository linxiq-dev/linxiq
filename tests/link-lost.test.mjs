import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { askOver, callDevice, LIVENESS, RECONNECT, newRequestId, onlyReads, sayingWhy } from '../products/linxiq-computer/link-lost.js'
import { createAgentLinks } from '../products/linxiq-computer/agent-links.js'
import { ToolRequests } from '../products/linxiq-computer/computer/requests.js'
import { executeCommand } from '../products/linxiq-computer/computer/operations.js'
import { mcpServer } from '../products/linxiq-computer/mcp.js'

// The controller of the SDK as it is, over a network made here (its own runtime package is bundled in at build).
registerHooks({ resolve: (name, context, next) => name === '@local/linxiq-runtime'
  ? { url: `data:text/javascript,${encodeURIComponent('export class ClientModeRuntime {}; export class ClientServerApi {}; export class IdentityStore {}; export class ServerCredentialStore {}; export const loadNodeRtcFactory = 0; export const serverStorageDirectory = () => ""; export { isPathIndependentConnectionRefusal } from ' + JSON.stringify(new URL('../core/runtime/dist/client-runtime-contract.js', import.meta.url).href))}`, shortCircuit: true }
  : next(name, context) })
const { LinkController } = await import('../core/sdk/remote-controller/index.js')

const offline = () => Object.assign(new Error('The selected Host is offline.'), { code: 'HOST_OFFLINE' })
const socketFailed = () => new Error('Control socket failed')
/**
 * A computer whose tools keep answers by request ID, and a controller's link to it. `breaks`: how many calls lose their
 * link after the computer took them; `reach`: what each connection attempt after the first break meets (an error, or
 * 'restarted': a new linxiq there that remembers nothing).
 */
function network({ breaks = 0, reach = [], answer = async () => ({ text: 'done' }), retryOnly = true } = {}) {
  const ran = [], sent=[]
  let requests, broken = false, boot = 0
  const start = () => {
    requests = new ToolRequests(); boot++
    for (const tool of ['browser', 'files']) requests.definitions.set(tool, { execute: args => { ran.push(args.action); return answer(args) } })
  }
  start()
  const server = mcpServer({ name: 'test', version: '1', connector: 'computer', tools: () => [], call: (tool, args, options) => requests.run({ requestId: options.requestId, tool, arguments: args }, options.signal) })
  const connect = async () => {
    if (broken && reach.length) { const met = reach.shift(); if (met === 'restarted') start(); else if (met) throw met }
    const closing = []
    const client = {
      isClosed: false, getStats: () => ({ mode: 'LAN' }), onClose: fn => closing.push(fn),
      close: async () => { if (!client.isClosed) { client.isClosed = true; closing.forEach(fn => fn()) } },
      rpc: async (method, { message }) => {
        if (method === 'link.events') return { boot: `boot-${boot}`, keeps: retryOnly ? ['tool-retry-only-v1'] : [] }
        if (message?.method === 'tools/call') sent.push(message.params?._meta)
        if (client.isClosed) throw Object.assign(new Error('RPC cannot start after the remote client closed'), { name: 'RemoteClientError', code: 'TRANSPORT_CLOSED' })
        const reply = server(message)
        if (breaks-- > 0) {
          broken = true
          await reply
          await client.close()
          throw Object.assign(new Error(`RPC ${method} terminated because the remote transport closed`), { name: 'RemoteClientError', code: 'TRANSPORT_CLOSED' })
        }
        return { message: await reply }
      },
    }
    return { client }
  }
  const link = Object.assign(Object.create(LinkController.prototype), { connections: new Map(), upgrades: new Map(), listed: async () => [], runtime: { connection: { connect } }, logger: undefined })
  const call = (action, options) => callDevice(link, 'pc', 'computer', action === 'write' || action === 'stat' ? 'files' : 'browser', { action, session: 's' }, options)
  return { ran, link, call, sent }
}

test('the link breaks and comes back: the first answer is given, the click happened once', async () => {
  const { ran, call, sent } = network({ breaks: 1 })
  assert.equal((await call('click')).content[0].text, 'done')
  assert.deepEqual(ran, ['click'])
  assert.equal(sent.length,2)
  assert.equal(sent[0]['linxiq.com/retryOnly'],undefined)
  assert.equal(sent[1]['linxiq.com/retryOnly'],true)
  assert.equal(sent[0]['linxiq.com/requestId'],sent[1]['linxiq.com/requestId'])
})

test('the link breaks and stays away: an Agent hears that its click may have happened, and to look before doing it again', async () => {
  for (const why of [offline, socketFailed]) {
    const { ran, call } = network({ breaks: 1, reach: [why(), why(), why(), why()] })
    const error = await call('click').catch(error => error)
    assert.equal(error.code, 'MAY_HAVE_RUN')
    assert.match(error.message, /may already have been carried out there: look at the page \(snapshot or text\).*do it again only if it did not happen/)
    assert.deepEqual(ran, ['click'])
  }
})

test('linxiq there restarted and forgot the call: it is not sent a second time', async () => {
  // Back at once, or after a while.
  for (const reach of [['restarted'], [socketFailed(), socketFailed(), 'restarted']]) {
    const { ran, call } = network({ breaks: 1, reach })
    await assert.rejects(call('click'), { code: 'MAY_HAVE_RUN' })
    assert.deepEqual(ran, ['click'])
  }
  // A file written, the same.
  const other = network({ breaks: 1, reach: ['restarted'] })
  await assert.rejects(other.call('write'), error => error.code === 'MAY_HAVE_RUN' && /stat or read the file/.test(error.message))
})

test('a computer that crashed under a call does not say so: the link is tried, and the Agent is told within a while', async t => {
  Object.assign(LIVENESS, { every: 20, answer: 20 }); t.after(() => Object.assign(LIVENESS, { every: 5_000, answer: 20_000 }))
  const silent = ({ again, answers = () => false, received = () => 0, after = Infinity } = {}) => {
    const sent = []
    let links = 0
    const link = { drop() {}, connect: async () => { const first = !links++; return { first, client: { isClosed: false, getStats: () => ({ bytesReceived: received() }), rpc: (method, params, signal, { timeoutMs }) =>
      method === 'link.events' ? Promise.resolve({ boot: first ? 'a' : again, keeps: ['tool-retry-only-v1'] }) : !first || answers() ? Promise.reject(Object.assign(new Error('No such request'), { code: 'METHOD_NOT_FOUND' }))
        : new Promise((resolve, reject) => setTimeout(reject, timeoutMs, Object.assign(new Error(`RPC ${method} timed out after ${timeoutMs}ms`), { code: 'RPC_TIMEOUT' }))) } } },
      async call(deviceId, connector, name, args, { requestId }) { const { first } = await this.connect(); sent.push(requestId); return first ? new Promise(resolve => after < Infinity && setTimeout(resolve, after, 'at last')) : 'answer' } }
    return { link, sent }
  }
  const command = link => callDevice(link, 'pc', 'computer', 'command', { command: 'x' })
  // Started anew there: told, not sent again. Still the same (its network was away): the first answer, by its ID.
  const crashed = silent({ again: 'b' })
  await assert.rejects(command(crashed.link), { code: 'MAY_HAVE_RUN' })
  assert.equal(crashed.sent.length, 1)
  const away = silent({ again: 'a' })
  assert.equal(await command(away.link), 'answer')
  assert.deepEqual([away.sent.length, new Set(away.sent).size], [2, 1])
  assert.equal(await callDevice(silent({ again: 'b' }).link, 'pc', 'computer', 'files', { action: 'read' }), 'answer')
  // At work for long, or sending a long answer over a slow line: waited for.
  let bytes = 0
  for (const busy of [silent({ answers: () => true, after: 400 }), silent({ received: () => bytes++, after: 400 })]) assert.equal(await command(busy.link), 'at last')
})

test('what only reads is asked again on a new link', async () => {
  const { ran, call } = network({ breaks: 1, reach: [socketFailed(), 'restarted'] })
  assert.equal((await call('snapshot')).content[0].text, 'done')
  assert.deepEqual(ran, ['snapshot', 'snapshot'])
})

test('a broken link leaves the one that replaced it alone, and an Agent\'s cancel still reaches that computer', async () => {
  const { link, call } = network({ breaks: 1, reach: [null, 'restarted'] })
  await call('click')
  const now = await link.connect('pc')
  assert.equal(now.client.isClosed, false)
  const told = [], stop = new AbortController(), { rpc } = now.client
  now.client.rpc = (method, params) => {
    if (method !== 'link.mcp') return rpc(method, params)
    told.push(params.message.method)
    return params.message.method === 'tools/call' ? new Promise((resolve, reject) => stop.signal.addEventListener('abort', () => reject(Object.assign(new Error('RPC link.mcp was aborted'), { name: 'RemoteClientError', code: 'RPC_ABORTED' })))) : Promise.resolve({})
  }
  const clicking = call('click', { signal: stop.signal })
  setTimeout(() => stop.abort(), 20)
  await assert.rejects(clicking, { code: 'RPC_ABORTED' })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(told, ['tools/call', 'notifications/cancelled'])
})

test('a computer that cannot be reached: nothing was sent, and the answer says so', async () => {
  const { link, call, ran } = network()
  let tried = 0
  link.connect = async () => { tried++; throw socketFailed() }
  await assert.rejects(call('click'), error => error.code === 'NOT_SENT' && /Nothing was sent/.test(error.message) && /Control socket failed/.test(error.message))
  assert.deepEqual([tried, ran.length], [2, 0])
  // Said already as it is: that computer is offline, this Agent may not.
  link.connect = async () => { throw offline() }
  await assert.rejects(call('click'), { code: 'HOST_OFFLINE' })
})

test('a refusal of that computer, and a cancelled call, come back as they are', async () => {
  const refused = { connect: async () => ({ client: { isClosed: false } }), drop: () => assert.fail('the link is fine'),
    call: async () => { throw Object.assign(new Error('本机已暂停设备接入'), { code: 'PAUSED' }) } }
  await assert.rejects(callDevice(refused, 'pc', 'computer', 'command', { command: 'x' }), { code: 'PAUSED' })
  const stop = new AbortController()
  const cancelled = { ...refused, call: async () => { stop.abort(); throw Object.assign(new Error('RPC link.mcp was aborted'), { code: 'RPC_ABORTED' }) } }
  await assert.rejects(callDevice(cancelled, 'pc', 'computer', 'command', { command: 'x' }, { signal: stop.signal }), { code: 'RPC_ABORTED' })
})

test('the browser closed in the middle: a read waits for it to come back, a click is said to may have happened', async () => {
  let calls = 0
  const link = { connect: async () => ({ client: { isClosed: false } }), drop: () => assert.fail('the link is fine'),
    call: async () => { if (++calls === 1) throw Object.assign(new Error('Edge disconnected (the browser closed or its extension restarted)'), { code: 'BROWSER_GONE' }); return 'read' } }
  assert.equal(await callDevice(link, 'pc', 'browser:edge', 'browser', { action: 'text' }), 'read')
  calls = 0
  await assert.rejects(callDevice(link, 'pc', 'browser:edge', 'browser', { action: 'steps', steps: [{ action: 'text' }, { action: 'click' }] }), { code: 'MAY_HAVE_RUN' })
  assert.equal(calls, 1)
})

test('a shared bridge failure after dispatch cannot justify a normal non-read retry; definitively unsent requests may reuse their ID', async () => {
  const ids=[], requestId=newRequestId()
  const gone=sent=>({shared:true, connect:async()=>({client:{}}),drop(){},call:async(...args)=>{
    ids.push(args[4].requestId)
    throw Object.assign(Error('linxiq on this computer closed the request'),{code:'LINXIQ_HERE_GONE',...(sent===undefined?{}:{sent})})
  }})
  await assert.rejects(callDevice(gone(true),'pc','computer','command',{command:'x'},{requestId}),{code:'MAY_HAVE_RUN'})
  await assert.rejects(callDevice(gone(undefined),'pc','computer','command',{command:'x'},{requestId}),{code:'MAY_HAVE_RUN'})
  await assert.rejects(callDevice(gone(false),'pc','computer','command',{command:'x'},{requestId}),{code:'LINXIQ_HERE_GONE'})
  // A definitively unsent call can be sent over the replacement. It retains its correlation ID.
  await callDevice({...gone(false),call:async(...args)=>{ids.push(args[4].requestId)}},'pc','computer','command',{command:'x'},{requestId})
  assert.deepEqual(ids,[requestId,requestId,requestId,requestId])
  const ask = sent => askOver(gone(sent),'pc',async()=>{throw Object.assign(Error('gone'),{code:'LINXIQ_HERE_GONE',sent})})
  await assert.rejects(ask(true),{code:'MAY_HAVE_RUN'})
  await assert.rejects(ask(false),{code:'LINXIQ_HERE_GONE'})
})

test('through linxiq here, an Agent\'s process is told the same', async t => {
  const base = mkdtempSync(join(tmpdir(), 'linxiq-link-lost-')), { link, ran } = network({ breaks: 1, reach: [offline(), offline()] })
  const links = createAgentLinks({ baseHome: base, readSettings: () => ({ controller: { server: 'https://remote.example', name: 'pc-codex' } }), createLink: async () => link, serverRequest: async () => ({}) })
  t.after(() => { links.close(); rmSync(base, { recursive: true, force: true }) })
  link.close = async () => {}
  const call = args => links.handle({ agent: 'codex', home: join(base, 'agents', 'codex'), op: 'call', args: ['pc', 'computer', 'browser', args, { requestId: newRequestId() }] })
  await assert.rejects(call({ action: 'click', session: 's' }), { code: 'MAY_HAVE_RUN' })
  assert.deepEqual(ran, ['click'])
})

test('a command stopped by a broken link says so to whoever asks for its answer again', async () => {
  const requests = new ToolRequests(), gone = new AbortController()
  requests.definitions.set('command', { execute: async (args, { signal }) => ({ text: JSON.stringify(await executeCommand(args, { signal })) }) })
  const call = { requestId: newRequestId(), tool: 'command', arguments: { command: process.platform === 'win32' ? 'Start-Sleep 20' : 'sleep 20' } }
  const first = requests.run(call, sayingWhy(gone.signal))
  setTimeout(() => gone.abort(), 300)
  await first
  assert.equal(JSON.parse((await requests.run(call, new AbortController().signal)).text).reason, 'connection-broke')
  assert.match(sayingWhy(gone.signal).reason.message, /part of it may have been done/)
  assert.equal(sayingWhy(gone.signal), sayingWhy(gone.signal), 'one listener per connection')
})

test('a plugin\'s call is asked again only where linxiq knows it by its ID, there also after a restart', async () => {
  const plugged = (events, second = async () => 'first answer') => {
    const sent = []
    let links = 0
    const link = { drop() {}, connect: async () => { const reply = events[Math.min(links++, events.length - 1)]; const client = { isClosed: false, close: async () => { client.isClosed = true }, rpc: async () => reply }; return { client } },
      async call(deviceId, connector, name, args, { requestId }) { sent.push(requestId); await this.connect(); if (sent.length > 1) return second(); throw Object.assign(new Error('gone'), { code: 'TRANSPORT_CLOSED' }) } }
    return { sent, call: (requestId = newRequestId()) => callDevice(link, 'pc', 'plugin:notes', 'notes_send', { text: 'x' }, { requestId }) }
  }
  const keeps = boot => ({ boot, keeps: ['plugins'] })
  for (const events of [[keeps('a')], [keeps('a'), keeps('b')]]) {
    const { sent, call } = plugged(events)
    assert.equal(await call(), 'first answer')
    assert.deepEqual([sent.length, new Set(sent).size], [2, 1])
  }
  // An earlier linxiq, also while it still runs; one that was put back to an earlier version; and one updated under the
  // call to a linxiq that keeps them, which knows nothing of what the earlier one took.
  for (const events of [[{ boot: 'a' }], [keeps('a'), { boot: 'b' }], [{ boot: 'a' }, keeps('b')]]) {
    const { sent, call } = plugged(events)
    await assert.rejects(call(), error => error.code === 'MAY_HAVE_RUN' && /with this plugin/.test(error.message))
    assert.equal(sent.length, 1)
  }
  // Back, but nobody signed in to Windows yet: nothing is known of the first one.
  const { call } = plugged([keeps('a'), keeps('b')], async () => { throw Object.assign(new Error('nobody'), { code: 'NO_SESSION' }) })
  await assert.rejects(call(), { code: 'MAY_HAVE_RUN' })
  // linxiq here went with the call: its Agent's own link does not send a plugin's again.
  const here = { shared: true, drop() {}, call: async () => { throw Object.assign(new Error('closed'), { code: 'LINXIQ_HERE_GONE', sent: true }) } }
  await assert.rejects(callDevice(here, 'pc', 'plugin:notes', 'notes_send', {}), { code: 'MAY_HAVE_RUN' })
  await assert.rejects(callDevice(here, 'pc', 'computer', 'command', {}), { code: 'MAY_HAVE_RUN' })
})

test('what counts as only reading', () => {
  for (const [name, args] of [['browser', { action: 'snapshot' }], ['browser', { action: 'steps', steps: [{ action: 'wait' }, { action: 'text' }] }], ['browser', { action: 'screenshot', fullPage: true }], ['computer', { action: 'get_window_state' }],
    ['computer', { action: 'list_windows' }], ['computer', { action: 'control' }], ['files', { action: 'read' }], ['services', { action: 'list' }]]) assert.equal(onlyReads(name, args), true, `${name} ${args.action}`)
  for (const [name, args] of [['browser', { action: 'click' }], ['browser', { action: 'open' }], ['browser', { action: 'steps', steps: [] }], ['browser', { action: 'steps', steps: [{ action: 'text' }, { action: 'press' }] }], ['browser', { action: 'flow' }], ['browser', { action: 'evaluate' }],
    ['computer', { action: 'run_steps' }], ['computer', { action: 'launch_app' }], ['computer', {}], ['command', { command: 'ls' }], ['files', { action: 'write' }], ['services', { action: 'call' }], ['show_card', { id: 'a' }]]) assert.equal(onlyReads(name, args), false, `${name} ${args.action}`)
})

test('long link_browser session rides over a transient reconnect blip with backoff without double-running evaluate', async t => {
  const prevDelays = RECONNECT.delaysMs
  RECONNECT.delaysMs = [0, 15, 25]
  t.after(() => { RECONNECT.delaysMs = prevDelays })
  // First connect after drop fails with transient socket error, second succeeds on the same daemon boot.
  const { ran, call } = network({ breaks: 1, reach: [socketFailed(), null] })
  const res = await call('evaluate')
  assert.equal(res.content[0].text, 'done')
  assert.deepEqual(ran, ['evaluate'])
})

test('cancel during shared connect does not dispatch or drop the connection', async () => {
  let resolveConnect, started=0, dropped=0, sent=0
  const conn=new Promise(resolve=>{resolveConnect=resolve})
  const link={connect(){started++;return conn},drop(){dropped++}}
  const ac=new AbortController()
  const call=askOver(link,'fixture',()=>{sent++;return 'done'},{signal:ac.signal})
  await Promise.resolve()
  ac.abort(new Error('cancelled before dispatch'))
  await assert.rejects(call,/cancelled before dispatch/)
  resolveConnect({client:{}})
  assert.equal(await askOver(link,'fixture',()=>{sent++;return 'done'}),'done')
  assert.equal(started,2)
  assert.equal(dropped,0)
  assert.equal(sent,1)
})

test('recovery log exposes hashed request tag and no boot or command content', async () => {
  const original = console.error
  const logs=[]
  console.error = line => logs.push(String(line))
  try {
    const link={drop(){},connect:async()=>{throw Object.assign(new Error('closed fixture-hidden-content'),{code:'TRANSPORT_CLOSED'})}}
    await assert.rejects(callDevice(link,'fixture-device','computer','command',{command:'fixture-hidden-command'},{requestId:'fixture-hidden-request'}), {code:'NOT_SENT'})
    assert.ok(logs.some(x=>x.includes('"decision":"not-sent"')&&x.includes('"requestTag":')))
    assert.ok(logs.every(x=>!x.includes('fixture-hidden')))
  } finally { console.error=original }
})

test('old peer without retry-only capability: same boot cannot justify a non-read resend; read recovery unchanged', async () => {
  const old=network({breaks:1,retryOnly:false})
  await assert.rejects(old.call('click'),{code:'MAY_HAVE_RUN'})
  assert.deepEqual(old.ran,['click'])
  assert.equal(old.sent.length,1)
  const read=network({breaks:1,retryOnly:false})
  assert.equal((await read.call('stat')).content[0].text,'done')
  assert.equal(read.sent.length,2)
  assert.ok(read.sent.every(meta=>!meta['linxiq.com/retryOnly']))
})

test('browser-specific connector is not covered by the computer-ledger retry-only capability', async () => {
  const calls=[]
  let connections=0
  const link={connect:async()=>{connections++;return{client:{isClosed:false,close:async()=>{},rpc:async()=>({boot:'unchanged',keeps:['tool-retry-only-v1']})}}},drop(){},
    call:async (_id,connector,_name,_args,options)=>{calls.push([connector,options.meta]);throw Object.assign(Error('gone'),{code:'TRANSPORT_CLOSED'})}}
  await assert.rejects(callDevice(link,'pc','browser:edge','browser',{action:'click'}),{code:'MAY_HAVE_RUN'})
  assert.equal(calls.length,1)
  assert.equal(calls[0][1]?.['linxiq.com/retryOnly'],undefined)
})
