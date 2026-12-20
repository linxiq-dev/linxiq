import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createAccountPage } from '../products/linxiq-computer/account-window.js'
import { OwnerControl } from '../products/linxiq-computer/control.js'
import { createAccessCenter, createDesktopWindow } from '../products/linxiq-computer/desktop-window.js'

test('原生账号页仅发起网页配对，批准后更新账号，仍可原生退出', async () => {
  let signedIn = false, signed = 0
  const events = [], calls = [], approval = Promise.withResolvers()
  const provider = createAccountPage({
    settings: () => signedIn ? { server: 'https://example.test', account: 'a@example.test' } : {},
    defaults: () => ({ server: 'https://example.test', name: 'Mac' }),
    signedIn: () => signedIn,
    loginBrowser: async request => {
      calls.push(request)
      request.onCode('001234')
      await approval.promise
      signedIn = true
      return { account: 'a@example.test' }
    },
    logout: async () => { signedIn = false; return {} },
    signed: () => { signed++ },
  })
  const panel = provider.open(event => events.push(event), { page: 'reset' })
  assert.deepEqual(events[0], { type: 'init', signedIn: false, server: 'https://example.test', name: 'Mac', serverEditable: true, busy: false, joining: false })
  for (const type of ['login', 'signup', 'reset', 'code']) await panel.handle({ type, account: 'a@example.test', password: 'fixture' })
  assert.equal(calls.length, 0)
  assert.equal(events.length, 1)

  const done = panel.handle({ type: 'login-browser', server: ' https://lab.example.test ', name: ' 新设备 ', password: 'fixture', remote: true })
  assert.equal(calls.length, 1)
  const { onCode, signal, ...sent } = calls[0]
  assert.deepEqual(sent, { server: 'https://lab.example.test', name: '新设备' })
  assert.equal(signal.aborted, false)
  assert.deepEqual(events.at(-1), { type: 'joining', code: '001234' })
  await panel.handle({ type: 'login-browser' })
  assert.equal(calls.length, 1, '当前配对尚在等待，不重复请求')
  assert.equal(signed, 0)
  assert.equal(signedIn, false)

  approval.resolve()
  await done
  assert.equal(signed, 1)
  assert.equal(events.at(-2).signedIn, true)
  assert.equal(events.at(-2).busy, false)
  assert.equal(events.at(-1).type, 'done')
  await panel.handle({ type: 'logout' })
  assert.equal(events.at(-2).signedIn, false)
  assert.equal(events.at(-1).text, '已退出登录')
})

test('重新打开账号页仍可取消待确认请求，取消后可重新发起', async () => {
  let calls = 0
  const provider = createAccountPage({
    settings: () => ({}), defaults: () => ({ server: 'https://example.test', name: 'Mac' }), signedIn: () => false,
    loginBrowser: async ({ signal, onCode }) => {
      if (++calls === 2) throw Object.assign(new Error(), { code: 'DEVICE_LOGIN_EXPIRED' })
      onCode('001234')
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    },
  })
  const first = provider.open(() => {})
  const done = first.handle({ type: 'login-browser' })
  first.close()
  const events = [], panel = provider.open(event => events.push(event))
  assert.equal(events[0].busy, true)
  assert.equal(events[0].joining, true)
  assert.equal(events[0].code, '001234')
  await panel.handle({ type: 'cancel-join' })
  await done
  assert.deepEqual(events.at(-1), { type: 'error', message: '已取消配对' })
  await panel.handle({ type: 'login-browser' })
  assert.deepEqual(events.at(-1), { type: 'error', message: '配对已过期，请重新发起。' })
})

test('联调客户端的网页配对固定到安装包指定的 Remote', async () => {
  const events = [], requests = []
  const panel = createAccountPage({
    fixedServer: 'https://lab.example.test', settings: () => ({}),
    defaults: () => ({ server: 'https://example.test', name: 'Mac' }), signedIn: () => false,
    loginBrowser: async ({ server }) => { requests.push(server); return { account: 'test@example.test' } },
  }).open(event => events.push(event))
  assert.equal(events[0].serverEditable, false)
  await panel.handle({ type: 'login-browser', server: 'https://example.test' })
  assert.match(events.at(-1).message, /只连接安装包指定/)
  await panel.handle({ type: 'login-browser' })
  assert.deepEqual(requests, ['https://lab.example.test'])
})

