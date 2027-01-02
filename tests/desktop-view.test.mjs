import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { attachFilesChannel, attachScreenInput, closeScreenStreams, detachScreenInput, openScreenStream, screenStreamInput, screenStreamOperation } from '../products/linxiq-computer/computer/screen-engine.js'
import { createDesktopViewer } from '../products/linxiq-computer/viewer.js'
import { createDesktopRecents } from '../products/linxiq-computer/desktop-window.js'

// Directory-only fixtures must not start the real native standby process from a
// release runner's cached build. The dedicated standby fixture below exercises
// the actual window protocol; unrelated tests still read the foreground list.
function withoutNativeStandby(t) {
  const previous = process.env.LINXIQ_VIEW_STANDBY
  process.env.LINXIQ_VIEW_STANDBY = '0'
  t.after(() => {
    if (previous === undefined) delete process.env.LINXIQ_VIEW_STANDBY
    else process.env.LINXIQ_VIEW_STANDBY = previous
  })
}

test('only the selected offline registration is removed, regardless of duplicate names', async t => {
  withoutNativeStandby(t)
  const rows = [
    { name: 'TOWER-PC', deviceId: 'new', platform: 'win32', online: true },
    { name: 'TOWER-PC', deviceId: 'old', platform: 'win32', online: false },
    { name: 'shared', deviceId: 'shared', platform: 'win32', online: false, organizationShare: {} },
    { name: 'this machine', deviceId: 'application', endpointId: 'self', platform: 'darwin', online: false },
  ]
  const removed = []
  let online = true
  const link = {
    listed: async () => rows, api: { listDevices: async () => rows, presenceFor: async () => ({ online }) }, connections: new Map(),
    runtime: { removeDevice: async id => removed.push(id) },
  }
  const viewer = createDesktopViewer({ controller: async () => link, name: 'viewer', self: () => 'self' })
  t.after(() => viewer.closeAll())
  const peers = await viewer.peers()
  assert.deepEqual(peers.filter(peer => peer.canRemove).map(peer => peer.deviceId), ['old'])
  await assert.rejects(viewer.removeOffline('new'), /已在线/)
  await assert.rejects(viewer.removeOffline('shared'), /自己账号/)
  await assert.rejects(viewer.removeOffline('application'), /其他电脑/)
  await assert.rejects(viewer.removeOffline('old'), /已在线/)
  assert.deepEqual(removed, [])
  online = false
  await viewer.removeOffline('old')
  assert.deepEqual(removed, ['old'])
})

test('a computer without a screen is listed as one: no window opens on it, its terminal does', async () => {
  const rows = [{ name: 'SERVER-1', deviceId: 'srv', platform: 'linux', online: true }, { name: 'LAB-PC', deviceId: 'pc', platform: 'win32', online: true }]
  const link = { listed: async () => rows, connections: new Map(), resolve: async id => rows.find(row => row.deviceId === id || row.name === id), connect: async id => ({ client: { id } }) }
  const viewer = createDesktopViewer({ controller: async () => link, name: 'viewer', self: () => 'self' })
  assert.deepEqual((await viewer.peers({ background: true })).map(({ name, desktop }) => [name, desktop]), [['SERVER-1', false], ['LAB-PC', true]])
  await assert.rejects(viewer.open('srv'), { code: 'NO_DESKTOP', message: 'SERVER-1 没有桌面，看不了画面，请打开它的终端' })
  assert.deepEqual(await viewer.terminals.find('SERVER-1'), { deviceId: 'srv', name: 'SERVER-1', online: true })
  assert.equal((await viewer.terminals.connect('srv')).client.id, 'srv')
  viewer.closeAll()
})

