import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeScreenStreams, openScreenStream, setScreenAddresses, warmScreenAddresses } from '../products/linxiq-computer/computer/screen-engine.js'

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
