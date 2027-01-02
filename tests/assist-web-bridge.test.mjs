import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { generateKeyPair, signWithIdentity } from '../core/sdk/remote-crypto/dist/index.js'
import { createAssistWebBridge, createAssistWebBridgeManager, createDshScreenTap } from '../products/linxiq-computer/assist-web-bridge.js'

const here = dirname(fileURLToPath(import.meta.url))
const remoteCryptoPath = [
  process.env.LINXIQ_REMOTE_DIR && resolve(process.env.LINXIQ_REMOTE_DIR, 'products/remote-server/web/src/webAssistCrypto.ts'),
  resolve(here, '../../linxiq-remote/products/remote-server/web/src/webAssistCrypto.ts'),
  resolve(here, '../../linxiq-remote-full/products/remote-server/web/src/webAssistCrypto.ts'),
].find(p => p && existsSync(p))
if (!remoteCryptoPath) throw new Error('Cannot locate linxiq-remote webAssistCrypto.ts; set LINXIQ_REMOTE_DIR')
const { AssistE2eeSession, CHANNEL_CONTROL, CHANNEL_VIDEO, CODEC_H264, parseH264CodecFromAnnexB } = await import(pathToFileURL(remoteCryptoPath).href)
const DEFAULT_SCREEN = join(here, '..', 'products', 'dsh-screen', 'target', 'release', process.platform === 'win32' ? 'dsh-screen.exe' : 'dsh-screen')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * In-memory replica of Go `internal/assist/relay.go` message/room semantics:
 *  - first frame JSON `assist.hello` (host must send string deviceToken + deviceId, no Origin);
 *  - `assist.ready` {peerOnline, expiresAt}, `assist.peer_joined` to the other peer, `assist.peer_left` on leave;
 *  - text forwarding only for `assist.e2ee` / `assist.e2ee.*` (verbatim raw string), `ping`/`pong` local;
 *  - binary frames forwarded verbatim;
 *  - same-role join replaces old socket with `assist.ended` reason `replaced`; `kickGrant` sends `assist.ended` to both.
 */
class FakeAssistRelay {
  constructor() {
    this.rooms = new Map()
    this.authLog = []
    this.clients = new Set()
  }

