import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'
import { createDesktopViewer, VIDEO_PATH_TIMING } from '../products/linxiq-computer/viewer.js'
import { closeScreenStreams, openScreenStream } from '../products/linxiq-computer/computer/screen-engine.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const until = async (fn, ms, label) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return
    await delay(10)
  }
  throw new Error(`Timed out waiting for ${label} after ${ms} ms`)
}

const WINDOW_SCRIPT = `#!/usr/bin/env node
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  if (m.type === 'init') console.log(JSON.stringify({ type: 'offer', generation: m.generation, sdp: 'offer-gen-' + m.generation }))
  if (m.type === 'answer') console.log(JSON.stringify({ type: 'milestone', stage: 'presented', generation: m.generation }))
})
`

async function openTestSession(t, { onRtcOpen, mode = 'LAN' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'lxq-viewer-path-'))
  const binary = join(dir, 'view-window')
  await writeFile(binary, WINDOW_SCRIPT, { mode: 0o700 })

  const previousEnv = { LINXIQ_VIEW_BIN: process.env.LINXIQ_VIEW_BIN, LINXIQ_VIEW_STANDBY: process.env.LINXIQ_VIEW_STANDBY }
  process.env.LINXIQ_VIEW_BIN = binary
  process.env.LINXIQ_VIEW_STANDBY = '0'
  const previousTiming = { ...VIDEO_PATH_TIMING }
  Object.assign(VIDEO_PATH_TIMING, { iceDisconnectedMs: 350, iceFailedMs: 0, directProbeMs: 60, directProbeHits: 2, retryMs: 40 })

  const modeRef = { mode }
  const rpcCalls = []
  let wakeHolder
  const client = {
    get isClosed() { return false },
    getStats: () => ({ mode: modeRef.mode }),
    onClose: () => () => {},
    async rpc(raw, { request } = {}) {
      const method = raw.split('/').pop()
      rpcCalls.push({ method, request: structuredClone(request ?? {}) })
      switch (method) {
        case 'screenOpen': return { id: 'view-video-1', video: true, canControl: true, fileExchange: false }
        case 'screenRtcFeatures': return { trickle: false, retainInput: true, pointer: false }
        case 'screenRtcOpen':
          if (onRtcOpen) {
            const custom = await onRtcOpen(request, rpcCalls.filter(c => c.method === 'screenRtcOpen').length)
            if (custom !== undefined) return custom
          }
          return {
            answer: { type: 'answer', sdp: 'answer-' + request.offer.sdp },
            input: false,
            inputReused: request.previousOwner !== undefined,
            encoder: 'x264',
            displays: [],
          }
        case 'screenHolder':
          if (request.version !== undefined) return new Promise(resolve => { wakeHolder = resolve })
          return { version: 1, holder: 'none' }
        default: return {}
      }
    },
  }
  const deviceRow = { deviceId: 'dev-1', name: 'lab-pc', platform: 'darwin', online: true }
  const link = {
    listed: async () => [deviceRow],
    resolve: async () => deviceRow,
    connections: new Map(),
    connect: async () => ({ client }),
    runtime: { linkIceServers: async () => [{ urls: ['turn:192.0.2.1:3478?transport=udp', 'turn:192.0.2.1:3478?transport=tcp'], username: 'u', credential: 'c' }] },
  }
  const viewer = createDesktopViewer({ controller: async () => link, name: 'viewer', localAddresses: async () => [] })
  t.after(async () => {
    viewer.closeAll()
    wakeHolder?.({ version: 2, holder: 'none' })
    Object.assign(VIDEO_PATH_TIMING, previousTiming)
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(dir, { recursive: true, force: true })
  })

  const { session } = await viewer.open('dev-1', { control: false })
  await until(() => session.videoOpen && !session.opening && !session.restarting, 5_000, 'initial video open')
  const sentToWindow = []
  const realSend = session.send.bind(session)
  session.send = message => { sentToWindow.push(message); realSend(message) }

  return { session, rpcCalls, sentToWindow, modeRef, client }
}

const rtcOpens = (rpcCalls, generation) =>
  rpcCalls.filter(c => c.method === 'screenRtcOpen' && c.request.owner?.endsWith(':' + generation))

