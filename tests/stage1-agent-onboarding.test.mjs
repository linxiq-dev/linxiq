import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createAgentOnboarding } from '../products/linxiq-computer/agent-onboarding.js'
import { agentContext, removeAgent, scanAgents, setupAgent, setupShared } from '../products/linxiq-computer/agent-setup.js'

const skillSource = fileURLToPath(new URL('../products/linxiq-computer/agent-skill/linxiq', import.meta.url))

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function withTempDir(fn) {
  const dir = mkdtempSync(join(os.tmpdir(), 'lx-stage1-'))
  try {
    return await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function put(root, relativePath, text) {
  const full = join(root, relativePath)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, text)
  return full
}

function makeRow(id, name, overrides = {}) {
  return {
    id, name, detected: true,
    mcp: { state: 'missing', file: `/tmp/fake-${id}.json` },
    skills: [{ dir: `/tmp/fake-${id}/skill`, state: 'missing', shared: false }],
    ready: false, stale: false, state: 'none', lacks: ['mcp', 'skill'],
    config: { linxiq: { command: 'node', args: ['secret-looking-config'] } },
    ...overrides,
  }
}

function recompute(row) {
  const mcpState = row.mcp.state
  const skillState = row.skills[0].state
  const reaches = mcpState === 'ours'
  const taught = skillState === 'ours'
  row.ready = reaches && taught
  row.stale = mcpState === 'stale' || skillState === 'stale'
  row.lacks = [...(reaches ? [] : ['mcp']), ...(taught ? [] : ['skill'])]
  row.state = row.ready ? 'ready'
    : row.stale ? 'stale'
    : mcpState === 'foreign' || mcpState === 'invalid' ? mcpState
    : skillState === 'foreign' ? 'foreign'
    : reaches || skillState === 'ours' ? 'partial' : 'none'
  return row
}

/** 可控 fake agentsOperation：模拟 A(ready)、B(none 新)、C(foreign)、D(invalid)、E(none，用户移除过)。 */
function makeFakeAgentsOperation(options = {}) {
  const table = new Map([
    ['agent-a', makeRow('agent-a', 'Agent A', { state: 'ready', ready: true, lacks: [], mcp: { state: 'ours' }, skills: [{ dir: '/tmp/a', state: 'ours', shared: false }] })],
    ['agent-b', makeRow('agent-b', 'Agent B')],
    ['agent-c', makeRow('agent-c', 'Agent C', { state: 'foreign', mcp: { state: 'foreign' }, skills: [{ dir: '/tmp/c', state: 'missing', shared: false }] })],
    ['agent-d', makeRow('agent-d', 'Agent D', { state: 'invalid', mcp: { state: 'invalid', error: 'bad json' } })],
    ['agent-e', makeRow('agent-e', 'Agent E')],
  ])
  for (const [id, patch] of Object.entries(options.overrides ?? {})) {
    const row = table.get(id)
    if (row) recompute(Object.assign(row, patch))
  }
  const calls = []
  const agentsOperation = async params => {
    calls.push(structuredClone(params))
    const op = params?.op ?? 'list'
    if (op === 'list') return { agents: [...table.values()].map(row => structuredClone(row)), entry: { command: '/usr/bin/node', args: ['main.mjs', 'mcp'] } }
    if (op === 'setup') {
      assert.equal(typeof params.id, 'string', 'setup 必须逐个传 id')
      if (options.delayMs) await sleep(options.delayMs)
      if (options.beforeSetup) await options.beforeSetup(params.id)
      const row = table.get(params.id)
      if (!row) throw new Error(`不认识的 Agent：${params.id}`)
      if (options.failIds?.has(params.id)) throw new Error(`模拟 ${params.id} 接入异常`)
      const problems = []
      const mcpEnabled = params.mcp !== false, skillsEnabled = params.skills !== false
      if (mcpEnabled && (row.mcp.state === 'missing' || row.mcp.state === 'stale')) row.mcp = { ...row.mcp, state: 'ours' }
      else if (mcpEnabled && row.mcp.state === 'foreign') problems.push('MCP foreign 不覆盖')
      if (skillsEnabled && (row.skills[0].state === 'missing' || row.skills[0].state === 'stale')) row.skills = row.skills.map(s => ({ ...s, state: 'ours' }))
      recompute(row)
      const doneRow = { ...structuredClone(row), problems }
      // 与 main.mjs 一致：返回 { ...scanAgents, results }；extraProblems 可注入 problems 测分支。
      return { agents: [...table.values()].map(r => structuredClone(r)), results: [doneRow] }
    }
    if (op === 'remove') {
      assert.equal(typeof params.id, 'string', 'remove 必须传单个 id')
      const row = table.get(params.id)
      if (!row) throw new Error(`不认识的 Agent：${params.id}`)
      if (row.mcp.state === 'ours' || row.mcp.state === 'stale') row.mcp = { ...row.mcp, state: 'missing' }
      row.skills = row.skills.map(s => (s.state === 'ours' || s.state === 'stale') ? { ...s, state: 'missing' } : s)
      recompute(row)
      return structuredClone(row)
    }
    throw new Error(`未知 op：${op}`)
  }
  return { agentsOperation, calls, table }
}

const setupCalls = calls => calls.filter(call => call.op === 'setup').map(call => call.id)
const byId = (status, id) => status.agents.find(agent => agent.id === id)

test('getStatus 返回精简状态、不泄露 config 与文件路径，stateFile 缺失/损坏时默认 autoEnabled=true', async () => {
  await withTempDir(async dir => {
    const { agentsOperation } = makeFakeAgentsOperation()
    const stateFile = join(dir, 'nested', 'onboarding.json')
    const ob = createAgentOnboarding({ agentsOperation, stateFile })

    const status = await ob.getStatus()
    assert.equal(status.ok, true)
    assert.equal(status.autoEnabled, true)
    assert.equal(status.agents.length, 5)
    const a = byId(status, 'agent-a')
    assert.deepEqual(a, {
      id: 'agent-a', name: 'Agent A', detected: true, state: 'ready', ready: true, stale: false, lacks: [],
      mcp: { state: 'ours' }, skills: { total: 1, ours: 1, stale: 0, missing: 0, foreign: 0 }, problems: [],
    })
    for (const agent of status.agents) {
      assert.equal('config' in agent, false)
      assert.equal('file' in agent.mcp, false)
    }

    // 损坏的 JSON 回退默认，且能正常覆盖重写
    put(dir, 'nested/onboarding.json', '{ broken json')
    assert.equal((await ob.getStatus()).autoEnabled, true)
    await ob.action({ op: 'setAuto', enabled: false })
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).autoEnabled, false)
  })
})

