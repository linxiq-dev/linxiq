import assert from 'node:assert/strict'
import test from 'node:test'
import { createAccountManage, devicesOf, invitationCode } from '../products/linxiq-computer/account-manage.js'

const SERVER = 'https://remote.example.test'
const ITEMS = [
  { deviceId: 'mac', endpointId: 'mac-host', role: 'host', name: 'MacBook', platform: 'darwin', connectionSource: 'linxiq', online: true, lastSeenAt: 5,
    deviceGroup: { id: 'g-mac', name: 'MacBook' }, shareable: true, organizationShares: [] },
  { deviceId: 'mac-codex', role: 'client', name: 'MacBook-codex', platform: 'darwin', connectionSource: 'codex', online: false, lastSeenAt: 3, deviceGroup: { id: 'g-mac', name: 'MacBook' } },
  { deviceId: 'home', endpointId: 'home-host', role: 'host', name: 'HOME-PC', platform: 'win32', connectionSource: 'linxiq', online: true, lastSeenAt: 9,
    deviceGroup: { id: 'g-home', name: 'HOME-PC' }, shareable: true,
    organizationShares: [{ organizationId: 'org', organizationName: '设计组', grantId: 'x', permissions: { mode: 'control', files: true, commands: false, agents: false } }] },
  { deviceId: 'home-ag', role: 'client', name: 'HOME-PC-antigravity', platform: 'win32', connectionSource: 'linxiq-agent', online: true, lastSeenAt: 8, deviceGroup: { id: 'g-home', name: 'HOME-PC' } },
  { deviceId: 'home-dsh', role: 'host', name: 'Home-WSL', platform: 'linux', connectionSource: 'dsh', harnessVersion: '1', online: true, lastSeenAt: 7, deviceGroup: { id: 'g-home', name: 'HOME-PC' } },
  { deviceId: 'phone', role: 'client', name: 'iPhone', platform: 'ios', connectionSource: 'linxiq-mobile', online: false, lastSeenAt: 1 },
]

/** A Remote stand-in: the requests it got, answering from `routes[method path]`. */
function server(routes) {
  const requests = []
  const fetch = async (url, init = {}) => {
    const { pathname, search } = new URL(url)
    const key = `${init.method ?? 'GET'} ${pathname}${search}`
    const token = init.headers?.authorization?.replace('Bearer ', '')
    const body = init.body ? JSON.parse(init.body) : undefined
    requests.push({ key, token, body })
    const route = routes[key] ?? routes[`${init.method ?? 'GET'} ${pathname}`]
    const [status, data] = route ? await route({ token, body }) : [404, { error: { code: 'METHOD_NOT_FOUND' } }]
    return new Response(JSON.stringify(data), { status })
  }
  return { fetch, requests }
}

test('设备与客户端：按电脑归并客户端，标出本机，本机的灵栖不在这里退出', () => {
  const devices = devicesOf(ITEMS, item => item.endpointId === 'mac-host')
  assert.deepEqual(devices.map(({ name, self, online, clients }) => [name, self, online, clients.map(c => c.label)]), [
    ['MacBook', true, true, ['灵栖', 'Codex']],
    ['HOME-PC', false, true, ['灵栖', 'Agent · antigravity', 'DSH']],
    ['iPhone', false, false, ['灵栖 App']],
  ])
  assert.equal(devices[0].clients.find(c => c.label === '灵栖').own, true)
  assert.equal(devices[0].clients.find(c => c.label === 'Codex').own, false)
  // A computer shares through its linxiq Host, with the grants it has.
  assert.equal(devices[1].share.deviceId, 'home')
  assert.deepEqual(devices[1].share.organizations.map(g => g.organizationName), ['设计组'])
  assert.equal(devices[2].share, undefined)
  // A browser registered before clients declared their source is still its extension.
  const [edge] = devicesOf([{ deviceId: 'e', role: 'host', name: 'Edge', platform: 'browser', online: false }])
  assert.deepEqual(edge.clients.map(c => c.label), ['浏览器扩展'])
})