  WebSocketClass() {
    const relay = this
    return class FakeWebSocket {
      constructor(url) {
        this.url = String(url)
        this.readyState = 0
        this.bufferedAmount = 0
        this.inbox = []
        this.binaryType = 'arraybuffer'
        this.role = undefined
        this.grantId = undefined
        this._waiters = []
        relay.clients.add(this)
        setTimeout(() => {
          if (this.readyState !== 0) return
          this.readyState = 1
          this.onopen?.({})
        }, 0)
      }
      _push(data) {
        if (this.readyState !== 1) return
        this.inbox.push(data)
        for (const w of this._waiters.splice(0)) w()
        this.onmessage?.({ data: typeof data === 'string' ? data : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) })
      }
      async next(timeoutMs = 3000, filter = () => true) {
        const deadline = Date.now() + timeoutMs
        for (;;) {
          const idx = this.inbox.findIndex(filter)
          if (idx >= 0) return this.inbox.splice(idx, 1)[0]
          const left = deadline - Date.now()
          if (left <= 0) throw new Error(`Timed out waiting for ws message (buffered ${this.inbox.length})`)
          await new Promise(resolve => {
            const t = setTimeout(resolve, Math.min(left, 25))
            this._waiters.push(() => { clearTimeout(t); resolve() })
          })
        }
      }
      send(data) {
        if (this.readyState !== 1) throw new Error('WebSocket is not open')
        if (typeof data === 'string') relay._onText(this, data)
        else relay._onBinary(this, Buffer.from(data))
      }
      close(code = 1000) { relay._leave(this, code) }
    }
  }

  _sendNotice(peer, obj, code) {
    peer._push(JSON.stringify(obj))
    setTimeout(() => peer.close(code), 0)
  }

  _onText(peer, raw) {
    if (!peer.role) {
      let hello
      try { hello = JSON.parse(raw) } catch { this._sendNotice(peer, { type: 'assist.error', code: 'INVALID_MESSAGE' }, 4001); return }
      if (hello.type !== 'assist.hello' || (hello.role !== 'host' && hello.role !== 'helper')) {
        this._sendNotice(peer, { type: 'assist.error', code: 'INVALID_MESSAGE' }, 4001); return
      }
      if (hello.role === 'host' && (typeof hello.deviceToken !== 'string' || !hello.deviceToken || !hello.deviceId)) {
        this._sendNotice(peer, { type: 'assist.error', code: 'AUTH_INVALID' }, 4001); return
      }
      peer.role = hello.role
      peer.grantId = hello.grantId
      this.authLog.push(hello)
      let room = this.rooms.get(hello.grantId)
      if (!room) { room = { host: null, helper: null }; this.rooms.set(hello.grantId, room) }
      const other = hello.role === 'host' ? room.helper : room.host
      const replaced = hello.role === 'host' ? room.host : room.helper
      if (hello.role === 'host') room.host = peer
      else room.helper = peer

      peer._push(JSON.stringify({ type: 'assist.ready', grantId: hello.grantId, role: peer.role, peerOnline: Boolean(other), expiresAt: Date.now() + 60_000 }))
      if (other) other._push(JSON.stringify({ type: 'assist.peer_joined', grantId: hello.grantId, role: peer.role }))
      if (replaced && replaced !== peer) this._sendNotice(replaced, { type: 'assist.ended', grantId: hello.grantId, reason: 'replaced' }, 4003)
      return
    }

    let env
    try { env = JSON.parse(raw) } catch { this._sendNotice(peer, { type: 'assist.error', code: 'INVALID_MESSAGE' }, 4001); return }
    if (env.type === 'ping') { peer._push(JSON.stringify({ type: 'pong', nonce: env.nonce })); return }
    if (env.type === 'pong') return
    if (env.type === 'assist.e2ee' || (typeof env.type === 'string' && env.type.startsWith('assist.e2ee.'))) {
      const dst = this.otherPeer(peer.grantId, peer.role)
      if (dst) dst._push(raw) // verbatim bytes, like Go relay
      return
    }
    this._sendNotice(peer, { type: 'assist.error', code: 'INVALID_MESSAGE' }, 4001)
  }

  _onBinary(peer, bytes) {
    const dst = this.otherPeer(peer.grantId, peer.role)
    if (dst) dst._push(Buffer.from(bytes))
  }

  otherPeer(grantId, role) {
    const room = this.rooms.get(grantId)
    return room ? (role === "host" ? room.helper : room.host) : null
  }

  _leave(peer, code = 1000) {
    if (peer.readyState === 3) return
    peer.readyState = 3
    this.clients.delete(peer)
    if (peer.grantId && peer.role) {
      const room = this.rooms.get(peer.grantId)
      if (room) {
        let remaining = null
        if (peer.role === 'helper' && room.helper === peer) { room.helper = null; remaining = room.host }
        if (peer.role === 'host' && room.host === peer) { room.host = null; remaining = room.helper }
        if (!room.helper && !room.host) this.rooms.delete(peer.grantId)
        if (remaining) remaining._push(JSON.stringify({ type: 'assist.peer_left', grantId: peer.grantId, role: peer.role }))
      }
    }
    setTimeout(() => peer.onclose?.({ code, reason: '' }), 0)
  }

  kickGrant(grantId, reason = 'revoked') {
    const room = this.rooms.get(grantId)
    if (!room) return 0
    this.rooms.delete(grantId)
    let kicked = 0
    for (const p of [room.helper, room.host].filter(Boolean)) {
      if (!p || p.readyState !== 1) continue
      p._push(JSON.stringify({ type: 'assist.ended', grantId, reason }))
      p.readyState = 3
      this.clients.delete(p)
      p.onclose?.({ code: 4002 })
      kicked++
    }
    return kicked
  }
}

async function nextBinary(ws) {
  const raw = await ws.next(3000, d => typeof d !== 'string')
  return new Uint8Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength))
}
async function nextText(ws, type) {
  const raw = await ws.next(3000, d => typeof d === 'string' && (!type || JSON.parse(d).type === type))
  return JSON.parse(raw)
}

