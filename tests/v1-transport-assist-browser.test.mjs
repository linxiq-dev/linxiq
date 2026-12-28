import test from 'node:test'
import assert from 'node:assert/strict'
import { loadCore, makeSimBroker, startLocalHub, createHotLink, until } from './helpers/hot-failover-harness.mjs'
import {
  ASSIST_CHANNELS,
  ASSIST_CODECS,
  ASSIST_DIR,
  createAssistE2eeSession,
  decodeVideoChunk,
  decryptAssistFrame,
  encodeVideoChunk,
  encryptAssistFrame,
} from '../products/linxiq-computer/assist-web-e2ee.js'
import { createPayments, paymentIdempotencyKey } from '../products/linxiq-computer/payments.js'
import { AGENT_BRANDS } from '../products/linxiq-computer/agent-browsers.js'


const productionCore = await loadCore()
const { scoreTransportPath, AdaptiveTransport } = productionCore.rtc

test('production AdaptiveTransport: <200ms close fallback, ICE disconnected switch, sticky return, breaker cooldown, scoring', { timeout: 30_000 }, async t => {
  const broker = makeSimBroker()
  const hub = await startLocalHub(productionCore)
  const link = await createHotLink(productionCore, hub, broker, {
    transportOptions: { stickyWindowMs: 500, initialBackoffMs: 500, maxBackoffMs: 3_000, probeConfirmMs: 80 },
  })
  t.after(async () => {
    await link.close()
    broker.dispose()
    await hub.close()
  })
  await link.connect()
  assert.ok(link.transport instanceof AdaptiveTransport, 'must drive the production AdaptiveTransport, not a prototype module')
  assert.notEqual(link.transport.getStats().mode, 'Relay')

  // 1. RTC close mid-session: <200ms in-place switch to relay, never fires onClose / disconnect.
  const closeAt = performance.now()
  broker.closeActive()
  await until(() => link.transport.getStats().mode === 'Relay', 1_000, 'close hot fallback')
  const closeMs = performance.now() - closeAt
  assert.ok(closeMs < 200, `close hot fallback took ${Math.round(closeMs)} ms (expected <200 ms)`)
  assert.equal(link.transport.hotRelayActive(), true)
  assert.equal(link.disconnects.length, 0)
  assert.equal(link.secureCloses.length, 0)
  assert.equal(link.accepted.length, 1)

  // 2. Direct heals behind relay: sticky window + verified probes switch back in place to WebRTC.
  await until(() => link.transport.getStats().mode !== 'Relay', 8_000, 'automatic switch back to direct')
  assert.ok(link.changes.some(c => c.mode === 'webrtc' && c.reason === 'direct-restored'))
  for (let i = 0; i < 4; i++) { await link.sendClient(); await link.sendHost() }
  await until(() => link.clientMsgs.length === 4 && link.hostMsgs.length === 4, 2_000, 'restored traffic')
  link.assertCleanSequences()
  assert.equal(link.accepted.length, 1)

  // 3. ICE disconnected sustained >=300 ms switches to relay hot standby without closing Noise.
  broker.setIceOnActive('disconnected')
  await until(() => link.transport.getStats().mode === 'Relay', 1_000, 'ice-disconnected fallback')
  assert.equal(link.changes.at(-1).reason, 'ice-disconnected')
  assert.equal(link.disconnects.length, 0)

  // 4. Circuit breaker cooldown bounds direct probe attempts while direct is still unreachable.
  broker.blackhole()
  await delayMs(200)
  const probesBefore = broker.factoryCreations
  await delayMs(1_200)
  assert.ok(broker.factoryCreations - probesBefore <= 2, 'circuit breaker must suppress probe storm during cooldown')

  // 5. Path scoring monotonicity shared by AdaptiveTransport switch decisions.
  assert.ok(scoreTransportPath('lan', { rttMs: 2 }) > scoreTransportPath('relay', { rttMs: 80 }))
  assert.ok(scoreTransportPath('p2p', { rttMs: 15 }) > scoreTransportPath('p2p', { rttMs: 180 }))
})

const delayMs = ms => new Promise(resolve => setTimeout(resolve, ms))