test('首次 autoSetupNewAgents 只对 B 调 setup，不动 A/C/D 与在 removedIds 里的 E；foreign 状态藏在子项也跳过', async () => {
  await withTempDir(async dir => {
    const { agentsOperation, calls, table } = makeFakeAgentsOperation({
      overrides: {
        // F：row.state 是 stale，但 mcp 是 foreign —— 「状态里含 foreign 的也跳过」
        'agent-b': { state: 'none' },
      },
    })
    table.set('agent-f', makeRow('agent-f', 'Agent F', { state: 'stale', stale: true, mcp: { state: 'stale' }, skills: [{ dir: '/tmp/f', state: 'foreign', shared: false }] }))

    const stateFile = join(dir, 'state.json')
    writeFileSync(stateFile, JSON.stringify({ autoEnabled: true, removedIds: ['agent-e'] }))
    const ob = createAgentOnboarding({ agentsOperation, stateFile })

    const result = await ob.autoSetupNewAgents()
    assert.deepEqual(result, { setup: ['agent-b'], failed: [], skippedCount: 5 })
    assert.deepEqual(setupCalls(calls), ['agent-b'])
    const setupParams = calls.find(call => call.op === 'setup')
    assert.deepEqual(setupParams, { op: 'setup', id: 'agent-b', mcp: true, skills: true })

    assert.equal(table.get('agent-a').state, 'ready')
    assert.equal(table.get('agent-b').state, 'ready')
    assert.equal(table.get('agent-c').state, 'foreign')
    assert.equal(table.get('agent-c').mcp.state, 'foreign')
    assert.equal(table.get('agent-d').state, 'invalid')
    assert.equal(table.get('agent-e').state, 'none')
    assert.equal(table.get('agent-f').skills[0].state, 'foreign')

    // 对照：若 E 不在 removedIds 中，E 也会作为新 Agent 被自动接入
    const secondDir = join(dir, 'case2')
    mkdirSync(secondDir)
    const fake2 = makeFakeAgentsOperation()
    const ob2 = createAgentOnboarding({ agentsOperation: fake2.agentsOperation, stateFile: join(secondDir, 'state.json') })
    const r2 = await ob2.autoSetupNewAgents()
    assert.deepEqual(r2.setup, ['agent-b', 'agent-e'])
    assert.deepEqual(setupCalls(fake2.calls), ['agent-b', 'agent-e'])
  })
})

