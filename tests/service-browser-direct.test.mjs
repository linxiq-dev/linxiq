import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import test from 'node:test'
import { RTCPeerConnection } from 'werift'
import { browserLanAddresses, createBrowserDirectBridge } from '../products/linxiq-computer/service-browser-direct.js'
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

test('浏览器直连 WSS 桥接：处理 rtc.offer/rtc.candidates/rtc.close，守卫白名单、过期与即时撤权', async t => {
  const serviceId = '11111111-1111-4111-8111-111111111111'
  const userId = '22222222-2222-4222-8222-222222222222'
  let active = true
  const service = {
    id: serviceId,
    host: 'media.app.linxiq.cn:20444',
    active: true,
    directPaths: ['/media/'],
    userIds: [userId],
    target: new URL('http://127.0.0.1:34567'),
    version: 3,
  }
  const gateway = createGateway({ route: id => id === serviceId ? { ...service, active } : undefined })
  let fakeNow = Date.now()
  const bridge = createBrowserDirectBridge({
    gateway,
    addresses: () => ({ udp4: '127.0.0.1' }),
    iceServers: [],
    now: () => fakeNow,
  })
  t.after(() => bridge.close())

  // Create a real Werift browser-side offer so SDP negotiation runs for real.
  const browserPc = new RTCPeerConnection({ iceServers: [] })
  t.after(() => browserPc.close())
  browserPc.createDataChannel('linxiq-resource-v1', { ordered: true, protocol: 'linxiq-resource-v1' })
  const offerDesc = await browserPc.createOffer()
  await browserPc.setLocalDescription(offerDesc)

  // Expired or unauthorized offers are rejected synchronously before opening a PeerConnection.
  const sent = []
  assert.equal(bridge.onOffer({
    id: 'rtc_expired_session_01',
    service: serviceId,
    host: service.host,
    version: 3,
    user: userId,
    expiresAt: fakeNow - 1,
    sdp: offerDesc.sdp,
    candidates: [],
  }, frame => sent.push(frame)), false)
  assert.equal(bridge.onOffer({
    id: 'rtc_unauth_session_01',
    service: serviceId,
    host: service.host,
    version: 2,
    user: userId,
    expiresAt: fakeNow + 60_000,
    sdp: offerDesc.sdp,
    candidates: [],
  }, frame => sent.push(frame)), false)

  // Short 4-second handshake ticket in rtc.offer upgrades to sessionMs upon connection, emitting
  // periodic rtc.connected heartbeats past the 4s handshake window, and closes when sessionMs ends.
  const hbSent = []
  let fakePcStateSub
  const hbBridge = createBrowserDirectBridge({
    gateway,
    addresses: () => ({ udp4: '127.0.0.1' }),
    iceServers: [],
    now: () => fakeNow,
    heartbeatMs: 30,
    sessionMs: 60_000,
    createPeerConnection: () => ({
      connectionStateChange: { subscribe: fn => { fakePcStateSub = fn } },
      onDataChannel: { subscribe: () => {} },
      onIceCandidate: { subscribe: () => {} },
      setRemoteDescription: async () => {},
      addIceCandidate: async () => {},
      createAnswer: async () => ({ sdp: 'v=0\r\n' }),
      setLocalDescription: async () => {},
      close: async () => {},
    }),
  })
  t.after(() => hbBridge.close())
  assert.equal(hbBridge.onOffer({
    id: 'rtc_hb_session_00001',
    service: serviceId,
    host: service.host,
    version: 3,
    user: userId,
    expiresAt: fakeNow + 4_000,
    sdp: offerDesc.sdp,
    candidates: [],
  }, frame => { hbSent.push(frame); return true }), true)
  fakePcStateSub('connected')
  fakeNow += 5_000 // Past the 4-second handshake ticket, still inside 60s sessionMs
  hbBridge.check()
  assert.equal(hbBridge.stats().peers, 1)
  await new Promise(r => setTimeout(r, 85))
  const heartbeats = hbSent.filter(f => f.t === 'rtc.connected' && f.id === 'rtc_hb_session_00001')
  assert.ok(heartbeats.length >= 2, `expected repeated rtc.connected heartbeats, got ${heartbeats.length}`)
  fakeNow += 61_000 // Past sessionMs -> auto close with rtc.close
  hbBridge.check()
  assert.equal(hbBridge.stats().peers, 0)
  assert.ok(hbSent.some(f => f.t === 'rtc.close' && f.id === 'rtc_hb_session_00001'))

  // Real Werift offer produces rtc.answer with SDP and raw candidate strings.
  const ok = bridge.onOffer({
    id: 'rtc_valid_session_001',
    service: serviceId,
    host: service.host,
    version: 3,
    user: userId,
    expiresAt: fakeNow + 60_000,
    sdp: offerDesc.sdp,
    candidates: [],
  }, frame => { sent.push(frame); return true })
  assert.equal(ok, true)
  for (let i = 0; i < 100 && !sent.some(f => f.t === 'rtc.answer'); i++) await new Promise(r => setTimeout(r, 15))
  const answer = sent.find(f => f.t === 'rtc.answer')
  assert.ok(answer, 'expected rtc.answer')
  assert.equal(answer.id, 'rtc_valid_session_001')
  assert.match(answer.sdp, /v=0/)
  assert.ok(Array.isArray(answer.candidates))
  assert.equal(bridge.stats().peers, 1)

  // Instant revocation closes the peer and emits rtc.close.
  bridge.revoke(serviceId)
  assert.equal(bridge.stats().peers, 0)
  assert.ok(sent.some(f => f.t === 'rtc.close' && f.id === 'rtc_valid_session_001'))
})
