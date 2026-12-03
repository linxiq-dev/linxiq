import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { closeScreenStreams, openScreenStream, warmScreenStandby } from '../products/linxiq-computer/computer/screen-engine.js'

test('a viewer takes the standby helper that loaded its plugins ahead instead of starting one',
  { skip: process.platform === 'win32' && 'the helper fixture uses a POSIX shebang' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linxiq-standby-test-'))
  const started = join(dir, 'started'), binary = join(dir, 'screen')
  await writeFile(started, '')
  // Like dsh-screen 0.11.2: startup stages, then it waits for the request; its stages count from process start.
  await writeFile(binary, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('dsh-screen 0.11.2');process.exit() }
const t0=Date.now(), at=()=>Date.now()-t0, say=m=>console.log(JSON.stringify(m))
say({type:'startup',stage:'processEntry',ms:0}); say({type:'startup',stage:'gstInit',ms:at()}); say({type:'startup',stage:'preloaded',ms:at()})
// Noted once its startup lines are out (a loaded machine runs the test files at once).
require('node:fs').appendFileSync(${JSON.stringify(started)}, process.pid+String.fromCharCode(10))
let first=true
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const m=JSON.parse(line)
  if (first && m.offer) { first=false; say({type:'startup',stage:'request',ms:at()}); say({type:'startup',stage:'capturePlaying',ms:at()+5}); say({type:'startup',stage:'firstKeyUnit',ms:at()+9}) }
  if (m.offer) say({type:'answer',peer:m.peer,sdp:'test',multiPeer:true})
})
`, { mode: 0o700 })
  const spawned = async () => (await readFile(started, 'utf8')).trim().split('\n').filter(Boolean)
  try {
    assert.equal(warmScreenStandby(binary), true)
    assert.equal(warmScreenStandby(binary), false, 'one standby at a time')
    // Node starts slowly while the other test files run: wait for the standby's startup, then a while more.
    for (let n = 0; n < 1000 && (await spawned()).length === 0; n++) await delay(10)
    assert.equal((await spawned()).length, 1, 'the standby started')
    await delay(300) // it waits a while for its request, as on a host
    const stream = await openScreenStream({ offer: { type: 'offer', sdp: 'test' }, sourceKind: 'desktop' }, binary)
    assert.equal((await spawned()).length, 1, 'the stream used the standby process')
    assert.equal(stream.timings.standby, true)
    assert.equal(stream.timings.standbyPreloaded, true)
    assert.ok(stream.timings.standbyAgeMs >= 300)
    // Counted from the request, not from when the standby started.
    assert.ok(stream.timings.capturePlaying >= 0 && stream.timings.capturePlaying < 200, `capturePlaying ${stream.timings.capturePlaying}`)
    assert.ok(stream.timings.standbyWaitMs >= 0 && stream.timings.standbyWaitMs < 200, `standbyWaitMs ${stream.timings.standbyWaitMs}`)
    // Its first key unit starts the next standby at once (not seconds later), ready for a viewer coming back.
    for (let n = 0; n < 1000 && (await spawned()).length < 2; n++) await delay(10)
    assert.equal((await spawned()).length, 2, 'the next standby started once the stream was up')
    await delay(100)
    const again = await openScreenStream({ offer: { type: 'offer', sdp: 'test' }, sourceKind: 'desktop', quality: 'smooth' }, binary)
    assert.equal((await spawned()).length, 2, 'the second stream used the refilled standby')
    assert.equal(again.timings.standby, true)
    assert.equal(again.timings.standbyPreloaded, true)
  } finally {
    closeScreenStreams()
    await rm(dir, { recursive: true, force: true })
  }
})