test('action remove 移除 B 并记入 removedIds，随后自动接入不会重装 B；remove 不碰 foreign 配置内容', async () => {
  await withTempDir(async dir => {
    const { agentsOperation, table } = makeFakeAgentsOperation()
    const stateFile = join(dir, 'sub', 'state.json')
    const ob = createAgentOnboarding({ agentsOperation, stateFile })

    // 先让 B 自动接入，E 保持移除名单
    await ob.action({ op: 'setAuto', enabled: true })
    assert.equal(table.get('agent-b').state, 'ready')

    const removed = await ob.action({ op: 'remove', agents: ['agent-b'] })
    assert.equal(removed.ok, true)
    assert.deepEqual(removed.removed, ['agent-b'])
    assert.deepEqual(removed.failed, [])
    assert.deepEqual(byId(removed, 'agent-b') && table.get('agent-b').state, 'none')
    assert.equal(table.get('agent-b').mcp.state, 'missing')
    assert.equal(table.get('agent-b').skills[0].state, 'missing')

    const persisted = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert.ok(persisted.removedIds.includes('agent-b'))
    assert.equal(persisted.autoEnabled, true)
    assert.equal(existsSync(`${stateFile}.tmp`), false, '原子写后不留 .tmp')
    if (process.platform !== 'win32') {
      assert.equal(statSync(dirname(stateFile)).mode & 0o777, 0o700)
    }

    const auto = await ob.autoSetupNewAgents()
    assert.ok(!auto.setup.includes('agent-b'))
    assert.equal(table.get('agent-b').state, 'none')

    // 显式移除 foreign 的 C：只记名单，C 原有的 foreign 配置不被删
    const removedForeign = await ob.action({ op: 'remove', agents: ['agent-c'] })
    assert.deepEqual(removedForeign.removed, ['agent-c'])
    assert.equal(table.get('agent-c').mcp.state, 'foreign')
    assert.equal(table.get('agent-c').state, 'foreign')

    // 用户之后显式 setup B：成功接入并把它从 removedIds 中撤销
    const reSetup = await ob.action({ op: 'setup', agents: ['agent-b'] })
    assert.deepEqual(reSetup.setup, ['agent-b'])
    assert.deepEqual(reSetup.failed, [])
    assert.equal(table.get('agent-b').state, 'ready')
    assert.ok(!JSON.parse(readFileSync(stateFile, 'utf8')).removedIds.includes('agent-b'))
  })
})

test('action setup 支持 mcpOnly / skillsOnly 参数透传', async () => {
  await withTempDir(async dir => {
    const { agentsOperation, calls, table } = makeFakeAgentsOperation()
    const ob = createAgentOnboarding({ agentsOperation, stateFile: join(dir, 'state.json') })

    await ob.action({ op: 'setup', agents: ['agent-b'], mcpOnly: true })
    assert.deepEqual(calls.find(c => c.op === 'setup'), { op: 'setup', id: 'agent-b', mcp: true, skills: false })
    assert.equal(table.get('agent-b').mcp.state, 'ours')
    assert.equal(table.get('agent-b').skills[0].state, 'missing')

    await ob.action({ op: 'setup', agents: ['agent-e'], skillsOnly: true })
    assert.deepEqual(calls.filter(c => c.op === 'setup')[1], { op: 'setup', id: 'agent-e', mcp: false, skills: true })
    assert.equal(table.get('agent-e').mcp.state, 'missing')
    assert.equal(table.get('agent-e').skills[0].state, 'ours')
  })
})