test('组织邀请：链接和邀请码都认', () => {
  const code = 'a'.repeat(21) + '_-' + 'B'.repeat(20)
  assert.equal(invitationCode(`${SERVER}/app/organizations#invite=${code}`), code)
  assert.equal(invitationCode(`  ${code} `), code)
})

test('查看用本机凭据；修改先要密码，确认后用账号会话补做，会话失效时再要', async () => {
  let sessions = 0
  const live = new Set()
  const remote = server({
    'GET /api/v1/account/devices?identity=application': ({ token }) => [token === 'device' ? 200 : 401, { items: ITEMS }],
    'GET /api/v1/organizations': ({ token }) => [token === 'device' ? 200 : 401, { items: [{ id: 'org', name: '设计组', role: 'admin', memberCount: 2, deviceCount: 1 }] }],
    'POST /api/v1/auth/login': ({ body }) => {
      if (body.password !== 'right-password' || body.email !== 'me@example.test') return [401, { error: { code: 'AUTH_INVALID' } }]
      const token = `session-${++sessions}`
      live.add(token)
      return [200, { token, expiresAt: Date.now() + 8 * 3600_000 }]
    },
    'PUT /api/v1/organizations/org/devices/mac': ({ token }) => live.has(token) ? [200, { status: 'shared' }] : [401, { error: { code: 'ACCOUNT_AUTH_REQUIRED' } }],
  })
  const manage = createAccountManage({ server: () => SERVER, account: () => 'me@example.test', deviceToken: async () => 'device',
    self: () => 'mac-host', fetch: remote.fetch })
  const states = []
  const panel = manage.clients.open(state => states.push(state))
  await panel.handle({ type: 'refresh' })
  const loaded = states.at(-1)
  assert.equal(loaded.deviceCount, 3); assert.equal(loaded.clientCount, 6)
  assert.deepEqual(loaded.organizations, [{ id: 'org', name: '设计组' }])
  assert.equal(loaded.unlocked, false)
  assert.ok(remote.requests.filter(r => r.key.startsWith('GET')).every(r => r.token === 'device'))

  // A change without the session asks for the password and keeps the change waiting.
  const share = { type: 'share', deviceId: 'mac', organizationId: 'org', permissions: { mode: 'control', files: true, commands: false, agents: false } }
  await panel.handle(share)
  assert.deepEqual(states.at(-1).password, { action: 'share' })
  assert.equal(remote.requests.some(r => r.key.startsWith('PUT')), false)

  await panel.handle({ type: 'unlock', password: 'wrong' })
  assert.equal(states.at(-1).error, '密码不正确')
  assert.deepEqual(states.at(-1).password, { action: 'share' })

  await panel.handle({ type: 'unlock', password: 'right-password' })
  const put = remote.requests.find(r => r.key.startsWith('PUT'))
  assert.equal(put.token, 'session-1')
  assert.deepEqual(put.body, { mode: 'control', files: true, commands: false, agents: false })
  assert.equal(states.at(-1).notice, '已共享')
  assert.equal(states.at(-1).password, undefined)
  assert.equal(states.at(-1).unlocked, true)

  // The Server dropped the session (a restart): the next change asks again.
  live.clear()
  remote.requests.length = 0
  await panel.handle({ ...share, permissions: { mode: 'view' } })
  const refused = remote.requests.find(r => r.key.startsWith('PUT'))
  assert.equal(refused.token, 'session-1')
  assert.deepEqual(states.at(-1).password, { action: 'share' })
  assert.equal(states.at(-1).unlocked, false)
})