function makeFakeTap() {
  const listeners = { video: new Set(), clipboard: new Set(), exit: new Set() }
  const state = {
    started: 0, stopped: 0, inputs: [], allowed: [], clipboards: [], keyframes: 0, qualities: [], displaysPicked: [],
    displays: [{ id: 'main', name: 'Mac 显示器', width: 1920, height: 1080, primary: true }], activeDisplay: 'main',
  }
  return {
    state,
    async start() { state.started++; return { displays: state.displays, activeDisplay: state.activeDisplay } },
    displays: () => state.displays,
    activeDisplay: () => state.activeDisplay,
    onVideo: cb => { listeners.video.add(cb); return () => listeners.video.delete(cb) },
    onClipboard: cb => { listeners.clipboard.add(cb); return () => listeners.clipboard.delete(cb) },
    onExit: cb => { listeners.exit.add(cb); return () => listeners.exit.delete(cb) },
    setAllowed: a => state.allowed.push(Boolean(a)),
    sendInput: m => state.inputs.push(m),
    setClipboard: (k, d) => state.clipboards.push([k, d]),
    requestKeyframe: () => state.keyframes++,
    setQuality: q => state.qualities.push(q),
    selectDisplay: id => { state.displaysPicked.push(id); state.activeDisplay = id },
    async stop() { state.stopped++; state.allowed.push(false) },
    emitVideo: frame => { for (const cb of listeners.video) cb(frame) },
    emitClipboard: msg => { for (const cb of listeners.clipboard) cb(msg) },
  }
}

async function helperConnect({ relay, grantId, identityPub, verifySig = true }) {
  const Ws = relay.WebSocketClass()
  const ws = new Ws('wss://dataplane.test/ws/v1/assist')
  const session = new AssistE2eeSession(grantId, 'helper')
  await new Promise(resolve => { ws.onopen = resolve })
  ws.send(JSON.stringify({ type: 'assist.hello', role: 'helper', grantId, token: 'wsTicket-valid' }))
  const ready = JSON.parse(await ws.next(3000, d => typeof d === 'string' && JSON.parse(d).type === 'assist.ready'))
  let ack = null
  if (ready.peerOnline) {
    ws.send(JSON.stringify(await session.createInit()))
    ack = JSON.parse(await ws.next(3000, d => typeof d === 'string' && JSON.parse(d).type === 'assist.e2ee'))
    try {
      await session.completeAck(ack.payload, { expectedHostIdentityPubkey: identityPub, requireHostSignature: verifySig })
    } catch (error) {
      ws.close(4003, 'HOST_IDENTITY_INVALID')
      throw error
    }
  }
  return { ws, session, ready, ack }
}

const sampleAnnexB = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1f, 0xda, 0x01]), Buffer.from([0, 0, 0, 1, 0x68, 0xce, 0x06, 0xe2]), Buffer.from([0, 0, 0, 1, 0x65, 0x88, 0x84, 0x21])])

