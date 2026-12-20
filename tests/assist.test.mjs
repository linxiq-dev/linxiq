import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssistHost, formatCode, PRESETS } from '../products/linxiq-computer/assist.js'
import { assistCredentials, redeemAssist } from '../products/linxiq-computer/assist-client.js'

/** A fake Remote: `routes["METHOD /path"]` answers [status, body] (a function gets the request). */
function remote(routes) {
  const requests = []
  const fetch = async (url, init = {}) => {
    const target = new URL(url), key = `${init.method ?? 'GET'} ${target.pathname}`
    const body = init.body ? JSON.parse(init.body) : undefined
    requests.push({ key, search: target.search, body, authorization: init.headers?.authorization })
    const route = routes[key]
    if (!route) return new Response(JSON.stringify({ error: { code: 'METHOD_NOT_FOUND' } }), { status: 404 })
    const [status, data] = typeof route === 'function' ? await route(body, target) : route
    return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
  }
  return { fetch, requests }
}

const machine = (extra = {}) => ({ version: 1, code: '482913576', enabled: true, confirm: false, permissions: PRESETS.assist,
  password: { state: 'none' }, invites: [], sessions: [], ...extra })

test('被控端：认领设备码，打开协助页才生成密码，用过的密码不会偷偷再生成', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-assist-host-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  let state = machine(), secrets = []
  const { fetch, requests } = remote({
    'POST /api/v1/assist/machine': body => { secrets.push(body.machineSecret); return [200, state] },
    'GET /api/v1/assist/machine': () => [200, state],
    'PUT /api/v1/assist/machine/password': body => { state = { ...state, version: state.version + 1, password: { state: 'set', setAt: 1000 + state.version } }; return [200, state] },
  })
  const host = createAssistHost({ home, server: () => 'https://remote.test', token: async () => 'host-token', fetch })
  await host.start()
  assert.equal(host.status().code, '482913576')
  assert.equal(formatCode(host.status().code), '482 913 576')
  // Nobody has seen a password yet: none is made, and the device code alone lets nobody in.
  assert.equal(host.status().password.state, 'none')
  assert.equal(requests.some(request => request.key.startsWith('PUT')), false)
  assert.match(secrets[0], /^[A-Za-z0-9_-]{43}$/)
  // The page opened: a password, kept here (0600) for this Server.
  await host.actions.show()
  const first = host.password()
  assert.match(first, /^[a-hjkmnp-z2-9]{6}$/)
  assert.equal(host.status().password.ready, true)
  assert.equal(requests.find(request => request.key.startsWith('PUT')).body.password, first)
  // Someone used it: no new one is made without asking; the person may make another explicitly.
  state = { ...state, password: { state: 'used', setAt: state.password.setAt } }
  await host.refresh(true)
  assert.equal(host.password(), first)
  assert.equal(host.status().password.ready, false)
  assert.equal(requests.filter(request => request.key === 'PUT /api/v1/assist/machine/password').length, 1)
  await host.actions.rotate()
  assert.notEqual(host.password(), first)
  assert.equal(host.status().password.ready, true)
  // The secret stays with this installation across starts.
  host.stop()
  await host.start()
  assert.equal(secrets[1], secrets[0])
  assert.equal(JSON.parse(await readFile(join(home, 'assist', 'machine.json'), 'utf8')).secret, secrets[0])
})

test('被控端：复制出来的安装换一个设备码；旧服务端没有协助时安静地不提供', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-assist-host-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const secrets = []
  const { fetch } = remote({ 'POST /api/v1/assist/machine': body => {
    secrets.push(body.machineSecret)
    return secrets.length === 1 ? [409, { error: { code: 'ASSIST_MACHINE_CONFLICT' } }] : [200, machine({ code: '111222333' })]
  } })
  const host = createAssistHost({ home, server: () => 'https://remote.test', token: async () => 't', fetch })
  await host.start()
  assert.equal(host.status().code, '111222333')
  assert.notEqual(secrets[1], secrets[0])
  const old = createAssistHost({ home, server: () => 'https://remote.test', token: async () => 't', fetch: remote({}).fetch })
  await old.start()
  assert.equal(old.status().available, false); assert.equal(old.status().unsupported, true)
})

