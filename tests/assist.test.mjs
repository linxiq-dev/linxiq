import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssistHost, formatCode, PRESETS } from '../products/linxiq-computer/assist.js'
import { assistCredentials, assistMessage, endAssist, incomingInvites, redeemAssist } from '../products/linxiq-computer/assist-client.js'

const strictKeys = (obj, allowed) => {
  for (const k of Object.keys(obj ?? {})) if (!allowed.includes(k)) throw Object.assign(new Error(`unrecognized key ${k}`), { code: 'INVALID_REQUEST', status: 400 })
}

/**
 * Minimal Linxiq 1.0 `/api/v1/assist` in-memory server implementing `assist_grants` semantics (strict bodies,
 * one-time tempPassword on create, helper binding on redeem, leave vs revoke).
 */
function remote1({ deviceId = 'dev-target-1', supportsGrants = true } = {}) {
  const grants = []
  let seq = 0, now = Date.now(), wsTickets = 0
  const requests = []
  const toDto = g => ({
    id: g.id, ownerUserId: g.ownerUserId, targetDeviceId: g.targetDeviceId, grantType: g.grantType, deviceCode: g.deviceCode,
    permissions: { ...g.permissions }, helperUserId: g.helperUserId, helperDeviceId: g.helperDeviceId,
    controllerKind: g.controllerKind, controllerName: g.controllerName,
    expiresAt: g.expiresAt, revokedAt: g.revokedAt, createdAt: g.createdAt,
  })
  const fetch = async (url, init = {}) => {
    const target = new URL(url), path = target.pathname, method = init.method ?? 'GET'
    const key = `${method} ${path}`
    const body = init.body ? JSON.parse(init.body) : undefined
    requests.push({ key, path, method, body, authorization: init.headers?.authorization })
    const reply = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
    if (!supportsGrants) return reply(404, { error: { code: 'METHOD_NOT_FOUND' } })

    try {
      if (path === '/api/v1/assist/grants' && method === 'GET') {
        return reply(200, { items: grants.filter(g => g.revokedAt === null && g.expiresAt > now).map(toDto), nextCursor: null })
      }
      if (path === '/api/v1/assist/grants' && method === 'POST') {
        strictKeys(body, ['targetDeviceId', 'grantType', 'permissions', 'ttlMinutes', 'ttlSeconds'])
        if (!body.targetDeviceId) return reply(400, { error: { code: 'INVALID_REQUEST' } })
        const id = `grant-${++seq}`
        const g = {
          id, ownerUserId: 'owner-1', targetDeviceId: body.targetDeviceId, grantType: body.grantType ?? 'link',
          deviceCode: body.grantType === 'device_code' ? '482913576' : null,
          permissions: { mode: 'control', files: true, commands: true, agents: true, clipboard: true, ...(body.permissions ?? {}) },
          helperUserId: null, helperDeviceId: null, controllerKind: 'person', controllerName: null,
          expiresAt: now + (body.ttlMinutes ?? 120) * 60_000, revokedAt: null, createdAt: now++,
        }
        grants.push(g)
        return reply(201, {
          id, expiresAt: g.expiresAt, grant: toDto(g),
          ...(g.grantType === 'device_code' ? { deviceCode: g.deviceCode, tempPassword: `pw${String(seq).padStart(4, '0')}` } : { token: `lxq_ast_token${seq}ABCDEFGHIJKLMNOPQRSTUV` }),
        })
      }
      if (path === '/api/v1/assist/redeem' && method === 'POST') {
        strictKeys(body, ['token', 'deviceCode', 'tempPassword', 'controllerKind', 'controllerName'])
        const g = grants.find(item => item.revokedAt === null && (
          body.token ? gTokenHash(item) === body.token : item.grantType === 'device_code' && item.deviceCode === body.deviceCode && item._pw === body.tempPassword
        ))
        if (!g) return reply(404, { error: { code: 'ASSIST_NOT_FOUND' } })
        g.helperUserId = 'helper-user-1'
        g.helperDeviceId = 'helper-dev-1'
        if (!g.controllerName) { g.controllerKind = body.controllerKind ?? 'person'; g.controllerName = body.controllerName ?? null }
        const dto = toDto(g)
        return reply(200, {
          status: 'active', grantId: g.id, wsTicket: `ws-ticket-${++wsTickets}`,
          device: { deviceId: g.targetDeviceId, name: '客厅 Mac' }, targetDeviceName: '客厅 Mac',
          targetDeviceIdentityPubkey: 'aWRlbnRpdHktcHVia2V5LTE=', permissions: dto.permissions,
          endsAt: g.expiresAt, expiresAt: g.expiresAt, source: g.grantType === 'link' ? 'invite' : 'password', grant: dto,
        })
      }
      let m
      if ((m = /^\/api\/v1\/assist\/grants\/([^/]+)\/leave$/.exec(path)) && method === 'POST') {
        const g = grants.find(item => item.id === decodeURIComponent(m[1]))
        if (!g || g.revokedAt !== null) return reply(404, { error: { code: 'ASSIST_NOT_FOUND' } })
        g.helperUserId = null
        if (g.grantType === 'link') g.revokedAt = now
        return reply(200, { ok: true })
      }
      if ((m = /^\/api\/v1\/assist\/grants\/([^/]+)\/elevate$/.exec(path)) && method === 'POST') {
        strictKeys(body, ['permissions'])
        const g = grants.find(item => item.id === decodeURIComponent(m[1]))
        if (!g) return reply(404, { error: { code: 'ASSIST_NOT_FOUND' } })
        g.permissions = { ...g.permissions, ...body.permissions }
        if (g.permissions.files || g.permissions.commands || g.permissions.agents) g.permissions.mode = 'control'
        return reply(200, { grant: toDto(g) })
      }
      if ((m = /^\/api\/v1\/assist\/grants\/([^/]+)$/.exec(path)) && method === 'DELETE') {
        const g = grants.find(item => item.id === decodeURIComponent(m[1]))
        if (!g) return reply(404, { error: { code: 'ASSIST_NOT_FOUND' } })
        if (g.revokedAt === null) g.revokedAt = now
        return reply(200, { ok: true })
      }
    } catch (error) {
      return reply(error.status ?? 400, { error: { code: error.code ?? 'INVALID_REQUEST', message: error.message } })
    }
    return reply(404, { error: { code: 'METHOD_NOT_FOUND' } })
  }
  function gTokenHash(g) { return g._token }
  // Wrap POST create to remember link token & temp password for redeem matching.
  const baseFetch = fetch
  const wrapped = async (url, init = {}) => {
    const res = await baseFetch(url, init)
    if (res.status === 201 && url.toString().endsWith('/api/v1/assist/grants')) {
      const clone = res.clone()
      const data = await clone.json()
      const g = grants.find(item => item.id === data.id)
      if (g) { g._token = data.token; g._pw = data.tempPassword }
    }
    return res
  }
  return { fetch: wrapped, requests, grants, rawGrants: grants }
}