test('控制管道拒绝旧密码登录，但仍可打开原生账号页和退出', async () => {
  const owner = new OwnerControl({ home: tmpdir(), settings: {}, runtime: () => null })
  const calls = []
  owner.account = {
    login: () => assert.fail('旧登录动作不可调用'),
    signin: () => calls.push('signin'), logout: () => calls.push('logout'),
  }
  await assert.rejects(owner.handle('login', { account: 'a@example.test', password: 'fixture' }), { code: 'METHOD_NOT_FOUND' })
  await owner.handle('signin')
  await owner.handle('logout')
  assert.deepEqual(calls, ['signin', 'logout'])
})

test('account and browser navigation keep one device window',
  { skip: process.platform === 'win32' && 'the desktop fixture uses a POSIX shebang' }, async () => {
    const home = await mkdtemp(join(tmpdir(), 'linxiq-panels-'))
    const binary = join(home, 'viewer')
    const journal = join(home, 'windows')
    const prior = process.env.LINXIQ_VIEW_BIN
    await writeFile(binary, `#!/usr/bin/env node
require('node:fs').appendFileSync(${JSON.stringify(journal)}, process.argv[2] + '\\n')
const send = value => console.log(JSON.stringify(value))
send({type:'ready'})
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line)
  if (m.type === 'focus') send({type:'page',tab:m.tab,page:m.page})
})
`, { mode: 0o700 })
    process.env.LINXIQ_VIEW_BIN = binary
    const stages = []
    const { promise: openedBrowsers, resolve: browserReady } = Promise.withResolvers()
    const desktop = createDesktopWindow({
      home, service: false, lab: false, viewer: { peers: async () => [] },
      control: { status: () => ({ configured: false }), browsers: {} },
      pages: {
        account: () => ({ open: (_send, params) => { stages.push(['account', params.page]); return {} } }),
        browsers: () => ({ open: () => { stages.push(['browsers']); browserReady(); return {} } }),
      },
    })
    try {
      assert.deepEqual(await desktop.show('account', { page: 'reset' }), { opened: true })
      assert.deepEqual(await desktop.show('browsers'), { opened: false })
      const result = await Promise.race([openedBrowsers.then(() => true), delay(5000, false, { ref: false })])
      assert.equal(result, true)
      assert.deepEqual(stages, [['account', 'reset'], ['browsers']])
      assert.equal(await readFile(journal, 'utf8'), 'desktop\n')
    } finally {
      desktop.close()
      if (prior === undefined) delete process.env.LINXIQ_VIEW_BIN
      else process.env.LINXIQ_VIEW_BIN = prior
      await rm(home, { recursive: true, force: true })
    }
  })

test('软件更新：窗口的按钮让后台去检查、去更新，下载时窗口跟着看到进度；实验版没有这个操作',
  { skip: process.platform === 'win32' && 'the desktop fixture uses a POSIX shebang' }, async () => {
    const home = await mkdtemp(join(tmpdir(), 'linxiq-update-window-'))
    const binary = join(home, 'viewer'), journal = join(home, 'seen')
    const prior = process.env.LINXIQ_VIEW_BIN
    // A window that asks to look, then to update, then something that is no update action; it writes down what it is told.
    await writeFile(binary, `#!/usr/bin/env node
const { appendFileSync } = require('node:fs')
const send = value => console.log(JSON.stringify(value))
const ask = ['look', 'now', 'other']
let asked = 0
send({type:'ready'})
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line)
  if (m.type === 'state') appendFileSync(${JSON.stringify(journal)}, JSON.stringify(m.status.update ?? null) + '\\n')
  if (m.type === 'result') appendFileSync(${JSON.stringify(journal)}, JSON.stringify({ result: m.action, error: m.error }) + '\\n')
  if ((m.type === 'focus' || m.type === 'result') && asked < ask.length) send({type:'action', id: ++asked, action:'update', key: ask[asked - 1]})
})
`, { mode: 0o700 })
    process.env.LINXIQ_VIEW_BIN = binary
    const run = async lab => {
      await writeFile(journal, '')
      let update = { state: 'current' }
      const calls = []
      const desktop = createDesktopWindow({
        home, service: false, lab, viewer: { peers: async () => [] },
        control: { status: () => ({ configured: false, update }), handle: async (method, params) => {
          calls.push([method, params])
          if (params.look) { update = { state: 'available', version: '2.0.0' }; return update }
          for (const received of [30, 60]) { update = { state: 'downloading', version: '2.0.0', received, total: 90 }; await delay(600) }
          update = { state: 'installing', version: '2.0.0' }
        } },
      })
      await desktop.show('about')
      for (let i = 0; i < 60 && !(await readFile(journal, 'utf8')).includes(lab ? 'error' : 'installing'); i++) await delay(50)
      desktop.close()
      return { calls, seen: (await readFile(journal, 'utf8')).trim().split('\n').map(line => JSON.parse(line)) }
    }
    try {
      const { calls, seen } = await run(false)
      assert.deepEqual(calls, [['askUpdate', { look: true, interrupt: false }], ['askUpdate', { look: false, interrupt: false }]])
      assert.deepEqual(seen.filter(item => item?.state).map(item => [item.state, item.received]).filter((item, i, all) => i === 0 || String(item) !== String(all[i - 1])),
        [['current', undefined], ['available', undefined], ['downloading', 30], ['downloading', 60], ['installing', undefined]])
      assert.ok(seen.some(item => item?.result === 'update' && /未知的更新操作/.test(item.error)))
      const lab = await run(true)
      assert.deepEqual(lab.calls, [])
    } finally {
      if (prior === undefined) delete process.env.LINXIQ_VIEW_BIN
      else process.env.LINXIQ_VIEW_BIN = prior
      await rm(home, { recursive: true, force: true })
    }
  })

