import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import test from 'node:test'
import { RTCPeerConnection } from 'werift'
import { browserLanAddresses } from '../products/linxiq-computer/service-browser-direct.js'
import { createGateway } from '../products/linxiq-computer/service-gateway.js'
import { normalizeDirectPaths } from '../products/linxiq-computer/service-direct-resource.js'

test('浏览器直连只选择可信接口和明确发布的只读路径', async () => {
  assert.deepEqual(browserLanAddresses({
    'Tailscale Tunnel': [{ address: '100.64.0.1' }, { address: 'fd00::10' }],
    en0: [{ address: '192.168.1.2' }, { address: 'fe80::1%en0' }, { address: 'fd01::2' }],
  }), { udp4: '192.168.1.2', udp6: 'fd01::2' })
  assert.deepEqual(normalizeDirectPaths(['/media/', '/media/']), ['/media/'])
  for (const path of ['/', '/media/../secret', '/_linxiq/direct.js', '/mcp', '/media/api/', '/media/%2e']) {
    assert.throws(() => normalizeDirectPaths([path]), { code: 'INVALID_ARGUMENT' })
  }
  const binding = { service: 'fixture', host: 'fixture-dev.linxiq.test', version: 2, user: 'fixture-user' }
  const service = { id: binding.service, host: binding.host, active: true, directPaths: ['/media/'], userIds: [binding.user],
    target: new URL('http://127.0.0.1:34567'), version: binding.version }
  const gateway = createGateway({ route: id => id === service.id ? service : undefined })
  assert.ok(gateway.directRoute(binding))
  const get = { method: 'GET', path: '/media/example.mp4', headers: {} }
  for (const input of [{ method: 'POST' }, { path: 'https://elsewhere.test/media/example.mp4' }, { path: '/media/../../../private' },
    { path: '/media/%2e%2e/private' }, { path: '/media/api/secret' }, { path: '/media/x?where=private' },
    { headers: { cookie: 'fixture' } }, { headers: { accept: 'text/event-stream' } }, { headers: { range: 'bytes=0-1,4-5' } }]) {
    await assert.rejects(gateway.directRead(binding, { ...get, ...input }), { code: 'POLICY' })
  }
  assert.equal(gateway.directRoute({ ...binding, version: 1 }), undefined)
  assert.equal(gateway.directRoute({ ...binding, user: 'outside' }), undefined)
  service.target = new URL('http://192.168.1.10:34567')
  assert.equal(gateway.directRoute(binding), undefined)
})

test('浏览器直连的 ICE-Lite 只连本地 STUN 夹具，两种地址族各自查询', async t => {
  const v4 = createSocket('udp4'), v6 = createSocket({ type: 'udp6', ipv6Only: true })
  v4.bind(0, '127.0.0.1'); await once(v4, 'listening')
  t.after(() => v4.close())
  v6.bind(v4.address().port, '::1')
  try { await once(v6, 'listening') } catch (error) { t.skip(error.code); return }
  t.after(() => v6.close())
  let v4Calls = 0, v6Calls = 0
  v4.on('message', () => { v4Calls++ })
  v6.on('message', () => { v6Calls++ })
  const peer = new RTCPeerConnection({ iceLite: true, iceStunWithIceLite: true, iceStunGatherTimeout: 0.18,
    iceServers: [{ urls: 'stun:localhost:' + v4.address().port }], iceInterfaceAddresses: { udp4: '127.0.0.1', udp6: '::1' },
    iceAdditionalHostAddresses: ['127.0.0.1', '::1'] })
  t.after(() => peer.close())
  peer.createDataChannel('fixture')
  const began = performance.now()
  await peer.setLocalDescription(await peer.createOffer())
  const until = began + 1200
  while ((!v4Calls || !v6Calls) && performance.now() < until) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(v4Calls > 0)
  assert.ok(v6Calls > 0)
  assert.ok(performance.now() < until)
})