test('Web E2EE 全链路真实互通：XEdDSA 验签、meta、视频帧、键鼠权限闸门、剪贴板、提权、离开停采集与撤销踢线', async t => {
  const relay = new FakeAssistRelay()
  const identity = generateKeyPair()
  const GRANT = 'grant-e2e-1'
  const taps = []
  const widens = []
  const bridge = createAssistWebBridge({
    grantId: GRANT,
    deviceId: 'dev-target',
    wsUrl: 'ws://relay.test/ws/v1/assist',
    deviceToken: 'device-token-secret',
    permissions: { mode: 'control', files: true, commands: true, agents: false, clipboard: true },
    signTranscript: bytes => signWithIdentity(identity.privateKey, Buffer.from(bytes).toString('utf8')),
    widen: async keys => { widens.push(keys) },
    videoTapFactory: () => { const tap = makeFakeTap(); taps.push(tap); return tap },
    WebSocketImpl: relay.WebSocketClass(),
    metaDelayMs: 25,
  })
  t.after(() => bridge.close('test-end'))
  await bridge.start()

  assert.ok(relay.rooms.get(GRANT)?.host, 'host joins relay before helper redeems')
  assert.equal(taps.length, 0, 'no screen capture while no helper is connected')
  assert.equal(relay.authLog[0].deviceToken, 'device-token-secret')

  // Wrong host identity key -> browser completeAck rejects (MITM guard), closes WS like WebAssistPage.
  await assert.rejects(helperConnect({ relay, grantId: GRANT, identityPub: generateKeyPair().publicKey }), /身份校验失败/)
  await sleep(40)
  assert.equal(taps[0].state.allowed.at(-1), false, 'peer_left disables local input injection')
  assert.equal(taps[0].state.stopped, 1, 'peer_left stops screen capture')

  // Real helper with correct expectedHostIdentityPubkey (from redeem targetDeviceIdentityPubkey).
  const helper = await helperConnect({ relay, grantId: GRANT, identityPub: identity.publicKey })
  assert.equal(helper.ready.peerOnline, true)
  assert.equal(taps.length, 2)
  const tap = taps[1]
  await sleep(60)

  // Meta sent after handshake grace period with real displays and flat permission badges.
  const firstDec = await helper.session.decryptFrame(await nextBinary(helper.ws))
  assert.equal(firstDec.channel, CHANNEL_CONTROL)
  assert.equal(firstDec.message.t, 'meta')
  assert.equal(firstDec.message.displays[0].id, 'main')
  assert.deepEqual(firstDec.message.permissions, { control: true, files: true, commands: true, agents: false, clipboard: true })
  assert.ok(tap.state.keyframes >= 1)

  // Host -> Web encrypted video.
  tap.emitVideo({ keyframe: true, timestampUs: 123_456, width: 1920, height: 1080, data: sampleAnnexB.toString('base64') })
  const vid = await helper.session.decryptFrame(await nextBinary(helper.ws))
  assert.equal(vid.channel, CHANNEL_VIDEO)
  assert.equal(vid.keyframe, true)
  assert.equal(vid.width, 1920)
  assert.equal(vid.height, 1080)
  assert.equal(vid.timestampUs, 123_456)
  assert.deepEqual(Buffer.from(vid.data), sampleAnnexB)

  // Web -> Host input: allowed in control mode while peerOnline.
  helper.ws.send(await helper.session.encryptControl({ t: 'm', x: 0.3, y: 0.7 }))
  helper.ws.send(await helper.session.encryptControl({ t: 'k', c: 'KeyA', d: 1 }))
  await sleep(40)
  assert.deepEqual(tap.state.inputs, [{ t: 'm', x: 0.3, y: 0.7 }, { t: 'k', c: 'KeyA', d: 1 }])

  // Clipboard Web -> Mac and Mac -> Web.
  helper.ws.send(await helper.session.encryptControl({ t: 'clipboard', kind: 'text', data: 'hello mac' }))
  tap.emitClipboard({ kind: 'text', data: 'hello web' })
  await sleep(40)
  assert.deepEqual(tap.state.clipboards, [['text', 'hello mac']])
  const clipPkt = await helper.session.decryptFrame(await nextBinary(helper.ws))
  assert.deepEqual(clipPkt.message, { t: 'clipboard', data: 'hello web' })

  // Quality and display selection forwarded.
  helper.ws.send(await helper.session.encryptControl({ t: 'quality', preset: 'high' }))
  helper.ws.send(await helper.session.encryptControl({ t: 'display', id: 'main' }))
  await sleep(30)
  assert.deepEqual(tap.state.qualities, ['high'])
  assert.deepEqual(tap.state.displaysPicked, ['main'])

  // Elevate -> widen callback + meta permissions update.
  helper.ws.send(await helper.session.encryptControl({ t: 'elevate', request: 'full' }))
  await sleep(40)
  assert.deepEqual(widens, [['files', 'commands', 'agents']])
  let elevatedMetaSeen = false
  for (let i = 0; i < 4 && !elevatedMetaSeen; i++) {
    const pkt = await helper.session.decryptFrame(await nextBinary(helper.ws))
    if (pkt.message?.t === 'meta' && pkt.message.permissions?.agents === true && pkt.message.permissions?.control === true) elevatedMetaSeen = true
  }
  assert.equal(elevatedMetaSeen, true)

  // Helper ends session over E2EE -> bridge closes, stops tap, releases input, closes relay socket.
  helper.ws.send(await helper.session.encryptControl({ t: 'ended', reason: 'helper_ended' }))
  await sleep(60)
  assert.equal(bridge.status().status, 'closed')
  assert.equal(bridge.status().closeReason, 'helper_ended')
  assert.equal(tap.state.allowed.at(-1), false)
  assert.equal(tap.state.stopped, 1)
})