test('reading the list links ahead to the three own computers online most recently viewed, each at most once a minute', async () => {
  const rows = [
    { name: 'old', deviceId: 'old', platform: 'win32', online: true },
    { name: 'offline', deviceId: 'offline', platform: 'win32', online: false },
    { name: 'shared', deviceId: 'shared', platform: 'win32', online: true, organizationShare: {} },
    { name: 'upgrade', deviceId: 'upgrade', platform: 'win32', online: true, needsUpgrade: true },
    { name: 'phone', deviceId: 'phone', platform: 'android', online: true },
    { name: 'self', deviceId: 'self', platform: 'darwin', online: true },
    { name: 'newest', deviceId: 'newest', platform: 'darwin', online: true },
    { name: 'newer', deviceId: 'newer', platform: 'linux', online: true },
    { name: 'never', deviceId: 'never', platform: 'win32', online: true },
    { name: 'failing', deviceId: 'failing', platform: 'win32', online: true },
  ]
  const seen = { newest: 300, newer: 200, failing: 250, old: 100 }
  const attempts = []
  const link = {
    listed: async () => rows, connections: new Map(),
    connect(deviceId) {
      attempts.push(deviceId)
      if (deviceId === 'failing') return Promise.reject(new Error('unreachable'))
      const pending = Promise.resolve({ client: {} })
      this.connections.set(deviceId, pending)
      return pending
    },
  }
  const viewer = createDesktopViewer({ controller: async () => link, name: 'viewer', self: () => 'self', recent: id => seen[id] ? { at: seen[id] } : undefined })
  const previous = process.env.LINXIQ_VIEW_STANDBY
  process.env.LINXIQ_VIEW_STANDBY = '0'
  try {
    await viewer.peers()
    assert.deepEqual(attempts, ['newest', 'failing', 'newer'])
    await delay(0)
    await viewer.peers()
    // Those linked are not opened again, and the failed one waits a minute.
    assert.deepEqual(attempts, ['newest', 'failing', 'newer'])
  } finally {
    if (previous === undefined) delete process.env.LINXIQ_VIEW_STANDBY
    else process.env.LINXIQ_VIEW_STANDBY = previous
  }
})

test('a kept link that does not answer as the list is read is linked again; one that answers, even with an error, is kept', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const rows = [{ name: 'pc', deviceId: 'pc', platform: 'win32', online: true }]
  const answers = [
    () => Promise.reject(Object.assign(new Error('RPC link.alive timed out after 1500ms'), { code: 'RPC_TIMEOUT' })),
    () => Promise.reject(Object.assign(new Error('The requested method does not exist.'), { code: 'METHOD_NOT_FOUND' })),
  ]
  const opened = [], checks = []
  const link = {
    listed: async () => rows, connections: new Map(),
    connect(deviceId) {
      const answer = answers[opened.length]
      const pending = Promise.resolve({ client: { rpc: (method, params, signal, options) => { checks.push([method, options.timeoutMs]); return answer() } } })
      opened.push(pending)
      this.connections.set(deviceId, pending)
      return pending
    },
    drop(deviceId, expected) { if (this.connections.get(deviceId) === expected) this.connections.delete(deviceId) },
  }
  const viewer = createDesktopViewer({ controller: async () => link, name: 'viewer' })
  const previous = process.env.LINXIQ_VIEW_STANDBY
  process.env.LINXIQ_VIEW_STANDBY = '0'
  try {
    await viewer.peers()
    assert.equal(opened.length, 1)
    // Read again within the check interval: nothing is asked.
    await viewer.peers()
    assert.deepEqual(checks, [])
    // A minute on (a computer is linked ahead at most once a minute): the link does not answer, and is replaced.
    t.mock.timers.setTime(1_061_000)
    await viewer.peers()
    for (let turn = 0; turn < 5; turn++) await delay(0)
    assert.deepEqual(checks, [['link.alive', 1500]])
    assert.equal(opened.length, 2)
    assert.equal(link.connections.get('pc'), opened[1])
    t.mock.timers.setTime(1_067_000)
    await viewer.peers()
    for (let turn = 0; turn < 5; turn++) await delay(0)
    assert.equal(checks.length, 2)
    assert.equal(opened.length, 2)
    assert.equal(link.connections.get('pc'), opened[1])
  } finally {
    if (previous === undefined) delete process.env.LINXIQ_VIEW_STANDBY
    else process.env.LINXIQ_VIEW_STANDBY = previous
  }
})

