import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLinkSecretsCoreTool, redactSecretVariants } from '../products/linxiq-computer/secrets-core-tool.js'
import { createLocalMcpGateway } from '../products/linxiq-computer/mcp-gateway.js'

function withTempDir(run) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'lx-stage1-'))
    try {
      await run(root)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
}

const parsePayload = result => {
  assert.ok(Array.isArray(result?.content), 'core tool returns an MCP content envelope')
  assert.equal(result.content[0].type, 'text')
  assert.equal(result.isError, undefined)
  return JSON.parse(result.content[0].text)
}

test('inputSchema 契约：op/action 均可选，additionalProperties=false 且无强制 required', withTempDir(async () => {
  const tool = createLinkSecretsCoreTool({})
  assert.equal(tool.name, 'link_secrets')
  assert.equal(typeof tool.description, 'string')
  assert.match(tool.description, /list/)
  assert.match(tool.description, /request/)
  assert.match(tool.description, /never returned|cannot create/i)
  assert.equal(tool.inputSchema.type, 'object')
  assert.equal(tool.inputSchema.additionalProperties, false)
  assert.ok(!tool.inputSchema.required || tool.inputSchema.required.length === 0, '不带强制 required')
  assert.deepEqual(tool.inputSchema.properties, {
    op: { type: 'string', enum: ['status', 'list', 'request'] },
    action: { type: 'string' },
    secret: { type: 'string' },
    url: { type: 'string' },
    method: { type: 'string' },
    body: {},
    headers: { type: 'object' },
    device: { type: 'string' },
  })
}))

test('status：支持 op:"status" 与 action:"status"，白名单状态字段过滤一切敏感字段', withTempDir(async () => {
  const calls = []
  const tool = createLinkSecretsCoreTool({
    getStatus: async () => {
      calls.push(1)
      return {
        state: 'open',
        open: true,
        vaultEpoch: 3,
        confirmOnOldDevice: false,
        rebuildPending: false,
        masterKey: 'fixture-master-key-never-leak-0001',
        key: 'fixture-raw-key-never-leak-0002',
        password: 'fixture-password-never-leak-0003',
        sessionToken: 'fixture-session-never-leak-0004',
      }
    },
  })

  const byOp = await tool.call({ op: 'status' }, { agentLabel: 'agent-status' })
  assert.deepEqual(parsePayload(byOp), {
    state: 'open', open: true, vaultEpoch: 3, confirmOnOldDevice: false, rebuildPending: false,
  })

  const byAction = await tool.call({ action: 'status' })
  assert.deepEqual(parsePayload(byAction), parsePayload(byOp))

  for (const leaked of ['fixture-master-key-never-leak-0001', 'fixture-raw-key-never-leak-0002', 'fixture-password-never-leak-0003', 'fixture-session-never-leak-0004']) {
    assert.ok(!JSON.stringify(byOp).includes(leaked), `status 不得泄漏 ${leaked}`)
  }
  assert.equal(calls.length, 2)
}))

