import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'
import { loadCore, makeSimBroker, startLocalHub, createHotLink, until } from './helpers/hot-failover-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const core = await loadCore()
const { HOT_FAILOVER_CHANNEL_LABEL, HOT_FAILOVER_ACK_LABEL, HOT_FAILOVER_POLICY, HOT_FAILOVER_SDP_ATTRIBUTE,
  frameHotData, readHotData, frameHotHeartbeat, readHotHeartbeat,
  HOT_HEARTBEAT_PING, HOT_HEARTBEAT_PONG, SentNonceWindow, OrderedNonceInbox, scoreTransportPath, dataHandshakeFrame } = core.rtc

async function withLink(t, { brokerOptions, linkOptions } = {}) {
  const broker = makeSimBroker(brokerOptions)
  const hub = await startLocalHub(core)
  const link = await createHotLink(core, hub, broker, linkOptions)
  t.after(async () => {
    await link.close()
    broker.dispose()
    await hub.close()
  })
  return { link, broker, hub }
}

test('production bundle compiles hot standby code from synced core and repo hygiene check passes', { timeout: 240_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lxq-hot-bundle-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const outfile = join(dir, 'linxiq.mjs')
  const built = spawnSync(process.execPath, [join(root, 'products/linxiq-computer/build.mjs'), '--out', outfile], {
    cwd: root, encoding: 'utf8', timeout: 180_000,
  })
  assert.equal(built.status, 0, `build.mjs failed: ${built.stderr?.slice(-2000)}`)
  const { readFile } = await import('node:fs/promises')
  const bundle = await readFile(outfile, 'utf8')
  // Real production entry (main.mjs -> ClientModeRuntime -> client-connection.ts -> adaptive-transport.ts).
  assert.ok(bundle.includes(HOT_FAILOVER_CHANNEL_LABEL), 'production bundle must include hot failover channel label')
  assert.ok(bundle.includes('switchToRelayHotStandby'), 'production bundle must include switchToRelayHotStandby')
  assert.ok(bundle.includes(HOT_FAILOVER_SDP_ATTRIBUTE), 'production bundle must include SDP capability attribute')
  assert.ok(bundle.includes('OrderedNonceInbox') || bundle.includes('LXQF'), 'production bundle must include hot nonce framing/inbox')

  const check = spawnSync(process.execPath, [join(root, 'scripts/check.mjs')], { cwd: root, encoding: 'utf8' })
  assert.equal(check.status, 0, `scripts/check.mjs failed: ${check.stderr || check.stdout}`)
})

test('LinkController forwards clientVersion to ClientServerApi instead of leaking LEGACY_CLIENT_VERSION 0.9.6', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lxq-link-ctrl-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const workspace = {
    '@local/linxiq-runtime': 'core/runtime/src/index.ts',
    '@local/remote-crypto': 'core/sdk/remote-crypto/src/index.ts',
    '@local/remote-protocol': 'core/sdk/remote-protocol/src/index.ts',
    '@local/remote-webrtc': 'core/sdk/remote-webrtc/src/index.ts',
    '@local/remote-client-core': 'core/sdk/remote-client-core/src/index.ts',
  }
  const result = await build({
    absWorkingDir: root,
    entryPoints: [join(root, 'core/sdk/remote-controller/index.js')],
    bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', logLevel: 'silent',
    external: ['@roamhq/wrtc', 'cpu-features', '*.node'],
    plugins: [{
      name: 'workspace-alias',
      setup(b) {
        b.onResolve({ filter: /^@local\/(?:remote-(?:crypto|protocol|webrtc|client-core)|linxiq-runtime)$/ },
          args => ({ path: join(root, workspace[args.path]) }))
      },
    }],
  })
  const modPath = join(dir, 'controller.mjs')
  await writeFile(modPath, result.outputFiles[0].text)
  const { LinkController } = await import(pathToFileURL(modPath).href)
  const logger = { info() {}, warn() {}, error() {}, debug() {} }
  const controller = new LinkController({
    home: join(dir, 'home'), server: 'http://127.0.0.1:9', name: 'test', logger,
    clientVersion: '1.0.0-rc.12-test', createRuntime: () => ({ close: async () => {} }),
  })
  t.after(() => controller.close())
  assert.equal(controller.api.clientVersion, '1.0.0-rc.12-test')
  const legacy = new LinkController({
    home: join(dir, 'home2'), server: 'http://127.0.0.1:9', name: 'test', logger,
    createRuntime: () => ({ close: async () => {} }),
  })
  assert.notEqual(legacy.api.clientVersion, '1.0.0-rc.12-test', 'without the passthrough fix a caller-supplied version was dropped')
  await legacy.close()
  assert.ok(dirname(modPath) === dir)
})