test('被控端：打开连接前确认后，长轮询拿到请求并允许', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-assist-host-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  let state = machine(), polls = 0, decided
  const request = { id: '0b9b2d2e-6c1a-4a8e-9f3b-2a1c3d4e5f60', controller: { name: 'MacBook', kind: 'person', guest: true }, permissions: PRESETS.assist,
    source: 'password', expiresAt: Date.now() + 30_000 }
  const { fetch } = remote({
    'POST /api/v1/assist/machine': [200, state],
    'PATCH /api/v1/assist/machine/settings': body => { state = { ...state, ...body, version: 2 }; return [200, state] },
    'GET /api/v1/assist/machine': (_, url) => {
      if (url.searchParams.get('wait')) { polls++; if (polls === 1) state = { ...state, version: 3, request } }
      return [200, state]
    },
    [`POST /api/v1/assist/requests/${request.id}`]: body => { decided = body; state = { ...state, version: 4, request: undefined }; return [200, { status: 'decided' }] },
  })
  const changes = []
  const host = createAssistHost({ home, server: () => 'https://remote.test', token: async () => 't', fetch, onChange: status => changes.push(status) })
  t.after(() => host.stop())
  await host.start()
  await host.actions.settings({ confirm: true })
  for (let i = 0; i < 50 && !host.status().request; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(host.status().request.controller.name, 'MacBook')
  assert.ok(changes.some(status => status.request?.id === request.id))
  await host.actions.decide({ requestId: request.id, allow: true })
  assert.deepEqual(decided, { allow: true })
})

test('控制端：识别设备码和协助码', () => {
  assert.deepEqual(assistCredentials('482 913-576', ' K7M2PX '), { deviceCode: '482913576', password: 'k7m2px' })
  assert.deepEqual(assistCredentials('ABCDE-FGHJK-MNPQR-STUVW'), { invite: 'abcde-fghjk-mnpqr-stuvw' })
  assert.throws(() => assistCredentials('482913576', ''), /临时密码/)
  assert.throws(() => assistCredentials('12345'), /设备码/)
})

test('控制端：兑换（等对方确认）、拒绝，以及本机令牌过期时刷新一次', async () => {
  const device = { deviceId: 'identity-1', name: 'TOWER-PC', platform: 'win32' }
  const active = { status: 'active', grantId: 'g', device, permissions: PRESETS.assist, endsAt: Date.now() + 3600_000, source: 'password' }
  let tokens = 0
  const link = { cache: { at: 1, devices: [] }, api: { baseUrl: 'https://remote.test',
    authenticate: async () => ({ accessToken: 'old' }), refreshCredentials: async () => { tokens++; return { accessToken: 'new' } } } }
  let answer = 'active'
  const { fetch, requests } = remote({
    'POST /api/v1/assist/redeem': body => body.invite ? [401, { error: { code: 'ASSIST_CREDENTIALS_INVALID' } }] : [202, { status: 'awaiting', requestId: 'r1', expiresAt: Date.now() + 30_000 }],
    'GET /api/v1/assist/requests/r1': () => [200, answer === 'active' ? active : { status: answer }],
  })
  const waited = []
  const redeemed = await redeemAssist(link, { deviceCode: '482913576', password: 'k7m2px' }, { fetch, onWaiting: at => waited.push(at) })
  assert.equal(redeemed.device.deviceId, 'identity-1')
  assert.equal(waited.length, 1)
  assert.equal(link.cache, undefined)
  assert.equal(requests.find(request => request.key === 'GET /api/v1/assist/requests/r1').search, '?wait=25000')
  answer = 'declined'
  await assert.rejects(redeemAssist(link, { deviceCode: '482913576', password: 'k7m2px' }, { fetch }), /拒绝/)
  await assert.rejects(redeemAssist(link, { invite: 'abcde-fghjk-mnpqr-stuvw' }, { fetch }), error => error.code === 'ASSIST_CREDENTIALS_INVALID' && /失效/.test(error.message))
  assert.equal(tokens, 0)
  // This controller's own token was refused: refreshed once, then the redeem goes through.
  let refused = true
  const retry = remote({ 'POST /api/v1/assist/redeem': () => refused ? (refused = false, [401, { error: { code: 'TOKEN_EXPIRED' } }]) : [200, active] })
  assert.equal((await redeemAssist(link, { invite: 'abcde-fghjk-mnpqr-stuvw' }, { fetch: retry.fetch })).grantId, 'g')
  assert.equal(tokens, 1)
  assert.deepEqual(retry.requests.map(request => request.authorization), ['Bearer old', 'Bearer new'])
})

test('被控端：还没连上 Remote 时读状态不报错（之前 localPassword 读了不存在的密码文件）', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-assist-host-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const host = createAssistHost({ home, server: () => undefined, token: async () => undefined, fetch: remote({}).fetch })
  assert.doesNotThrow(() => host.status())
  assert.equal(host.password(), undefined)
})
