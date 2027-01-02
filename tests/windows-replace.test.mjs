// A Windows update under a running Agent (products/linxiq-computer/windows/replace.nsh): a small installer of the same
// macros, in a folder of its own with a service name that does not exist. It needs Windows, NSIS (MAKENSIS or on the
// PATH) and a linxiq-mcp.exe: the one built here, or LINXIQ_TEST_MCP (an installed one: what an update meets).
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, isAbsolute } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const mcp = process.env.LINXIQ_TEST_MCP || join(root, 'products/linxiq-computer/mcp/target/release/linxiq-mcp.exe')
const makensis = process.platform === 'win32' && (process.env.MAKENSIS || (() => { try { return execFileSync('where.exe', ['makensis'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/)[0] } catch { return '' } })())
const skip = process.platform !== 'win32' ? 'Windows only' : !makensis ? 'needs NSIS' : !existsSync(mcp) ? 'needs linxiq-mcp.exe' : false

const program = version => `
import { createInterface } from 'node:readline'
const option = name => process.argv[process.argv.indexOf(name) + 1]
async function session({ input, output }) {
  let client = 'nobody'
  for await (const line of createInterface({ input })) {
    const { id, method, params } = JSON.parse(line)
    if (method === 'initialize') client = params.clientInfo.name
    if (id !== undefined && method !== 'wait') output.write(JSON.stringify({ jsonrpc: '2.0', id, result: { client, version: '${version}', node: process.execPath } }) + '\\n')
  }
}
const { runMcpHub } = await import(${JSON.stringify(new URL('../products/linxiq-computer/mcp-hub.js', import.meta.url).href)})
await runMcpHub({ home: process.env.LINXIQ_HOME, key: option('--key'), version: '${version}', idleMs: 400, session })
process.exit(0)
`
// As long between the programs and Node as a real update takes: a linxiq-mcp looks for a new process after 4 seconds.
const installer = `Unicode true
Name "replace"
OutFile "\${OUTFILE}"
InstallDir "\${DIR}"
RequestExecutionLevel user
SetCompress off
!define HOME "\${TESTHOME}"
!define SERVICE "\${TESTSERVICE}"
!include "\${REPLACE}"
Section
  !insertmacro SetLinxiqAside
  !insertmacro StopLinxiq $R8
  SetOutPath "$INSTDIR"
  !insertmacro NewAgentProgram
  File "\${STAGE}\\linxiq.mjs"
  Sleep 10000
  !insertmacro NewNode
  WriteUninstaller "$INSTDIR\\uninstall.exe"
SectionEnd
Section "Uninstall"
  !insertmacro StopLinxiq ""
  RMDir /r "$INSTDIR"
SectionEnd
`

function scene(t) {
  const dir = mkdtempSync(join(tmpdir(), 'lx-replace-')), app = join(dir, 'app'), stage = join(dir, 'stage'), home = join(dir, 'home')
  // Never point the production installer macros at an installed client/service.
  for (const folder of [app, stage, home]) {
    const rel = relative(dir, folder)
    assert.ok(rel && !rel.startsWith('..') && !isAbsolute(rel), 'fixture root must be inside unique temp directory')
  }
  const service = 'LinxiqReplaceQa' + randomUUID().replaceAll('-', '')
  const exists = execFileSync('powershell.exe', ['-NoProfile','-NonInteractive','-Command', `if (Get-Service -Name '${service}' -ErrorAction SilentlyContinue) { 'present' } else { 'absent' }`], { encoding:'utf8', windowsHide:true }).trim()
  assert.equal(exists, 'absent', 'fixture service must not exist')
  for (const folder of [join(app, 'node'), join(stage, 'node'), home]) mkdirSync(folder, { recursive: true })
  for (const [folder, version] of [[app, '1'], [stage, '2']]) {
    copyFileSync(process.execPath, join(folder, 'node', 'node.exe'))
    writeFileSync(join(folder, 'node', 'LICENSE'), version)
    copyFileSync(mcp, join(folder, 'linxiq-mcp.exe'))
    writeFileSync(join(folder, 'linxiq.mjs'), program(version))
  }
  writeFileSync(join(dir, 'test.nsi'), installer)
  const setup = join(dir, 'setup.exe')
  execFileSync(makensis, ['-V2', '-INPUTCHARSET', 'UTF8', `-DOUTFILE=${setup}`, `-DDIR=${app}`, `-DSTAGE=${stage}`, `-DTESTHOME=${home}`, `-DTESTSERVICE=${service}`, `-DREPLACE=${join(root, 'products/linxiq-computer/windows/replace.nsh')}`, join(dir, 'test.nsi')], { stdio: 'inherit' })
  const children = []
  const agent = async name => {
    const child = spawn(join(app, 'linxiq-mcp.exe'), ['--as', 'codex'], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, LINXIQ_HOME: home, LINXIQ_MCP_WAIT: '30' } })
    children.push(child)
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    let id = 0
    const send = (method, params, request = true) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...(request ? { id: ++id } : {}), method, params }) + '\n')
    const next = async () => { const { value, done } = await lines.next(); return done ? { gone: true } : JSON.parse(value) }
    send('initialize', { clientInfo: { name } }); await next(); send('notifications/initialized', undefined, false)
    return { child, send, next, ask: async method => { send(method); return next() } }
  }
  t.after(async () => {
    for (const child of children) child.kill('SIGKILL')
    for (let i = 0; i < 40; i++) { try { rmSync(dir, { recursive: true, force: true }); return } catch { await new Promise(resolve => setTimeout(resolve, 250)) } }
  })
  const run = (file, ...args) => new Promise((resolve, reject) => {
    assert.ok(file === setup || file === join(app,'uninstall.exe'), 'only the fixture installer/uninstaller may run')
    const child = spawn(file, args, { stdio: 'ignore', windowsVerbatimArguments: true, windowsHide: true })
    children.push(child); child.once('error', reject).once('exit', resolve)
  })
  return { dir, app, stage, agent, run, setup }
}

