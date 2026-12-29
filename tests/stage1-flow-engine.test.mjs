import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFlowRunner } from '../products/linxiq-computer/flow-runner.js'
import { createCloudFlowClient } from '../products/linxiq-computer/flows.js'

const withTempDir = async fn => {
  const dir = mkdtempSync(join(osTmp(), 'lx-stage1-'))
  try { return await fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}
const osTmp = () => tmpdir()

const SECRET_PLAIN = 'S3cr3t-Token-9f8e7d6c5b-示例'
const b64Of = s => Buffer.from(s, 'utf8').toString('base64')
const assertNoSecretLeak = (serialized, secret = SECRET_PLAIN) => {
  assert.ok(!serialized.includes(secret), 'output must not contain secret plaintext')
  assert.ok(!serialized.includes(encodeURIComponent(secret)), 'output must not contain encodeURIComponent(secret)')
  assert.ok(!serialized.includes(b64Of(secret)), 'output must not contain base64(secret)')
  assert.ok(!serialized.includes(Buffer.from(secret, 'utf8').toString('base64url')), 'output must not contain base64url(secret)')
}

test('跨 2 台虚拟设备 4 步流程：顺序、device 路由、params/vars 插值与返回结构', async () => {
  const calls = []
  const toolSleepMs = []
  const executeTool = async req => {
    calls.push(req)
    if (req.tool === 'command') {
      assert.equal(req.device, 'workstation-win')
      assert.equal(req.args.cmd, 'build release-42 --label prod')
      return { ok: true, text: 'artifact-42', content: [{ type: 'text', text: 'artifact-42' }] }
    }
    if (req.tool === 'browser') {
      assert.equal(req.device, 'laptop-mac')
      assert.deepEqual(req.args, { url: 'https://dev.linxiq.test/upload', artifact: 'artifact-42', count: 3, nested: ['release-42', 'artifact-42'] })
      return { text: 'uploaded: artifact-42', content: [{ type: 'text', text: 'uploaded ok' }] }
    }
    throw new Error(`unexpected tool ${req.tool}`)
  }
  const events = []
  const runner = createFlowRunner({
    executeTool,
    sleep: async (ms, signal) => { assert.ok(signal instanceof AbortSignal); toolSleepMs.push(ms) },
  })
  const flow = {
    name: '跨机发布检查',
    steps: [
      { id: 's1', device: '{{param.buildHost}}', tool: 'command', saveAs: 'prev', args: { cmd: 'build {{params.app}}-{{param.version}} --label {{param.env}}' } },
      { id: 's2', device: 'laptop-mac', tool: 'browser', saveAs: 'webResult', args: { url: '{{param.baseUrl}}/upload', artifact: '{{vars.prev.text}}', count: '{{param.count}}', nested: ['{{params.app}}-{{param.version}}', '{{vars.prev.content.0.text}}'] } },
      { id: 's3', device: 'workstation-win', tool: 'wait', args: { ms: 25 } },
      { id: 's4', device: '{{param.checkHost}}', tool: 'assert', args: { equals: ['{{vars.prev.text}}', 'artifact-42'], note: 'got {{vars.webResult.content.0.text}}' } },
    ],
  }

  const out = await runner.runFlow(flow, {
    params: { buildHost: 'workstation-win', baseUrl: 'https://dev.linxiq.test', app: 'release', version: 42, count: 3, checkHost: 'laptop-mac', env: 'prod' },
    caller: { name: 'test-agent' },
    onStep: ev => events.push(ev),
  })

  assert.equal(out.ok, true)
  assert.match(out.runId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.deepEqual(calls.map(c => [c.tool, c.device]), [
    ['command', 'workstation-win'],
    ['browser', 'laptop-mac'],
  ])
  assert.ok(calls.every(c => c.signal instanceof AbortSignal && c.runId === out.runId && c.caller?.name === 'test-agent'))
  assert.deepEqual(toolSleepMs, [25])
  assert.deepEqual(out.steps.map(s => [s.id, s.device, s.tool, s.ok]), [
    ['s1', 'workstation-win', 'command', true],
    ['s2', 'laptop-mac', 'browser', true],
    ['s3', 'workstation-win', 'wait', true],
    ['s4', 'laptop-mac', 'assert', true],
  ])
  for (const s of out.steps) {
    assert.equal(typeof s.durationMs, 'number')
    assert.equal(typeof s.summary, 'string')
  }
  assert.equal(out.vars.prev.text, 'artifact-42')
  assert.equal(out.vars.webResult.text, 'uploaded: artifact-42')
  assert.equal(out.vars.s3, undefined) // no saveAs on s3 -> not stored
  assert.equal(events.length, 4)
  assert.equal(events[0].id, 's1')
  assert.equal(events[0].ok, true)
  assert.equal(events[3].id, 's4')
})

test('{{param}}/{{params}}/{{vars}} 精确取值、点路径与缺失报错', async () => {
  const seen = []
  const runner = createFlowRunner({ executeTool: async req => { seen.push(req.args); return { ok: true, value: 42 } } })
  const ok = await runner.runFlow({
    steps: [
      { tool: 'command', saveAs: 'res', args: { raw: '{{param.num}}', text: 'n={{param.num}}' } },
      { tool: 'command', args: { check: '{{vars.res.value}}' } },
    ],
  }, { params: { num: 42 } })
  assert.equal(ok.ok, true)
  assert.deepEqual(seen[0], { raw: 42, text: 'n=42' })
  assert.deepEqual(seen[1], { check: 42 })

  const missingParam = await runner.runFlow({ steps: [{ tool: 'command', args: { a: '{{param.nope}}' } }] }, { params: {} })
  assert.equal(missingParam.ok, false)
  assert.match(missingParam.error, /param\.nope/)

  const missingVar = await runner.runFlow({ steps: [{ tool: 'command', args: { a: '{{vars.nope.x}}' } }] })
  assert.equal(missingVar.ok, false)
  assert.match(missingVar.error, /vars\.nope\.x/)

  await assert.rejects(() => runner.runFlow({ steps: [] }), { code: 'INVALID_FLOW' })
  await assert.rejects(() => runner.runFlow({ name: 'no steps' }), { code: 'INVALID_FLOW' })
  await assert.rejects(() => runner.runFlow({ steps_json: '[]' }), { code: 'INVALID_FLOW' })

  const fromJson = await runner.runFlow({ steps_json: JSON.stringify([{ tool: 'assert', args: { truthy: true } }]) })
  assert.equal(fromJson.ok, true)
})

test('secret 本机解析传给 executeTool，明文/base64/URI 在返回值、vars、summary、onStep、错误中全部脱敏', async () => {
  const secretInputs = []
  const resolverCalls = []
  const events = []
  const runner = createFlowRunner({
    resolveSecret: async (name, ctx) => {
      resolverCalls.push([name, ctx])
      assert.equal(name, 'API_TOKEN')
      return SECRET_PLAIN
    },
    executeTool: async req => {
      if (req.args.mode === 'echo') {
        return {
          text: `Authorization ok for ${req.args.header} and token ${SECRET_PLAIN} uri=${encodeURIComponent(SECRET_PLAIN)} b64=${b64Of(SECRET_PLAIN)}`,
          content: [{ type: 'text', text: `content leaks ${SECRET_PLAIN}` }],
        }
      }
      if (req.args.mode === 'boom') {
        throw new Error(`remote rejected token ${SECRET_PLAIN} (b64=${b64Of(SECRET_PLAIN)})`)
      }
      return { ok: true }
    },
  })

  const passRes = await runner.runFlow({
    steps: [
      {
        id: 'login',
        device: 'workstation-win',
        tool: 'command',
        args: {
          mode: 'direct',
          token: '{{secret:API_TOKEN}}',
          header: 'Bearer {{secret:API_TOKEN}}',
        },
      },
      {
        id: 'echo',
        device: 'laptop-mac',
        tool: 'browser',
        saveAs: 'echoed',
        args: { mode: 'echo', token: '{{secret:API_TOKEN}}', header: 'Bearer {{secret:API_TOKEN}}' },
      },
    ],
  }, { onStep: ev => events.push(ev), caller: 'agent-x' })

  assert.equal(passRes.ok, true)
  // resolveSecret called with exact context signature { stepId, tool, device } per step
  assert.ok(resolverCalls.length >= 2)
  assert.deepEqual(resolverCalls[0][1], { stepId: 'login', tool: 'command', device: 'workstation-win' })
  assert.deepEqual(resolverCalls[1][1], { stepId: 'echo', tool: 'browser', device: 'laptop-mac' })
  // echo step received real plaintext in executeTool
  const passResultSummary = JSON.stringify(passRes)
  assertNoSecretLeak(passResultSummary)
  assert.ok(passResultSummary.includes('***'), 'masked output contains ***')
  assertNoSecretLeak(JSON.stringify(events))

  // Verify executeTool actually got the plaintext (record via a spy run)
  const spyRunner = createFlowRunner({
    resolveSecret: async () => SECRET_PLAIN,
    executeTool: async req => { secretInputs.push(req.args); return { ok: true, text: `len=${req.args.token.length}` } },
  })
  const spyRes = await spyRunner.runFlow({
    steps: [{ device: 'workstation-win', tool: 'command', args: { token: '{{secret:API_TOKEN}}', header: 'Bearer {{secret:API_TOKEN}}' } }],
  })
  assert.equal(spyRes.ok, true)
  assert.equal(secretInputs[0].token, SECRET_PLAIN)
  assert.equal(secretInputs[0].header, `Bearer ${SECRET_PLAIN}`)

  // Failing path: error message from executeTool contains plaintext + base64 -> must be scrubbed in result & onStep
  const failEvents = []
  const failRes = await runner.runFlow({
    steps: [{ id: 'bad', device: 'workstation-win', tool: 'command', args: { mode: 'boom', token: '{{secret:API_TOKEN}}' } }],
  }, { onStep: ev => failEvents.push(ev) })
  assert.equal(failRes.ok, false)
  assert.equal(typeof failRes.error, 'string')
  assertNoSecretLeak(JSON.stringify(failRes))
  assertNoSecretLeak(JSON.stringify(failEvents))
  assert.ok(failRes.error.includes('***'))

  // Secret value embedded in a longer string where mock also URL-encodes and base64-encodes pieces of output
  const uriRes = await runner.runFlow({
    steps: [{ tool: 'command', args: { mode: 'echo', header: 'X={{secret:API_TOKEN}}' } }],
  })
  assert.equal(uriRes.ok, true)
  assertNoSecretLeak(JSON.stringify(uriRes))

  // Missing resolveSecret wiring -> clear error, never silently pass secret placeholder
  const noResolver = createFlowRunner({ executeTool: async () => ({ ok: true }) })
  const noResOut = await noResolver.runFlow({ steps: [{ tool: 'command', args: { t: '{{secret:API_TOKEN}}' } }] })
  assert.equal(noResOut.ok, false)
  assert.match(noResOut.error, /resolveSecret|保险箱/)
  assert.ok(!JSON.stringify(noResOut).includes('{{secret:API_TOKEN}}') || noResOut.error.includes('API_TOKEN'))
})

test('assert 三种断言、失败终止与 continueOnError 继续', async () => {
  const runner = createFlowRunner({ executeTool: async () => ({ ok: true }) })
  const pass = await runner.runFlow({
    steps: [
      { tool: 'assert', args: { equals: [{ a: 1, b: [2] }, { b: [2], a: 1 }] } },
      { tool: 'assert', args: { contains: ['hello workstation-win', 'workstation'] } },
      { tool: 'assert', args: { truthy: 1 } },
    ],
  })
  assert.equal(pass.ok, true)
  assert.equal(pass.steps.length, 3)

  const cont = await runner.runFlow({
    steps: [
      { id: 'a1', tool: 'assert', continueOnError: true, args: { equals: ['x', 'y'] } },
      { id: 'a2', tool: 'assert', continueOnError: true, args: { contains: ['abc', 'zzz'] } },
      { id: 'a3', tool: 'assert', args: { truthy: true } },
      { id: 'a4', tool: 'assert', args: { truthy: false } },
      { id: 'a5', tool: 'assert', args: { truthy: true } },
    ],
  })
  assert.equal(cont.ok, false)
  assert.deepEqual(cont.steps.map(s => [s.id, s.ok]), [['a1', false], ['a2', false], ['a3', true], ['a4', false]])
  assert.match(cont.error, /truthy/)
})

test('超时与重试：retries 重试成功、重试耗尽失败、timeoutMs 超时中断不响应 signal 的 executeTool', async () => {
  let attempts = 0
  const sleeps = []
  const runner = createFlowRunner({
    sleep: async ms => { sleeps.push(ms) },
    executeTool: async () => {
      attempts++
      if (attempts < 3) throw new Error(`flaky attempt ${attempts}`)
      return { ok: true, text: 'recovered' }
    },
  })
  const retried = await runner.runFlow({ steps: [{ id: 'flaky', device: 'laptop-mac', tool: 'command', args: {}, retries: 2 }] })
  assert.equal(retried.ok, true)
  assert.equal(attempts, 3)
  assert.deepEqual(sleeps, [500, 500])
  assert.equal(retried.steps[0].ok, true)
  assert.equal(retried.steps[0].summary, 'recovered')

  // Retry exhaustion
  let failCount = 0
  const exhaustedRunner = createFlowRunner({
    sleep: async () => {},
    executeTool: async () => { failCount++; throw new Error('always broken') },
  })
  const exhausted = await exhaustedRunner.runFlow({
    steps: [
      { id: 'e1', tool: 'command', args: {}, retries: 2 },
      { id: 'e2', tool: 'command', args: {} },
    ],
  })
  assert.equal(exhausted.ok, false)
  assert.equal(failCount, 3)
  assert.equal(exhausted.steps.length, 1)
  assert.equal(exhausted.steps[0].ok, false)
  assert.match(exhausted.error, /always broken/)

  // Timeout where executeTool ignores signal and never resolves -> step timeout fires anyway
  let sawAbort = false
  const timeoutRunner = createFlowRunner({
    executeTool: async ({ signal }) => {
      signal.addEventListener('abort', () => { sawAbort = true }, { once: true })
      return new Promise(() => {})
    },
  })
  const start = Date.now()
  const timedOut = await timeoutRunner.runFlow({
    steps: [{ id: 'slow', device: 'workstation-win', tool: 'command', args: {}, timeoutMs: 60, retries: 1 }],
  }, { signal: new AbortController().signal })
  const elapsed = Date.now() - start
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.steps.length, 1)
  assert.equal(timedOut.steps[0].ok, false)
  assert.match(timedOut.error, /超时|timeout/i)
  assert.ok(elapsed < 3000, `timeout should abort promptly, took ${elapsed}ms`)
  assert.equal(sawAbort, true)

  // Missing executeTool & unsupported tool never silently succeed
  const bareRunner = createFlowRunner()
  const noExec = await bareRunner.runFlow({ steps: [{ tool: 'command', args: { cmd: 'echo hi' } }] })
  assert.equal(noExec.ok, false)
  assert.match(noExec.error, /executeTool/)
  const badTool = await bareRunner.runFlow({ steps: [{ tool: 'shell' }] })
  assert.equal(badTool.ok, false)
  assert.match(badTool.error, /不支持/)
})

test('外部 AbortController 取消中断 wait（以及不响应 signal 的工具调用）', async () => {
  const ac = new AbortController()
  let toolCalls = 0
  const runner = createFlowRunner({
    executeTool: async () => { toolCalls++; return { ok: true } },
  })
  const flow = {
    steps: [
      { id: 'w1', tool: 'wait', args: { ms: 60_000 } },
      { id: 'after', tool: 'command', args: {} },
    ],
  }
  const pending = runner.runFlow(flow, { signal: ac.signal })
  setTimeout(() => ac.abort(), 40)
  await assert.rejects(pending, err => err?.name === 'AbortError' || err?.code === 'ABORT_ERR')
  assert.equal(toolCalls, 0)

  // External abort while executeTool hangs and ignores signal -> stops promptly without retry
  let attempts = 0
  const hangingRunner = createFlowRunner({
    executeTool: async () => { attempts++; return new Promise(() => {}) },
  })
  const ac2 = new AbortController()
  const start = Date.now()
  const p2 = hangingRunner.runFlow({ steps: [{ tool: 'computer', args: {}, retries: 5, timeoutMs: 60_000 }] }, { signal: ac2.signal })
  setTimeout(() => ac2.abort(), 40)
  await assert.rejects(p2, err => err?.name === 'AbortError')
  assert.ok(Date.now() - start < 2000)
  assert.equal(attempts, 1)
})

test('wait 默认 1000ms、durationMs 别名与 10 分钟上限夹紧', async () => {
  const seen = []
  const runner = createFlowRunner({ sleep: async ms => { seen.push(ms) } })
  const r = await runner.runFlow({
    steps: [
      { tool: 'wait', args: {} },
      { tool: 'wait', args: { durationMs: 2500 } },
      { tool: 'wait', args: { ms: 99_999_999 } },
      { tool: 'wait', args: { ms: 5000, timeoutMs: 60_000 } },
    ],
  })
  assert.equal(r.ok, true)
  assert.deepEqual(seen, [1000, 2500, 600_000, 5000])
})

test('confirmStep：付款/标记步骤需确认，拒绝或未接入确认器则阻止执行', async () => {
  let executed = 0
  const confirms = []
  const runner = createFlowRunner({
    executeTool: async () => { executed++; return { ok: true } },
    confirmStep: async req => { confirms.push(req); return { allowed: req.approve } },
  })
  const flow = { steps: [{ id: 'pay', device: 'workstation-win', tool: 'command', payment: true, args: { cmd: 'pay' } }] }
  // approve flag not in step -> confirmStep returns allowed:false
  const denied = await runner.runFlow(flow)
  assert.equal(denied.ok, false)
  assert.equal(executed, 0)
  assert.match(denied.error, /确认/)

  const noConfirmRunner = createFlowRunner({ executeTool: async () => { executed++; return { ok: true } } })
  const blocked = await noConfirmRunner.runFlow(flow)
  assert.equal(blocked.ok, false)
  assert.equal(executed, 0)
  assert.match(blocked.error, /confirmStep/)
  assert.ok(confirms.length === 1)
})

test('flows.js 条件写入冲突：save/remove/delete 遇 409 或 CONFLICT 抛错且不覆盖、不清缓存', async () => {
  await withTempDir(async dir => {
    const cacheFile = join(dir, 'flows-v1-cache.json')
    const server = new Map()
    let putCalls = 0
    let deleteCalls = 0
    let conflictMode = 'status-code' // status-only | version-code | envelope

    const mockApi = async (method, path, body) => {
      const u = new URL(path, 'https://dev.linxiq.test')
      if (method === 'POST' && u.pathname === '/api/v1/flows') {
        assert.equal('baseRev' in body, false)
        const item = { id: 'flow-1', rev: 1, ...body }
        server.set('flow-1', item)
        return { flow: item }
      }
      if (method === 'PUT' && u.pathname === '/api/v1/flows/flow-1') {
        putCalls++
        const cur = server.get('flow-1')
        if (body.baseRev !== cur.rev) {
          if (conflictMode === 'status-only') throw Object.assign(new Error('HTTP 409'), { status: 409 })
          if (conflictMode === 'version-code') throw Object.assign(new Error('stale rev'), { status: 409, code: 'VERSION_CONFLICT', details: { currentRev: cur.rev } })
          throw Object.assign(new Error('409 conflict'), { status: 409, code: 'CONFLICT', details: { currentRev: cur.rev } })
        }
        const next = { ...cur, name: body.name, steps: body.steps, rev: cur.rev + 1 }
        server.set('flow-1', next)
        return { flow: next }
      }
      if (method === 'DELETE' && u.pathname === '/api/v1/flows/flow-1') {
        deleteCalls++
        const cur = server.get('flow-1')
        const baseRev = u.searchParams.get('baseRev')
        if (cur && baseRev !== null && Number(baseRev) !== cur.rev) {
          if (conflictMode === 'envelope') return { ok: false, status: 409, code: 'CONFLICT', details: { currentRev: cur.rev } }
          throw Object.assign(new Error('delete conflict'), { status: 409, code: 'CONFLICT', details: { currentRev: cur.rev } })
        }
        server.delete('flow-1')
        return { ok: true }
      }
      if (method === 'GET' && u.pathname === '/api/v1/flows/flow-1') {
        return { flow: server.get('flow-1') }
      }
      if (method === 'GET' && u.pathname === '/api/v1/flows') {
        return { items: [...server.values()] }
      }
      throw new Error(`unexpected ${method} ${path}`)
    }

    const client = createCloudFlowClient({ api: mockApi, cacheFile })
    assert.equal(typeof client.delete, 'function')
    assert.equal(typeof client.remove, 'function')
    assert.equal(typeof client.save, 'function')
    assert.equal(typeof client.runFlow, 'function')

    const baseFlow = { name: '跨机巡检', visibility: 'private', steps: [{ id: 's1', tool: 'command', args: { cmd: 'uptime' } }] }
    const created = await client.save(baseFlow)
    assert.equal(created.rev, 1)
    assert.equal(JSON.parse(readFileSync(cacheFile, 'utf8')).flows['flow-1'].rev, 1)

    // Another writer bumps rev to 2 on server without touching local cache
    server.set('flow-1', { ...server.get('flow-1'), name: '别人改过的名字', rev: 2 })

    // 1) code === 'CONFLICT' with details.currentRev
    await assert.rejects(() => client.save(baseFlow, { id: 'flow-1', baseRev: 1 }), err => {
      assert.equal(err.code, 'CONFLICT')
      assert.equal(err.status, 409)
      assert.equal(err.currentRev, 2)
      return true
    })
    assert.equal(server.get('flow-1').name, '别人改过的名字', 'server version must never be overwritten on conflict')
    assert.equal(server.get('flow-1').rev, 2)
    assert.equal(putCalls, 1, 'must NOT auto-retry PUT on conflict')

    // 2) status-only 409 normalizes to CONFLICT
    conflictMode = 'status-only'
    await assert.rejects(() => client.save(baseFlow, { id: 'flow-1', baseRev: 1 }), err => err.code === 'CONFLICT' && err.status === 409)

    // 3) VERSION_CONFLICT code preserved, still conflict
    conflictMode = 'version-code'
    await assert.rejects(() => client.save(baseFlow, { id: 'flow-1', baseRev: 1 }), err => err.code === 'VERSION_CONFLICT' && err.status === 409)

    // Matching baseRev=2 succeeds and updates cache to rev 3
    conflictMode = 'status-code'
    const updated = await client.save({ ...baseFlow, name: '跨机巡检 v2' }, { id: 'flow-1', baseRev: 2 })
    assert.equal(updated.rev, 3)
    assert.equal(server.get('flow-1').name, '跨机巡检 v2')

    // delete/remove conditional writes via query param, conflict does not evict cache or server entry
    conflictMode = 'envelope'
    await assert.rejects(() => client.delete('flow-1', { baseRev: 1 }), err => err.code === 'CONFLICT' && err.status === 409)
    assert.ok(server.has('flow-1'), 'server entry kept after conflicted delete')
    assert.ok(JSON.parse(readFileSync(cacheFile, 'utf8')).flows['flow-1'], 'cache kept after conflicted delete')

    conflictMode = 'status-code'
    await assert.rejects(() => client.remove('flow-1', { baseRev: 2 }), err => err.code === 'CONFLICT')
    assert.ok(server.has('flow-1'))

    const removed = await client.delete('flow-1', { baseRev: 3 })
    assert.equal(removed.ok, true)
    assert.equal(server.has('flow-1'), false)
    assert.equal(JSON.parse(readFileSync(cacheFile, 'utf8')).flows['flow-1'], undefined)
    assert.ok(deleteCalls >= 3)
  })
})

test('flows.js 集成 runner：save/get 后按 id 执行 runFlow / run，密钥脱敏且支持缓存回退', async () => {
  await withTempDir(async dir => {
    const cacheFile = join(dir, 'cache.json')
    const stored = new Map()
    let offline = false
    const api = async (method, path, body) => {
      if (offline) throw new Error('network offline')
      const u = new URL(path, 'https://dev.linxiq.test')
      if (method === 'POST') {
        const item = { id: 'flow-secret-1', rev: 1, ...body }
        stored.set(item.id, item)
        return { flow: item }
      }
      if (method === 'GET' && u.pathname === '/api/v1/flows/flow-secret-1') {
        return { flow: stored.get('flow-secret-1') }
      }
      throw new Error('not found')
    }
    const executed = []
    const client = createCloudFlowClient({
      api,
      cacheFile,
      executeTool: async req => {
        executed.push(req)
        return { ok: true, text: `ran for tag=${req.args.suffix ?? 'none'} with token ${req.args.token ?? 'none'}` }
      },
      resolveSecret: async name => name === 'DEPLOY_TOKEN' ? SECRET_PLAIN : undefined,
    })

    await client.save({
      name: '密钥检查',
      steps: [
        { id: 't1', device: 'workstation-win', tool: 'command', saveAs: 'out', args: { token: '{{secret:DEPLOY_TOKEN}}', suffix: '{{param.tag}}' } },
        { id: 'a1', device: 'workstation-win', tool: 'assert', args: { contains: ['{{vars.out.text}}', '{{param.tag}}'] } },
      ],
    })
    assert.ok(!JSON.stringify(stored.get('flow-secret-1')).includes(SECRET_PLAIN), 'cloud flow never stores secret plaintext')

    const byId = await client.runFlow('flow-secret-1', { params: { tag: 'demo' } })
    assert.equal(byId.ok, true)
    assert.equal(byId.flowId, 'flow-secret-1')
    assert.equal(executed[0].args.token, SECRET_PLAIN)
    assertNoSecretLeak(JSON.stringify(byId))
    assert.ok(byId.vars.out.text.includes('***'))

    // run({ id, op: 'run', params }) delegates to new runner when executeTool is wired
    const viaRun = await client.run({ id: 'flow-secret-1', op: 'run', params: { tag: 'demo2' } })
    assert.equal(viaRun.ok, true)
    assert.equal(viaRun.flowId, 'flow-secret-1')

    // Offline fallback to local cache
    offline = true
    const cachedRun = await client.runFlow('flow-secret-1', { params: { tag: 'offline' } })
    assert.equal(cachedRun.ok, true)

    // Custom runner object injection
    offline = false
    let customCalled = null
    const customClient = createCloudFlowClient({
      api,
      cacheFile: join(dir, 'cache2.json'),
      runner: { runFlow: async (flow, opts) => { customCalled = [flow.id, opts.params]; return { ok: true, runId: 'r1', steps: [], vars: {} } } },
    })
    const customOut = await customClient.runFlow('flow-secret-1', { params: { x: 1 } })
    assert.equal(customOut.ok, true)
    assert.deepEqual(customCalled, ['flow-secret-1', { x: 1 }])
  })
})