test('viewer video path: brief disconnected <350ms does not restart; sustained disconnected <1s switches preferRelay keeping input, then 5s-style probe returns to direct', { timeout: 20_000 }, async t => {
  const { session, rpcCalls, sentToWindow, modeRef } = await openTestSession(t)
  assert.equal(session.generation, 0)
  assert.equal(rtcOpens(rpcCalls, 0)[0].request.preferRelay, undefined)
  assert.equal(rtcOpens(rpcCalls, 0)[0].request.iceTcp, false, 'LAN baseline still sets iceTcp:false')

  // Keep a fake live input channel so retainInput keeps previousOwner across the replacement.
  session.retainInput = true
  const liveChannel = { readyState: 'open', close() {} }
  session.channel = liveChannel
  let discards = 0
  session.discardInput = () => { discards += 1 }

  // Brief disconnected (120 ms) followed by connected: 350 ms timer is cancelled, nothing restarts.
  await session.message({ type: 'ice-state', generation: 0, state: 'disconnected' })
  await delay(120)
  await session.message({ type: 'ice-state', generation: 0, state: 'connected' })
  await delay(450)
  assert.equal(session.generation, 0, 'brief blip must not restart the receiver')

  // Sustained disconnected: recoverVideoPath after 350 ms onto preferRelay (total well under 1 s).
  modeRef.mode = 'Relay'
  const cutAt = performance.now()
  await session.message({ type: 'ice-state', generation: 0, state: 'disconnected' })
  await until(() => sentToWindow.some(m => m.type === 'init' && m.generation === 1), 1_000, 'generation 1 init sent')
  const initAt = performance.now() - cutAt
  assert.ok(initAt >= 320 && initAt < 1_000, `relay recovery init started at ${Math.round(initAt)} ms (expected ~350 ms, <1 s)`)
  const init1 = sentToWindow.find(m => m.type === 'init' && m.generation === 1)
  assert.equal(init1.preferRelay, true)
  assert.ok(!('iceTcp' in init1), 'preferRelay must not carry iceTcp:false (UDP/TCP TURN both allowed)')

  await until(() => session.generation === 1 && session.videoOpen && !session.restarting, 3_000, 'generation 1 opened')
  const open1 = rtcOpens(rpcCalls, 1)[0].request
  assert.equal(open1.preferRelay, true)
  assert.ok(!('iceTcp' in open1))
  assert.ok(!('lan' in open1))
  assert.equal(open1.previousOwner, `${session.owner}:0`, 'previousOwner retained for input reuse')
  assert.equal(discards, 0, 'input channel was not discarded during relay recovery')
  assert.equal(session.videoViaRelay, true)

  // Relay video ICE connects: background direct probe stays alive on relay while link is still Relay.
  await session.message({ type: 'ice-state', generation: 1, state: 'connected' })
  assert.notEqual(session.directVideoProbe, undefined)
  await delay(200)
  assert.equal(session.generation, 1, 'must not switch back while direct link is not healthy')

  // Direct heals (link mode P2P): two consecutive probe ticks switch back without preferRelay.
  modeRef.mode = 'P2P'
  await until(() => session.directVideoHits >= 1, 500, 'first direct probe hit')
  const genAtFirstHit = session.generation
  await until(() => session.generation === 2 && session.videoOpen && !session.restarting, 3_000, 'background switch back to direct')
  assert.ok(genAtFirstHit <= 2)
  const open2 = rtcOpens(rpcCalls, 2)[0].request
  assert.equal(open2.preferRelay, undefined, 'switch-back does not force relay policy')
  assert.equal(session.videoPreferRelay, false)
  assert.equal(session.videoViaRelay, false)
  assert.equal(session.directVideoProbe, undefined, 'probe stopped once on direct')
  assert.equal(discards, 0)
})

test('viewer video path: ICE failed triggers recovery immediately (<150ms)', { timeout: 15_000 }, async t => {
  const { session } = await openTestSession(t, { mode: 'P2P' })
  const start = performance.now()
  await session.message({ type: 'ice-state', generation: 0, state: 'failed' })
  await until(() => session.generation === 1, 1_000, 'generation bumped on failed')
  const elapsed = performance.now() - start
  assert.ok(elapsed < 150, `ICE failed recovery began after ${Math.round(elapsed)} ms (expected ~0 ms)`)
  await until(() => session.videoOpen && !session.restarting && session.generation === 1, 3_000, 'recovered')
})