test('synced core hot primitives: LXQF/LXQHB framing never collide with Noise or handshake frames; inbox dedups', async () => {
  const payload = Uint8Array.from([10, 20, 30, 0x4c, 0x58])
  const framed = frameHotData(42, payload)
  assert.deepEqual(readHotData(framed), { nonce: 42, data: payload })
  assert.equal(core.rtc.readDataHandshake(framed), undefined)
  assert.equal(readHotData(dataHandshakeFrame(payload)), undefined)
  const hb = readHotHeartbeat(frameHotHeartbeat(HOT_HEARTBEAT_PING, 1234, 9))
  assert.deepEqual(hb, { kind: HOT_HEARTBEAT_PING, sentAtMs: 1234, ackNextNonce: 9 })
  assert.equal(readHotHeartbeat(frameHotHeartbeat(HOT_HEARTBEAT_PONG, 1, 1)).kind, HOT_HEARTBEAT_PONG)
  assert.equal(readHotData(hb === undefined ? framed : frameHotHeartbeat(HOT_HEARTBEAT_PING, 1, 1)), undefined)
  assert.notEqual(HOT_FAILOVER_CHANNEL_LABEL, HOT_FAILOVER_ACK_LABEL)
  assert.equal(HOT_FAILOVER_SDP_ATTRIBUTE, 'x-linxiq-hot:1')

  const window = new SentNonceWindow(4)
  for (let i = 0; i < 6; i++) window.record(i, Uint8Array.of(i))
  assert.deepEqual(window.unacked(0).map(x => x.nonce), [2, 3, 4, 5], 'capacity bounds retained tail')
  window.ack(4)
  assert.deepEqual(window.unacked(0).map(x => x.nonce), [4, 5])

  const delivered = []
  const inbox = new OrderedNonceInbox(0, d => delivered.push(d[0]), () => {}, 64, 500)
  inbox.push(1, Uint8Array.of(1))
  inbox.push(1, Uint8Array.of(1))
  inbox.push(0, Uint8Array.of(0))
  assert.deepEqual(delivered, [0, 1])
  inbox.clear()
  assert.ok(scoreTransportPath('lan') > scoreTransportPath('p2p') && scoreTransportPath('p2p') > scoreTransportPath('relay'))
  assert.ok(HOT_FAILOVER_POLICY.heartbeatTimeoutMs <= 400)
})

test('synced core hot failover: blackhole <1s to relay, zero loss/dup, restore WebRTC, close <200ms', { timeout: 30_000 }, async t => {
  const { link, broker } = await withLink(t)
  await link.connect()
  assert.notEqual(link.transport.getStats().mode, 'Relay')
  for (let i = 0; i < 5; i++) { await link.sendClient(); await link.sendHost() }
  await until(() => link.hostMsgs.length === 5 && link.clientMsgs.length === 5, 2_000, 'baseline')
  link.assertCleanSequences()

  const cutAt = performance.now()
  broker.blackhole()
  for (let i = 0; i < 10; i++) await link.sendClient()
  await until(() => link.transport.getStats().mode === 'Relay', 2_000, 'relay fallback')
  assert.ok(performance.now() - cutAt < 1_000, 'hot fallback must finish inside 1s')
  assert.equal(link.disconnects.length, 0)

  for (let i = 0; i < 10; i++) await link.sendClient()
  for (let i = 0; i < 10; i++) await link.sendHost()
  await until(() => link.hostMsgs.length === link.clientSeq && link.clientMsgs.length === link.hostSeq, 3_000, 'relay traffic')
  link.assertCleanSequences()

  broker.heal()
  await until(() => link.transport.getStats().mode !== 'Relay', 10_000, 'restore WebRTC')
  for (let i = 0; i < 5; i++) { await link.sendClient(); await link.sendHost() }
  await until(() => link.hostMsgs.length === link.clientSeq && link.clientMsgs.length === link.hostSeq, 3_000, 'restored traffic')
  link.assertCleanSequences()
  assert.equal(link.accepted.length, 1)

  const closeAt = performance.now()
  broker.closeActive()
  await until(() => link.transport.getStats().mode === 'Relay', 1_000, 'close fallback')
  assert.ok(performance.now() - closeAt < 200, 'close fallback <200 ms')
  assert.equal(link.disconnects.length, 0)
})

