import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { abilityOf, createAgentScopes } from '../products/linxiq-computer/agent-scopes.js'

const call = (connector, name) => ({ connector, message: { method: 'tools/call', params: { name, arguments: {} } } })

test('每种调用要哪项权限：桌面、命令、文件、浏览器、服务；列工具、结束会话不要', () => {
  assert.equal(abilityOf('link.mcp', call('computer', 'computer')), 'control')
  assert.equal(abilityOf('link.mcp', call('computer', 'show_card')), 'control')
  assert.equal(abilityOf('link.mcp', call('computer', 'command')), 'command')
  assert.equal(abilityOf('link.mcp', call('computer', 'files')), 'files')
  assert.equal(abilityOf('link.mcp', call('computer', 'services')), 'services')
  assert.equal(abilityOf('link.mcp', call('browser:abc', 'browser')), 'browser')
  assert.equal(abilityOf('link.mcp', { connector: 'computer', message: { method: 'tools/list' } }), null)
  assert.equal(abilityOf('link.update', {}), 'command')
  assert.equal(abilityOf('link.browserOpen', {}), 'browser')
  assert.equal(abilityOf('link.end', {}), null)
  assert.equal(abilityOf('link.say', {}), 'control')
})

test('被收窄的 Agent 只能做留给它的事；没收窄的照旧；答案存盘，重启后服务器没回答前也记得', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-scopes-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  let answer = { status: 200, items: { muse: ['control', 'services'], blocked: [] } }
  const fetch = async (url, init) => {
    assert.equal(String(url), 'https://remote.example/api/v1/device/agent-scopes')
    assert.equal(init.headers.authorization, 'Bearer host-token')
    if (answer === 'down') throw new Error('offline')
    return new Response(JSON.stringify({ items: answer.items }), { status: answer.status })
  }
  const make = () => createAgentScopes({ home, server: () => 'https://remote.example', token: async () => 'host-token', fetch, every: 3_600_000 })
  const scopes = make()
  t.after(() => scopes.close())
  assert.equal(scopes.allows('muse', 'command'), true, 'nothing known yet: as before')
  await scopes.start()
  assert.equal(scopes.allows('muse', 'control'), true)
  assert.equal(scopes.allows('muse', 'command'), false)
  assert.equal(scopes.allows('blocked', 'control'), false)
  assert.equal(scopes.allows('claude', 'command'), true, 'an Agent not narrowed keeps all')
  assert.equal(scopes.allows('muse', null), true)
  assert.match(scopes.refusal('command'), /执行命令/)

  answer = 'down'
  const again = make()
  t.after(() => again.close())
  await again.start()
  assert.equal(again.allows('muse', 'command'), false, 'kept on disk')
  answer = { status: 404, items: {} }
  await again.refresh()
  assert.equal(again.allows('muse', 'command'), true, 'a Server without narrowing: nobody is narrowed')
})