test('邀请注册与组织：生成的邀请只显示一次，加入组织从链接里取邀请码', async () => {
  const code = 'c'.repeat(43)
  const remote = server({
    'POST /api/v1/auth/login': () => [200, { token: 'session', expiresAt: Date.now() + 3600_000 }],
    'GET /api/v1/account/invites': () => [200, { items: [], limit: 10 }],
    'POST /api/v1/account/invites': ({ body }) => [200, { inviteId: 'i1', code: 'ABCD-EFGH-IJKL-MNOP', expiresAt: 1, ...body }],
    'GET /api/v1/organizations': () => [200, { items: [] }],
    'GET /api/v1/account/devices?identity=application': () => [200, { items: [] }],
    'POST /api/v1/organizations/join': ({ body }) => body.code === code ? [200, { id: 'org', name: '设计组' }] : [400, { error: { code: 'ORGANIZATION_INVITE_INVALID' } }],
  })
  const manage = createAccountManage({ server: () => SERVER, account: () => 'me@example.test', deviceToken: async () => 'device', fetch: remote.fetch })
  await manage.unlock('pw')

  const invites = []
  const invitePanel = manage.invites.open(state => invites.push(state))
  await invitePanel.handle({ type: 'create', email: ' friend@example.test ', days: 99 })
  const created = remote.requests.find(r => r.key === 'POST /api/v1/account/invites')
  assert.deepEqual(created.body, { email: 'friend@example.test', days: 30 })
  assert.equal(invites.at(-1).issued.code, 'ABCD-EFGH-IJKL-MNOP')
  assert.equal(invites.at(-1).signupUrl, `${SERVER}/app/signup`)

  const orgs = []
  const orgPanel = manage.organizations.open(state => orgs.push(state))
  await orgPanel.handle({ type: 'join', code: `${SERVER}/app/organizations#invite=${code}` })
  assert.equal(orgs.at(-1).notice, '已加入组织「设计组」')
  await orgPanel.handle({ type: 'join', code: 'not-a-code' })
  assert.equal(orgs.at(-1).error, '组织邀请无效、已过期或已用过')
})

test('不知道账号邮箱的电脑：照样能看，确认密码时连邮箱一起问', async () => {
  const remote = server({
    'GET /api/v1/account/invites': ({ token }) => [token === 'device' ? 200 : 401, { items: [], limit: 10 }],
    'POST /api/v1/auth/login': ({ body }) => body.email === 'me@example.test' && body.password === 'pw'
      ? [200, { token: 'session', expiresAt: Date.now() + 3600_000 }] : [401, { error: { code: 'AUTH_INVALID' } }],
    'POST /api/v1/account/invites': ({ token }) => token === 'session' ? [200, { inviteId: 'i', code: 'ABCD-EFGH-IJKL-MNOP', expiresAt: 1 }] : [401, { error: { code: 'ACCOUNT_AUTH_REQUIRED' } }],
  })
  const manage = createAccountManage({ server: () => SERVER, account: () => undefined, deviceToken: async () => 'device', fetch: remote.fetch })
  const states = []
  const panel = manage.invites.open(state => states.push(state))
  await panel.handle({ type: 'refresh' })
  assert.equal(states.at(-1).error, undefined)
  assert.equal(states.at(-1).limit, 10)
  await panel.handle({ type: 'create', days: 7 })
  assert.deepEqual(states.at(-1).password, { action: 'create', email: true })
  await panel.handle({ type: 'unlock', password: 'pw' })
  assert.equal(states.at(-1).error, '请填写账号邮箱')
  await panel.handle({ type: 'unlock', password: 'pw', email: ' me@example.test ' })
  assert.equal(states.at(-1).issued.code, 'ABCD-EFGH-IJKL-MNOP')
})

test('这台电脑的时钟差了几个小时，确认密码后照样能共享', async () => {
  const serverNow = Date.UTC(2026, 11, 4, 9, 0, 0)
  const requests = []
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url)
    requests.push(`${init.method ?? 'GET'} ${pathname} ${init.headers?.authorization ?? ''}`)
    const reply = (status, data) => new Response(JSON.stringify(data), { status, headers: { date: new Date(serverNow).toUTCString() } })
    if (pathname === '/api/v1/auth/login') return reply(200, { token: 'session', expiresAt: serverNow + 8 * 3600_000 })
    if (init.method === 'PUT') return init.headers.authorization === 'Bearer session' ? reply(200, { status: 'shared' }) : reply(401, { error: { code: 'ACCOUNT_AUTH_REQUIRED' } })
    return reply(200, { items: [] })
  }
  // This computer's clock runs eight hours ahead of the Server's.
  const manage = createAccountManage({ server: () => SERVER, account: () => 'me@example.test', deviceToken: async () => 'device',
    fetch, now: () => serverNow + 8 * 3600_000 + 5 * 60_000 })
  const states = []
  const panel = manage.clients.open(state => states.push(state))
  await panel.handle({ type: 'share', deviceId: 'mac', organizationId: 'org', permissions: { mode: 'view' } })
  assert.deepEqual(states.at(-1).password, { action: 'share' })
  await panel.handle({ type: 'unlock', password: 'pw' })
  assert.ok(requests.some(line => line === 'PUT /api/v1/organizations/org/devices/mac Bearer session'), requests.join('\n'))
  assert.equal(states.at(-1).notice, '已共享')
  assert.equal(states.at(-1).password, undefined)
})

