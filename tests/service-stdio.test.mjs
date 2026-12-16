import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStdioService, stdioCommand } from '../products/linxiq-computer/service-stdio.js'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

/** A stdio MCP server as small as it gets: one JSON-RPC message per line, and a few tools that show the paths. */
const FAKE = `
import { linesOf } from ${JSON.stringify(new URL('../products/linxiq-computer/lines.js', import.meta.url).href)}
const out = message => process.stdout.write(JSON.stringify(message) + '\\n')
process.stdout.write('starting up (not JSON)\\n')
const asked = new Map()
for await (const line of linesOf(process.stdin)) hear(JSON.parse(line))
function hear(m) {
  if (m.method === 'initialize') return out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1', cwd: process.cwd() } } })
  if (m.method === 'tools/list') { out({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'listing' } }); return out({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'echo' }] } }) }
  if (m.method === 'tools/call' && m.params.name === 'ask') { asked.set('srv-1', m.id); return out({ jsonrpc: '2.0', id: 'srv-1', method: 'roots/list' }) }
  if (m.method === 'tools/call' && m.params.name === 'later') { out({ jsonrpc: '2.0', id: m.id, result: { content: [] } }); setTimeout(() => out({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }), 50); return }
  if (m.method === 'tools/call' && m.params.name === 'exit') { process.stderr.write('bye from fake\\n'); process.exit(3) }
  if (m.method === 'tools/call') return out({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(m.params.arguments ?? null) }] } })
  if (!m.method && asked.has(m.id)) { const id = asked.get(m.id); asked.delete(m.id); return out({ jsonrpc: '2.0', id, result: { roots: m.result.roots } }) }
}
`