test('被控端 1.0：device_code 临时密码懒生成、0600 本地保存、轮换与撤销走 1.0 grants REST', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-assist-host-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const api = remote1()
  const host = createAssistHost({ home, server: () => 'https://remote.test', token: async () => 'dev-token', deviceId: () => 'dev-target-1', fetch: api.fetch })
  t.after(() => host.stop())
  await host.start()
  assert.equal(host.status().available, true)
  assert.equal(host.status().code, undefined, 'no device_code grant exists until the page asks')
  assert.equal(host.password(), undefined)

  await host.actions.show()
  const first = host.password()
  assert.match(first, /^pw\d{4}$/)
  assert.equal(host.status().code, '482913576')
  assert.equal(host.status().codeText, formatCode('482913576'))
  assert.equal(host.status().password.ready, true)
  if (process.platform !== 'win32') {
    assert.equal((await stat(join(home, 'assist', 'password.json'))).mode & 0o777, 0o600)
  } else {
    assert.ok((await stat(join(home, 'assist', 'password.json'))).size > 0)
  }
  assert.ok(!JSON.stringify(host.status()).includes(first), 'plaintext temp password never appears in status()')

  // Non-strict fields never reach POST /grants; strict schema keys only.
  const createBody = api.requests.find(r => r.method === 'POST' && r.path === '/api/v1/assist/grants').body
  assert.deepEqual(Object.keys(createBody).sort(), ['grantType', 'permissions', 'targetDeviceId', 'ttlMinutes'])
  assert.equal(createBody.targetDeviceId, 'dev-target-1')

  // Someone redeemed it (native link path): status.sessions has strict 4-key permissions and exact controller shape.
  api.rawGrants[0].helperUserId = 'helper-user-1'
  api.rawGrants[0].controllerKind = 'agent'
  api.rawGrants[0].controllerName = 'Claude Code'
  await host.refresh(true)
  assert.equal(host.password(), first, 'an existing password is never silently rotated')
  assert.deepEqual(host.status().sessions[0], {
    grantId: api.rawGrants[0].id, id: api.rawGrants[0].id,
    controller: { name: 'Claude Code', kind: 'agent', guest: false },
    permissions: { mode: 'control', files: true, commands: true, agents: true },
    endsAt: api.rawGrants[0].expiresAt, expiresAt: api.rawGrants[0].expiresAt, startedAt: api.rawGrants[0].createdAt,
    source: 'password', state: 'active',
  })
  assert.equal(host.activeTargetGrants()[0].claimed, true)

  // Widen via /elevate (strict {permissions}) and end via DELETE.
  await host.actions.widen({ grantId: api.rawGrants[0].id, add: ['agents'] })
  const widenReq = api.requests.find(r => r.path.endsWith('/elevate'))
  assert.deepEqual(widenReq.body, { permissions: { mode: 'control', agents: true } })

  await host.actions.rotate()
  assert.notEqual(host.password(), first)
  assert.equal(api.rawGrants[0].revokedAt !== null, true)

  const activeBeforeEnd = host.activeTargetGrants().length
  assert.equal(activeBeforeEnd, 1)
  await host.actions.end({})
  assert.equal(host.status().sessions.length, 0)
  assert.equal(host.activeTargetGrants().length, 0)
})

