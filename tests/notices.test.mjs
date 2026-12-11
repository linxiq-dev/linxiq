import assert from 'node:assert/strict'
import test from 'node:test'
import { createNotices, showNotification } from '../products/linxiq-computer/notices.js'

test('通知：登录期间长轮询，取到的每条都弹系统通知，下一次从返回的位置接着问；服务器没有这个接口就很久后再问', async () => {
  const shown = [], asked = []
  let round = 0
  const fetch = async url => {
    asked.push(new URL(url).searchParams.get('after'))
    round++
    if (round === 1) return Response.json({ items: [], next: 100 })
    if (round === 2) return Response.json({ items: [{ kind: 'device.new', title: '新设备登录了你的灵栖账号', text: 'gcp-box（Linux）· 短码登录' }], next: 101 })
    await new Promise(resolve => setTimeout(resolve, 50))
    return Response.json({ items: [], next: 101 })
  }
  const notices = createNotices({ server: () => 'https://remote.example', token: async () => 'host', fetch, show: (title, text) => shown.push([title, text]), pause: 10 })
  notices.start()
  await new Promise(resolve => setTimeout(resolve, 120))
  notices.stop()
  assert.deepEqual(shown, [['新设备登录了你的灵栖账号', 'gcp-box（Linux）· 短码登录']])
  assert.deepEqual(asked.slice(0, 3), ['0', '100', '101'])
})

test('系统通知：Mac 用 osascript，Windows 在本人会话里弹气泡，Linux 用 notify-send；标题和正文的引号不会打断脚本', () => {
  const runs = []
  const run = (file, args) => { runs.push([file, args]); return { on() {}, unref() {} } }
  showNotification('新设备"登录"', "it's me", { platform: 'darwin', run })
  assert.equal(runs[0][0], '/usr/bin/osascript')
  assert.equal(runs[0][1][1], 'display notification "it\'s me" with title "新设备\\"登录\\""')
  showNotification('标题', "it's", { platform: 'win32', runAsPerson: run })
  const script = Buffer.from(runs[1][1].at(-1), 'base64').toString('utf16le')
  assert.match(script, /ShowBalloonTip\(15000, '标题', 'it''s'/)
  showNotification('a', 'b', { platform: 'linux', run })
  assert.deepEqual(runs[2], ['notify-send', ['--app-name=灵栖', 'a', 'b']])
})
