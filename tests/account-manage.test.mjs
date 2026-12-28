import assert from 'node:assert/strict'
import test from 'node:test'
import { createAccountManage, devicesOf, invitationCode } from '../products/linxiq-computer/account-manage.js'

const SERVER = 'https://remote.example.test'
const ITEMS = [
  { deviceId: 'mac', endpointId: 'mac-host', role: 'host', name: 'MacBook', platform: 'darwin', connectionSource: 'linxiq', online: true, lastSeenAt: 5,
    deviceGroup: { id: 'g-mac', name: 'MacBook' }, shareable: true, organizationShares: [] },
  { deviceId: 'mac-codex', role: 'client', name: 'MacBook-codex', platform: 'darwin', connectionSource: 'codex', online: false, lastSeenAt: 3, deviceGroup: { id: 'g-mac', name: 'MacBook' } },
  { deviceId: 'home', endpointId: 'home-host', role: 'host', name: 'TOWER-PC', platform: 'win32', connectionSource: 'linxiq', online: true, lastSeenAt: 9,
    deviceGroup: { id: 'g-home', name: 'TOWER-PC' }, shareable: true,
    organizationShares: [{ organizationId: 'org', organizationName: '设计组', grantId: 'x', permissions: { mode: 'control', files: true, commands: false, agents: false } }] },
  { deviceId: 'home-ag', role: 'client', name: 'TOWER-PC-antigravity', platform: 'win32', connectionSource: 'linxiq-agent', online: true, lastSeenAt: 8, deviceGroup: { id: 'g-home', name: 'TOWER-PC' } },
  { deviceId: 'home-dsh', role: 'host', name: 'Home-WSL', platform: 'linux', connectionSource: 'dsh', harnessVersion: '1', online: true, lastSeenAt: 7, deviceGroup: { id: 'g-home', name: 'TOWER-PC' } },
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
    ['TOWER-PC', false, true, ['灵栖', 'Agent · antigravity', 'DSH']],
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

test('查看用本机凭据；团队共享通过网页邮箱授权，本机不再接受账号密码', async () => {
  const remote = server({
    'GET /api/v1/devices': ({ token }) => [token === 'device' ? 200 : 401, { items: ITEMS }],
    'GET /api/v1/teams': ({ token }) => [token === 'device' ? 200 : 401, { items: [{ id: 'org', name: '设计组', role: 'admin', memberCount: 2, deviceCount: 1 }] }],
  })
  const changes = []
  const manage = createAccountManage({ server: () => SERVER, account: () => 'me@example.test', deviceToken: async () => 'device',
    self: () => 'mac-host', fetch: remote.fetch, sharing: { change: async (path, method, body) => { changes.push({ path, method, body }); return {} } } })
  const states = []
  const panel = manage.clients.open(state => states.push(state))
  await panel.handle({ type: 'refresh' })
  const loaded = states.at(-1)
  assert.equal(loaded.deviceCount, 3); assert.equal(loaded.clientCount, 6)
  assert.deepEqual(loaded.organizations, [{ id: 'org', name: '设计组' }])
  assert.ok(remote.requests.filter(r => r.key.startsWith('GET')).every(r => r.token === 'device'))

  await panel.handle({ type: 'share', deviceId: 'mac', organizationId: 'org', permissions: { mode: 'control', files: true, commands: false, agents: false } })
  assert.deepEqual(changes, [{ path: '/api/v1/teams/org/shares', method: 'POST', body: {
    resourceType: 'device', resourceId: 'mac', permissions: { mode: 'control', files: true, commands: false, agents: false },
  } }])
  assert.equal(states.at(-1).notice, '已共享')

  const withoutWeb = createAccountManage({ server: () => SERVER, account: () => 'me@example.test', deviceToken: async () => 'device', fetch: remote.fetch })
  const denied = []
  const oldPanel = withoutWeb.clients.open(state => denied.push(state))
  await oldPanel.handle({ type: 'refresh' })
  await oldPanel.handle({ type: 'share', deviceId: 'mac', organizationId: 'org', permissions: { mode: 'view' } })
  assert.deepEqual(denied.at(-1).password, { action: 'share' })
  await oldPanel.handle({ type: 'unlock', password: 'retired-password' })
  assert.equal(denied.at(-1).error, '灵栖 1.0 已取消账号密码登录，请前往网页端使用邮箱 6 位验证码登录')
  assert.equal(remote.requests.some(r => r.key === 'POST /api/v1/auth/login'), false)
})

test('邀请注册与团队加入沿用网页授权；邀请只显示一次，链接中的邀请码可识别', async () => {
  const code = 'c'.repeat(43)
  const remote = server({
    'GET /api/v1/account/invites': () => [200, { items: [], limit: 10 }],
    'GET /api/v1/teams': () => [200, { items: [] }],
    'GET /api/v1/devices': () => [200, { items: [] }],
  })
  const changes = []
  const manage = createAccountManage({ server: () => SERVER, account: () => 'me@example.test', deviceToken: async () => 'device', fetch: remote.fetch,
    sharing: { change: async (path, method, body) => {
      changes.push({ path, method, body })
      if (path === '/api/v1/account/invites') return { inviteId: 'i1', code: 'ABCD-EFGH-IJKL-MNOP', expiresAt: 1, ...body }
      if (path === '/api/v1/organizations/join' && body.code === code) return { id: 'org', name: '设计组' }
      throw Object.assign(new Error('invalid'), { code: 'TEAM_INVITE_INVALID' })
    } } })

  const invites = []
  const invitePanel = manage.invites.open(state => invites.push(state))
  await invitePanel.handle({ type: 'create', email: ' friend@example.test ', days: 99 })
  assert.equal(invites.at(-1).issued.code, 'ABCD-EFGH-IJKL-MNOP')
  assert.equal(invites.at(-1).issued.email, 'friend@example.test')
  assert.deepEqual(changes[0], { path: '/api/v1/account/invites', method: 'POST', body: { email: 'friend@example.test', days: 30 } })
  assert.equal(invites.at(-1).signupUrl, `${SERVER}/app/signup`)

  const orgs = []
  const orgPanel = manage.organizations.open(state => orgs.push(state))
  await orgPanel.handle({ type: 'join', code: `${SERVER}/app/organizations#invite=${code}` })
  assert.equal(orgs.at(-1).notice, '已加入组织「设计组」')
  await orgPanel.handle({ type: 'join', code: 'not-a-code' })
  assert.equal(orgs.at(-1).error, '团队邀请无效、已过期或已用过')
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

test('没有本人确认页了：账号管理不再给出安全增强（确认钥匙已停用，等你确认的在网页上同意）', () => {
  const manage = createAccountManage({ server: () => SERVER, account: () => 'me@example.test', deviceToken: async () => 'device', fetch: server({}).fetch })
  assert.equal('security' in manage, false)
})

test('修改整台设备的名称，保存后刷新，并允许恢复原名', async () => {
  const items = structuredClone(ITEMS)
  const remote = server({
    'GET /api/v1/devices': () => [200, { items }],
    'GET /api/v1/teams': () => [200, { items: [] }],
    'PATCH /api/v1/account/devices/home/name?identity=application': ({ token, body }) => {
      assert.equal(token, 'host')
      for (const item of items.filter(i => i.deviceGroup?.id === 'g-home')) {
        item.deviceGroup = { id: 'g-home', name: body.name ?? 'TOWER-PC', ...(body.name && { originalName: 'TOWER-PC' }) }
      }
      return [200, { status: 'updated' }]
    },
  })
  const manage = createAccountManage({ server: () => SERVER, account: () => 'owner@example.test',
    deviceToken: () => 'host', self: () => 'mac-host', fetch: remote.fetch })
  const states = []
  const panel = manage.clients.open(state => states.push(state))
  await panel.handle({ type: 'refresh' })
  const pc = () => states.at(-1).devices.find(d => d.nameTarget === 'home')
  const edit = name => panel.handle({ type: 'renameDevice', deviceId: pc().nameTarget, name })
  await edit('W/T')
  assert.ok(states.at(-1).error)
  assert.equal(pc().name, 'TOWER-PC')
  await edit('  WTGPC  ')
  assert.equal(pc().name, 'WTGPC')
  assert.equal(pc().originalName, 'TOWER-PC')
  assert.equal(pc().clients.length, 3)
  await edit(null)
  assert.equal(pc().name, 'TOWER-PC')
  assert.equal(pc().originalName, undefined)
  assert.equal(remote.requests.filter(r => r.key.startsWith('PATCH')).length, 2)
})