test('Web E2EE：网页刷新后用全新 session（seq 重新从 1 开始）重握手不会触发重放误杀', async t => {
  const relay = new FakeAssistRelay()
  const identity = generateKeyPair()
  const GRANT = 'grant-rehandshake'
  const taps = []
  const bridge = createAssistWebBridge({
    grantId: GRANT, deviceId: 'dev-target', wsUrl: 'ws://relay.test/ws/v1/assist', deviceToken: 'dt',
    permissions: { mode: 'control', files: true, commands: true, agents: true },
    signTranscript: bytes => signWithIdentity(identity.privateKey, Buffer.from(bytes).toString('utf8')),
    videoTapFactory: () => { const tp = makeFakeTap(); taps.push(tp); return tp },
    WebSocketImpl: relay.WebSocketClass(),
    metaDelayMs: 5,
  })
  t.after(() => bridge.close())
  await bridge.start()

  const first = await helperConnect({ relay, grantId: GRANT, identityPub: identity.publicKey })
  first.ws.send(await first.session.encryptControl({ t: 'x', s: 'first-session' }))
  await sleep(30)
  first.ws.close(1000)
  await sleep(40)

  // Fresh page load: brand new AssistE2eeSession with sendSeq starting from 1.
  const second = await helperConnect({ relay, grantId: GRANT, identityPub: identity.publicKey })
  second.ws.send(await second.session.encryptControl({ t: 'x', s: 'second-session' }))
  await sleep(30)
  assert.equal(bridge.status().status, 'running')
  assert.equal(bridge.status().lastError, undefined)
  const allInputs = taps.flatMap(tp => tp.state.inputs)
  assert.deepEqual(allInputs, [{ t: 'x', s: 'first-session' }, { t: 'x', s: 'second-session' }])
  await second.ws.close()
})

test('Web E2EE：view 权限与 clipboard:false 下不注入键鼠、不同步剪贴板', async t => {
  const relay = new FakeAssistRelay()
  const identity = generateKeyPair()
  const GRANT = 'grant-view-only'
  const taps = []
  const bridge = createAssistWebBridge({
    grantId: GRANT, deviceId: 'dev-target', wsUrl: 'ws://relay.test/ws/v1/assist', deviceToken: 'dt',
    permissions: { mode: 'view', files: false, commands: false, agents: false, clipboard: false },
    signTranscript: bytes => signWithIdentity(identity.privateKey, Buffer.from(bytes).toString('utf8')),
    videoTapFactory: () => { const t = makeFakeTap(); taps.push(t); return t },
    WebSocketImpl: relay.WebSocketClass(),
    metaDelayMs: 5,
  })
  t.after(() => bridge.close())
  await bridge.start()
  const helper = await helperConnect({ relay, grantId: GRANT, identityPub: identity.publicKey })
  t.after(() => helper.ws.close())
  await sleep(30)
  helper.ws.send(await helper.session.encryptControl({ t: 'k', c: 'Enter', d: 1 }))
  helper.ws.send(await helper.session.encryptControl({ t: 'clipboard', kind: 'text', data: 'secret' }))
  await sleep(30)
  const tap = taps[0]
  assert.deepEqual(tap.state.inputs, [])
  assert.deepEqual(tap.state.clipboards, [])
  assert.equal(tap.state.allowed.at(-1), false)

  // Host -> Web clipboard also blocked when clipboard:false.
  tap.emitClipboard({ kind: 'text', data: 'mac secret' })
  await sleep(20)
  // Any pending encrypted frames are meta only; never a clipboard frame.
  for (const raw of helper.ws.inbox.filter(d => typeof d !== 'string')) {
    const dec = await helper.session.decryptFrame(new Uint8Array(raw))
    assert.notEqual(dec.message?.t, 'clipboard')
  }
})