test('M3.5 assist-web-e2ee.js: #26 ECDH+HKDF+AES-256-GCM handshake, video+control roundtrip, AAD & replay rejection', async () => {
  const grantId = 'grant-assist-42'
  const host = await createAssistE2eeSession({ role: 'host', grantId })
  const helper = await createAssistE2eeSession({ role: 'helper', grantId })

  // Helper sends init -> Host accepts init & returns ack -> Helper accepts ack
  const initMsg = helper.createInit()
  assert.equal(initMsg.type, 'assist.e2ee')
  assert.equal(initMsg.payload.kind, 'init')
  assert.equal(initMsg.payload.version, 1)

  const ackMsg = await host.acceptInit(initMsg)
  assert.equal(ackMsg.type, 'assist.e2ee')
  assert.equal(ackMsg.payload.kind, 'ack')
  await helper.acceptAck(ackMsg)

  assert.equal(host.isReady(), true)
  assert.equal(helper.isReady(), true)

  // Host -> Web encrypted H.264 video chunk
  const videoSpec = {
    codec: ASSIST_CODECS.H264,
    keyframe: true,
    timestampUs: 123456,
    width: 1920,
    height: 1080,
    data: Uint8Array.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42]),
  }
  const encVideo = host.encryptVideo(videoSpec)
  const decVideo = helper.decryptFrame(encVideo)
  assert.equal(decVideo.kind, 'video')
  assert.equal(decVideo.seq, 1)
  assert.equal(decVideo.video.codec, ASSIST_CODECS.H264)
  assert.equal(decVideo.video.keyframe, true)
  assert.equal(decVideo.video.width, 1920)
  assert.equal(decVideo.video.height, 1080)
  assert.deepEqual([...decVideo.video.data], [0x00, 0x00, 0x00, 0x01, 0x67, 0x42])

  // Web -> Host encrypted control JSON
  const encCtrl = helper.encryptControl({ type: 'mouse.move', x: 320, y: 240 })
  const decCtrl = host.decryptFrame(encCtrl)
  assert.equal(decCtrl.kind, 'control')
  assert.deepEqual(decCtrl.message, { type: 'mouse.move', x: 320, y: 240 })

  // Replay attack (same frame re-sent) MUST fail
  assert.throws(() => helper.decryptFrame(encVideo), /replay/i)

  // Tampered ciphertext MUST fail GCM authentication
  const enc2 = host.encryptVideo(videoSpec)
  const tampered = Buffer.from(enc2)
  tampered[tampered.length - 1] ^= 0xff
  assert.throws(() => helper.decryptFrame(tampered))

  // Wrong AAD (different grantId) MUST fail
  const fakeKey = Buffer.alloc(32, 7)
  const wrongAadFrame = encryptAssistFrame({
    key: fakeKey,
    dir: ASSIST_DIR.HOST_TO_WEB,
    seq: 1,
    grantId: 'other-grant',
    channel: ASSIST_CHANNELS.CONTROL,
    payload: Buffer.from('{}'),
  })
  assert.throws(() => decryptAssistFrame({
    key: fakeKey,
    expectedDir: ASSIST_DIR.HOST_TO_WEB,
    lastSeq: 0,
    grantId,
    frame: wrongAadFrame,
  }))
})

test('M3.6 payments.js routes confirmation to /a/<id> with 6-digit email OTP & idempotency, and agent-browsers converges to 2 modes', async () => {
  // 2-mode browser convergence: only 'fingerprint' in AGENT_BRANDS (no 3rd standalone Edge/Chrome mode)
  assert.deepEqual(AGENT_BRANDS, ['fingerprint'])

  // Payment confirmation metadata includes /a/<id>, kind: 'payment_confirm', requiresEmailOtp: true, idempotencyKey
  let capturedPrompt = null
  const payments = createPayments({
    device: () => 'TEST-PC',
    serverOrigin: () => 'https://linxiq.com',
    confirm: async opts => {
      capturedPrompt = opts
      opts.onAsked?.('pay-999')
      return { by: 'email-otp' }
    },
  })

  const key1 = paymentIdempotencyKey({ peer: 'dev-1', session: 's1', host: 'shop.example', label: 'Pay Now', amount: '¥99.00' })
  const key2 = paymentIdempotencyKey({ peer: 'dev-1', session: 's1', host: 'shop.example', label: 'Pay Now', amount: '¥99.00' })
  assert.equal(key1, key2)

  // Without reason, must prompt for reason first
  await assert.rejects(
    () => payments.ask({ peer: 'dev-1', session: 's1', who: 'Claude', browser: 'Edge', url: 'https://shop.example/pay', label: '立即支付', amount: '¥99.00' }),
    err => err.needsReason === true,
  )

  // With reason, routes to /a/<id> payment_confirm with 6-digit email OTP + idempotencyKey
  const res = await payments.ask({
    peer: 'dev-1',
    session: 's1',
    who: 'Claude',
    browser: 'Edge',
    url: 'https://shop.example/pay',
    label: '立即支付',
    amount: '¥99.00',
    reason: '购买年度云服务订阅',
  })
  assert.equal(capturedPrompt.kind, 'payment_confirm')
  assert.equal(capturedPrompt.requiresEmailOtp, true)
  assert.ok(capturedPrompt.idempotencyKey)
  assert.equal(res.allowed, true)
  assert.equal(res.authorizationUrl, 'https://linxiq.com/a/pay-999')
})
