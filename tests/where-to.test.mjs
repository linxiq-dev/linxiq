import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { linxiqCommand, whereTo, whereToTurnOn, whereToTurnOnAt } from '../products/linxiq-computer/where-to.js'
import { createProblems } from '../products/linxiq-computer/problems.js'
import { createServicesTool } from '../products/linxiq-computer/services-tool.js'
import { checkUpload } from '../products/linxiq-computer/browser-desktop.js'
import { serveLocalMcp } from '../products/linxiq-computer/local-mcp.js'

test('what the person switches on: in linxiq\'s window, or in a terminal where there is neither window nor tray', () => {
  for (const platform of ['win32', 'darwin']) {
    assert.equal(whereToTurnOn('exec', { platform }), '灵栖窗口的 设置 → 本机接入 →「允许终端」')
    assert.equal(whereToTurnOnAt('files', platform), '灵栖窗口的 设置 → 本机接入 →「允许远程读写文件」')
  }
  assert.match(whereToTurnOn('exec', { platform: 'linux', program: 'linxiq' }), /^在终端运行 linxiq control switches '\{"exec":true\}'/)
  assert.match(whereToTurnOnAt('files', 'linux'), /linxiq control switches '\{"files":true\}'.*sudo linxiq-host/)
  assert.match(whereTo('浏览器管理', 'browsers agent remove <名称>', { platform: 'linux', program: 'linxiq' }), /linxiq browsers agent remove/)
  assert.equal(linxiqCommand('/opt/linxiq/runtime/linxiq.mjs'), 'sudo linxiq-host')
  assert.equal(linxiqCommand('/home/me/.linxiq/cli/linxiq.mjs'), 'linxiq')
})

test('a Linux server is not told to look at a tray, nor to install a driver for a desktop it does not have', () => {
  assert.deepEqual(createProblems({ platform: 'linux', desktop: false, driverInstalled: () => false }).list(), [])
  const [driver] = createProblems({ platform: 'linux', desktop: true, driverInstalled: () => false }).list()
  assert.match(driver.fix, /终端里运行 linxiq drivers/)
  assert.match(createProblems({ platform: 'win32', driverInstalled: () => false }).list()[0].fix, /托盘菜单里点“安装桌面驱动”/)
})

test('a service by command and an upload say where to switch them on, as this computer has it', async () => {
  const here = process.platform === 'linux' ? /control switches/ : /设置 → 本机接入/
  await assert.rejects(createServicesTool({ services: () => ({}), commands: () => false })({ args: { action: 'publish', name: 'x', command: 'npx x' } }), here)
  assert.match((await checkUpload(['/Users/me/a.txt'], { filesAllowed: false })).message, here)
})

test('link_command on a computer with commands off says how its person turns them on there', async t => {
  const computer = (name, platform) => ({ deviceId: name, name, platform, online: true, describe: { product: 'linxiq', appVersion: '1', connectors: [{ type: 'computer', tools: ['computer'] }] } })
  const devices = [computer('TOWER-PC', 'win32'), computer('LAB-SERVER', 'linux')]
  const input = new PassThrough(), output = new PassThrough(), waiting = new Map()
  createInterface({ input: output }).on('line', line => { const message = JSON.parse(line); waiting.get(message.id)?.(message) })
  const served = serveLocalMcp({ version: 'test', input, output, controller: { devices: async () => devices, tools: async () => ({ tools: [{ name: 'computer', description: '', inputSchema: { type: 'object', properties: {} } }] }),
    resolve: async name => devices.find(device => device.name === name), call: async () => assert.fail('not offered') } })
  t.after(() => { input.end(); return served })
  let next = 1
  const ask = device => new Promise(resolve => { const id = next++; waiting.set(id, reply => resolve(reply.result.content[0].text)); input.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'link_command', arguments: { device, command: 'ls' } } }) + '\n') })
  assert.match(await ask('TOWER-PC'), /has not switched commands on there; your user can, on that computer: 灵栖窗口的 设置 → 本机接入 →「允许终端」/)
  const linux = await ask('LAB-SERVER')
  assert.match(linux, /linxiq control switches '\{"exec":true\}'/)
})