test('网页权限优先用当前 Remote 声明的网页域名，只传固定路径', async () => {
  const opened = [], requests = []
  const connection = {}; connection.self = connection
  const first = { server: 'https://192.0.2.7:20443/old?keep=no#old', account: 'me@example.test', connection }
  let signed = first, advertised = 'https://remote.example.test:20443/other?ignored=yes#other'
  const open = createAccessCenter({ account: () => signed, open: url => opened.push(url),
    read: async (scope, method, path) => { requests.push([scope, method, path]); return { serverUrl: advertised } } })
  assert.equal(await open(), 'https://remote.example.test:20443/app/access')
  assert.equal(await open(), opened[0])
  assert.deepEqual(requests, [[first, 'GET', '/api/v1/account/devices']])

  for (const value of [undefined, 'file:///tmp/access', 'javascript:alert(1)', 'http://remote.example.test',
    'https://x:y@remote.example.test', '/app/access']) {
    advertised = value
    signed = { ...first, connection: {} }
    assert.equal(await open(), 'https://192.0.2.7:20443/app/access', String(value))
  }
  signed = { ...first, server: 'http://127.0.0.1:4000' }
  advertised = 'http://localhost:4000'
  assert.equal(await open(), 'http://localhost:4000/app/access')
  const length = opened.length
  for (const scope of [undefined, { ...first, account: undefined }, { ...first, server: 'file:///tmp/server' },
    { ...first, server: 'https://x:y@remote.example.test' }]) {
    signed = scope
    await assert.rejects(open(), /先在客户端登录/)
  }
  assert.equal(opened.length, length)
})

test('官方网页地址查询跨账号或重连时，丢弃旧结果，不沿用旧地址', async () => {
  const opened = [], first = Promise.withResolvers()
  const base = { server: 'https://192.0.2.7:20443', account: 'a@example.test', connection: {} }
  let signed = base
  const open = createAccessCenter({ account: () => signed, open: url => opened.push(url),
    read: async scope => {
      if (scope === base) return first.promise
      if (scope.account === 'b@example.test') return { serverUrl: 'https://other.example.test' }
      throw new Error('Remote 未响应')
    } })
  const waiting = assert.rejects(open(), /账号连接已变化/)
  signed = { ...base, account: 'b@example.test', connection: {} }
  assert.equal(await open(), 'https://other.example.test/app/access')
  signed = { ...base, connection: {} }
  first.resolve({ serverUrl: 'https://old.example.test' })
  await waiting
  assert.equal(await open(), 'https://192.0.2.7:20443/app/access')
  assert.deepEqual(opened, ['https://other.example.test/app/access', 'https://192.0.2.7:20443/app/access'])
})

