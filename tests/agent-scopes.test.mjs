import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { abilityOf, createAgentScopes } from '../products/linxiq-computer/agent-scopes.js'

const call = (connector, name) => ({ connector, message: { method: 'tools/call', params: { name, arguments: {} } } })

test('每种调用需要对应能力，插件发现、工具调用和事件需要插件权限', () => {
  assert.equal(abilityOf('link.mcp', call('computer', 'computer')), 'control')
  assert.equal(abilityOf('link.mcp', call('computer', 'show_card')), 'control')
  assert.equal(abilityOf('link.mcp', call('computer', 'command')), 'command')
  assert.equal(abilityOf('link.mcp', call('computer', 'files')), 'files')
  assert.equal(abilityOf('link.mcp', call('computer', 'services')), 'services')
  assert.equal(abilityOf('link.mcp', call('browser:abc', 'browser')), 'browser')
  assert.equal(abilityOf('link.mcp', { connector: 'computer', message: { method: 'tools/list' } }), null)
  assert.equal(abilityOf('link.mcp', { connector: 'browser:test', message: { method: 'tools/list' } }), null)
  assert.equal(abilityOf('link.mcp', { connector: 'plugin:notes', message: { method: 'tools/list' } }), 'plugins')
  assert.equal(abilityOf('link.mcp', call('plugin:notes', 'notes_list')), 'plugins')
  assert.equal(abilityOf('link.mcp', { connector: 'plugin:events', message: { method: 'events/poll' } }), 'plugins')
  assert.equal(abilityOf('link.mcp', { connector: 'plugin:notes', message: { method: 'notifications/cancelled' } }), 'plugins')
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
  assert.equal(scopes.allows('muse', 'plugins'), false, 'a pre-existing narrowing does not acquire plugins')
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

test('freshAllows checks the current policy and rejects when it cannot read it', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-scopes-fresh-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  let answer = { items: { muse: ['plugins'], old: ['control', 'command', 'files', 'browser', 'services'] } }
  let requestCount = 0
  const scopes = createAgentScopes({ home, server: () => 'https://remote.example', token: async () => 'host-token', fetch: async () => {
    requestCount++
    if (answer === 'offline') throw new Error('offline')
    if (answer === 'missing') return new Response(null, { status: 404 })
    return Response.json(await answer)
  } })
  await scopes.refresh()
  assert.equal(scopes.allows('muse', 'plugins'), true)
  assert.equal(scopes.allows('old', 'plugins'), false)
  let release
  const pending = new Promise(resolve => { release = resolve })
  answer = pending
  const refresh = scopes.refresh()
  const check = scopes.freshAllows('muse', 'plugins')
  await new Promise(resolve => setImmediate(resolve))
  answer = { items: { muse: ['control'] } }
  release({ items: { muse: ['plugins'] } })
  await refresh
  assert.equal(await check, false, 'the poll already in flight cannot authorize a later transition')
  assert.equal(requestCount, 3)
  assert.equal(scopes.allows('muse', 'plugins'), false)
  for (const failure of ['offline', 'missing', { items: { muse: null } }]) {
    answer = failure
    assert.equal(await scopes.freshAllows('muse', 'plugins'), false)
    assert.equal(scopes.allows('muse', 'plugins'), false)
  }
  answer = { items: {} }
  assert.equal(await scopes.freshAllows('muse', 'plugins'), true, 'a current unrestricted policy allows it')
})

test('只为公司来的 Agent（授权接入的最小可用）：服务器说了就记下，换了服务器不算；没说的照旧', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-scopes-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  let server = 'https://remote.example'
  const fetch = async () => new Response(JSON.stringify({ items: { worker: [], helper: ['files'] }, companyOnly: ['worker'], limited: ['worker', 'helper'] }), { status: 200 })
  const scopes = createAgentScopes({ home, server: () => server, token: async () => 'host-token', fetch, every: 3_600_000 })
  await scopes.refresh()
  assert.equal(scopes.companyOnly('worker'), true)
  assert.equal(scopes.companyOnly('other'), false)
  assert.deepEqual(['worker', 'helper', 'other'].map(id => scopes.limited(id)), [true, true, false], 'let in with the least: no notebook here')
  assert.equal(scopes.allows('worker', 'command'), false)
  // Saved: a restart remembers it before the Server answers again.
  const again = createAgentScopes({ home, server: () => server, token: async () => 'host-token', fetch: async () => { throw new Error('offline') }, every: 3_600_000 })
  assert.equal(again.companyOnly('worker'), true)
  server = 'https://elsewhere.example'
  assert.equal(again.companyOnly('worker'), false, 'another Server says nothing of it')
  // An older Server says nothing of it: nobody is.
  const older = createAgentScopes({ home: await mkdtemp(join(tmpdir(), 'linxiq-scopes-')), server: () => 'https://remote.example', token: async () => 'host-token',
    fetch: async () => new Response(JSON.stringify({ items: {} }), { status: 200 }), every: 3_600_000 })
  await older.refresh(); assert.equal(older.companyOnly('worker'), false)
})
