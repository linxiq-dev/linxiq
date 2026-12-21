import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AGENTS, inspectAgents, installedAgents } from '../products/linxiq-computer/agent-runtime/catalog.js'
import { createAgentRuntime } from '../products/linxiq-computer/agent-runtime/client.js'
import { createKeeper } from '../products/linxiq-computer/agent-runtime/keeper.js'
import { createAgentsPage } from '../products/linxiq-computer/agents-window.js'
import { createAcpRunExecutor } from '../products/linxiq-computer/company-run-acp.js'
import { diskTool, openTaskDisk, taskDiskRequest } from '../products/linxiq-computer/company/run-disk.js'
import { pluginStorage, resolveAccountFolder } from '../products/linxiq-computer/plugins/paths.js'
import { createPluginStore, signPlugin } from '../products/linxiq-computer/plugins/runner.js'

const CURRENT_PLATFORM = `${process.platform}-${process.arch}`

function makeMusePackage(root, { version = '1.3.0', includeAcp = true, acpBody } = {}) {
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'plugin.json'), JSON.stringify({
    manifestVersion: 2,
    id: 'muse',
    version,
    title: 'Muse',
    runtime: 'node',
    entry: 'plugin.mjs',
    platforms: [CURRENT_PLATFORM],
    settings: true,
    tools: [{ name: 'muse_status', scope: 'muse.read', effect: 'read' }],
    events: [],
  }, null, 2))
  writeFileSync(join(root, 'plugin.mjs'), 'export default {}\n')
  if (includeAcp) {
    mkdirSync(join(root, 'acp', 'bin'), { recursive: true })
    writeFileSync(join(root, 'acp', 'bin', 'muse-acp.mjs'), acpBody ?? `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'muse-acp', version: ${JSON.stringify(version)} }, agentCapabilities: {} } }) + '\\n')
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-1', modes: { currentModeId: 'auto-l1', availableModes: [{ id: 'read-only', name: 'r' }, { id: 'auto-l1', name: 'a' }] } } }) + '\\n')
  } else if (msg.method === 'session/set_mode') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n')
  } else if (msg.method === 'session/prompt') {
    const reply = 'plugin-v' + ${JSON.stringify(version)} + '|home=' + (process.env.LINXIQ_PLUGIN_HOME || '')
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } }) + '\\n')
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n')
  }
})
`)
  }
}

function setupSignedMusePlugin(t, { version = '1.3.0', enabled = true, includeAcp = true, accounts = [{ id: 'muse-01', enabled: true, loginState: 'logged_in' }] } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'lx-muse-plugin-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const linxiqHome = join(base, 'linxiq-home')
  const userHome = join(base, 'user-home')
  const pkgSrc = join(base, 'src-' + version)
  mkdirSync(linxiqHome, { recursive: true })
  mkdirSync(userHome, { recursive: true })

  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' })
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  const keyId = 'linxiq-test-key-1'
  const scope = createHash('sha256').update(JSON.stringify(['https://test.linxiq.cn', 'tester@example.com', 'dev-1'])).digest('hex')
  const accountDir = resolveAccountFolder(linxiqHome, scope)
  mkdirSync(accountDir, { recursive: true })

  makeMusePackage(pkgSrc, { version, includeAcp })
  signPlugin(pkgSrc, keyId, privPem)

  const store = createPluginStore({ directory: join(accountDir, 'installed'), trustedKeys: { [keyId]: pubPem } })
  store.install(pkgSrc)
  const verified = store.resolve('muse')

  const policy = {
    trustedKeys: { [keyId]: pubPem },
    configs: {},
    bindings: {},
    targets: [],
    rules: [],
    writers: [],
    enabled: enabled ? ['muse'] : [],
  }
  writeFileSync(join(accountDir, 'policy.json'), JSON.stringify(policy, null, 2))

  const storage = pluginStorage(accountDir, 'muse', verified)
  mkdirSync(storage.home, { recursive: true })
  if (accounts !== null) {
    writeFileSync(join(storage.home, 'muse-state.json'), JSON.stringify({ version: 4, accounts }, null, 2))
  }

  return { base, linxiqHome, userHome, scope, accountDir, keyId, pubPem, privPem, store, verified, storage }
}

