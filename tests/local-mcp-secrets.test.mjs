import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseImport, importSource, readImportSources, vaultImportProposals } from '../products/linxiq-computer/vault-import.js'
import { VaultSecrets, allowsUnattended, requestWithSecret } from '../products/linxiq-computer/vault-secrets.js'

function serve(t, controller, options = {}) {
  const input = new PassThrough(), output = new PassThrough(), waiting = new Map()
  createInterface({ input: output }).on('line', line => { const message = JSON.parse(line); if (message.id !== undefined) waiting.get(message.id)?.(message) })
  let next = 1
  const request = (method, params) => new Promise(resolve => { const id = next++; waiting.set(id, resolve); input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  const served = serveLocalMcp({ controller, version: 'test', input, output, ...options })
  t.after(() => { input.end(); return served })
  return request
}

function account(open = true) {
  const calls = []
  const home = { deviceId: 'home-id', name: 'TOWER-PC', platform: 'win32', online: true,
    describe: { product: 'linxiq', machineId: 'machine-home', appVersion: '0.10.23', connectors: [{ type: 'computer', tools: ['computer'] }], ...(open ? { vault: { open: true } } : {}) } }
  const controller = {
    devices: async () => [home],
    tools: async () => ({ tools: [{ name: 'computer', description: 'x', inputSchema: { type: 'object', properties: {} } }] }),
    resolve: async name => [home].find(device => device.name === name || device.deviceId === name),
    call: async () => ({ content: [{ type: 'text', text: '{}' }] }),
    secrets: async (deviceId, params) => {
      calls.push({ deviceId, params })
      if (params.action === 'list') return { device: 'TOWER-PC', commands: false, secrets: [{ id: 's1', name: 'openai', kind: 'api-key', hosts: ['api.openai.com'], command: false }] }
      return { status: 200, headers: {}, body: '{"ok":true}' }
    },
  }
  return { controller, calls }
}

test('link_secrets lists what can be used where the vault is open, never a value', async t => {
  const { controller, calls } = account()
  const request = serve(t, controller, { masterId: 'machine-home' })
  const list = (await request('tools/call', { name: 'link_secrets', arguments: { action: 'list' } })).result.content[0].text
  assert.match(list, /usable on TOWER-PC \(commands are off there: requests only\):\n- openai \(api-key\): requests to api\.openai\.com/)
  const answer = (await request('tools/call', { name: 'link_secrets', arguments: { action: 'request', secret: 'openai', method: 'POST', url: 'https://api.openai.com/v1/x', headers: { Authorization: 'Bearer {{secret}}' }, body: { a: 1 } } })).result
  assert.deepEqual(JSON.parse(answer.content[0].text), { status: 200, headers: {}, body: '{"ok":true}' })
  assert.deepEqual(calls.at(-1), { deviceId: 'home-id', params: { action: 'request', secret: 'openai', method: 'POST', url: 'https://api.openai.com/v1/x', headers: { Authorization: 'Bearer {{secret}}' }, body: { a: 1 } } })
})

test('with the vault open nowhere, link_secrets says so', async t => {
  const { controller } = account(false)
  const request = serve(t, controller, { masterId: 'machine-home' })
  const result = (await request('tools/call', { name: 'link_secrets', arguments: { action: 'list' } })).result
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /not open on any computer/)
})

const value = 'synthetic-fixture-do-not-use'
const key = 'FISH_API_KEY'
const proposal = { name: 'fish', source: { kind: 'env', var: key } }
const credential = { name: 'fixture', value, hosts: ['api.example.test'] }

test('配置解析、模板、提案隔离、拒绝后不可再次确认', async () => {
  assert.deepEqual(parseImport(`${key}="${value}"`), [{ name: 'fish', value, kind: 'api-key', hosts: ['api.fish.audio'], command: true }])
  assert.equal(parseImport(JSON.stringify({ GEMINI_API_KEY: value }))[0].hosts[0], 'generativelanguage.googleapis.com')
  assert.throws(() => parseImport('{"nested":{"token":"fixture"}}'), /一层/)
  let owner = {}
  const probes = [], saved = []
  const proposals = vaultImportProposals({ vault: () => owner, read: args => {
    probes.push(args.check === true)
    return readImportSources(args, { env: { [key]: value } })
  } })
  const result = await proposals.propose({ items: [{ ...proposal, command: true }] }, '示例 Agent')
  assert.equal(result.outcome, 'pending')
  assert.deepEqual(probes, [true])
  assert.ok(!JSON.stringify([result, proposals.list()]).includes(value))
  await assert.rejects(proposals.propose({ items: [{ ...proposal, value }] }, '另一个 Agent'), /只接收/)
  const [accepted] = proposals.list()
  assert.equal(accepted.items[0].ready, true)
  assert.equal(accepted.items[0].command, true)
  await proposals.decide(accepted.id, true, async items => saved.push(...items))
  assert.equal(saved[0].value, value)
  assert.equal(saved[0].command, true)
  assert.deepEqual(probes, [true, false])
  // 纯命令环境变量提案（无 hosts，仅 command: true）也允许提交
  await proposals.propose({ items: [{ name: 'cli-only', command: true, source: { kind: 'env', var: 'CUSTOM_CLI_KEY' } }] }, '示例 Agent')
  assert.equal(proposals.list().length, 1)
  await proposals.decide(proposals.list()[0].id, false)
  await proposals.propose({ items: [proposal] }, '示例 Agent')
  const [rejected] = proposals.list()
  await proposals.decide(rejected.id, false)
  await assert.rejects(proposals.decide(rejected.id, true), /已结束/)
  await proposals.propose({ items: [proposal] }, '示例 Agent')
  owner = {}
  assert.deepEqual(proposals.list(), [])
})

test('环境及文件来源读取只返回匹配字段，拒绝越界和链接', async t => {
  const root = await mkdtemp(join(tmpdir(), 'linxiq-vault-')), owned = join(root, 'profile')
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(owned)
  await writeFile(join(owned, 'fixture.json'), JSON.stringify({ key: value, unrelated: 'must-not-return' }))
  await writeFile(join(root, 'outside.env'), 'TEST=synthetic')
  let linked = true
  try { await symlink(join(root, 'outside.env'), join(owned, 'link.env'), 'file') }
  catch (error) { if (process.platform === 'win32' && error?.code === 'EPERM') linked = false; else throw error }
  const sources = [
    { kind: 'json_file', path: '~/fixture.json', field: 'key' },
    { kind: 'dotenv_file', path: join(root, 'outside.env'), key: 'TEST' },
    ...(linked ? [{ kind: 'dotenv_file', path: '~/link.env', key: 'TEST' }] : []),
  ]
  assert.deepEqual(await readImportSources({ sources, check: true }, { userHome: owned }), linked ? [true, false, false] : [true, false])
  assert.deepEqual(await readImportSources({ sources }, { userHome: owned }), linked ? [value, null, null] : [value, null])
  assert.throws(() => importSource({ kind: 'dotenv_file', path: '../escape.env', key: 'TEST' }), /用户目录/)
})

test('批量加密写入走同一个保险箱更新，策略只对允许的类型生效', async () => {
  let document, updates = 0
  const owner = { read: async () => ({ value: document }), update: async (_, fn) => { document = fn(document); updates++ },
    confirmPerson: async ({ password }) => { if (password !== 'test-owner-password') throw Error('denied') } }
  const secrets = new VaultSecrets({ vault: () => owner, device: () => '测试设备' })
  const result = await secrets.saveBatch([credential, { ...credential, name: 'second', command: true }, { name: 'cli-only', value, hosts: [], command: true }], { imported: true })
  assert.equal(updates, 1)
  assert.equal(result[0].command, false)
  assert.equal(result[1].command, true)
  assert.equal(result[2].command, true)
  assert.ok(!JSON.stringify(result).includes(value))
  assert.ok(!JSON.stringify(await secrets.list()).includes(value))
  await assert.rejects(secrets.saveBatch([credential, { ...credential, name: 'third' }], { replace: false }), /同名/)
  assert.equal(updates, 1)
  assert.equal((await secrets.approval()).unattended, true, '1.0 默认放开本人常规 Agent')
  await assert.rejects(secrets.setApproval({ unattended: true, password: 'incorrect' }), /denied/)
  await secrets.setApproval({ unattended: true, password: 'test-owner-password' })
  assert.equal(allowsUnattended(await secrets.find('fixture'), (await secrets.approval()).unattended), true)
  assert.equal(allowsUnattended(await secrets.find('second'), (await secrets.approval()).unattended), true)
  assert.equal(allowsUnattended(await secrets.find('cli-only'), (await secrets.approval()).unattended), true)
  const saved = await secrets.find('fixture')
  await secrets.setApproval({ id: saved.id, unattended: false, password: 'test-owner-password' })
  assert.equal(allowsUnattended(await secrets.find('fixture'), true), false)
  const login = await secrets.save({ name: '登录', kind: 'website-login', fields: { password: 'synthetic' }, hosts: ['example.test'] })
  await secrets.setApproval({ id: login.id, unattended: true, password: 'test-owner-password' })
  assert.equal(allowsUnattended(await secrets.find(login.id), true), true)
  for (const kind of ['payment-card', 'payment-password', 'website-login', 'personal-info', 'private-key', 'unknown']) {
    assert.equal(allowsUnattended({ kind, unattended: true }, true), true, '1.0 不再保留另一套按类型审批模型')
  }
  await assert.rejects(requestWithSecret(saved, { url: 'https://else.test' }), { code: 'SECRET_HOST_REFUSED' })
  await assert.rejects(requestWithSecret(saved, { url: 'https://api.example.test', headers: { 'x-key': '{{secret}}' } },
    { fetch: async () => { throw Error(value) } }), error => error.code === 'SECRET_REQUEST_FAILED' && !error.message.includes(value))
})

test('link_secrets propose 只向明确指定的本账号宿主提交来源指针', async t => {
  const { controller, calls } = account()
  controller.secrets = async (id, params) => {
    calls.push([id, params])
    return { outcome: 'pending', count: 1 }
  }
  const request = serve(t, controller)
  const tool = args => request('tools/call', { name: 'link_secrets', arguments: { action: 'propose', items: [proposal], ...args } })
  assert.equal((await tool({})).result.isError, true)
  assert.equal((await tool({ device: 'MISSING-PC' })).result.isError, true)
  const { result } = await tool({ device: 'TOWER-PC' })
  assert.deepEqual(JSON.parse(result.content[0].text), { outcome: 'pending', count: 1 })
  assert.deepEqual(calls, [['home-id', { action: 'propose', items: [proposal] }]])
})