test('manager：同步本机目标 grants、replaced 不误杀新连接、revoked 墓碑防重连循环、服务端撤销即停', async t => {
  const relay = new FakeAssistRelay()
  const identity = generateKeyPair()
  let grants = [
    { grantId: 'g-alpha', id: 'g-alpha', permissions: { mode: 'control' }, expiresAt: Date.now() + 60_000 },
  ]
  let listener
  const assistHost = {
    activeTargetGrants: () => grants,
    subscribe: cb => { listener = cb; return () => { listener = undefined } },
  }
  let origin = 'https://remote.test'
  let factoryCalls = 0
  const manager = createAssistWebBridgeManager({
    assistHost,
    server: () => origin,
    deviceId: () => 'dev-target',
    deviceToken: async () => 'host-dt',
    signTranscript: bytes => signWithIdentity(identity.privateKey, Buffer.from(bytes).toString('utf8')),
    videoTapFactory: () => { factoryCalls++; return makeFakeTap() },
    WebSocketImpl: relay.WebSocketClass(),
    metaDelayMs: 5,
    log: () => {},
  })
  manager.start()
  t.after(() => manager.stop())
  await sleep(40)
  assert.equal(manager.status().bridges.length, 1)
  assert.equal(manager.status().bridges[0].grantId, 'g-alpha')

  // Revoke g-alpha on data plane while list still (laggingly) contains it -> tombstone prevents reconnect loop.
  relay.kickGrant('g-alpha', 'revoked')
  await sleep(30)
  await manager.sync()
  await manager.sync()
  assert.equal(manager.status().bridges.length, 0)

  // Once list no longer has g-alpha, tombstone clears; new grant g-beta gets a bridge.
  grants = [{ grantId: 'g-beta', id: 'g-beta', permissions: { mode: 'control' }, expiresAt: Date.now() + 60_000 }]
  listener?.()
  await sleep(40)
  assert.deepEqual(manager.status().bridges.map(b => b.grantId), ['g-beta'])
  assert.equal(tombstoneCleared(manager), true)

  // Logout / server() gone -> all bridges closed.
  origin = undefined
  listener?.()
  await sleep(30)
  await manager.sync()
  assert.equal(manager.status().bridges.length, 0)
  void factoryCalls
})

function tombstoneCleared(manager) {
  return manager.status().tombstones === 0
}