test('被控端 1.0：协助链接 invite 返回 lxq_ast_ 链接与 /assist/<token> URL，作废走 DELETE', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-assist-host-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const api = remote1()
  const host = createAssistHost({ home, server: () => 'https://remote.test/', token: async () => 'dev-token', deviceId: () => 'dev-target-1', fetch: api.fetch })
  t.after(() => host.stop())
  await host.start()
  const invite = await host.actions.invite({ preset: 'view', sessionMinutes: 30 })
  assert.match(invite.token, /^lxq_ast_/)
  assert.equal(invite.url, `https://remote.test/assist/${invite.token}`)
  assert.equal(invite.expiresAt, api.rawGrants[0].expiresAt)
  assert.equal(host.status().invites.length, 1)
  await host.actions.withdraw({ id: invite.id })
  assert.equal(host.status().invites.length, 0)
})

test('被控端 1.0：未连 Remote 安静待命；旧服务端没有 /assist/grants 时标记 unsupported 不空转', async t => {
  const home = await mkdtemp(join(tmpdir(), 'linxiq-assist-host-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  let origin
  let calls = 0
  const counting = async (url, init) => { calls++; return remote1().fetch(url, init) }
  const host = createAssistHost({ home, server: () => origin, token: async () => 't', deviceId: () => 'dev-target-1', fetch: counting })
  t.after(() => host.stop())
  await host.start()
  assert.equal(calls, 0)
  assert.doesNotThrow(() => host.status())
  assert.equal(host.password(), undefined)

  const old = createAssistHost({ home, server: () => 'https://remote.test', token: async () => 't', deviceId: () => 'dev-target-1', fetch: remote1({ supportsGrants: false }).fetch })
  await old.start()
  assert.equal(old.status().available, false)
  assert.equal(old.status().unsupported, true)
  old.stop()
})

test('控制端 1.0：识别 9 位设备码+6 位临时密码、lxq_ast_ 令牌与 /assist/ 链接', () => {
  assert.deepEqual(assistCredentials('482 913-576', ' K7M2PX '), { deviceCode: '482913576', tempPassword: 'k7m2px' })
  assert.deepEqual(assistCredentials('lxq_ast_ABCdef1234567890_-xyz'), { token: 'lxq_ast_ABCdef1234567890_-xyz' })
  assert.deepEqual(assistCredentials('https://linxiq.com/assist/lxq_ast_ABCdef1234567890_-xyz?x=1'), { token: 'lxq_ast_ABCdef1234567890_-xyz' })
  assert.throws(() => assistCredentials('482913576', ''), /临时密码/)
  assert.throws(() => assistCredentials('12345'), /设备码|协助链接/)
})

test('控制端 1.0：redeem 同步返回 active、严格字段、Agent controllerKind、清缓存；令牌过期刷新一次', async () => {
  const api = remote1()
  const host = createAssistHost({ home: await mkdtemp(join(tmpdir(), 'lx-h-')), server: () => 'https://remote.test', token: async () => 't', deviceId: () => 'dev-target-1', fetch: api.fetch })
  await host.start()
  const linkInvite = await host.actions.invite({})

  const link = { cache: { at: 1, devices: [] }, api: { baseUrl: 'https://remote.test', authenticate: async () => ({ accessToken: 'old' }), refreshCredentials: async () => ({ accessToken: 'new' }) } }
  const redeemed = await redeemAssist(link, assistCredentials(`https://remote.test/assist/${linkInvite.token}`), { fetch: api.fetch, controllerKind: 'agent', controllerName: 'Codex' })
  assert.equal(redeemed.device.deviceId, 'dev-target-1')
  assert.equal(redeemed.grantId, linkInvite.grantId)
  assert.equal(redeemed.source, 'invite')
  assert.ok(redeemed.wsTicket.startsWith('ws-ticket-'))
  assert.equal(redeemed.targetDeviceIdentityPubkey, 'aWRlbnRpdHktcHVia2V5LTE=')
  assert.equal(link.cache, undefined)
  const redeemReq = api.requests.filter(r => r.path === '/api/v1/assist/redeem').at(-1)
  assert.deepEqual(redeemReq.body, { token: linkInvite.token, controllerKind: 'agent', controllerName: 'Codex' })

  // Guest redeem -> 403 AUTH_REQUIRED mapped to a clear message; 401 TOKEN_EXPIRED refreshes once.
  const guestFetch = async () => new Response(JSON.stringify({ error: { code: 'AUTH_REQUIRED' } }), { status: 403 })
  await assert.rejects(redeemAssist(link, { token: linkInvite.token }, { fetch: guestFetch }), /登录/)
  assert.match(assistMessage({ code: 'ASSIST_NOT_FOUND' }), /协助链接/)

  let refused = true, refreshes = 0
  const retryFetch = async (url, init) => {
    if (refused) { refused = false; return new Response(JSON.stringify({ error: { code: 'TOKEN_EXPIRED' } }), { status: 401 }) }
    return api.fetch(url, init)
  }
  const link2 = { ...link, api: { ...link.api, refreshCredentials: async () => { refreshes++; return { accessToken: 'new' } } } }
  const again = await redeemAssist(link2, { token: linkInvite.token }, { fetch: retryFetch })
  assert.equal(again.grantId, linkInvite.grantId)
  assert.equal(refreshes, 1)

  // Helper ends via /leave (1.0 link grant leave revokes it).
  await endAssist(link, redeemed.grantId, { fetch: api.fetch })
  assert.equal(api.requests.some(r => r.method === 'POST' && r.path === `/api/v1/assist/grants/${redeemed.grantId}/leave`), true)
  await assert.rejects(redeemAssist(link2, { token: linkInvite.token }, { fetch: api.fetch }), error => error.code === 'ASSIST_NOT_FOUND')

  assert.deepEqual(await incomingInvites(link), [])
  host.stop()
})
