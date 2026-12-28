import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { agentContext, manualConfig, nativeMcp, refreshSkills, removeAgent, scanAgents, setupAgent, setupShared } from '../products/linxiq-computer/agent-setup.js'
import { agentFromClient, agentLabel, agentSlug } from '../products/linxiq-computer/agent-names.js'

const skillSource = fileURLToPath(new URL('../products/linxiq-computer/agent-skill/linxiq', import.meta.url))

function home(t) {
  const dir = mkdtempSync(join(tmpdir(), 'linxiq-agents-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const put = (path, text) => { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), text) }
  put('.claude.json', JSON.stringify({ numStartups: 7, mcpServers: { tripo: { type: 'http', url: 'https://example.test/mcp' } }, projects: { '/x': {} } }, null, 2))
  put('.codex/config.toml', [
    'model = "gpt-5"', '', '[mcp_servers.node_repl]', 'command = "node"', 'args = ["repl.mjs"]', '',
    '[mcp_servers.linxiq]', 'command = "/opt/homebrew/bin/node"', 'args = ["/Users/me/.linxiq-agent/linxiq/linxiq.mjs", "mcp", "--as", "codex"]', '',
    '[mcp_servers.linxiq.env]', '', '[mcp_servers.computer-use]', 'command = "cu"', ''].join('\n'))
  mkdirSync(join(dir, '.cursor'), { recursive: true })
  put('.gemini/config/mcp_config.json', JSON.stringify({ mcpServers: { 'auto-widgets': { command: 'aw' } } }))
  mkdirSync(join(dir, '.gemini/antigravity'), { recursive: true })
  mkdirSync(join(dir, '.workbuddy'), { recursive: true })
  return dir
}

const contextFor = dir => agentContext({ home: dir, platform: 'darwin', env: {}, execPath: '/Apps/linxiq/node', script: '/Apps/linxiq/linxiq.mjs', skillSource })

test('the Agents found, and linxiq in each: an older install is stale, an Agent without known MCP settings is manual', t => {
  const dir = home(t), scan = scanAgents(contextFor(dir))
  const row = id => scan.agents.find(agent => agent.id === id)
  assert.deepEqual(scan.agents.filter(agent => agent.detected).map(agent => agent.id), ['claude-code', 'codex', 'cursor', 'antigravity', 'workbuddy'])
  assert.equal(row('claude-code').mcp.state, 'missing')
  assert.equal(row('codex').mcp.state, 'stale')
  assert.equal(row('workbuddy').mcp.state, 'manual')
  assert.equal(scan.shared.state, 'missing')
  assert.deepEqual(manualConfig(contextFor(dir)).mcpServers.linxiq, { command: '/Apps/linxiq/node', args: ['/Apps/linxiq/linxiq.mjs', 'mcp'] })
})

test('setup writes only linxiq\'s MCP server and skill, keeps everything else, backs up once and is idempotent', t => {
  const dir = home(t), ctx = contextFor(dir)
  for (const id of ['claude-code', 'codex', 'cursor', 'antigravity', 'workbuddy']) assert.deepEqual(setupAgent(ctx, id).problems, [], id)
  setupShared(ctx)

  const claude = JSON.parse(readFileSync(join(dir, '.claude.json'), 'utf8'))
  assert.equal(claude.numStartups, 7)
  assert.deepEqual(claude.projects, { '/x': {} })
  assert.deepEqual(claude.mcpServers.tripo, { type: 'http', url: 'https://example.test/mcp' })
  assert.deepEqual(claude.mcpServers.linxiq, { type: 'stdio', command: '/Apps/linxiq/node', args: ['/Apps/linxiq/linxiq.mjs', 'mcp'] })
  assert.ok(existsSync(join(dir, '.claude.json.linxiq-backup')))

  const toml = readFileSync(join(dir, '.codex/config.toml'), 'utf8')
  assert.equal(toml.match(/\[mcp_servers\.linxiq\]/g).length, 1)
  assert.doesNotMatch(toml, /mcp_servers\.linxiq\.env|\.linxiq-agent/)
  assert.match(toml, /\[mcp_servers\.node_repl\]\ncommand = "node"/)
  assert.match(toml, /\[mcp_servers\.computer-use\]\ncommand = "cu"/)
  assert.match(toml, /\[mcp_servers\.linxiq\]\ncommand = "\/Apps\/linxiq\/node"\nargs = \["\/Apps\/linxiq\/linxiq\.mjs","mcp"\]\ntool_timeout_sec = 3300\n/)
  assert.match(readFileSync(join(dir, '.codex/config.toml.linxiq-backup'), 'utf8'), /\.linxiq-agent/)

  const antigravity = JSON.parse(readFileSync(join(dir, '.gemini/config/mcp_config.json'), 'utf8'))
  assert.deepEqual(Object.keys(antigravity.mcpServers), ['auto-widgets', 'linxiq'])
  assert.ok(existsSync(join(dir, '.cursor/mcp.json')))
  for (const skill of ['.claude/skills/linxiq', '.agents/skills/linxiq', '.cursor/skills/linxiq', '.gemini/config/skills/linxiq', '.workbuddy/skills/linxiq']) {
    assert.ok(existsSync(join(dir, skill, 'SKILL.md')), skill)
    assert.equal(JSON.parse(readFileSync(join(dir, skill, '.linxiq.json'), 'utf8')).by, 'linxiq')
  }

  const before = readFileSync(join(dir, '.claude.json'), 'utf8')
  const again = scanAgents(ctx)
  // WorkBuddy's settings are not known: it has the skill, and the person gives it the MCP server.
  assert.deepEqual(again.agents.filter(agent => agent.detected).map(agent => [agent.id, agent.state, agent.lacks.join()]).filter(([, state]) => state !== 'ready'), [['workbuddy', 'partial', 'mcp']])
  const byHand = again.agents.find(agent => agent.id === 'workbuddy')
  assert.deepEqual(Object.keys(byHand.config), ['linxiq']); assert.ok(byHand.config.linxiq.args.includes('mcp'))
  assert.deepEqual(byHand.config.linxiq, { command: '/Apps/linxiq/node', args: ['/Apps/linxiq/linxiq.mjs', 'mcp'] })
  assert.ok(!byHand.config.linxiq.args.includes('--as'))
  assert.equal(scanAgents({ ...ctx, connected: id => id === 'workbuddy' }).agents.find(agent => agent.id === 'workbuddy').state, 'ready', 'it has signed in here: it has the server')
  setupAgent(ctx, 'claude-code')
  assert.equal(readFileSync(join(dir, '.claude.json'), 'utf8'), before)
})

test('an Agent is set up with the MCP server and the skill: with one of them it says what it lacks', t => {
  const dir = home(t), ctx = contextFor(dir), of = id => scanAgents(ctx).agents.find(agent => agent.id === id)
  assert.deepEqual([of('cursor').state, of('cursor').lacks], ['none', ['mcp', 'skill']])
  setupAgent(ctx, 'cursor', { skills: false })
  assert.deepEqual([of('cursor').state, of('cursor').lacks, of('cursor').ready], ['partial', ['skill'], false])
  assert.equal(setupAgent(ctx, 'cursor').state, 'ready')
  setupAgent(ctx, 'claude-code', { mcp: false })
  assert.deepEqual([of('claude-code').state, of('claude-code').lacks], ['partial', ['mcp']])
  // The shared folder's skill is there for others, and is no beginning of setting up one that reads it too.
  setupShared(ctx)
  assert.deepEqual([of('antigravity').state, of('antigravity').lacks], ['none', ['mcp', 'skill']])
  rmSync(join(dir, '.cursor/skills/linxiq'), { recursive: true })
  writeFileSync(join(dir, '.cursor/mcp.json'), JSON.stringify({ mcpServers: { linxiq: { command: 'something-else' } } }))
  assert.equal(of('cursor').state, 'foreign')
})

test('a folder or server named linxiq that is not linxiq\'s stays; an unreadable file is reported, not replaced', t => {
  const dir = home(t), ctx = contextFor(dir)
  mkdirSync(join(dir, '.cursor/skills/linxiq'), { recursive: true })
  writeFileSync(join(dir, '.cursor/skills/linxiq/SKILL.md'), 'mine')
  writeFileSync(join(dir, '.cursor/mcp.json'), JSON.stringify({ mcpServers: { linxiq: { command: 'something-else' } } }))
  const cursor = setupAgent(ctx, 'cursor')
  assert.equal(cursor.problems.length, 2)
  assert.equal(readFileSync(join(dir, '.cursor/skills/linxiq/SKILL.md'), 'utf8'), 'mine')
  assert.equal(JSON.parse(readFileSync(join(dir, '.cursor/mcp.json'), 'utf8')).mcpServers.linxiq.command, 'something-else')
  writeFileSync(join(dir, '.gemini/config/mcp_config.json'), '{ not json')
  const antigravity = setupAgent(ctx, 'antigravity', { skills: false })
  assert.equal(antigravity.mcp.state, 'invalid')
  assert.match(antigravity.problems[0], /手动添加/)
  assert.equal(readFileSync(join(dir, '.gemini/config/mcp_config.json'), 'utf8'), '{ not json')
})

test('remove takes linxiq out again (the shared skill stays); an older skill copy is refreshed, only linxiq\'s', t => {
  const dir = home(t), ctx = contextFor(dir)
  setupAgent(ctx, 'codex'); setupAgent(ctx, 'claude-code'); setupShared(ctx)
  const marker = join(dir, '.claude/skills/linxiq/.linxiq.json')
  writeFileSync(marker, JSON.stringify({ by: 'linxiq', digest: 'old' }))
  assert.equal(scanAgents(ctx).agents.find(agent => agent.id === 'claude-code').stale, true)
  assert.deepEqual(refreshSkills(ctx), [join(dir, '.claude/skills/linxiq')])
  assert.equal(scanAgents(ctx).agents.find(agent => agent.id === 'claude-code').ready, true)

  removeAgent(ctx, 'claude-code')
  removeAgent(ctx, 'codex')
  assert.equal(JSON.parse(readFileSync(join(dir, '.claude.json'), 'utf8')).mcpServers.linxiq, undefined)
  assert.ok(!existsSync(join(dir, '.claude/skills/linxiq')))
  assert.doesNotMatch(readFileSync(join(dir, '.codex/config.toml'), 'utf8'), /mcp_servers\.linxiq/)
  assert.match(readFileSync(join(dir, '.codex/config.toml'), 'utf8'), /\[mcp_servers\.computer-use\]/)
  assert.ok(existsSync(join(dir, '.agents/skills/linxiq/SKILL.md')), 'the shared skill stays')
})

test('an Agent is named after its MCP clientInfo; known Agents keep the sign-ins they have', () => {
  assert.deepEqual(agentFromClient({ name: 'claude-code', version: '2.1' }), { name: 'claude-code', label: 'Claude Code' })
  assert.deepEqual(agentFromClient({ name: 'codex-mcp-client' }), { name: 'codex', label: 'Codex' })
  assert.deepEqual(agentFromClient({ name: 'cursor-vscode' }), { name: 'cursor', label: 'Cursor' })
  assert.deepEqual(agentFromClient({ name: 'Visual Studio Code' }), { name: 'vscode', label: 'VS Code' })
  assert.deepEqual(agentFromClient({ name: 'claude-ai' }), { name: 'claude', label: 'Claude' })
  assert.deepEqual(agentFromClient({ name: 'Some New Agent!', title: 'Some New Agent' }), { name: 'some-new-agent', label: 'Some New Agent' })
  assert.deepEqual(agentFromClient({ name: '小助手' }), { name: 'agent', label: '小助手' })
  assert.deepEqual(agentFromClient(undefined), { name: 'agent', label: 'Agent' })
  assert.equal(agentSlug('x'.repeat(40)), 'x'.repeat(32))
  assert.equal(agentLabel('antigravity'), 'Antigravity')
  assert.equal(agentLabel('test-agent'), 'test-agent')
})

test('even where linxiq-mcp exists, every Agent uses the sole stdio gateway without a legacy identity flag', t => {
  const dir = mkdtempSync(join(tmpdir(), 'linxiq-native-mcp-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const windows = join(dir, 'linxiq'), mac = join(dir, 'linxiq.app', 'Contents')
  for (const folder of [windows, join(mac, 'Resources'), join(mac, 'MacOS'), join(dir, '.codex')]) mkdirSync(folder, { recursive: true })
  const script = join(windows, 'linxiq.mjs'), program = join(windows, 'linxiq-mcp.exe')
  assert.equal(nativeMcp(script, 'win32'), undefined)
  assert.equal(nativeMcp(script, 'linux'), undefined)
  const context = () => agentContext({ home: dir, platform: 'win32', env: { APPDATA: dir }, execPath: join(windows, 'node', 'node.exe'), script, skillSource })
  setupAgent(context(), 'codex', { skills: false })
  const config = () => readFileSync(join(dir, '.codex', 'config.toml'), 'utf8')
  assert.match(config(), /"mcp"\]/)
  assert.doesNotMatch(config(), /--as/)
  writeFileSync(program, '')
  assert.equal(scanAgents(context()).agents.find(agent => agent.id === 'codex').mcp.state, 'ours')
  setupAgent(context(), 'codex', { skills: false })
  assert.ok(config().includes(`command = ${JSON.stringify(join(windows, 'node', 'node.exe'))}`))
  assert.match(config(), /args = \[".*linxiq\.mjs","mcp"\]/)
  assert.doesNotMatch(config(), /--as/)
  writeFileSync(join(mac, 'MacOS', 'linxiq-mcp'), '')
  assert.equal(nativeMcp(join(mac, 'Resources', 'linxiq.mjs'), 'darwin'), join(mac, 'MacOS', 'linxiq-mcp'))
})