test('recent sessions preserve viewing mode and are scoped to the local identity', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'linxiq-recents-test-'))
  let identity = 'owner-a'
  try {
    const recents = createDesktopRecents(directory, () => identity, error => assert.fail(error))
    recents.record('shared-device', false)
    assert.equal(recents.get('shared-device').control, false)
    identity = 'owner-b'
    assert.equal(recents.get('shared-device'), undefined)
    recents.record('shared-device', true)
    const restarted = createDesktopRecents(directory, () => identity, error => assert.fail(error))
    assert.equal(restarted.get('shared-device').control, true)
    identity = 'owner-a'
    assert.equal(restarted.get('shared-device').control, false)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('returning to a closed session never starts a new connection', async () => {
  const viewer = createDesktopViewer({ controller: () => assert.fail('unexpected Remote connection'), name: 'lab' })
  await assert.rejects(viewer.open('closed-device', { focusOnly: true }), /会话已关闭/)
})

test('a view-only grant never negotiates input or takes the screen; late ICE stays with its generation',
  { skip: process.platform === 'win32' && 'the protocol fixture uses a POSIX shebang' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linxiq-view-test-'))
  const binary = join(dir, 'view')
  await writeFile(binary, `#!/usr/bin/env node
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line)
  if (m.type === 'init') console.log(JSON.stringify({type:'offer',generation:m.generation,sdp:'test'}))
  if (m.type === 'answer') console.log(JSON.stringify({type:'milestone',stage:'presented',generation:m.generation}))
})
`, { mode: 0o700 })
  const previous = process.env.LINXIQ_VIEW_BIN
  process.env.LINXIQ_VIEW_BIN = binary
  let release, wake
  const calls = []
  const client = { getStats: () => ({ mode: 'LAN' }), onClose: () => () => {},
    async rpc(raw, { request }) {
      const method = raw.split('/')[1]
      calls.push([method, request])
      switch (method) {
        case 'screenOpen': return { id: 'lab-view', video: true, canControl: false, fileExchange: false }
        case 'screenRtcFeatures': return { trickle: false }
        case 'screenRtcOpen': return { answer: { sdp: 'test' }, input: false }
        case 'screenRtcKeepalive': return new Promise(r => { release = r })
        case 'screenHolder':
          if (request.version !== undefined) await new Promise(r => { wake = r })
          return { version: 1, holder: 'none' }
        default: return {}
      }
    } }
  const link = { resolve: async () => ({ name: 'lab', deviceId: 'test', online: true, organizationShare: true }),
    connections: new Map(), connect: async () => ({ client }), runtime: { linkIceServers: async () => [] } }
  const viewer = createDesktopViewer({ controller: async () => link, name: 'viewer' })
  const waitForPresentation = async session => {
    const deadline = performance.now() + 5_000
    while (session.stages.presented === undefined && performance.now() < deadline) await delay(10)
    assert.ok(session.stages.presented !== undefined)
  }
  try {
    const { session } = await viewer.open('test', { control: true })
    await waitForPresentation(session)
    await session.take(true)
    assert.equal(session.control, false)
    assert.equal(session.inputPeer, undefined)
    const messages = []
    const send = session.send.bind(session)
    session.send = message => { messages.push(message); send(message) }
    const poll = session.videoKeepalive(0)
    await session.restartVideo('test receiver replacement')
    release({ candidates: [{ candidate: 'old', sdpMLineIndex: 0 }] })
    await poll
    await session.message({ type: 'candidate', candidate: 'stale', generation: 0 })
    await waitForPresentation(session)
    assert.equal(session.generation, 1)
    assert.equal(messages.some(m => m.candidate === 'old'), false)
    assert.equal(calls.some(([method]) => method === 'screenInputOpen' || method === 'screenRtcCandidate'), false)
    assert.equal(calls.some(([method, req]) => method === 'screenHolder' && req.action === 'take'), false)
    const beforeClose = calls.length
    session.close('fixture disconnected')
    await Promise.resolve()
    assert.deepEqual(calls.slice(beforeClose), [['screenClose', { viewId: 'lab-view' }]])
  } finally {
    viewer.closeAll()
    wake?.()
    if (previous === undefined) delete process.env.LINXIQ_VIEW_BIN
    else process.env.LINXIQ_VIEW_BIN = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('retained organization input has no target during replacement and requires a grant on the new stream',
  { skip: process.platform === 'win32' && 'the helper fixture uses a POSIX shebang' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linxiq-input-test-'))
  const file = join(dir, 'received'), binary = join(dir, 'screen')
  await writeFile(file, '')
  await writeFile(binary, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('dsh-screen 0.11.2');process.exit() }
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const m=JSON.parse(line)
  if (m.offer) console.log(JSON.stringify({type:'answer',peer:m.peer,sdp:'test',stdinInput:true}))
  if (m.type==='input') require('node:fs').appendFileSync(process.env.INPUT_RECORD,m.data+String.fromCharCode(10))
})
`, { mode: 0o700 })
  const open = quality => openScreenStream({ offer: { type: 'offer', sdp: 'test' }, quality, sourceKind: 'test',
    organization: true, exchangeFiles: false, environment: { INPUT_RECORD: file } }, binary)
  try {
    const a = await open('smooth'), b = await open('balanced')
    let closed = 0
    const input = { close: () => { closed++ }, send() {} }
    assert.ok(attachScreenInput(a.id, input))
    let filesClosed = false
    attachFilesChannel(input, { close: () => { filesClosed = true } })
    assert.equal(filesClosed, true)
    const send = n => screenStreamInput(input.id, JSON.stringify({ t: 'm', x: n, y: n }))
    screenStreamOperation({ action: 'input', id: a.id, allow: true })
    send(1)
    assert.equal(detachScreenInput(a.id), input)
    send(2)
    screenStreamOperation({ action: 'close', id: a.id })
    assert.equal(closed, 0)
    assert.ok(attachScreenInput(b.id, input))
    send(3)
    screenStreamOperation({ action: 'input', id: b.id, allow: true })
    send(4)
    screenStreamOperation({ action: 'input', id: b.id, allow: false })
    send(5)
    let received = []
    for (let n = 0; n < 100; n++) {
      received = (await readFile(file, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line).x).sort()
      if (received.length >= 2) break
      await delay(10)
    }
    assert.deepEqual(received, [1, 4])
    screenStreamOperation({ action: 'close', id: b.id })
    assert.equal(closed, 1)
    assert.equal(input.id, null)
  } finally {
    closeScreenStreams()
    await rm(dir, { recursive: true, force: true })
  }
})

test('opening a computer takes the standby window instead of starting one; another is readied when it closes',
  { skip: process.platform === 'win32' && 'the protocol fixture uses a POSIX shebang' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linxiq-view-test-'))
  const binary = join(dir, 'view'), starts = join(dir, 'starts')
  await writeFile(binary, `#!/usr/bin/env node
require('node:fs').appendFileSync(${JSON.stringify(starts)}, process.argv.slice(2).join(' ') + '\\n')
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line)
  if (m.type === 'init') console.log(JSON.stringify({type:'offer',generation:m.generation,sdp:'test'}))
  if (m.type === 'answer') console.log(JSON.stringify({type:'milestone',stage:'presented',generation:m.generation}))
})
`, { mode: 0o700 })
  const previous = process.env.LINXIQ_VIEW_BIN
  process.env.LINXIQ_VIEW_BIN = binary
  const client = { getStats: () => ({ mode: 'LAN' }), onClose: () => () => {},
    async rpc(raw, { request }) {
      switch (raw.split('/')[1]) {
        case 'screenOpen': return { id: 'lab-view', video: true, canControl: false, fileExchange: false }
        case 'screenRtcFeatures': return { trickle: false }
        case 'screenRtcOpen': return { answer: { sdp: 'test' }, input: false }
        case 'screenRtcKeepalive': return new Promise(() => {})
        case 'screenHolder': return request.version === undefined ? { version: 1, holder: 'none' } : new Promise(() => {})
        default: return {}
      }
    } }
  const link = { resolve: async () => ({ name: 'lab', deviceId: 'test', online: true }), listed: async () => [],
    connections: new Map(), connect: async () => ({ client }), runtime: { linkIceServers: async () => [] } }
  const viewer = createDesktopViewer({ controller: async () => link, name: 'viewer' })
  const started = async count => {
    const deadline = performance.now() + 5_000
    for (;;) {
      const lines = (await readFile(starts, 'utf8').catch(() => '')).split('\n').filter(Boolean)
      if (lines.length >= count || performance.now() > deadline) return lines
      await delay(10)
    }
  }
  try {
    await viewer.peers()
    assert.deepEqual(await started(1), ['screen --standby'])
    const { session } = await viewer.open('test', { control: false })
    const deadline = performance.now() + 5_000
    while (session.stages.presented === undefined && performance.now() < deadline) await delay(10)
    assert.ok(session.stages.presented !== undefined)
    assert.deepEqual(await started(1), ['screen --standby'])
    session.close('fixture closed')
    assert.deepEqual(await started(2), ['screen --standby', 'screen --standby'])
  } finally {
    viewer.closeAll()
    if (previous === undefined) delete process.env.LINXIQ_VIEW_BIN
    else process.env.LINXIQ_VIEW_BIN = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('the video ICE servers are reused while their TURN credentials have half an hour left, STUN servers however old', async () => {
  const { videoIceReusableUntil } = await import('../products/linxiq-computer/viewer.js')
  const now = 1_800_000_000_000, expiry = now / 1000 + 3600
  assert.equal(videoIceReusableUntil([{ urls: ['stun:203.0.113.7:3478'] }], now), Infinity)
  assert.equal(videoIceReusableUntil([{ urls: ['stun:203.0.113.7:3478'] }, { urls: ['turn:203.0.113.7:3478'], username: `${expiry}:device`, credential: 'c' }], now), now + 30 * 60_000)
  assert.equal(videoIceReusableUntil([{ urls: ['turn:203.0.113.7:3478'], username: 'someone', credential: 'c' }], now), now + 10 * 60_000)
})

test('the video checks the address the control link reaches first; relay candidates and the end follow in order', async () => {
  const { holdsCandidate } = await import('../products/linxiq-computer/viewer.js')
  const at = (address, type = 'host') => `candidate:1 1 UDP 2015363327 ${address} 50000 typ ${type}`
  assert.equal(holdsCandidate(at('192.168.1.2'), '192.168.1.2', false), false, 'the known address goes at once')
  assert.equal(holdsCandidate(at('192.168.1.2'), '192.168.1.2', true), false, 'also while others wait')
  assert.equal(holdsCandidate(at('10.0.0.5'), '192.168.1.2', false), true, 'another address waits a moment')
  assert.equal(holdsCandidate(at('198.51.100.7', 'relay'), '192.168.1.2', false), false, 'a relay one is never held')
  assert.equal(holdsCandidate('', '192.168.1.2', true), true, 'the end waits behind the held ones')
  assert.equal(holdsCandidate('', '192.168.1.2', false), false)
})

test('the device list someone looks at asks its computers to have their screen ready; the tray\'s background reads do not', async t => {
  const rows = [{ name: 'pc', deviceId: 'pc', platform: 'win32', online: true }]
  const asked = []
  const link = {
    listed: async () => rows, connections: new Map(),
    connect(deviceId) {
      const pending = Promise.resolve({ client: { rpc: async method => { asked.push(method); return {} } } })
      this.connections.set(deviceId, pending)
      return pending
    },
  }
  // This case must leave remote standby enabled: disabling it would prevent
  // readyAhead() itself, which is what the test checks. On POSIX use a real
  // private protocol stub rather than a nonexistent path (which falls back to
  // the cached native binary). Always close both viewer instances on failure.
  const previous = { LINXIQ_VIEW_STANDBY: process.env.LINXIQ_VIEW_STANDBY, LINXIQ_VIEW_BIN: process.env.LINXIQ_VIEW_BIN }
  process.env.LINXIQ_VIEW_STANDBY = '1'
  let dir
  const background = createDesktopViewer({ controller: async () => link, name: 'viewer' })
  const looking = createDesktopViewer({ controller: async () => link, name: 'viewer' })
  t.after(async () => {
    background.closeAll()
    looking.closeAll()
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value
    if (dir) await rm(dir, { recursive: true, force: true })
  })
  if (process.platform !== 'win32') {
    dir = await mkdtemp(join(tmpdir(), 'linxiq-list-view-test-'))
    const binary = join(dir, 'view')
    await writeFile(binary, "#!/usr/bin/env node\nprocess.stdin.resume().on('end', () => process.exit(0))\n", { mode: 0o700 })
    process.env.LINXIQ_VIEW_BIN = binary
  }
  await background.peers({ background: true })
  await delay(10)
  assert.deepEqual(asked.filter(method => method === 'deviceTools/screenRtcFeatures'), [], 'the tray polling every 2 s asks nothing')
  await looking.peers()
  await delay(10)
  await looking.peers()
  await delay(10)
  assert.deepEqual(asked.filter(method => method === 'deviceTools/screenRtcFeatures'), ['deviceTools/screenRtcFeatures'], 'once a minute')
})

test('结束 Agent 开的查看窗口：只是在看的，窗口关掉，那台电脑也断开；本人已经接手控制的留着',
  { skip: process.platform === 'win32' && 'the window fixture uses a POSIX shebang' }, async t => {
    const home = await mkdtemp(join(tmpdir(), 'linxiq-view-end-')), binary = join(home, 'viewer')
    const prior = { LINXIQ_VIEW_BIN: process.env.LINXIQ_VIEW_BIN, LINXIQ_VIEW_STANDBY: process.env.LINXIQ_VIEW_STANDBY }
    // A window goes at the end of its input. LINXIQ_TEST_VIEW: the real linxiq-view instead.
    await writeFile(binary, "#!/usr/bin/env node\nprocess.stdin.resume().on('end', () => process.exit(0))\n", { mode: 0o700 })
    Object.assign(process.env, { LINXIQ_VIEW_BIN: process.env.LINXIQ_TEST_VIEW || binary, LINXIQ_VIEW_STANDBY: '0' })
    const asked = []
    const answers = { screenOpen: { id: 'v1', video: true, canControl: true }, screenRtcFeatures: {}, screenHolder: { holder: 'none' } }
    const remote = { client: { isClosed: false, getStats: () => ({ mode: 'LAN' }), onClose: () => () => {},
      rpc: async method => { const name = method.split('/')[1]; asked.push(name); return answers[name] ?? {} } } }
    const device = { name: 'LAB-PC', deviceId: 'pc', platform: 'win32', online: true }
    const link = { listed: async () => [device], resolve: async () => device, connections: new Map(), connect: async () => remote, drop() {}, runtime: { linkIceServers: async () => [] } }
    const viewer = createDesktopViewer({ controller: async () => link, name: 'viewer', self: () => 'self', localAddresses: () => [] })
    t.after(async () => {
      viewer.closeAll()
      for (const [key, value] of Object.entries(prior)) if (value === undefined) delete process.env[key]; else process.env[key] = value
      await rm(home, { recursive: true, force: true })
    })
    assert.deepEqual(viewer.end('pc'), { closed: false }, 'none is open')
    const { session } = await viewer.open('pc', { control: false })
    const window = session.child, exited = new Promise(resolve => window.once('exit', resolve))
    if (process.env.LINXIQ_TEST_VIEW) await delay(2_000)
    assert.equal(window.exitCode, null, 'the window is there')

    session.control = true
    assert.deepEqual(viewer.end('pc'), { kept: true })
    assert.equal(session.closed, false)
    session.control = false
    assert.deepEqual(viewer.end('pc'), { closed: true })
    await exited
    assert.equal(asked.at(-1), 'screenClose')
    assert.deepEqual(viewer.list(), [])
    assert.deepEqual(viewer.end('pc'), { closed: false })
  })