test('Windows：更新时 Agent 的连接不断：正在跑的那一步说明没做完，之后接着用新版', { skip, timeout: 180_000 }, async t => {
  const { app, agent, run, setup } = scene(t)
  const one = await agent('codex'), two = await agent('codex two')
  assert.equal((await one.ask('who')).result.version, '1')
  for (const round of [1, 2]) {
    one.send('wait')
    const installed = run(setup, '/S')
    assert.match((await one.next()).error.message, /look at the result before doing it again/, `round ${round}`)
    // Asked while linxiq is being replaced: answered by the new one.
    one.send('who')
    assert.equal(await installed, 0)
    assert.equal((await one.next()).method, 'notifications/tools/list_changed')
    const { result } = await one.next()
    assert.deepEqual([result.version, result.client], ['2', 'codex'])
    assert.equal(result.node.toLowerCase(), join(app, 'node', 'node.exe').toLowerCase())
    assert.equal((await two.next()).method, 'notifications/tools/list_changed')
    assert.equal((await two.ask('who')).result.client, 'codex two')
    assert.deepEqual([one.child.exitCode, two.child.exitCode], [null, null])
    assert.equal(readFileSync(join(app, 'node', 'LICENSE'), 'utf8'), '2')
    assert.deepEqual(readdirSync(join(app, 'node')).sort(), ['LICENSE', 'node.exe'], 'nothing left of the replacing')
  }
  // The program the Agents still run is beside the new one; a new window runs the new one.
  assert.equal(readdirSync(app).filter(name => /^linxiq-mcp\.old-/.test(name)).length, 1)
  assert.equal((await (await agent('a new window')).ask('who')).result.version, '2')
  // They have gone: the next update takes the old program away.
  one.child.stdin.end(); two.child.stdin.end()
  await Promise.all([one, two].map(({ child }) => new Promise(resolve => child.exitCode === null ? child.once('exit', resolve) : resolve())))
  assert.equal(await run(setup, '/S'), 0)
  assert.equal(readdirSync(app).filter(name => /^linxiq-mcp\.old-/.test(name)).length, 1, 'only the one that the last window runs')
})

test('Windows：正在更新时新开的 Agent 窗口会等它装完，不会没有灵栖的工具', { skip: skip || (process.env.LINXIQ_TEST_MCP ? 'needs the linxiq-mcp.exe built here' : false), timeout: 120_000 }, async t => {
  const { app, agent, run, setup } = scene(t)
  const installed = run(setup, '/S')
  for (let i = 0; i < 200 && existsSync(join(app, 'node', 'node.exe')); i++) await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(existsSync(join(app, 'node', 'node.exe')), false, 'Node is out of the way')
  await new Promise(resolve => setTimeout(resolve, 3_000))
  assert.equal((await (await agent('opened meanwhile')).ask('who')).result.version, '2')
  assert.equal(await installed, 0)
})

test('Windows：卸载会结束 Agent 的连接程序，不留文件', { skip, timeout: 120_000 }, async t => {
  const { app, agent, run, setup } = scene(t)
  const one = await agent('codex')
  assert.equal(await run(setup, '/S'), 0)
  await one.next()
  // It goes on in a copy of itself after the one started here has ended.
  await run(join(app, 'uninstall.exe'), '/S')
  assert.equal((await one.next()).gone, true)
  for (let i = 0; i < 80 && existsSync(app); i++) await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(existsSync(app), false)
})