test('discovers verified enabled Muse plugin without PATH and launches via bundled Node with LINXIQ_PLUGIN_HOME', async t => {
  const envFixture = setupSignedMusePlugin(t, { version: '1.3.0' })
  const muse = AGENTS.find(a => a.id === 'muse')
  const { installed, diagnostics } = inspectAgents({
    agents: [muse],
    env: { PATH: '' },
    home: envFixture.userHome,
    linxiqHome: envFixture.linxiqHome,
    pluginScope: envFixture.scope,
    builtinKeys: { [envFixture.keyId]: envFixture.pubPem },
  })
  assert.equal(installed.length, 1)
  assert.equal(installed[0].source, 'plugin')
  assert.equal(installed[0].pluginVersion, '1.3.0')
  assert.equal(installed[0].command, process.execPath)
  assert.equal(installed[0].args.length, 1)
  assert.match(installed[0].args[0].replaceAll('\\', '/'), /\/acp\/bin\/muse-acp\.mjs$/)
  assert.equal(installed[0].extraEnv.LINXIQ_PLUGIN_HOME, envFixture.storage.home)
  assert.equal(diagnostics[0].ready, true)

  // Launch through createKeeper using bundled Node (zero PATH / npm link).
  const workDir = join(envFixture.base, 'work')
  mkdirSync(workDir, { recursive: true })
  const keeper = createKeeper({
    home: envFixture.linxiqHome,
    version: 'test',
    builtinKeys: { [envFixture.keyId]: envFixture.pubPem },
    environment: async () => ({ PATH: '', HOME: envFixture.userHome, USERPROFILE: envFixture.userHome }),
    adapter: async () => { throw new Error('no adapter needed') },
  })
  t.after(() => keeper.close())

  const listed = await keeper.handle('agents', { pluginScope: envFixture.scope })
  // The keeper also discovers app bundles and well-known install paths on a real desktop.
  const muses = listed.agents.filter(a => a.id === 'muse')
  assert.equal(muses.length, 1)
  assert.equal(muses[0].source, 'plugin')
  assert.equal(muses[0].pluginVersion, '1.3.0')

  const started = await keeper.handle('start', {
    agent: 'muse',
    cwd: workDir,
    task: 'hello muse',
    access: 'full',
    pluginScope: envFixture.scope,
  })
  const waited = await keeper.handle('wait', { session: started.session.id, waitMs: 10_000 })
  assert.equal(waited.session.state, 'idle')
  assert.match(waited.session.last.reply, /plugin-v1\.3\.0/)
  assert.ok(waited.session.last.reply.includes(envFixture.storage.home))
  await keeper.handle('close', { session: started.session.id })

  // Plugin upgrade (1.3.0 -> 1.3.1) switches dynamically on next agents() & start().
  const pkg131 = join(envFixture.base, 'src-1.3.1')
  makeMusePackage(pkg131, { version: '1.3.1' })
  signPlugin(pkg131, envFixture.keyId, envFixture.privPem)
  envFixture.store.install(pkg131)

  const upgradedList = await keeper.handle('agents', { pluginScope: envFixture.scope })
  assert.deepEqual(upgradedList.agents.filter(a => a.id === 'muse').map(a => a.pluginVersion), ['1.3.1'])

  const started2 = await keeper.handle('start', {
    agent: 'muse',
    cwd: workDir,
    task: 'hello upgraded muse',
    access: 'full',
    pluginScope: envFixture.scope,
  })
  const waited2 = await keeper.handle('wait', { session: started2.session.id, waitMs: 10_000 })
  assert.match(waited2.session.last.reply, /plugin-v1\.3\.1/)
  await keeper.handle('close', { session: started2.session.id })
})