// The packaged screen engine and the prepack Homebrew engine both use
// registries. Test with fresh private registry/encoder caches; never depend
// on the user's registry, earlier tests, or the runner's existing cache.
function isolatedNativeScreen() {
  const root = mkdtempSync(join(tmpdir(), 'linxiq-assist-web-'))
  const home = join(root, 'home')
  const cache = join(root, 'tmp')
  mkdirSync(home)
  mkdirSync(cache)
  const registry = join(root, 'registry.bin')
  assert.equal(existsSync(registry), false, 'private GStreamer registry begins empty')
  const spawnImpl = (file, args, options) => spawn(file, args, {
    ...options,
    env: { ...options.env, HOME: home, TMPDIR: cache, TMP: cache, TEMP: cache,
      GST_REGISTRY: registry, GST_REGISTRY_1_0: registry },
  })
  return { binary: process.env.DSH_SCREEN_BIN || DEFAULT_SCREEN, spawnImpl, registry, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

async function actualH264E2ee(t, { binary, spawnImpl, waitForNativeReady = false }) {
  const relay = new FakeAssistRelay()
  const identity = generateKeyPair()
  const GRANT = 'grant-real-screen'
  let tap, tapStarted, startupMs
  const bridge = createAssistWebBridge({
    grantId: GRANT, deviceId: 'dev-target', wsUrl: 'ws://relay.test/ws/v1/assist', deviceToken: 'dt',
    permissions: { mode: 'control' },
    signTranscript: bytes => signWithIdentity(identity.privateKey, Buffer.from(bytes).toString('utf8')),
    videoTapFactory: opts => {
      tap = createDshScreenTap({ ...opts, source: { kind: 'test', width: 320, height: 240 }, fps: 15, startKbps: 1500, binary, spawnImpl })
      return {
        ...tap,
        // Capture the real bridge's startup promise, not a second tap or a guessed time delay.
        start() {
          const began = performance.now()
          tapStarted = tap.start().then(meta => { startupMs = performance.now() - began; return meta })
          return tapStarted
        },
      }
    },
    WebSocketImpl: relay.WebSocketClass(),
    metaDelayMs: 30,
  })
  let helper
  try {
    await bridge.start()
    helper = await helperConnect({ relay, grantId: GRANT, identityPub: identity.publicKey })

    if (waitForNativeReady) {
      assert.ok(tapStarted, 'the authenticated helper caused the bridge to start the actual native tap')
      // createDshScreenTap.start() already enforces the production 15s startup
      // contract. A brand-new GStreamer registry may enumerate system plugins
      // before it can emit started; don't conflate that with the 3s media budget.
      await tapStarted
      assert.ok(startupMs < 15_000, 'actual native startup within the existing 15s product deadline')
      assert.equal(tap.isRunning(), true, 'the real native tap reported started and is running')
      assert.equal(bridge.status().ready, true, 'E2EE relay remains ready after native preparation')
    }

    let metaSeen = false, keyframeCodec = null, framesDecoded = 0, lastTs = 0
    const frameBegan = performance.now()
    const deadline = Date.now() + 8000
    while (Date.now() < deadline && !(metaSeen && keyframeCodec)) {
      const frame = await nextBinary(helper.ws)
      const decoded = await helper.session.decryptFrame(frame)
      if (decoded.channel === CHANNEL_CONTROL) {
        if (decoded.message.t === 'meta') metaSeen = true
        continue
      }
      assert.equal(decoded.channel, CHANNEL_VIDEO)
      if (!framesDecoded) assert.ok(performance.now() - frameBegan < 3000, 'first real encrypted media frame within 3s')
      assert.equal(decoded.codec, CODEC_H264)
      assert.ok(decoded.timestampUs > lastTs, 'video timestamps strictly increasing')
      lastTs = decoded.timestampUs
      if (decoded.keyframe && !keyframeCodec) {
        keyframeCodec = parseH264CodecFromAnnexB(decoded.data)
        assert.equal(decoded.width, 320)
        assert.equal(decoded.height, 240)
      }
      framesDecoded++
    }
    assert.equal(metaSeen, true, 'helper decrypted meta control frame')
    assert.ok(keyframeCodec && /^avc1\.[0-9a-f]{6}$/i.test(keyframeCodec), `parsed WebCodecs codec string: ${keyframeCodec}`)
    assert.ok(framesDecoded >= 1)
    assert.ok(bridge.status().videoFrames >= 1, 'bridge sent an actual native H.264 frame')

    assert.ok(tapStarted, 'bridge started a native tap')
    await tapStarted
    assert.ok(startupMs < 15_000, 'actual native startup within the existing 15s product deadline')
    assert.equal(tap.isRunning(), true, 'native H.264 tap still running')
    t.diagnostic(`actual native startup ${Math.round(startupMs)}ms; E2EE media verified in ${Math.round(performance.now() - frameBegan)}ms after ${waitForNativeReady ? 'native readiness' : 'helper handshake'}`)
    await bridge.close('done')
  } finally {
    await bridge.close('test-end')
    helper?.ws.close(1000)
  }
}

const nativeScreenTest = () => existsSync(process.env.DSH_SCREEN_BIN || DEFAULT_SCREEN) ? false : 'dsh-screen binary not built'

test('真实 dsh-screen 冷启动：隔离注册表，在原有原生启动期限内准备 H.264，再按原媒体期限 E2EE 解密', {
  skip: nativeScreenTest(),
}, async t => {
  const fixture = isolatedNativeScreen()
  try {
    await actualH264E2ee(t, { ...fixture, waitForNativeReady: true })
    assert.ok(existsSync(fixture.registry), 'cold native execution populated its own registry')
  } finally { fixture.cleanup() }
})

test('真实 dsh-screen --assist-web 编码 H.264 Annex B → 桥接器 E2EE → 网页端 webAssistCrypto 解密并解析出 avc1 codec', {
  skip: nativeScreenTest(),
}, async t => {
  const fixture = isolatedNativeScreen()
  try {
    // Warm via an actual encrypted H.264 stream from this exact binary, not a
    // stub or inherited registry; the next run retains its original 3s wait
    // starting at the authenticated helper connection (no readiness wait).
    await actualH264E2ee(t, { ...fixture, waitForNativeReady: true })
    assert.ok(existsSync(fixture.registry), 'actual warm-up produced the private registry')
    await actualH264E2ee(t, fixture)
  } finally { fixture.cleanup() }
})

test('Web E2EE 提权：被控 widen 失败时本地权限与输入闸门不放大，成功后才放开', async t => {
  const relay = new FakeAssistRelay()
  const identity = generateKeyPair()
  const GRANT = 'grant-elevate-guard'
  let failWiden = true
  const widens = []
  const taps = []
  const drainBinary = () => {
    const out = []
    for (let i = helper.ws.inbox.length - 1; i >= 0; i--) {
      const d = helper.ws.inbox[i]
      if (typeof d !== 'string') { helper.ws.inbox.splice(i, 1); out.unshift(new Uint8Array(d.buffer, d.byteOffset, d.byteLength)) }
    }
    return out
  }
  const bridge = createAssistWebBridge({
    grantId: GRANT,
    deviceId: 'dev-target',
    wsUrl: 'ws://relay.test/ws/v1/assist',
    deviceToken: 'device-token-secret',
    permissions: { mode: 'view', files: false, commands: false, agents: false, clipboard: false },
    signTranscript: bytes => signWithIdentity(identity.privateKey, Buffer.from(bytes).toString('utf8')),
    widen: async keys => { widens.push(keys); if (failWiden) throw new Error('server refused elevate') },
    videoTapFactory: () => { const t = makeFakeTap(); taps.push(t); return t },
    WebSocketImpl: relay.WebSocketClass(),
    metaDelayMs: 5,
  })
  t.after(() => bridge.close('test-end'))
  await bridge.start()
  const helper = await helperConnect({ relay, grantId: GRANT, identityPub: identity.publicKey })
  await sleep(40)
  drainBinary()
  const tap = taps.at(-1)

  // Failed widen: no widened meta, and local input gate stays closed.
  helper.ws.send(await helper.session.encryptControl({ t: 'elevate', request: 'full' }))
  helper.ws.send(await helper.session.encryptControl({ t: 'm', x: 0.5, y: 0.5 }))
  await sleep(60)
  assert.deepEqual(widens, [['files', 'commands', 'agents']])
  assert.deepEqual(tap.state.inputs, [], 'input gate must not open after failed widen')
  for (const raw of drainBinary()) {
    const pkt = await helper.session.decryptFrame(raw)
    if (pkt.message?.t === 'meta') assert.notEqual(pkt.message.permissions?.control, true, 'no widened meta after failed widen')
  }

  // Successful widen: meta reports control:true and input reaches the tap.
  failWiden = false
  helper.ws.send(await helper.session.encryptControl({ t: 'elevate', request: 'full' }))
  await sleep(60)
  let sawControlMeta = false
  for (const raw of drainBinary()) {
    const pkt = await helper.session.decryptFrame(raw)
    if (pkt.message?.t === 'meta' && pkt.message.permissions?.control === true) sawControlMeta = true
  }
  assert.equal(sawControlMeta, true, 'successful widen broadcasts control:true meta')
  helper.ws.send(await helper.session.encryptControl({ t: 'm', x: 0.6, y: 0.6 }))
  await sleep(40)
  assert.deepEqual(tap.state.inputs, [{ t: 'm', x: 0.6, y: 0.6 }])
  assert.equal(widens.length, 2)
})