test('托盘直达网页；权限或设备接替待确认时，本机安全操作不等待', {
  skip: process.platform === 'win32' && '测试窗口使用 POSIX shebang', timeout: 10_000,
}, async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-access-window-'))
  const binary = join(home, 'viewer'), journal = join(home, 'seen')
  const prior = process.env.LINXIQ_VIEW_BIN
  const calls = [], lookups = [], held = Promise.withResolvers(), replacement = Promise.withResolvers()
  let status = { configured: true, server: 'https://remote.example.test', account: 'me@example.test' }
  const control = { status: () => status, handle: async (method, params) => {
    calls.push([method, params])
    if (method === 'replaceDevice') return replacement.promise
  } }
  const desktop = createDesktopWindow({ home, control, viewer: { peers: async () => [], invalidatePeers: async () => {} },
    openAccessCenter: () => { lookups.push(status.account); return lookups.length === 3 ? held.promise : undefined },
    pages: { permissions: () => assert.fail('已移除原生权限面板') },
  })
  t.after(async () => {
    held.resolve()
    replacement.resolve()
    desktop.close()
    if (prior === undefined) delete process.env.LINXIQ_VIEW_BIN
    else process.env.LINXIQ_VIEW_BIN = prior
    await rm(home, { recursive: true, force: true })
  })
  await writeFile(binary, String.raw`#!/usr/bin/env node
const { appendFileSync } = require('node:fs')
const send = message => process.stdout.write(JSON.stringify(message) + '\n')
let scope
send({ type: 'ready' })
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  appendFileSync(${JSON.stringify(journal)}, line + '\n')
  const action = (id, action, args) => send({ type: 'action', id, action, accessScope: scope, ...args })
  if (m.type === 'state' && scope == null) {
    scope = m.accessScope
    send({ type: 'page', tab: 'permissions' })
    send({ type: 'panel-action', tab: 'permissions', data: { type: 'preset' } })
    action(1, 'access-center', { url: 'https://wrong.example.test/' })
    action(10, 'replace-device', { device: 'offline-fixture', password: 'obsolete-field' })
    action(2, 'switches', { key: 'files', enabled: false })
    action(3, 'pause', { enabled: true })
    action(4, 'disconnect')
    action(5, 'switches', { key: 'secureDesktop', enabled: false })
    action(6, 'switches', { key: 'lockAfterRemote', enabled: true })
    send({ type: 'action', id: 7, action: 'switches', key: 'exec', enabled: true })
  }
  if (m.type === 'state' && m.accessScope !== scope && m.status.account === 'other@example.test') {
    action(8, 'access-center')
    action(9, 'switches', { key: 'files', enabled: false })
    action(11, 'replace-device', { device: 'offline-fixture' })
  }
})
`, { mode: 0o700 })
  process.env.LINXIQ_VIEW_BIN = binary
  assert.deepEqual(await desktop.show('permissions'), { opened: true })
  assert.deepEqual(await desktop.show('security'), { opened: true })
  await assert.rejects(readFile(journal), { code: 'ENOENT' })
  assert.deepEqual(await desktop.show('access'), { opened: true })

  const result = async id => {
    for (let poll = 0; poll < 200; poll++) {
      const lines = await readFile(journal, 'utf8').catch(error => error.code === 'ENOENT' ? '' : Promise.reject(error))
      const row = lines.split('\n').slice(0, -1).map(JSON.parse).find(row => row.type === 'result' && row.id === id)
      if (row) return row
      await delay(25)
    }
    assert.fail(`未收到动作 ${id} 的结果`)
  }
  assert.equal((await result(7)).error, undefined)
  assert.equal((await result(2)).error, undefined)
  assert.deepEqual(calls, [['replaceDevice', { deviceId: 'offline-fixture' }], ['switches', { files: false }], ['pause', { paused: true }], ['disconnect', {}],
    ['switches', { secureDesktop: false }], ['switches', { lockAfterRemote: true }], ['switches', { exec: true }]])
  assert.doesNotMatch(await readFile(journal, 'utf8'), /"type":"result","id":10,/)
  replacement.resolve({ physicalDeviceId: 'fixture' })
  assert.equal((await result(10)).error, undefined)
  held.resolve()
  assert.equal((await result(1)).error, undefined)
  assert.deepEqual(lookups, Array(3).fill('me@example.test'))
  status = { ...status, account: 'other@example.test' }
  assert.match((await result(8)).error, /账号连接已变化/)
  assert.match((await result(9)).error, /账号连接已变化/)
  assert.match((await result(11)).error, /账号连接已变化/)
  assert.equal(calls.length, 7)
  assert.equal(lookups.length, 3)
  assert.doesNotMatch(await readFile(journal, 'utf8'), /"type":"(?:focus|panel)","tab":"(?:permissions|security)"/)
})
