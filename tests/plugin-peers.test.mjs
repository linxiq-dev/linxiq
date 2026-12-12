import assert from 'node:assert/strict'
import test from 'node:test'
import { pluginPeers } from '../products/linxiq-computer/plugins/peers.js'

const uuid = number => '6f3cebdf-860e-4779-82f0-' + String(number).padStart(12, '0')
const hostId = uuid(1)
const membershipId = 'account:0123456789abcdef'
const credentials = { server: 'https://remote.example/base', token: 'host-testing-token', hostId }
const member = (number, extra = {}) => ({
  deviceId: uuid(number), identityId: uuid(200 + number), deviceGroup: { id: uuid(300 + number), name: 'physical group' },
  name: `Remote client ${number}`, role: 'client', online: true, lastSeenAt: 1700000000000, needsSignIn: false,
  platform: 'win32', clientVersion: 'test', membershipId, identityKey: 'private fixture should never escape', ...extra,
})
const host = member(1, { role: 'host', name: 'Local host', connectionSource: 'linxiq' })
const agent = (number, scopes) => member(number, { agent: true, connectionSource: 'linxiq-agent', ...(scopes !== undefined && { scopes }) })

test('reads only the Remote endpoint directory and projects IDs with safe names', async () => {
  const onlineAgent = agent(2)
  const offlineAgent = { ...agent(3, { devices: '*', abilities: ['plugins'] }), online: false, displayName: '本机\u202e助手' }
  const ownClient = member(4, { connectionSource: 'linxiq', deviceType: 'app', displayName: 'Local Viewer' })
  const thisHostOnly = agent(5, { devices: [hostId], abilities: ['control', 'plugins'] })
  const sharedDevices = [member(6, { displayName: 'foreign shared device' })]
  const result = await pluginPeers({ ...credentials, fetch: async (url, options) => {
    assert.equal(String(url), 'https://remote.example/api/v1/account/devices')
    assert.equal(options.headers.authorization, `Bearer ${credentials.token}`)
    assert.equal(options.method, 'GET')
    assert.equal(options.redirect, 'error')
    assert.equal(options.cache, 'no-store')
    assert.equal(options.signal.aborted, false)
    return Response.json({ items: [host, onlineAgent, offlineAgent, ownClient, thisHostOnly], sharedDevices })
  } })
  assert.deepEqual(result, { items: [
    { id: uuid(2), name: 'Remote client 2' }, { id: uuid(3), name: '本机 助手' },
    { id: uuid(4), name: 'Local Viewer' }, { id: uuid(5), name: 'Remote client 5' },
  ] })
})

test('excludes group and application identities, outside, managed and invalid clients, and insufficient scopes', async () => {
  const result = await pluginPeers({ ...credentials, fetch: async () => Response.json({ items: [
    host,
    member(2, { endpointId: uuid(20) }),
    member(3, { role: 'group' }),
    member(4, { role: 'identity' }),
    member(5, { role: 'host', addedBy: uuid(4) }),
    member(6, { guest: true }),
    member(7, { organizationShare: {} }),
    member(8, { assistGrant: {} }),
    member(9, { organization: {} }),
    member(10, { authorization: 'assist' }),
    member(11, { membershipId: 'account:1111111111111111' }),
    member(12, { needsSignIn: true, online: false }),
    member(13, { managedHost: true }),
    member(14, { revoked: true }),
    member(15, { suspendedAt: 1700000000000 }),
    agent(16, { devices: '*', abilities: ['control', 'browser'] }),
    agent(17, { devices: [uuid(42)], abilities: ['plugins'] }),
    agent(18, { devices: [host.identityId, host.deviceGroup.id], abilities: ['plugins'] }),
    agent(19, { devices: hostId, abilities: ['plugins'] }),
    agent(20, { devices: '*', abilities: 'plugins' }),
    agent(21, null),
    member(22, { deviceId: 'unsafe/endpoint' }),
    member(23, { name: '', displayName: '\u202e' }),
    member(24),
    member(24, { membershipId: 'account:1111111111111111' }),
    agent(25, { devices: [hostId, null], abilities: ['plugins'] }),
    agent(26, { devices: [hostId], abilities: ['plugins', {}] }),
    ['not a row'],
    null,
  ] }) })
  assert.deepEqual(result, { items: [] })
})

test('refuses an unbound host, malformed response or Remote failure without exposing payloads', async () => {
  const detail = 'test-sensitive-failure-detail'
  const responses = [
    async () => { throw new Error(detail) },
    async () => Response.json({ error: detail, items: [host, member(2)] }, { status: 401 }),
    async () => Response.json({ error: detail, devices: [host, member(2)] }),
    async () => Response.json({ items: [{ ...host, endpointId: uuid(29) }, member(2)] }),
    async () => Response.json({ items: [member(2)] }),
    async () => Response.json({ items: [host, { ...host }, member(2)] }),
    async () => new Response(detail),
  ]
  for (const fetch of responses) {
    await assert.rejects(pluginPeers({ ...credentials, fetch }), error => {
      assert.match(error.message, /无法读取同账号控制端/)
      assert.doesNotMatch(error.message, new RegExp(detail))
      return true
    })
  }
})

test('does not send a bearer token when the inputs or server origin are invalid', async () => {
  for (const invalid of [
    { token: 'unsafe\r\nheader' }, { server: 15 }, { hostId: 'physical-group' },
    { server: 'file:///tmp/example' }, { server: 'https://username:password@example.test' },
  ]) {
    let requested = false
    await assert.rejects(pluginPeers({ ...credentials, ...invalid, fetch: async () => { requested = true } }))
    assert.equal(requested, false)
  }
})