test('list：白名单剥离 value/password/secret 等字段，scopes 默认与显式值均正确，支持数组与对象返回', withTempDir(async () => {
  const secretsCalls = []
  const rawEntries = [
    {
      id: 'sec-web', name: 'WEB_API', kind: 'api-key', hosts: ['dev.linxiq.test'], command: false, note: '网页接口用',
      value: 'fixture-value-alpha-never-leak-101', password: 'fixture-password-never-leak-102',
      secret: 'fixture-secret-never-leak-103', token: 'fixture-token-never-leak-104',
      allowedAgents: ['claude-code'],
    },
    {
      id: 'sec-cli', name: 'CLI_KEY', kind: 'token', hosts: [], command: true, note: '',
      value: 'fixture-value-beta-never-leak-105',
    },
    {
      id: 'sec-custom', name: 'CUSTOM_SCOPE', kind: 'api-key', hosts: [], command: true,
      scopes: { command: true, browser: false, computer: false, flow: false },
      allowedAgents: [],
      value: 'fixture-value-gamma-never-leak-106',
    },
  ]

  const tool = createLinkSecretsCoreTool({
    listEntries: async query => {
      secretsCalls.push(query)
      return {
        device: 'workstation-win',
        commands: true,
        secrets: rawEntries,
        variables: [
          { id: 'env-1', name: 'PUBLIC_REGION', kind: 'env', command: true, value: 'fixture-variable-value-never-leak-107' },
        ],
      }
    },
  })

  const meta = { agentLabel: 'codex', sessionId: 'session-1', requestId: 'req-1' }
  const res = await tool.call({ op: 'list', device: 'workstation-win' }, meta)
  assert.deepEqual(secretsCalls, [{ device: 'workstation-win', agentLabel: 'codex' }])

  const payload = parsePayload(res)
  assert.equal(payload.device, 'workstation-win')
  assert.equal(payload.commands, true)
  assert.equal(payload.secrets.length, 3)

  assert.deepEqual(payload.secrets[0], {
    id: 'sec-web', name: 'WEB_API', kind: 'api-key', hosts: ['dev.linxiq.test'], command: false, note: '网页接口用',
    scopes: { command: false, browser: true, computer: true, flow: true },
    agents: ['claude-code'],
  })
  assert.deepEqual(payload.secrets[1].scopes, { command: true, browser: false, computer: true, flow: true })
  assert.deepEqual(payload.secrets[2].scopes, { command: true, browser: false, computer: false, flow: false })
  assert.deepEqual(payload.secrets[2].agents, [])

  for (const item of [...payload.secrets, ...payload.variables]) {
    for (const forbidden of ['value', 'password', 'secret', 'token', 'fields']) {
      assert.ok(!(forbidden in item), `返回条目不得包含字段 ${forbidden}`)
    }
  }

  const serialized = JSON.stringify(res)
  for (const secretValue of [
    'fixture-value-alpha-never-leak-101', 'fixture-password-never-leak-102', 'fixture-secret-never-leak-103',
    'fixture-token-never-leak-104', 'fixture-value-beta-never-leak-105', 'fixture-value-gamma-never-leak-106',
    'fixture-variable-value-never-leak-107',
  ]) {
    assert.ok(!serialized.includes(secretValue), `list JSON 不得包含敏感值 ${secretValue}`)
  }

  // listEntries 直接返回数组 + action:"list" 兼容 + 缺省 action 默认 list
  const arrayTool = createLinkSecretsCoreTool({
    listEntries: async ({ device, agentLabel }) => {
      assert.equal(device, 'laptop-mac')
      assert.equal(agentLabel, 'custom-labelled-agent')
      return [{ id: 's1', name: 'ONLY_ONE', kind: 'token', hosts: ['192.0.2.10'], command: false, password: 'fixture-array-password-never-leak-108' }]
    },
    resolveAgentLabel: ({ agentLabel, device }) => (device === 'laptop-mac' ? 'custom-labelled-agent' : agentLabel),
  })
  const fromAction = parsePayload(await arrayTool.call({ action: 'list', device: 'laptop-mac' }, { agentLabel: 'ignored-label' }))
  assert.equal(fromAction.secrets.length, 1)
  assert.equal(fromAction.secrets[0].name, 'ONLY_ONE')
  assert.ok(!JSON.stringify(fromAction).includes('fixture-array-password-never-leak-108'))

  const arrayToolDefault = createLinkSecretsCoreTool({
    listEntries: async ({ device, agentLabel }) => {
      assert.equal(device, undefined)
      assert.equal(agentLabel, 'default-agent')
      return []
    },
  })
  assert.deepEqual(parsePayload(await arrayToolDefault.call({}, { agentLabel: 'default-agent' })), { secrets: [] })
}))

test('list：未传 listEntries 时回退 secretsOperation({ op: "list" }) 并同样白名单脱敏', withTempDir(async () => {
  const calls = []
  const tool = createLinkSecretsCoreTool({
    secretsOperation: async (params, meta) => {
      calls.push([params, meta])
      return {
        device: 'workstation-win',
        commands: false,
        secrets: [{ id: 's9', name: 'FALLBACK', kind: 'api-key', hosts: ['dev.linxiq.test'], command: false, value: 'fixture-fallback-secret-never-leak-201' }],
      }
    },
  })
  const meta = { agentLabel: 'fallback-agent' }
  const out = parsePayload(await tool.call({ action: 'list' }, meta))
  assert.deepEqual(calls, [[{ op: 'list' }, undefined]])
  assert.equal(out.device, 'workstation-win')
  assert.equal(out.commands, false)
  assert.deepEqual(out.secrets[0], {
    id: 's9', name: 'FALLBACK', kind: 'api-key', hosts: ['dev.linxiq.test'], command: false,
    scopes: { command: false, browser: true, computer: true, flow: true },
  })
  assert.ok(!JSON.stringify(out).includes('fixture-fallback-secret-never-leak-201'))
}))