test('setAuto false 后 autoSetupNewAgents 不执行，action autoNow 仍可手动执行；setAuto true 立即自动接入并带 autoResult', async () => {
  await withTempDir(async dir => {
    const { agentsOperation, calls } = makeFakeAgentsOperation()
    const ob = createAgentOnboarding({ agentsOperation, stateFile: join(dir, 'state.json') })

    const off = await ob.action({ op: 'setAuto', enabled: false })
    assert.equal(off.autoEnabled, false)
    assert.equal(off.autoResult, undefined)

    const skipped = await ob.autoSetupNewAgents()
    assert.equal(skipped.skipped, true)
    assert.equal(skipped.reason, 'disabled')
    assert.deepEqual(setupCalls(calls), [])

    // force 无视 autoEnabled，但仍尊重 removedIds 与 foreign
    await ob.action({ op: 'remove', agents: ['agent-e'] })
    const manual = await ob.action({ op: 'autoNow' })
    assert.deepEqual(manual.setup, ['agent-b'])
    assert.deepEqual(setupCalls(calls), ['agent-b'])

    const on = await ob.action({ op: 'setAuto', enabled: true })
    assert.equal(on.autoEnabled, true)
    assert.ok(on.autoResult)
    assert.deepEqual(on.autoResult.setup, [])
    assert.ok(!on.autoResult.setup.includes('agent-e'), 'autoNow/setAuto 自动接入仍尊重 removedIds 中的 E')
  })
})

test('stateFile 跨两次 createAgentOnboarding 实例读取一致，重启后 removedIds 与 autoEnabled 仍生效', async () => {
  await withTempDir(async dir => {
    const stateFile = join(dir, 'daemon', 'agent-onboarding.json')
    const fake1 = makeFakeAgentsOperation()
    const ob1 = createAgentOnboarding({ agentsOperation: fake1.agentsOperation, stateFile })
    await ob1.action({ op: 'remove', agents: ['agent-b'] })
    await ob1.action({ op: 'setAuto', enabled: false })

    // 模拟守护进程重启：全新的 fake（B 又是未接入状态）与全新的 onboarding 实例，共享同一个 stateFile
    const fake2 = makeFakeAgentsOperation()
    const ob2 = createAgentOnboarding({ agentsOperation: fake2.agentsOperation, stateFile })
    const status2 = await ob2.getStatus()
    assert.equal(status2.autoEnabled, false)

    // 重启后第一次自动接入：autoEnabled=false 直接跳过
    const first = await ob2.autoSetupNewAgents()
    assert.equal(first.skipped, true)
    assert.equal(first.reason, 'disabled')
    assert.deepEqual(setupCalls(fake2.calls), [])

    // 打开 autoEnabled 触发自动接入：B 在持久化的 removedIds 里，仍不会被装回
    await ob2.action({ op: 'setAuto', enabled: true })
    assert.equal(fake2.table.get('agent-b').state, 'none')
    assert.equal(fake2.table.get('agent-e').state, 'ready', '未在 removedIds 的 E 正常自动接入，说明确实跑过接入')
    // force=true 也不能越过 removedIds
    const forced = await ob2.autoSetupNewAgents({ force: true })
    assert.deepEqual(forced.setup, [])
    assert.equal(fake2.table.get('agent-b').state, 'none')

    // 跨实例即时可见性：ob1 改关闭，ob2 读磁盘同步看到 false
    await ob1.action({ op: 'setAuto', enabled: false })
    assert.equal((await ob2.getStatus()).autoEnabled, false)
  })
})

test('并发调用 autoSetupNewAgents 共享同一 Promise 只跑一次；单个 Agent 失败不影响其它并记入 failed', async () => {
  await withTempDir(async dir => {
    const { agentsOperation, calls } = makeFakeAgentsOperation({ delayMs: 25 })
    const ob = createAgentOnboarding({ agentsOperation, stateFile: join(dir, 'state.json') })

    const p1 = ob.autoSetupNewAgents()
    const p2 = ob.autoSetupNewAgents()
    assert.equal(p1, p2, '并发调用应返回同一个 Promise 引用')
    const [r1, r2] = await Promise.all([p1, p2])
    assert.deepEqual(r1.setup.sort(), ['agent-b', 'agent-e'])
    assert.deepEqual(r1, r2)
    assert.deepEqual(setupCalls(calls).sort(), ['agent-b', 'agent-e'])

    // 单点失败隔离：B 抛错，E（重置为未接入）仍成功
    const fake3 = makeFakeAgentsOperation({ failIds: new Set(['agent-b']) })
    const ob3 = createAgentOnboarding({ agentsOperation: fake3.agentsOperation, stateFile: join(dir, 's3.json') })
    const r3 = await ob3.autoSetupNewAgents()
    assert.deepEqual(r3.setup, ['agent-e'])
    assert.equal(r3.failed.length, 1)
    assert.equal(r3.failed[0].id, 'agent-b')
    assert.match(r3.failed[0].error, /agent-b/)
  })
})