test('viewer video path: when TURN relay attempt fails, next retry drops preferRelay automatically', { timeout: 15_000 }, async t => {
  const seen = []
  const { session, rpcCalls } = await openTestSession(t, {
    mode: 'P2P',
    onRtcOpen: (request) => {
      if (request.offer.sdp === 'offer-gen-0') return undefined // initial open untouched
      seen.push(request.preferRelay === true)
      if (seen.length === 1 && request.preferRelay === true) {
        throw Object.assign(new Error('TURN allocation unreachable'), { code: 'SCREEN_FAILED' })
      }
      return undefined
    },
  })
  await session.message({ type: 'ice-state', generation: 0, state: 'disconnected' })
  await until(() => session.videoOpen && !session.restarting && session.generation >= 2, 4_000, 'retry after preferRelay failure')
  assert.deepEqual(seen, [true, false], 'first recovery uses preferRelay, next retry drops it when TURN fails')
  assert.equal(rtcOpens(rpcCalls, 2).at(-1).request.preferRelay, undefined)
})

test('viewer video path: failed background switch back to direct falls back to keeping relay', { timeout: 15_000 }, async t => {
  const seen = []
  const { session } = await openTestSession(t, {
    mode: 'P2P',
    onRtcOpen: (request) => {
      if (request.offer.sdp === 'offer-gen-0') return undefined
      seen.push(request.preferRelay === true)
      if (request.preferRelay !== true) throw new Error('direct path still broken')
      return undefined
    },
  })
  // Simulate active relay video, then background direct probe tries switching back.
  session.videoViaRelay = true
  session.videoPreferRelay = true
  await session.restartVideo('video direct restored', Date.now(), '正在切回直连画面…', true, { preferRelay: false, fromDirectProbe: true })
  await until(() => session.videoOpen && !session.restarting && session.generation === 2, 4_000, 'fallback to relay succeeded')
  assert.deepEqual(seen, [false, true], 'switch-back without preferRelay failed, retry reverted to preferRelay:true')
  assert.equal(session.videoViaRelay, true)
})