test('synced core hot failover: ICE disconnected 300ms threshold and brief blip immunity', { timeout: 20_000 }, async t => {
  const { link, broker } = await withLink(t, {
    linkOptions: { transportOptions: { iceDisconnectedMs: 300, heartbeatIntervalMs: 2_000, heartbeatTimeoutMs: 8_000 } },
  })
  await link.connect()
  broker.setIceOnActive('disconnected')
  await delay(120)
  broker.setIceOnActive('connected')
  await delay(420)
  assert.notEqual(link.transport.getStats().mode, 'Relay')
  assert.equal(link.changes.filter(c => c.mode === 'relay').length, 0)

  broker.setIceOnActive('disconnected')
  await until(() => link.transport.getStats().mode === 'Relay', 1_000, 'sustained disconnected switch')
  assert.equal(link.changes.at(-1).reason, 'ice-disconnected')
  assert.equal(link.disconnects.length, 0)
})

test('synced core hot failover: 600ms initial window relay then late direct upgrade preserves nonce continuity', { timeout: 30_000 }, async t => {
  const { link, broker } = await withLink(t, {
    brokerOptions: { openDelayMs: 1_100 },
    linkOptions: { transportOptions: { initialDirectWindowMs: 600, stickyWindowMs: 300, initialBackoffMs: 500 } },
  })
  await link.connect()
  assert.equal(link.transport.getStats().mode, 'Relay')
  for (let i = 0; i < 5; i++) { await link.sendClient(); await link.sendHost() }
  await until(() => link.clientMsgs.length === 5 && link.hostMsgs.length === 5, 2_000, 'relay-first traffic')
  await until(() => link.transport.getStats().mode !== 'Relay', 5_000, 'late direct upgrade')
  for (let i = 0; i < 5; i++) { await link.sendClient(); await link.sendHost() }
  await until(() => link.clientMsgs.length === 10 && link.hostMsgs.length === 10, 3_000, 'post-upgrade traffic')
  link.assertCleanSequences()

  broker.blackhole()
  await until(() => link.transport.getStats().mode === 'Relay', 1_500, 'fallback after upgrade')
  for (let i = 0; i < 4; i++) { await link.sendClient(); await link.sendHost() }
  await until(() => link.clientMsgs.length === 14 && link.hostMsgs.length === 14, 3_000, 'post-fallback traffic')
  link.assertCleanSequences()
  assert.equal(link.accepted.length, 1)
  assert.equal(link.disconnects.length, 0)
})

test('synced core hot failover compatibility: non-hot peer and hotFailover:false never hot-switch', { timeout: 30_000 }, async t => {
  for (const config of [
    { brokerOptions: { suppressHotAck: true }, linkOptions: { transportOptions: { hotAckTimeoutMs: 150 } } },
    { brokerOptions: {}, linkOptions: { transportOptions: { hotFailover: false, initialDirectWindowMs: 0 } } },
  ]) {
    const broker = makeSimBroker(config.brokerOptions)
    const hub = await startLocalHub(core)
    const link = await createHotLink(core, hub, broker, config.linkOptions)
    try {
      await link.connect()
      assert.notEqual(link.transport.getStats().mode, 'Relay')
      for (let i = 0; i < 3; i++) { await link.sendClient(); await link.sendHost() }
      await until(() => link.clientMsgs.length === 3 && link.hostMsgs.length === 3, 2_000, 'baseline traffic')
      link.assertCleanSequences()
      broker.closeActive()
      await until(() => link.disconnects.length > 0 || link.secureCloses.length > 0, 3_000, 'legacy close notification')
      assert.equal(link.changes.filter(c => c.mode === 'relay').length, 0)
    } finally {
      await link.close()
      broker.dispose()
      await hub.close()
    }
  }
})