test('开放注册的服务器没有注册邀请：邀请注册页不显示；按邀请码注册的服务器照常显示', async () => {
  for (const [answer, expected] of [
    [{ password: true, emailCode: true, signup: 'email-code+password', invites: false }, false],
    [{ password: true, emailCode: false, signup: 'invite+password', invites: true }, true],
    // A Server from before `invites` says it by its signup mode.
    [{ password: true, emailCode: false, signup: 'invite+password' }, true],
  ]) {
    let asked = 0
    const fetch = async url => { asked++; assert.equal(new URL(url).pathname, '/api/v1/auth/methods'); return new Response(JSON.stringify(answer)) }
    const manage = createAccountManage({ server: () => SERVER, account: () => 'me@example.test', deviceToken: async () => 'device', fetch })
    assert.equal(manage.invitesAvailable(), false)
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(manage.invitesAvailable(), expected)
    manage.invitesAvailable()
    assert.equal(asked, 1)
  }
})

test('安全增强页：读开关和确认设备；打开是登记本机（带密码），关闭走确认，批准和拒绝交给本人确认模块', async () => {
  const calls = []
  let enabled = false
  const approvals = {
    platformSupportsApproval: true,
    approvalState: async () => ({ key: { protected: enabled, registered: enabled }, items: enabled ? [{ id: 'r1', action: { title: '开启设备远程权限' } }] : [] }),
    protection: async () => ({ enabled, computers: enabled ? [{ deviceId: 'home-host', name: 'HOME-PC', platform: 'win32' }] : [] }),
    enroll: async (password, code) => { calls.push(['enroll', password, code]); enabled = true },
    change: async (path, method) => { calls.push(['change', method, path]); enabled = false; return { enabled: false } },
    answer: async (id, allow) => { calls.push(['answer', id, allow]) },
  }
  const manage = createAccountManage({ server: () => SERVER, account: () => 'me@example.test', self: () => 'home-host',
    deviceToken: async () => 'device', fetch: server({}).fetch, approvals })
  const states = []
  const page = manage.security.open(state => states.push(state))
  const settle = () => new Promise(resolve => setTimeout(resolve, 20))
  await settle()
  assert.equal(states.at(-1).enabled, false)
  assert.deepEqual(states.at(-1).computers, [])

  await page.handle({ type: 'enable', password: 'secret' })
  assert.deepEqual(calls.shift(), ['enroll', 'secret', undefined])
  const on = states.at(-1)
  assert.equal(on.enabled, true); assert.equal(on.notice, '已打开安全增强，这台电脑已登记')
  assert.deepEqual(on.computers.map(item => item.name), ['HOME-PC']); assert.equal(on.self, 'home-host')
  assert.equal(on.items[0].id, 'r1')

  await page.handle({ type: 'approve', id: 'r1', allow: true })
  assert.deepEqual(calls.shift(), ['answer', 'r1', true])
  await page.handle({ type: 'disable' })
  assert.deepEqual(calls.shift(), ['change', 'DELETE', '/api/v1/account/protection'])
  assert.equal(states.at(-1).enabled, false); assert.equal(states.at(-1).notice, '已关闭安全增强')
})

test('安全增强页：Linux 上只说明要到 Mac 或 Windows 上用', async () => {
  const manage = createAccountManage({ server: () => SERVER, account: () => 'me@example.test', deviceToken: async () => 'device',
    fetch: server({}).fetch, approvals: { platformSupportsApproval: false } })
  const states = []
  manage.security.open(state => states.push(state))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(states.at(-1).supported, false)
})