async function setup(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'linxiq-stdio-'))
  const script = join(dir, 'fake.mjs')
  await writeFile(script, FAKE)
  const lines = []
  const service = createStdioService({ command: `"${process.execPath}" "${script}"`, log: line => lines.push(line), ...options })
  const server = createServer((req, res) => service.handle(req, res))
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}/mcp`
  t.after(async () => { service.close(); server.close(); await rm(dir, { recursive: true, force: true }) })
  return { service, base, dir, script, lines }
}

/** Server-sent events of a response, read until it ends (or `count` of them came). */
async function events(response, count = Infinity) {
  const reader = response.body.getReader(), decoder = new TextDecoder(), found = []
  let text = ''
  while (found.length < count) {
    const { value, done } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
    let at
    while ((at = text.indexOf('\n\n')) >= 0) {
      const block = text.slice(0, at); text = text.slice(at + 2)
      const data = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n')
      if (data) found.push(JSON.parse(data))
    }
  }
  if (found.length >= count) await reader.cancel()
  return found
}
const SSE = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
const post = (base, body, headers = {}) => fetch(base, { method: 'POST', headers: { ...SSE, ...headers }, body: JSON.stringify(body) })
async function initialize(base) {
  const response = await post(base, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /text\/event-stream/)
  const session = response.headers.get('mcp-session-id')
  assert.ok(session)
  const [answer] = await events(response)
  assert.equal(answer.result.serverInfo.name, 'fake')
  assert.equal((await post(base, { jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-session-id': session })).status, 202)
  return { session, answer }
}

test('stdio 命令只收一行，工作目录可选', () => {
  assert.deepEqual(stdioCommand('  npx -y server  '), { command: 'npx -y server' })
  assert.deepEqual(stdioCommand('uvx srv', '/tmp'), { command: 'uvx srv', cwd: '/tmp' })
  for (const bad of ['', '   ', 'a\nb', 'a\0b', 'x'.repeat(5000), 42]) assert.throws(() => stdioCommand(bad), /一行/)
})

test('stdio MCP：initialize 起一份命令并给会话号；请求按 SSE 回答，带上命令自己的通知；只收 JSON 的客户端收 JSON', async t => {
  const { base, lines } = await setup(t)
  const { session, answer } = await initialize(base)
  // Started in the person's home folder unless told otherwise.
  assert.equal(answer.result.serverInfo.cwd, (await import('node:os')).homedir())
  assert.ok(lines.some(line => line.includes('not JSON-RPC')), 'a line that is not JSON is skipped and noted')

  const listed = await events(await post(base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-session-id': session }))
  assert.deepEqual(listed.map(message => message.method ?? 'answer'), ['notifications/message', 'answer'])
  assert.equal(listed[1].result.tools[0].name, 'echo')

  const plain = await post(base, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { a: '一\u2028二' } } }, { 'mcp-session-id': session, accept: 'application/json' })
  assert.match(plain.headers.get('content-type'), /application\/json/)
  assert.equal(JSON.parse((await plain.json()).result.content[0].text).a, '一\u2028二', 'a line end of a web page in an answer does not cut it in two')

  // A batch: both answers in one stream.
  const batch = await events(await post(base, [{ jsonrpc: '2.0', id: 'x', method: 'tools/call', params: { name: 'echo', arguments: 1 } }, { jsonrpc: '2.0', id: 'y', method: 'tools/call', params: { name: 'echo', arguments: 2 } }], { 'mcp-session-id': session }))
  assert.deepEqual(batch.map(message => message.id).sort(), ['x', 'y'])
})

test('stdio MCP：没带会话号 400、不认识的 404；DELETE 结束会话；浏览器打开看到说明页', async t => {
  const { base } = await setup(t)
  assert.equal((await post(base, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 400)
  assert.equal((await post(base, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'mcp-session-id': 'nope' })).status, 404)
  assert.equal((await fetch(base, { method: 'POST', headers: SSE, body: '{oops' })).status, 400)
  const page = await fetch(base, { headers: { accept: 'text/html' } })
  assert.equal(page.status, 200)
  assert.match(await page.text(), /MCP 服务/)
  const { session } = await initialize(base)
  assert.equal((await fetch(base, { method: 'DELETE', headers: { 'mcp-session-id': session } })).status, 200)
  assert.equal((await post(base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-session-id': session })).status, 404)
})

test('stdio MCP：命令反问客户端（roots/list），客户端的回答经 POST 送回，原请求再得到结果', async t => {
  const { base } = await setup(t)
  const { session } = await initialize(base)
  const response = await post(base, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ask' } }, { 'mcp-session-id': session })
  const reader = events(response)
  await wait(100)
  // The client answers the command's request (it came on the stream above).
  assert.equal((await post(base, { jsonrpc: '2.0', id: 'srv-1', result: { roots: [{ uri: 'file:///x' }] } }, { 'mcp-session-id': session })).status, 202)
  const got = await reader
  assert.equal(got[0].method, 'roots/list')
  assert.deepEqual(got[1], { jsonrpc: '2.0', id: 5, result: { roots: [{ uri: 'file:///x' }] } })
})

test('stdio MCP：不属于任何请求的通知等 GET 流来取；命令退出时还在等的请求得到原因（退出码和 stderr）', async t => {
  const { base, service } = await setup(t)
  const { session } = await initialize(base)
  await events(await post(base, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'later' } }, { 'mcp-session-id': session }))
  await wait(150)
  const listen = await fetch(base, { headers: { accept: 'text/event-stream', 'mcp-session-id': session } })
  assert.equal(listen.status, 200)
  assert.deepEqual((await events(listen, 1))[0].method, 'notifications/tools/list_changed')

  const [failed] = await events(await post(base, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'exit' } }, { 'mcp-session-id': session }))
  assert.equal(failed.id, 7)
  assert.match(failed.error.message, /退出码 3.*bye from fake/)
  assert.equal(service.status().sessions, 0)
  assert.equal((await post(base, { jsonrpc: '2.0', id: 8, method: 'tools/list' }, { 'mcp-session-id': session })).status, 404)
  // It had come up (answered initialize): not a failure of the service.
  assert.deepEqual(service.check(), { ok: true })
})

test('stdio MCP：最多几个会话，满了挤掉最久没用的；空闲太久自动结束', async t => {
  const { base, service } = await setup(t, { maxSessions: 2, idleMs: 300 })
  const first = await initialize(base)
  await wait(20)
  const second = await initialize(base)
  await initialize(base)
  assert.equal(service.status().sessions, 2)
  assert.equal((await post(base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-session-id': first.session })).status, 404, 'the oldest idle one made room')
  assert.equal((await post(base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-session-id': second.session, accept: 'application/json' })).status, 200)
  await wait(800)
  assert.equal(service.status().sessions, 0)
})

test('发布前的试运行：好命令给出 serverInfo；跑不起来的命令说清原因，心跳也报应用未响应', async t => {
  const { service } = await setup(t)
  assert.equal((await service.probe(10_000)).server.name, 'fake')
  assert.equal(service.status().sessions, 0, 'the trial ends its command')
  const broken = createStdioService({ command: 'linxiq-no-such-command-xyz --stdio' })
  t.after(() => broken.close())
  await assert.rejects(broken.probe(10_000), error => error.code === 'SERVICE_COMMAND_FAILED' && /退出码 (127|1）)|not found/.test(error.message))
  assert.equal(broken.check().ok, false)
  const silent = createStdioService({ command: process.platform === 'win32' ? 'ping -n 6 127.0.0.1 >NUL' : 'sleep 5' })
  t.after(() => silent.close())
  await assert.rejects(silent.probe(300), error => error.code === 'TIMEOUT')
})

test('linxiq service mcp 接 stdio 服务：会话被服务结束后（404）自动用原来的 initialize 重开并重发，客户端不受影响', async t => {
  const { runMcpBridge } = await import('../products/linxiq-computer/service-mcp-bridge.js')
  const { PassThrough } = await import('node:stream')
  const { base, service } = await setup(t)
  const input = new PassThrough(), output = new PassThrough(), got = []
  let text = ''
  output.on('data', chunk => { text += chunk; let at; while ((at = text.indexOf('\n')) >= 0) { got.push(JSON.parse(text.slice(0, at))); text = text.slice(at + 1) } })
  const logs = []
  const running = runMcpBridge({ endpoint: base, token: async () => 'token', input, output, log: line => logs.push(line) })
  const send = message => input.write(JSON.stringify(message) + '\n')
  const answered = async id => { for (let i = 0; i < 200; i++) { const found = got.find(message => message.id === id); if (found) return found; await wait(10) } throw new Error(`no answer to ${id}`) }

  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } } })
  assert.equal((await answered(1)).result.serverInfo.name, 'fake')
  send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal((await answered(2)).result.tools[0].name, 'echo')
  // The service ends every session (as when one sat idle): the next request still gets its answer.
  service.close()
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { b: 2 } } })
  assert.equal(JSON.parse((await answered(3)).result.content[0].text).b, 2)
  assert.ok(logs.some(line => line.includes('opened a new one')))
  assert.equal(got.filter(message => message.id === 1).length, 1, 'the client sees its own initialize answered once')
  input.end()
  await running
})
