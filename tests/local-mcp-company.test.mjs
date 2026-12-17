/** The tools of an Agent in an AI company, in its MCP server (local-mcp.js, company-tool.js). */
import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'
import { pause, until } from './company-bench.mjs'

function bench(t, { signedIn = true } = {}) {
  const input = new PassThrough(), output = new PassThrough(), waiting = new Map(), notes = [], said = [], desk = { news: undefined, work: { taken: [], waiting: [] }, waits: [] }
  let known = false, next = 1
  const pc = { deviceId: 'pc', name: 'LAB-PC', platform: 'win32', online: true, describe: { product: 'linxiq', appVersion: '0.11.0', connectors: [{ type: 'computer', tools: ['computer'] }, { type: 'plugin:wechat', tools: ['wechat_send', 'wechat_list'] }] } }
  const schema = { type: 'object', properties: { chat: { type: 'string' }, text: { type: 'string' } } }
  const controller = { devices: async () => [pc], resolve: async () => pc, describe: async () => pc.describe, signInHelp: async () => 'open this link',
    tools: async (_, connector) => ({ tools: connector === 'computer' ? [{ name: 'computer', description: 'x', inputSchema: { type: 'object', properties: {} } }] : [{ name: 'wechat_send', description: 'sends', inputSchema: schema, annotations: { readOnlyHint: false } }, { name: 'wechat_list', description: 'lists', inputSchema: schema, annotations: { readOnlyHint: true } }] }),
    call: async (_, connector, name, args) => { said.push([name, args.text]); return { content: [{ type: 'text', text: 'sent' }] } },
    membership: { known: () => known, signedIn: () => signedIn, mine: async () => undefined,
      companies: { list: async () => { await pause(20); known = true; return [{ id: 'co', name: '示例公司', online: true }] }, request: async (id, request) => { said.push([request.action, request.run, request.params]); return request.action === 'external.begin' ? { external: 'e1' } : {} } },
      desk: { peek: async (method, params) => method === 'news' && params?.by ? { stopped: [], waiting: [] } : desk[method], store: async () => ({ queued: true }), wait: async params => { desk.waits.push(params); return { work: { run: 'r1', name: '示例公司', task: { id: 'LX-1', title: '看一看' }, text: '做这件' } } } } } }
  const served = serveLocalMcp({ controller, version: 'test', input, output }); t.after(() => { input.end(); return served })
  createInterface({ input: output }).on('line', line => { const message = JSON.parse(line); if (message.id === undefined) notes.push(message.method); else waiting.get(message.id)?.(message) })
  const request = (method, params) => new Promise(resolve => { waiting.set(next, resolve); input.write(JSON.stringify({ jsonrpc: '2.0', id: next++, method, params }) + '\n') })
  return { request, notes, said, desk, tool: async (name, args = {}) => (await request('tools/call', { name, arguments: args })).result, names: async () => (await request('tools/list', {})).result.tools.map(one => one.name) }
}
const start = b => b.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'muse' } })

test('账号里有公司才有这两个工具，后来有了会说一声；别的工具的回答后面带上有活在等', async t => {
  const b = bench(t); await start(b); const before = await b.names()
  await until('有了', async () => (await b.names()).includes('link_online')); assert.ok(before.includes('link_online') || b.notes.includes('notifications/tools/list_changed'))
  b.desk.news = { waiting: ['LX-4'], stopped: [{ task: 'LX-3', why: '这件活取消了' }] }
  const [, last] = (await b.tool('link_devices')).content; assert.match(last.text, /LX-3 不用再做了：这件活取消了[\s\S]*有 1 件活在等你（LX-4），调用 link_online 接/)
  assert.equal((await b.tool('link_devices')).content.length, 1, 'not under every answer')
})

test('同一个对话一直是同一个；活的全文原样给出来', async t => {
  const b = bench(t); await start(b); await until('有了', async () => (await b.names()).includes('link_online'))
  const { content: [{ text }] } = await b.tool('link_online', { hours: 1 }); assert.match(text, /^有活了：LX-1 看一看（示例公司）\n\n做这件\n[\s\S]*link_online \{"after":"r1"\}/)
  await b.tool('link_online', { after: 'r1.key' }); const [one, two] = b.desk.waits; assert.equal(one.conversation, two.conversation); assert.ok(one.conversation); assert.equal(two.after, 'r1'); assert.equal(one.waitMs, 3_000_000)
})

test('手上有活时用插件发消息，先向公司登记，再发，再报结果；只看的不登记；手上没活就直接发', async t => {
  const b = bench(t); await start(b); await until('有了', async () => ['link_wechat_send', 'link_online'].every(name => b.all?.includes(name)) || (b.all = await b.names(), false))
  await b.tool('link_wechat_send', { device: 'LAB-PC', chat: '示例群', text: '没活' }); assert.deepEqual(b.said.splice(0), [['wechat_send', '没活']])
  await b.tool('link_online'); b.desk.work = { taken: [{ run: 'r1', key: 'k', company: 'co', by: b.desk.waits[0].conversation }], waiting: [] }
  assert.equal((await b.tool('link_wechat_send', { device: 'LAB-PC', chat: '示例群', text: '你好' })).content[0].text, 'sent')
  assert.deepEqual(b.said.splice(0).map(([what, run, params]) => [what, run, params?.to ?? params?.outcome]), [['external.begin', 'r1.k', '示例群，LAB-PC'], ['wechat_send', '你好', undefined], ['external.end', 'r1.k', 'done']])
  await b.tool('link_wechat_list', { device: 'LAB-PC' }); assert.deepEqual(b.said.map(([what]) => what), ['wechat_list'])
})

test('还没登录：给登录的链接，不去等', async t => {
  const b = bench(t, { signedIn: false }); await start(b); assert.equal((await b.tool('link_online')).content[0].text, 'open this link'); assert.equal(b.desk.waits.length, 0)
})

test('link_company sends business parameters unchanged to the trusted operations receiver', async t => {
  const b = bench(t)
  await start(b)
  await until('ready', async () => (await b.names()).includes('link_company'))
  await b.tool('link_company', { action: 'ops.roster.pause', member: 'worker', version: 7 })
  assert.deepEqual(b.said, [['ops.roster.pause', undefined, { member: 'worker', version: 7 }]])
})
