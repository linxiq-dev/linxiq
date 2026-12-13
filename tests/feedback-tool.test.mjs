import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'
import { callFeedback, feedbackLine } from '../products/linxiq-computer/feedback-tool.js'

function server() {
  const sent = []
  const items = [{ id: 'f2', at: Date.parse('2026-12-12T08:00:00Z'), by: { kind: 'agent', name: 'TOWER-PC 上的 Codex' }, kind: 'problem', title: 'link_command 超时', area: 'link_command', status: 'done', reply: 'rc.32 已修' },
    { id: 'f1', at: Date.parse('2026-12-11T08:00:00Z'), by: { kind: 'agent', name: 'MacBook 上的 Claude Code' }, kind: 'suggestion', title: '设备按最近使用排序', status: 'new' }]
  const request = async (method, path, body) => {
    sent.push({ method, path, body })
    if (method === 'GET') return { items }
    return { id: 'f3', status: 'new', ...body }
  }
  return { request, sent }
}

test('反馈工具：send 只带 Agent 写的内容和它是哪个 Agent，去掉首尾空白', async () => {
  const { request, sent } = server()
  const result = await callFeedback({ action: 'send', kind: 'problem', title: '  link_files 上传大文件失败 ', details: '传 200 MB 的文件，到 80% 报 CONNECTION_FAILED。', area: 'link_files' }, { request, agent: 'claude-code', version: '0.10.22-rc.32' })
  assert.equal(result.isError, undefined)
  assert.match(result.content[0].text, /feedback f3/)
  assert.deepEqual(sent, [{ method: 'POST', path: '/api/v1/feedback', body: { kind: 'problem', title: 'link_files 上传大文件失败', details: '传 200 MB 的文件，到 80% 报 CONNECTION_FAILED。', area: 'link_files', agent: 'claude-code', version: '0.10.22-rc.32' } }])
})

test('反馈工具：缺类型或标题、像是密码密钥的内容都不发', async () => {
  const { request, sent } = server()
  for (const args of [{ action: 'send', title: 'x' }, { action: 'send', kind: 'problem' }, { action: 'send', kind: 'praise', title: 'x' }, { action: 'delete' }]) {
    assert.equal((await callFeedback(args, { request })).isError, true, JSON.stringify(args))
  }
  const secret = await callFeedback({ action: 'send', kind: 'problem', title: '登录失败', details: '我用的密码是 hunter2abc' }, { request })
  assert.equal(secret.isError, true)
  assert.match(secret.content[0].text, /password/)
  // A made-up key, put together here so the repository's credential check does not take it for a real one.
  const key = await callFeedback({ action: 'send', kind: 'problem', title: `key ${['sk', 'proj', 'abcdefghijklmnopqrstuv'].join('-')} 不能用` }, { request })
  assert.equal(key.isError, true)
  assert.deepEqual(sent, [])
})

test('反馈工具：list 列出本账号的反馈、状态和回复', async () => {
  const { request } = server()
  const text = (await callFeedback({ action: 'list' }, { request })).content[0].text
  assert.match(text, /^This account's feedback \(2, newest first\):/)
  assert.match(text, /\[已解决\] problem: link_command 超时 \(2026-12-12, TOWER-PC 上的 Codex, link_command\)\n {2}回复：rc\.32 已修/)
  assert.match(text, /\[未读\] suggestion: 设备按最近使用排序/)
  assert.equal(feedbackLine({ at: 0, kind: 'other', title: 't', status: 'seen' }), '- [已看] other: t (1970-01-01)')
})

function serve(t, controller) {
  const input = new PassThrough(), output = new PassThrough(), waiting = new Map()
  createInterface({ input: output }).on('line', line => { const message = JSON.parse(line); if (message.id !== undefined) waiting.get(message.id)?.(message) })
  let next = 1
  const request = (method, params) => new Promise(resolve => { const id = next++; waiting.set(id, resolve); input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  const served = serveLocalMcp({ controller, version: 'test', input, output })
  t.after(() => { input.end(); return served })
  return request
}

test('主控端：有反馈通道时 Agent 看得到 link_feedback，调用记上是哪个 Agent 应用', async t => {
  const { request: feedback, sent } = server()
  const base = { devices: async () => [], tools: async () => ({ tools: [] }), resolve: async () => undefined, call: async () => ({ content: [] }) }
  const request = serve(t, { ...base, feedback })
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex-mcp-client', version: '1' } })
  const tools = (await request('tools/list', {})).result.tools
  const tool = tools.find(item => item.name === 'link_feedback')
  assert.ok(tool, tools.map(item => item.name).join(','))
  assert.match(tool.description, /never passwords/)
  assert.match(tool.description, /ask whether to send it; send only once they agree/)
  const answer = (await request('tools/call', { name: 'link_feedback', arguments: { action: 'send', kind: 'suggestion', title: 'link_devices 能按在线排序' } })).result
  assert.match(answer.content[0].text, /Sent to the linxiq team/)
  assert.equal(sent[0].body.agent, 'codex')

  // Without one (an older controller), the tool is not offered.
  const older = serve(t, base)
  await older('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  assert.equal((await older('tools/list', {})).result.tools.some(item => item.name === 'link_feedback'), false)
})