test('集成：使用真实 agent-setup.js 在临时 HOME 写 MCP JSON/TOML 与 skill，保护 foreign，移除后不被自动装回', async () => {
  await withTempDir(async tmpRoot => {
    const tmpHome = join(tmpRoot, 'home')
    mkdirSync(tmpHome, { recursive: true })
    // 严格确认隔离目录在 os.tmpdir() 下，绝不是真实 HOME
    assert.ok(tmpHome.startsWith(os.tmpdir()))
    assert.notEqual(tmpHome, os.homedir())

    const scriptPath = join(tmpRoot, 'runtime', 'main.mjs')
    const stateFile = join(tmpRoot, 'linxiq-state', 'agent-onboarding.json')

    const claudeInitial = JSON.stringify({ numStartups: 7, mcpServers: { existing: { type: 'stdio', command: 'node', args: ['existing.mjs'] } } }, null, 2)
    const codexInitial = ['model = "test-model"', '', '[mcp_servers.other]', 'command = "node"', 'args = ["other.mjs"]', ''].join('\n')
    const cursorForeign = JSON.stringify({ mcpServers: { linxiq: { command: '/opt/other-tool/mcp-server', args: ['serve'] }, keepme: { command: 'node', args: ['k.mjs'] } } }, null, 2)

    mkdirSync(join(tmpHome, '.claude'), { recursive: true })
    put(tmpHome, '.claude.json', claudeInitial)
    mkdirSync(join(tmpHome, '.codex'), { recursive: true })
    put(tmpHome, '.codex/config.toml', codexInitial)
    mkdirSync(join(tmpHome, '.cursor'), { recursive: true })
    put(tmpHome, '.cursor/mcp.json', cursorForeign)

    // env: {} 使 APPDATA / XDG_CONFIG_HOME 不会把路径引到临时 HOME 之外；shim 显式置空避免用真实 shim
    const ctx = agentContext({
      home: tmpHome, platform: process.platform, env: {}, shim: undefined,
      execPath: process.execPath, script: scriptPath, skillSource, connected: () => false,
    })
    assert.equal(ctx.home, tmpHome)

    // 与 main.mjs 的 agentsOperation 同样的 op 分发语义
    const realAgentsOperation = params => {
      const { op = 'list', id, mcp = true, skills = true } = params ?? {}
      if (op === 'list') return scanAgents(ctx)
      if (op === 'setup') {
        const ids = id ? [id] : scanAgents(ctx).agents.filter(agent => agent.detected).map(agent => agent.id)
        const results = ids.map(each => setupAgent(ctx, each, { mcp: mcp !== false, skills: skills !== false }))
        let shared
        if (skills !== false) { try { shared = setupShared(ctx) } catch (error) { shared = { error: error.message } } }
        return { ...scanAgents(ctx), results, ...(shared?.error ? { sharedError: shared.error } : {}) }
      }
      if (op === 'remove') return removeAgent(ctx, id)
      throw new Error(`unexpected op ${op}`)
    }

    const ob = createAgentOnboarding({ agentsOperation: realAgentsOperation, stateFile })

    const before = await ob.getStatus()
    assert.equal(byId(before, 'claude-code').state, 'none')
    assert.equal(byId(before, 'codex').state, 'none')
    assert.equal(byId(before, 'cursor').state, 'foreign')
    assert.equal(byId(before, 'cursor').mcp.state, 'foreign')
    assert.ok(before.agents.every(agent => !('config' in agent)), 'manual 状态附带的 config 也不外泄')

    // 1. 自动接入：claude-code（JSON）与 codex（TOML）被接入，cursor（foreign）绝不动
    const auto = await ob.autoSetupNewAgents()
    assert.deepEqual([...auto.setup].sort(), ['claude-code', 'codex'])
    assert.deepEqual(auto.failed, [])

    const claudeJson = JSON.parse(readFileSync(join(tmpHome, '.claude.json'), 'utf8'))
    assert.equal(claudeJson.numStartups, 7)
    assert.deepEqual(claudeJson.mcpServers.existing, { type: 'stdio', command: 'node', args: ['existing.mjs'] })
    assert.deepEqual(claudeJson.mcpServers.linxiq, { type: 'stdio', command: process.execPath, args: [scriptPath, 'mcp'] })
    const backup = JSON.parse(readFileSync(join(tmpHome, '.claude.json.linxiq-backup'), 'utf8'))
    assert.equal(backup.mcpServers.linxiq, undefined)

    const codexToml = readFileSync(join(tmpHome, '.codex/config.toml'), 'utf8')
    assert.match(codexToml, /\[mcp_servers\.linxiq\]/)
    assert.match(codexToml, /tool_timeout_sec = 3300/)
    assert.match(codexToml, /\[mcp_servers\.other\]\ncommand = "node"/)
    assert.match(codexToml, /model = "test-model"/)
    assert.equal(readFileSync(join(tmpHome, '.codex/config.toml.linxiq-backup'), 'utf8'), codexInitial)

    assert.equal(JSON.parse(readFileSync(join(tmpHome, '.claude/skills/linxiq/.linxiq.json'), 'utf8')).by, 'linxiq')
    assert.equal(readFileSync(join(tmpHome, '.cursor/mcp.json'), 'utf8'), cursorForeign, 'foreign 的 mcp.json 一字节未动')

    const after = await ob.getStatus()
    assert.equal(byId(after, 'claude-code').state, 'ready')
    assert.equal(byId(after, 'codex').state, 'ready')
    assert.equal(byId(after, 'cursor').state, 'foreign')

    // 2. mcpOnly / skillsOnly 在真实 agent-setup 上的效果
    const mcpOnly = await ob.action({ op: 'setup', agents: ['cursor-not-detected-x'], mcpOnly: true })
    assert.equal(mcpOnly.ok, true)
    assert.equal(mcpOnly.failed.length, 1, '未知 id 报错记入 failed 而不让整个 action 崩掉')

    await ob.action({ op: 'remove', agents: ['codex'] })
    const skillsOnly = await ob.action({ op: 'setup', agents: ['codex'], skillsOnly: true })
    assert.equal(byId(skillsOnly, 'codex').mcp.state, 'missing')
    assert.deepEqual(byId(skillsOnly, 'codex').lacks, ['mcp'])
    assert.ok(!JSON.parse(readFileSync(stateFile, 'utf8')).removedIds.includes('codex'), '显式重新接入后移出 removedIds')

    // 3. action remove：只移除灵栖写入的条目，foreign 不动，removedIds 持久化并阻止自动重装
    const removed = await ob.action({ op: 'remove', agents: ['claude-code'] })
    assert.deepEqual(removed.removed, ['claude-code'])
    const claudeAfterRemove = JSON.parse(readFileSync(join(tmpHome, '.claude.json'), 'utf8'))
    assert.equal(claudeAfterRemove.mcpServers.linxiq, undefined)
    assert.deepEqual(claudeAfterRemove.mcpServers.existing, { type: 'stdio', command: 'node', args: ['existing.mjs'] })
    assert.equal(existsSync(join(tmpHome, '.claude/skills/linxiq')), false)

    await ob.action({ op: 'remove', agents: ['cursor'] })
    assert.equal(readFileSync(join(tmpHome, '.cursor/mcp.json'), 'utf8'), cursorForeign, 'remove 也不删 foreign 的 linxiq 条目')

    const persisted = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert.ok(persisted.removedIds.includes('claude-code'))

    const again = await ob.autoSetupNewAgents({ force: true })
    assert.ok(!again.setup.includes('claude-code'))
    assert.equal(scanAgents(ctx).agents.find(a => a.id === 'claude-code').mcp.state, 'missing')
  })
})
