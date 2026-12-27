import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AdaptiveRaceTransport,
  scoreTransportPath,
} from '../products/linxiq-computer/adaptive-transport.js'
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

test('M3.4 AdaptiveRaceTransport: relay-instant, parallel race, sticky anti-flap, circuit breaker, <1s hot relay fallback', async () => {
  const sent = []
  let lanAlive = true
  let turnAlive = true
  let clock = 1_000_000

  const relayCarrier = {
    async connect() {},
    async send(data) { sent.push({ path: 'relay', payload: Buffer.from(data).toString('utf8') }) },
    async close() {},
    onMessage() { return () => {} },
    onClose() { return () => {} },
    metrics: () => ({ rttMs: 120, lossRate: 0, bandwidthKbps: 2000 }),
  }

  let lanProbeCount = 0
  const transport = new AdaptiveRaceTransport({
    relay: relayCarrier,
    stickyWindowMs: 100,
    switchMarginRatio: 0.15,
    initialBackoffMs: 500,
    probeIntervalMs: 0,
    now: () => clock,
    probes: {
      lan: async () => {
        lanProbeCount++
        if (!lanAlive) throw new Error('lan unreachable')
        return {
          async verifyEcho() { return { rttMs: 2, lossRate: 0, bandwidthKbps: 100_000 } },
          async send(data) {
            if (!lanAlive) throw new Error('lan socket reset')
            sent.push({ path: 'lan', payload: Buffer.from(data).toString('utf8') })
          },
          async close() {},
          onMessage() { return () => {} },
          onClose() { return () => {} },
          metrics: () => ({ rttMs: 2, lossRate: 0, bandwidthKbps: 100_000 }),
        }
      },
      turn: async () => ({
        async verifyEcho() { return { rttMs: 70, lossRate: 0, bandwidthKbps: 5000 } },
        async send(data) {
          if (!turnAlive) throw new Error('turn socket reset')
          sent.push({ path: 'turn', payload: Buffer.from(data).toString('utf8') })
        },
        async close() {},
        onMessage() { return () => {} },
        onClose() { return () => {} },
        metrics: () => ({ rttMs: 70, lossRate: 0, bandwidthKbps: 5000 }),
      }),
    },
  })

  try {
    // 1. Instant start on relay (zero blocking wait for ICE/LAN)
    await transport.connect()
    assert.equal(transport.activePath, 'relay')
    await transport.send(Buffer.from('hello-0'))
    assert.equal(sent[0].path, 'relay')

    // 2. Parallel race verifies encrypted echo; sticky window requires sustained advantage before switching
    await transport.raceDirectPaths()
    clock += 150
    await transport.raceDirectPaths()
    assert.equal(transport.activePath, 'lan')
    await transport.send(Buffer.from('hello-lan'))
    assert.equal(sent.at(-1).path, 'lan')

    // 3. Hot fallback in < 1s when LAN & TURN fail mid-flight (packet still delivered over hot relay!)
    lanAlive = false
    turnAlive = false
    const t0 = Date.now()
    await transport.send(Buffer.from('hot-fallback-msg'))
    await transport.send(Buffer.from('hot-fallback-msg-2'))
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 1000, `fallback took ${elapsed}ms, expected <1000ms`)
    assert.equal(transport.activePath, 'relay')
    assert.equal(sent.at(-1).path, 'relay')
    assert.equal(sent.at(-1).payload, 'hot-fallback-msg-2')
    assert.ok(transport.fallbacks >= 1)

    // 4. Circuit breaker backs off failed LAN path (skips immediate re-probe while open)
    const probesBefore = lanProbeCount
    await transport.raceDirectPaths()
    assert.equal(lanProbeCount, probesBefore, 'circuit breaker must suppress probe during cooldown')

    // 5. Scoring monotonicity check
    assert.ok(scoreTransportPath('lan', { rttMs: 2 }) > scoreTransportPath('relay', { rttMs: 80 }))
  } finally {
    await transport.close()
  }
})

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
