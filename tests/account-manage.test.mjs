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
  assert.equal(states.at(-1).error, '账号密码不正确')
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

test('本人确认页：服务端停用了确认钥匙时，只说明现在在账号上点同意，不再登记或打开安全增强', async () => {
  const manage = createAccountManage({ server: () => SERVER, account: () => 'me@example.test', deviceToken: async () => 'device',
    fetch: server({}).fetch, approvals: { platformSupportsApproval: true, protection: async () => ({ enabled: false, retired: true, computers: [] }),
      approvalState: async () => { throw new Error('not asked when retired') } } })
  const states = []
  manage.security.open(state => states.push(state))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(states.at(-1).retired, true)
  assert.equal(states.at(-1).supported, true)
})

test('权限页：按电脑列出 Agent（收窄的写明范围）、连接器、分享出去的服务、已停用、操作记录；收窄、停用、收回、恢复都发到对的接口', async () => {
  const sent = []
  const fetch = async (url, init = {}) => {
    const { pathname, search } = new URL(url), method = init.method ?? 'GET'
    if (method !== 'GET') { sent.push([method, pathname, init.body ? JSON.parse(init.body) : undefined]); return new Response('{}') }
    const data = {
      '/api/v1/account/devices': { items: [
        { deviceId: 'home', name: 'HOME-PC', role: 'host', online: true, physicalDeviceId: 'p-home' },
        { deviceId: 'box', name: 'muse-sandbox', role: 'host', online: true, addedBy: 'muse' },
        { deviceId: 'cc', name: 'HOME-PC-claude-code', role: 'client', agent: true, online: true, physicalDeviceId: 'p-home' },
        { deviceId: 'muse', name: 'muse', role: 'client', agent: true, online: false, scopes: { devices: ['box'], abilities: ['services'] } },
        { deviceId: 'me', name: 'MacBook', role: 'client', online: true }] },
      '/api/v1/account/devices/suspended': { items: [{ id: 'old', name: '旧笔记本', agent: false, restoreUntil: Date.now() + 86_400_000 }] },
      '/api/v1/oauth/grants': { items: [{ id: 'g1', client: 'claude.ai', service: { id: 's1', name: '知识库', host: 'kb.example' }, usedAt: 1 }] },
      '/api/v1/account/policy': { preset: 'recommended', canConfirm: false },
      '/api/v1/workbench/services': { items: [{ id: 's1', name: '知识库', grants: [{}], shares: [], organizations: [] }, { id: 's2', name: '私有', grants: [], shares: [] }] },
      '/api/v1/account/activity': { items: [{ at: Date.now(), action: 'tool:computer/command', actor: { kind: 'agent', name: 'HOME-PC-claude-code' }, device: { id: 'home', name: 'HOME-PC' }, ok: true }] },
    }[pathname]
    if (pathname === '/api/v1/account/activity') assert.match(search, /limit=40/)
    return new Response(JSON.stringify(data ?? {}))
  }
  // Changes go the way the tray's do: this computer's own credentials (service-sharing.js change).
  const approvals = { change: async (path, method, body) => { sent.push([method, path, body]); return {} } }
  const manage = createAccountManage({ server: () => SERVER, account: () => 'me@example.test', self: () => 'home', deviceToken: async () => 'device', fetch, approvals })
  const states = []
  const page = manage.permissions.open(state => states.push(state))
  await page.refresh()
  await new Promise(resolve => setTimeout(resolve, 20))
  const state = states.at(-1)
  assert.deepEqual(state.agents.map(agent => [agent.name, agent.on ?? null, agent.scopes?.abilities ?? null, agent.added]),
    [['HOME-PC-claude-code', 'HOME-PC', null, []], ['muse', null, ['services'], ['box']]])
  assert.deepEqual(state.computers.map(computer => computer.name), ['HOME-PC', 'muse-sandbox'])
  assert.deepEqual(state.connectors, [{ id: 'g1', client: 'claude.ai', service: '知识库', usedAt: 1 }])
  assert.deepEqual(state.shared.map(item => item.name), ['知识库'])
  assert.equal(state.suspended[0].name, '旧笔记本')
  assert.deepEqual([state.activity[0].who, state.activity[0].what, state.activity[0].where], ['Agent「HOME-PC-claude-code」', '执行命令', 'HOME-PC'])
  assert.match(state.activity[0].when, /^\d\d:\d\d$/)

  await page.handle({ type: 'narrow', id: 'muse', scopes: { devices: ['box'], abilities: ['services', 'control'] } })
  await page.handle({ type: 'narrow', id: 'muse', scopes: null })
  await page.handle({ type: 'suspend', id: 'cc' })
  await page.handle({ type: 'revokeConnector', id: 'g1' })
  await page.handle({ type: 'restore', id: 'old' })
  assert.deepEqual(sent, [
    ['PUT', '/api/v1/account/agents/muse/scopes', { scopes: { devices: ['box'], abilities: ['services', 'control'] } }],
    ['PUT', '/api/v1/account/agents/muse/scopes', { scopes: null }],
    ['DELETE', '/api/v1/account/devices/cc', undefined],
    ['DELETE', '/api/v1/oauth/grants/g1', undefined],
    ['POST', '/api/v1/account/devices/old/restore', {}],
  ])
})

test('权限页的等你确认：客户端不审批，“在浏览器里确认”只打开网页的「权限」', async () => {
  const remote = server({ 'GET /api/v1/account/confirmations': () => [200, { items: [{ id: 'c1', title: 'Claude Code 想在账号记事本里新增一条', deviceName: 'MacBook', details: ['服务器：hk-relay'], expiresAt: Date.now() + 3600_000 }] }],
    'GET /api/v1/account/policy': () => [200, { preset: 'recommended', canConfirm: false }] })
  // Every other read of the page: nothing there.
  const fetch = async (url, init = {}) => { const response = await remote.fetch(url, init); return response.status === 404 && (init.method ?? 'GET') === 'GET' ? new Response(JSON.stringify({ items: [] })) : response }
  const opened = []
  const manage = createAccountManage({ server: () => SERVER, account: () => 'me@example.test', deviceToken: async () => 'device', fetch,
    open: url => opened.push(url), approvalsUrl: () => `${SERVER}/app/access` })
  const states = []
  const panel = manage.permissions.open(state => states.push(state))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(states.at(-1).waiting[0].title, 'Claude Code 想在账号记事本里新增一条')
  await panel.handle({ type: 'answer', id: 'c1', allow: true })
  await panel.handle({ type: 'approvals', id: 'c1' })
  assert.deepEqual(opened, [`${SERVER}/app/access`])
  assert.match(states.at(-1).notice, /已在浏览器里打开「权限」/)
  assert.equal(remote.requests.some(r => r.key.startsWith('POST /api/v1/account/confirmations')), false, 'nothing is answered from here')
})
