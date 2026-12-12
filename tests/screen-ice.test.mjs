import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeScreenStreams, openScreenStream, screenStreamOperation, setScreenAddresses, warmScreenAddresses } from '../products/linxiq-computer/computer/screen-engine.js'

test('the answer carries the candidates gathered just after it, and dsh-screen gathers on the chosen addresses, looked up ahead',
  { skip: process.platform === 'win32' && 'the helper fixture uses a POSIX shebang' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linxiq-screen-ice-test-'))
  const requests = join(dir, 'requests'), binary = join(dir, 'screen')
  await writeFile(requests, '')
  // Like dsh-screen with trickle: the answer at once, its host candidates 30 ms later, a server-reflexive one later still.
  await writeFile(binary, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('dsh-screen 0.11.2'); process.exit() }
const say = m => console.log(JSON.stringify(m))
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  require('node:fs').appendFileSync(${JSON.stringify(requests)}, line + String.fromCharCode(10))
  if (!m.offer) return
  say({ type: 'answer', peer: m.peer, sdp: 'test', multiPeer: true, trickle: true })
  setTimeout(() => { for (const n of [1, 2]) say({ type: 'candidate', peer: m.peer, sdpMLineIndex: 0, candidate: 'candidate:' + n + ' 1 UDP 2015363327 192.168.1.' + n + ' 5000' + n + ' typ host' }) }, 30)
  setTimeout(() => say({ type: 'candidate', peer: m.peer, sdpMLineIndex: 0, candidate: 'candidate:3 1 UDP 1679819007 203.0.113.9 50003 typ srflx' }), 400)
})
`, { mode: 0o700 })
  const iceServers = [{ urls: ['stun:203.0.113.1:3478'] }]
  let asked
  setScreenAddresses(async servers => { asked = servers; return ['192.168.1.20', 'not an address'] })
  try {
    const stream = await openScreenStream({ offer: { type: 'offer', sdp: 'test' }, sourceKind: 'desktop', trickle: true, inlineCandidates: true, iceServers, iceTcp: false }, binary)
    assert.deepEqual(stream.candidates.map(c => c.candidate.split(' ')[4]), ['192.168.1.1', '192.168.1.2'], 'host candidates with the answer')
    const [request] = (await readFile(requests, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(request.localAddresses, ['192.168.1.20'])
    assert.equal(request.iceTcp, false, 'a viewer that reached this computer over UDP: no ICE-TCP')
    assert.deepEqual(asked, iceServers)

    // Without candidates in time the answer goes alone (they come with keepalives), and an empty list asks nothing.
    setScreenAddresses(async () => [])
    const started = performance.now()
    const second = await openScreenStream({ offer: { type: 'offer', sdp: 'test' }, sourceKind: 'desktop', quality: 'smooth', trickle: true, iceServers }, binary)
    assert.equal(second.candidates, undefined, 'not asked for inline candidates')
    assert.ok(performance.now() - started < 300)
    const last = (await readFile(requests, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).at(-1)
    assert.equal(last.localAddresses, undefined)
    assert.equal(last.iceTcp, undefined)

    // A viewer asking for the video's features has the addresses looked up for the ICE servers of the stream before;
    // the stream it opens right after takes that lookup, as does one opened within 2 s of one.
    let lookups = 0
    setScreenAddresses(async servers => { lookups++; asked = servers; return ['192.168.1.30'] })
    await openScreenStream({ offer: { type: 'offer', sdp: 'test' }, sourceKind: 'desktop', quality: 'sharp', trickle: true, iceServers }, binary)
    assert.equal(lookups, 1)
    await new Promise(resolve => setTimeout(resolve, 250))
    warmScreenAddresses()
    assert.equal(lookups, 2)
    await openScreenStream({ offer: { type: 'offer', sdp: 'test' }, sourceKind: 'desktop', fps: 15, trickle: true, iceServers }, binary)
    await openScreenStream({ offer: { type: 'offer', sdp: 'test' }, sourceKind: 'desktop', fps: 20, trickle: true, iceServers }, binary)
    assert.equal(lookups, 2)
    assert.deepEqual(asked, iceServers)
    const lines = (await readFile(requests, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(lines.at(-1).localAddresses, ['192.168.1.30'])
  } finally {
    setScreenAddresses(async () => [])
    closeScreenStreams()
    await rm(dir, { recursive: true, force: true })
  }
})

test('the input channel goes once its server reflexive candidate is in, the relay one a moment more', async () => {
  const { gatheredDescription } = await import('../products/linxiq-computer/computer/ice.js')
  const iceServers = [{ urls: ['stun:stun.example:3478'] }, { urls: ['turn:turn.example:3478'], username: 'u', credential: 'c' }]
  const host = 'a=candidate:1 1 udp 2130706431 192.168.1.2 50000 typ host\r\n'
  const srflx = 'a=candidate:2 1 udp 1694498815 203.0.113.9 50000 typ srflx raddr 192.168.1.2 rport 50000\r\n'
  const relay = 'a=candidate:3 1 udp 16777215 198.51.100.7 49170 typ relay raddr 203.0.113.9 rport 50000\r\n'
  const peer = steps => {
    const pc = { iceGatheringState: 'gathering', localDescription: { type: 'offer', sdp: 'v=0\r\n' + host } }
    for (const [ms, line] of steps) setTimeout(() => { pc.localDescription = { ...pc.localDescription, sdp: pc.localDescription.sdp + line } }, ms)
    return pc
  }
  const timed = async (pc, options) => { const started = performance.now(); const d = await gatheredDescription(pc, { iceServers, ...options }); return { ms: performance.now() - started, sdp: d.sdp } }
  // A TURN allocation that never answers held the whole timeout; quick goes after the reflexive one and a grace.
  const slowTurn = await timed(peer([[40, srflx]]), { timeoutMs: 2000, quick: true, graceMs: 200 })
  assert.ok(slowTurn.ms < 600, `went after ${Math.round(slowTurn.ms)} ms`)
  assert.match(slowTurn.sdp, /typ srflx/)
  // The relay arriving within the grace goes along.
  const both = await timed(peer([[40, srflx], [120, relay]]), { timeoutMs: 2000, quick: true, graceMs: 300 })
  assert.match(both.sdp, /typ relay/)
  assert.ok(both.ms < 300, 'both kinds in: at once')
  // No STUN answer (UDP to it blocked): still waits for the relay.
  const relayOnly = await timed(peer([[500, relay]]), { timeoutMs: 2000, quick: true, graceMs: 100 })
  assert.ok(relayOnly.ms >= 480 && relayOnly.ms < 1000)
  assert.match(relayOnly.sdp, /typ relay/)
  // Not quick (the second try): every kind, up to the timeout.
  const full = await timed(peer([[40, srflx]]), { timeoutMs: 700 })
  assert.ok(full.ms >= 680)
})

test('a viewer is told once when the computer got no TURN relay candidate, never the credentials',
  { skip: process.platform === 'win32' && 'the helper fixture uses a POSIX shebang' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linxiq-screen-relay-test-'))
  const binary = join(dir, 'screen')
  await writeFile(binary, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('dsh-screen 0.12.1'); process.exit() }
const say = m => console.log(JSON.stringify(m))
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  if (!m.offer) return
  say({ type: 'answer', peer: m.peer, sdp: 'test', multiPeer: true, trickle: true })
  setTimeout(() => say({ type: 'gathered', peer: m.peer, host: 1, srflx: 1, relay: 0, turn: true, problem: 'relay-missing' }), 20)
})
`, { mode: 0o700 })
  const warnings = [], warn = console.warn
  console.warn = line => warnings.push(String(line))
  setScreenAddresses(async () => [])
  try {
    const iceServers = [{ urls: ['turn:198.51.100.7:3478'], username: '1797000000:device', credential: 'not-shown' }]
    const stream = await openScreenStream({ offer: { type: 'offer', sdp: 'test' }, sourceKind: 'desktop', trickle: true, iceServers }, binary)
    await new Promise(resolve => setTimeout(resolve, 100))
    const first = await screenStreamOperation({ id: stream.id, action: 'keepalive' })
    assert.deepEqual(first.gathered, { host: 1, srflx: 1, relay: 0, turn: true, problem: 'relay-missing' })
    assert.equal((await screenStreamOperation({ id: stream.id, action: 'keepalive' })).gathered, undefined, 'told once')
    assert.ok(warnings.some(line => /no TURN relay candidate/.test(line)))
    assert.ok(!warnings.join('\n').includes('not-shown') && !warnings.join('\n').includes('1797000000'), 'no credentials in the log')
  } finally {
    console.warn = warn
    closeScreenStreams()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a viewer that says it keeps the stream alive every few seconds is let go soon after it stops',
  { skip: process.platform === 'win32' && 'the helper fixture uses a POSIX shebang' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linxiq-screen-idle-test-'))
  const binary = join(dir, 'screen')
  await writeFile(binary, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('dsh-screen 0.12.1'); process.exit() }
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  if (m.offer) console.log(JSON.stringify({ type: 'answer', peer: m.peer, sdp: 'test', multiPeer: true, trickle: true }))
})
`, { mode: 0o700 })
  setScreenAddresses(async () => [])
  closeScreenStreams() // the streams the tests before left
  try {
    const kept = await openScreenStream({ offer: { type: 'offer', sdp: 'test' }, sourceKind: 'desktop', trickle: true, keepaliveMs: 1_000 }, binary)
    const old = await openScreenStream({ offer: { type: 'offer', sdp: 'test' }, sourceKind: 'desktop', quality: 'smooth', trickle: true }, binary)
    await new Promise(resolve => setTimeout(resolve, 3_500))
    assert.equal((await screenStreamOperation({ id: kept.id, action: 'keepalive' })).active, true, 'kept alive')
    await new Promise(resolve => setTimeout(resolve, 7_500))
    assert.throws(() => screenStreamOperation({ id: kept.id, action: 'keepalive' }), /expired/, 'not heard from for three of its keepalives (6 s at least): ended')
    assert.equal((await screenStreamOperation({ id: old.id, action: 'keepalive' })).active, true, 'an older viewer keeps the minute')
  } finally {
    closeScreenStreams()
    await rm(dir, { recursive: true, force: true })
  }
})
