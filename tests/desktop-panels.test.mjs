import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createAccountPage } from '../products/linxiq-computer/account-window.js'
import { createDesktopWindow } from '../products/linxiq-computer/desktop-window.js'

test('account operations update the embedded form without closing the panel', async () => {
  let signedIn = false
  const events = []
  const provider = createAccountPage({
    settings: () => signedIn ? { server: 'https://example.test', account: 'a@example.test' } : {},
    defaults: () => ({ server: 'https://example.test', name: 'mac' }),
    signedIn: () => signedIn,
    fetch: async () => new Response(JSON.stringify({ signup: 'email-code+password', passwordReset: true })),
    login: async ({ account }) => { signedIn = true; return { account } },
    logout: async () => { signedIn = false; return {} },
  })
  const { promise: initialized, resolve } = Promise.withResolvers()
  const panel = provider.open(event => { events.push(event); if (event.type === 'init') resolve() })
  await initialized
  assert.equal(events[0].signedIn, false)
  await panel.handle({ type: 'login', account: 'a@example.test', password: 'fixture' })
  assert.equal(events.at(-2).signedIn, true)
  assert.equal(events.at(-1).type, 'done')
  await panel.handle({ type: 'logout' })
  assert.equal(events.at(-2).signedIn, false)
  assert.equal(events.at(-1).text, '已退出登录')
})

test('登录页的“允许远程命令和文件访问”随登录一起交给运行时：默认勾上，取消勾选时是 false', async () => {
  const seen = []
  const provider = createAccountPage({
    settings: () => ({}), defaults: () => ({ server: 'https://example.test', name: 'mac' }), signedIn: () => false,
    fetch: async () => Response.json({}),
    login: async ({ account, remote }) => { seen.push(remote); return { account } },
  })
  const { promise: initialized, resolve } = Promise.withResolvers()
  const panel = provider.open(event => { if (event.type === 'init') resolve() })
  await initialized
  await panel.handle({ type: 'login', account: 'a@example.test', password: 'fixture' })
  await panel.handle({ type: 'login', account: 'a@example.test', password: 'fixture', remote: true })
  await panel.handle({ type: 'login', account: 'a@example.test', password: 'fixture', remote: false })
  assert.deepEqual(seen, [true, true, false])
})

test('新设备可从桌面表单发起网页加入，也可取消待确认请求', async () => {
  const initial = Promise.withResolvers(), started = Promise.withResolvers()
  const events = []
  const panel = createAccountPage({
    settings: () => ({}), defaults: () => ({ server: 'https://example.test', name: 'Mac' }), signedIn: () => false,
    fetch: async () => Response.json({ approvals: true }),
    login: async () => { assert.fail('网页加入没有提交账户密码') },
    logout: async () => ({}),
    loginBrowser: async ({ name, signal, onCode }) => {
      assert.equal(name, '新设备')
      onCode('ABCD-1234')
      started.resolve()
      await delay(30000, undefined, { ref: false, signal })
    },
  }).open(event => { events.push(event); if (event.type === 'init') initial.resolve() })
  await initial.promise
  const done = panel.handle({ type: 'login-browser', name: '新设备' })
  await started.promise
  assert.match(events.at(-1).text, /ABCD-1234/)
  await panel.handle({ type: 'cancel-join' })
  await done
  assert.equal(events.at(-1).type, 'error')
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