test('request：op/action 兼容转发 secretsOperation({ ...args, action: "request" }, meta)，meta 原样透传', withTempDir(async () => {
  const calls = []
  const tool = createLinkSecretsCoreTool({
    secretsOperation: async (params, meta) => {
      calls.push({ params, meta })
      return { status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}' }
    },
  })
  const meta = { agentLabel: 'requester-agent', sessionId: 'session-42', requestId: 'req-9' }

  const reqArgs = { action: 'request', secret: 'WEB_API', url: 'https://dev.linxiq.test/v1/ping', method: 'POST', headers: { 'x-key': '{{secret}}' }, body: { ping: true } }
  const out1 = parsePayload(await tool.call(reqArgs, meta))
  assert.deepEqual(out1, { status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}' })
  assert.equal(calls[0].meta, meta, 'meta 作为第二个参数原样传入 secretsOperation')
  assert.deepEqual(calls[0].params, reqArgs)

  const out2 = parsePayload(await tool.call({ op: 'request', secret: 'WEB_API', url: 'https://dev.linxiq.test/v1/get' }, meta))
  assert.equal(out2.status, 200)
  assert.equal(calls[1].params.action, 'request')
  assert.equal(calls[1].params.secret, 'WEB_API')

  // op 优先级高于 action：args.op ?? args.action ?? 'list'
  let statusCalls = 0
  const precedenceTool = createLinkSecretsCoreTool({ getStatus: async () => { statusCalls++; return { state: 'locked', open: false } } })
  assert.deepEqual(parsePayload(await precedenceTool.call({ op: 'status', action: 'list' })), { state: 'locked', open: false })
  assert.equal(statusCalls, 1)
}))

test('不支持的新建/修改/run/propose 等操作被拒绝且不触碰 secretsOperation', withTempDir(async () => {
  const calls = []
  const tool = createLinkSecretsCoreTool({
    secretsOperation: async params => { calls.push(params); return {} },
  })
  for (const action of ['propose', 'run', 'save', 'delete', 'update', 'create']) {
    await assert.rejects(tool.call({ action }), error => error?.code === 'INVALID_REQUEST')
    await assert.rejects(tool.call({ op: undefined, action }), error => error?.code === 'INVALID_REQUEST')
  }
  assert.equal(calls.length, 0, '不支持的操作绝不转发给 secretsOperation')
}))

test('redactSecretVariants：原文、encodeURIComponent、base64、大小写 hex 全部替换为 ***，非字符串转字符串', withTempDir(async () => {
  const secret = 'VaultKey!2026@Long+Part/End:9876'
  const bytes = Buffer.from(secret, 'utf8')
  const raw = secret
  const uri = encodeURIComponent(secret)
  const b64 = bytes.toString('base64')
  const hexLower = bytes.toString('hex')
  const hexUpper = hexLower.toUpperCase()
  assert.notEqual(uri, raw, '测试密钥包含需 URI 转义的字符')
  assert.notEqual(hexLower, hexUpper, '测试密钥 hex 包含字母 a-f')

  const input = [
    `raw=${raw}`,
    `uri=${uri}`,
    `b64=${b64}`,
    `hexLower=${hexLower}`,
    `hexUpper=${hexUpper}`,
    'safe-line=keep-this-plain-text',
  ].join(' | ')
  const expected = 'raw=*** | uri=*** | b64=*** | hexLower=*** | hexUpper=*** | safe-line=keep-this-plain-text'
  const redacted = redactSecretVariants(input, [secret])
  assert.equal(redacted, expected)
  for (const form of [raw, uri, b64, hexLower, hexUpper]) {
    assert.ok(!redacted.includes(form), `脱敏结果不得残留形式：${form}`)
  }

  // 多个密钥 + 长短包含关系：短串不能先替换破坏长串
  const shortSecret = 'shared-prefix-secret-123'
  const longSecret = 'shared-prefix-secret-123-extended-tail-456'
  const overlapOut = redactSecretVariants(`long:${longSecret} short:${shortSecret}`, [shortSecret, longSecret])
  assert.equal(overlapOut, 'long:*** short:***')

  // 变体之间也可能互相包含（例如某密钥的 hex 含另一短串），统一按长度降序替换
  const embedded = 'ABCDEF'
  const container = `${embedded}0123456789`
  const nestedOut = redactSecretVariants(`${container} ${embedded}`, [embedded, container])
  assert.equal(nestedOut, '*** ***')

  // 过短（<3 字符）的值跳过避免误伤；非字符串输入先 String 处理
  assert.equal(redactSecretVariants('ab cd abc', ['ab', '', 'abc']), 'ab cd ***')
  assert.equal(redactSecretVariants(123456789, ['345678']), '12***9')
  assert.equal(redactSecretVariants(null, [secret]), '')
  assert.equal(redactSecretVariants(undefined, undefined), '')
}))

test('真实本地 MCP 网关集成：127.0.0.1 随机端口 tools/list 与 tools/call 走通 coreTool.call 约定', withTempDir(async root => {
  const listQueries = []
  const requestCalls = []
  const tool = createLinkSecretsCoreTool({
    listEntries: async query => {
      listQueries.push(query)
      return {
        secrets: [{ id: 's-int', name: 'INTEGRATION_KEY', kind: 'api-key', hosts: ['dev.linxiq.test'], command: false, value: 'fixture-integration-secret-never-leak-301' }],
      }
    },
    secretsOperation: async (params, meta) => {
      requestCalls.push({ params, meta })
      return { status: 204, body: '' }
    },
  })

  const dataDir = join(root, 'gateway')
  const gateway = await createLocalMcpGateway({
    dataDir,
    driveDir: join(root, 'drive'),
    port: 0,
    version: 'stage1-test',
    coreTools: [tool],
  })

  try {
    const parsedUrl = new URL(gateway.url)
    assert.equal(parsedUrl.hostname, '127.0.0.1')
    assert.ok(Number(parsedUrl.port) > 0)

    let sessionId = ''
    let nextId = 0
    const rpc = (method, params) => new Promise((resolve, reject) => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: ++nextId, method, params })
      const req = httpRequest(gateway.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
        },
      }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => {
          sessionId = res.headers['mcp-session-id'] || sessionId
          const text = Buffer.concat(chunks).toString('utf8')
          try {
            if (String(res.headers['content-type'] || '').includes('text/event-stream')) {
              const line = text.split('\n').find(l => l.startsWith('data:'))
              resolve(line ? JSON.parse(line.slice(5).trim()) : undefined)
            } else {
              resolve(text ? JSON.parse(text) : undefined)
            }
          } catch (error) { reject(error) }
        })
      })
      req.on('error', reject)
      req.end(body)
    })

    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'workstation-win-agent', version: '1.0' } })
    assert.ok(init?.result)
    if (sessionId) await rpc('notifications/initialized', {}).catch(() => {})

    const listed = (await rpc('tools/list', {}))?.result?.tools ?? []
    const exposed = listed.find(item => item.name === 'link_secrets')
    assert.ok(exposed, '网关 tools/list 暴露 link_secrets core 工具')
    assert.equal(exposed.inputSchema.additionalProperties, false)

    const listedCall = await rpc('tools/call', { name: 'link_secrets', arguments: { op: 'list' } })
    assert.equal(listedCall?.result?.isError, undefined)
    const listedJson = JSON.parse(listedCall.result.content[0].text)
    assert.equal(listedJson.secrets[0].name, 'INTEGRATION_KEY')
    assert.deepEqual(listedJson.secrets[0].scopes, { command: false, browser: true, computer: true, flow: true })
    assert.deepEqual(listQueries, [{ device: undefined, agentLabel: 'workstation-win-agent' }])
    assert.ok(!listedCall.result.content[0].text.includes('fixture-integration-secret-never-leak-301'))

    const reqCall = await rpc('tools/call', { name: 'link_secrets', arguments: { action: 'request', secret: 'INTEGRATION_KEY', url: 'https://dev.linxiq.test/ok' } })
    assert.equal(reqCall?.result?.isError, undefined)
    assert.deepEqual(JSON.parse(reqCall.result.content[0].text), { status: 204, body: '' })
    assert.equal(requestCalls.length, 1)
    assert.equal(requestCalls[0].params.action, 'request')
    assert.equal(requestCalls[0].meta.agentLabel, 'workstation-win-agent')
    assert.equal(typeof requestCalls[0].meta.sessionId, 'string')
  } finally {
    await gateway.close()
  }
}))