test('handles disabled, uninstalled, tampered signature, old version, unconfigured account, and standalone PATH fallback', async t => {
  const muse = AGENTS.find(a => a.id === 'muse')

  // 1. Disabled plugin -> refused with actionable Chinese message
  const disabledFx = setupSignedMusePlugin(t, { enabled: false })
  const disabledRes = inspectAgents({
    agents: [muse], env: { PATH: '' }, home: disabledFx.userHome,
    linxiqHome: disabledFx.linxiqHome, pluginScope: disabledFx.scope,
  })
  assert.equal(disabledRes.installed.length, 0)
  assert.equal(disabledRes.diagnostics[0].pluginState, 'disabled')
  assert.match(disabledRes.diagnostics[0].reason, /停用.*插件中心/)

  // Standalone PATH installation stays compatible even when plugin is disabled or uninstalled
  const binDir = join(disabledFx.base, 'standalone-bin')
  mkdirSync(binDir, { recursive: true })
  const exe = join(binDir, process.platform === 'win32' ? 'muse-acp.cmd' : 'muse-acp')
  writeFileSync(exe, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 })
  const fallback = installedAgents({
    agents: [muse], env: { PATH: binDir }, home: disabledFx.userHome,
    linxiqHome: disabledFx.linxiqHome, pluginScope: disabledFx.scope,
  })
  assert.equal(fallback.length, 1)
  assert.equal(fallback[0].source, 'standalone')
  assert.equal(fallback[0].command, exe)

  // 2. Tampered file inside installed revision -> integrity failure refused
  const tamperedFx = setupSignedMusePlugin(t, { enabled: true })
  writeFileSync(join(tamperedFx.verified.root, 'acp', 'bin', 'muse-acp.mjs'), 'console.log("tampered")\n')
  const tamperedRes = inspectAgents({
    agents: [muse], env: { PATH: '' }, home: tamperedFx.userHome,
    linxiqHome: tamperedFx.linxiqHome, pluginScope: tamperedFx.scope,
  })
  assert.equal(tamperedRes.installed.length, 0)
  assert.equal(tamperedRes.diagnostics[0].pluginState, 'integrity_failed')
  assert.match(tamperedRes.diagnostics[0].reason, /完整性校验/)

  // 3. Old plugin without acp/bin/muse-acp.mjs -> actionable upgrade message
  const oldFx = setupSignedMusePlugin(t, { version: '1.2.0', includeAcp: false })
  const oldRes = inspectAgents({
    agents: [muse], env: { PATH: '' }, home: oldFx.userHome,
    linxiqHome: oldFx.linxiqHome, pluginScope: oldFx.scope,
  })
  assert.equal(oldRes.installed.length, 0)
  assert.equal(oldRes.diagnostics[0].pluginState, 'upgrade_required')
  assert.match(oldRes.diagnostics[0].reason, /升级至 1\.3\.0/)

  // 4. Account unconfigured -> discovered in diagnostics with actionable Chinese error, blocked from start
  const noAccFx = setupSignedMusePlugin(t, { accounts: [] })
  const keeper = createKeeper({
    home: noAccFx.linxiqHome,
    version: 'test',
    environment: async () => ({ PATH: '', HOME: noAccFx.userHome, USERPROFILE: noAccFx.userHome }),
    adapter: async () => '',
  })
  t.after(() => keeper.close())
  const listed = await keeper.handle('agents', { pluginScope: noAccFx.scope })
  assert.equal(listed.agents.some(a => a.id === 'muse'), false)
  assert.equal(listed.diagnostics[0].pluginState, 'account_unconfigured')
  assert.match(listed.diagnostics[0].reason, /尚未配置可用账号/)
  await assert.rejects(
    keeper.handle('start', { agent: 'muse', cwd: noAccFx.base, task: 'hi', pluginScope: noAccFx.scope }),
    err => err.code === 'AGENT_ACCOUNT_UNCONFIGURED' && /尚未配置可用账号/.test(err.message),
  )

  // 5. Account needs login -> actionable Chinese login hint
  const loginFx = setupSignedMusePlugin(t, { accounts: [{ id: 'muse-02', enabled: true, loginState: 'needs_login' }] })
  const loginRes = inspectAgents({
    agents: [muse], env: { PATH: '' }, home: loginFx.userHome,
    linxiqHome: loginFx.linxiqHome, pluginScope: loginFx.scope,
  })
  assert.equal(loginRes.installed[0].ready, false)
  assert.equal(loginRes.diagnostics[0].pluginState, 'account_needs_login')
  assert.match(loginRes.diagnostics[0].reason, /尚未登录|已过期/)
})