test('openScreenStream passes preferRelay to both new dsh-screen Request and joined peer, without iceTcp:false', { timeout: 15_000, skip: process.platform === 'win32' && 'POSIX shebang fixture' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lxq-dsh-prefer-'))
  const capture = join(dir, 'capture.jsonl')
  const binary = join(dir, 'dsh-screen')
  await writeFile(binary, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('dsh-screen 0.12.0'); process.exit(0) }
const fs = require('node:fs')
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  if (m.offer || m.type === 'peer') fs.appendFileSync(${JSON.stringify(capture)}, line + '\\n')
  if (m.offer) console.log(JSON.stringify({ type: 'answer', peer: m.peer, sdp: 'a1', stdinInput: true, multiPeer: true, trickle: false }))
  else if (m.type === 'peer') console.log(JSON.stringify({ type: 'answer', peer: m.peer, sdp: 'a2' }))
})
`, { mode: 0o700 })
  try {
    const a = await openScreenStream({ offer: { type: 'offer', sdp: 'offer-a' }, sourceKind: 'test', preferRelay: true, iceTcp: false,
      environment: { CAPTURE_FILE: capture } }, binary)
    const b = await openScreenStream({ offer: { type: 'offer', sdp: 'offer-b' }, sourceKind: 'test', preferRelay: true, iceTcp: false,
      environment: { CAPTURE_FILE: capture } }, binary)
    assert.equal(b.shared, true, 'second viewer joined the same multi-peer capture process')
    void a
    const lines = (await readFile(capture, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(lines.length, 2)
    assert.equal(lines[0].preferRelay, true)
    assert.ok(!('iceTcp' in lines[0]), 'initial Request drops iceTcp:false under preferRelay')
    assert.equal(lines[1].type, 'peer')
    assert.equal(lines[1].preferRelay, true, 'joined peer message also carries preferRelay')
    assert.ok(!('iceTcp' in lines[1]))
  } finally {
    closeScreenStreams()
    await delay(50)
    await rm(dir, { recursive: true, force: true })
  }
})

test('screen-host screenRtcOpen forwards preferRelay to the video driver and drops LAN iceTcp/lan flags', { timeout: 30_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lxq-screen-host-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const hookKey = '__lxqVideoOpsTest'
  globalThis[hookKey] = async () => ({ id: 'stream-x', answer: { type: 'answer', sdp: 'ans-sdp' }, input: false, trickle: true, encoder: 'x264' })
  t.after(() => { delete globalThis[hookKey] })

  const result = await build({
    absWorkingDir: root,
    entryPoints: [join(root, 'products/linxiq-computer/screen-host.js')],
    bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', logLevel: 'silent',
    plugins: [{
      name: 'screen-host-stubs',
      setup(b) {
        b.onResolve({ filter: /^linxiq-remote$/ }, () => ({ path: 'linxiq-remote', namespace: 'stub-rpc' }))
        b.onLoad({ filter: /.*/, namespace: 'stub-rpc' }, () => ({ contents: 'export class RpcError extends Error { constructor(code, message) { super(message); this.code = code } }' }))
        b.onResolve({ filter: /computer[\\/]operations\.js$/ }, () => ({ path: 'operations', namespace: 'stub' }))
        b.onResolve({ filter: /computer[\\/]screen-engine\.js$/ }, () => ({ path: 'screen-engine', namespace: 'stub' }))
        b.onResolve({ filter: /computer[\\/]desktop-preview\.js$/ }, () => ({ path: 'desktop-preview', namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, args => {
          if (args.path === 'operations') return { contents: `export const deviceOperation = (op, req) => globalThis.${hookKey}(op, req)` }
          if (args.path === 'screen-engine') return { contents: 'export const attachScreenInput = () => false; export const detachScreenInput = () => undefined; export const screenEngineBinary = () => undefined' }
          if (args.path === 'desktop-preview') return { contents: "export const desktopPreview = () => ({ name: '桌面', kind: 'computer', actions: [], version: 1, close() {}, async capture() { return {} } })" }
          return { contents: '' }
        })
      },
    }],
  })
  const modFile = join(dir, 'screen-host.mjs')
  await writeFile(modFile, result.outputFiles[0].text)
  const { createScreenHost } = await import(pathToFileURL(modFile).href)
  const screens = { subscribe() {}, status: () => ({ holder: 'none' }), releaseViewer() {} }
  const host = createScreenHost({ screens, name: 'test-host' })
  t.after(() => host.dispose())

  const peer = { deviceId: 'cli-dev', connectionId: 'conn-1' }
  const opened = await host.methods.screenOpen({ source: 'desktop' }, peer)
  assert.ok(opened.id)
  // Capture calls to deviceOperation('video', ...): re-run with a recording hook.
  const videoRequests = []
  globalThis[hookKey] = async (op, req) => {
    videoRequests.push({ op, req })
    return { id: 'stream-' + videoRequests.length, answer: { type: 'answer', sdp: 'ans-sdp' }, input: false, trickle: true, encoder: 'x264' }
  }
  await host.methods.screenRtcOpen({ viewId: opened.id, offer: { type: 'offer', sdp: 'v=0\r\n' }, preferRelay: true, iceTcp: false, lan: true }, peer)
  const openCalls = () => videoRequests.filter(v => v.req.action === 'open')
  assert.equal(openCalls().length, 1)
  assert.equal(videoRequests[0].op, 'video')
  assert.equal(openCalls()[0].req.preferRelay, true)
  assert.ok(!('iceTcp' in openCalls()[0].req), 'preferRelay must not send iceTcp:false to dsh-screen')
  assert.ok(!('lan' in openCalls()[0].req), 'preferRelay must not start stream at LAN ceiling')

  await host.methods.screenRtcOpen({ viewId: opened.id, offer: { type: 'offer', sdp: 'v=0\r\n' }, iceTcp: false }, peer)
  assert.equal(openCalls().length, 2)
  assert.equal(openCalls()[1].req.iceTcp, false, 'legacy LAN path still sends iceTcp:false')
  assert.equal(openCalls()[1].req.lan, true)
  assert.equal(openCalls()[1].req.preferRelay, undefined)
  void dirname
})