test('never bypasses user permission limit and surfaces actionable Chinese guidance in Agent 接入 & company-run-acp', async () => {
  const seen = []
  const runtime = createAgentRuntime({
    home: () => tmpdir(),
    version: 'test',
    limit: () => 'read',
    pluginContext: () => ({ pluginScope: 'b'.repeat(64) }),
    ask: async (_home, action, params) => {
      seen.push({ action, params })
      if (action === 'agents') {
        return {
          agents: [{ id: 'muse', name: 'Muse', source: 'plugin', pluginVersion: '1.3.0' }],
          diagnostics: [{ id: 'muse', name: 'Muse', available: true, ready: true, source: 'plugin', pluginState: 'ready', pluginVersion: '1.3.0' }],
        }
      }
      return { session: { id: 's1', state: 'idle' } }
    },
  })
  // Caller-supplied spoofed pluginScope must be overridden by host pluginContext
  const listed = await runtime.company({ action: 'agents', pluginScope: '0'.repeat(64) })
  assert.equal(seen[0].params.pluginScope, 'b'.repeat(64))
  assert.equal(listed.limit, 'read')
  assert.equal(listed.agents[0].full, false)

  await assert.rejects(
    runtime.company({ action: 'start', agent: 'muse', cwd: tmpdir(), task: 'do work', access: 'full', requestId: 'company-run:' + 'a'.repeat(64) }),
    err => err.code === 'ACCESS_LIMIT' && /不会绕过你的权限设置/.test(err.message),
  )

  // company-run-acp refuses full access when limit is read with actionable Chinese message
  const executor = createAcpRunExecutor({
    deviceId: 'dev-1',
    runtime: (req, sig) => runtime.company(req, sig),
  })
  await assert.rejects(
    executor.start(
      { fence: 'f1', targetDeviceId: 'dev-1', expectedDeviceId: 'dev-1', inode: '0:0', scope: { agent: 'muse', cwd: tmpdir(), access: 'full' } },
      { task: { id: 'LX-1', title: 't', number: 1 }, prompt: 'p', limits: { ms: 60_000, steps: 10 } },
    ),
    /权限上限|不会自动绕过权限设置/,
  )

  // Agent 接入 page renders plugin-backed Muse row with permission limit explanation
  let pageState
  const page = createAgentsPage({
    agents: async () => ({ agents: [], shared: {} }),
    jev: async () => ({}),
    command: () => 'linxiq',
    listPrograms: async () => listed,
  }).open(msg => { pageState = msg })
  await page.refresh()
  const museRow = pageState.agents.find(a => a.id === 'muse')
  assert.equal(museRow.plugin, true)
  assert.equal(museRow.state, 'ready')
  const museDispatch = pageState.dispatch.find(d => d.id === 'muse')
  assert.equal(museDispatch.full, false)
  assert.match(museDispatch.reason, /权限上限/)
  runtime.close()
})

test('company/run-disk.js enforces write permissions, 100 MiB cap, and idempotent direct_commit IDs', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lx-run-disk-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const st = (await import('node:fs/promises')).stat
  const rp = await (await import('node:fs/promises')).realpath(dir)
  const info = await st(rp, { bigint: true })
  const inode = `${info.dev}:${info.ino}`

  const sent = []
  const writeDisk = openTaskDisk(
    { scope: { cwd: rp, access: 'full' }, inode },
    async body => { sent.push(body); return { ok: true, path: '交付/项目A/LX-1/out.bin', state: 'done' } },
    false,
  )
  const claimed = await taskDiskRequest({ credential: writeDisk.start, claim: true })
  assert.equal(claimed.upload, true)

  const ac = new AbortController()
  await diskTool(claimed, taskDiskRequest, { action: 'direct_grant', area: '交付' }, ac.signal)
  assert.equal(sent[0].action, 'disk.direct.grant')

  // > 100 MiB is rejected locally before hitting host
  await assert.rejects(
    diskTool(claimed, taskDiskRequest, {
      action: 'direct_commit', area: '交付', name: 'huge.bin',
      size: 100 * 1024 * 1024 + 1, sha256: 'a'.repeat(64),
      stagedKey: '_direct/r1/' + 'b'.repeat(40), receipt: 'gwr.abc.def',
    }, ac.signal),
    /100 MiB/,
  )

  // Identical direct_commit calls derive identical idempotent request IDs
  const commitArgs = {
    action: 'direct_commit', area: '交付', name: 'out.bin',
    size: 1024, sha256: 'a'.repeat(64),
    stagedKey: '_direct/r1/' + 'b'.repeat(40), receipt: 'gwr.abc.def',
  }
  await diskTool(claimed, taskDiskRequest, commitArgs, ac.signal)
  await diskTool(claimed, taskDiskRequest, commitArgs, ac.signal)
  assert.equal(sent[1].action, 'disk.direct.commit')
  assert.equal(sent[1].id, sent[2].id)

  // Read-only run cannot call direct_grant / direct_commit / direct_abort
  const roDisk = openTaskDisk({ scope: { cwd: rp, access: 'read' }, inode }, async () => ({ ok: true }), false)
  const roClaim = await taskDiskRequest({ credential: roDisk.start, claim: true })
  assert.equal(roClaim.upload, false)
  await assert.rejects(
    diskTool(roClaim, taskDiskRequest, { action: 'direct_grant', area: '交付' }, ac.signal),
    /尚未获准/,
  )
  writeDisk.close()
  roDisk.close()
})
