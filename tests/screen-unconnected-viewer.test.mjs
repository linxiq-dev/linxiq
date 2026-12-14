import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import readline from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { RTCPeerConnection, RTCRtpCodecParameters } from 'werift'

// The real dsh-screen (a local build, or DSH_SCREEN_TEST_BIN) on its test picture, with werift viewers on this computer.
const built = fileURLToPath(new URL(`../products/dsh-screen/target/release/dsh-screen${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url))
const binary = process.env.DSH_SCREEN_TEST_BIN ?? built
const runnable = existsSync(binary) && spawnSync(binary, ['--version'], { timeout: 5000 }).status === 0
const skip = !runnable && 'needs a dsh-screen build (cargo build --release in products/dsh-screen) or DSH_SCREEN_TEST_BIN'
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function screen() {
  const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'ignore'] })
  const answers = new Map(), candidates = new Map(), flows = []
  readline.createInterface({ input: child.stdout }).on('line', line => {
    let message; try { message = JSON.parse(line) } catch { return }
    if (message.type === 'answer') answers.get(message.peer)?.(message)
    else if (message.type === 'candidate') candidates.get(message.peer)?.(message)
    else if (message.type === 'stats' && message.flow) flows.push(message.flow)
  })
  const send = message => child.stdin.write(JSON.stringify(message) + '\n')
  let first = true
  const viewers = []
  /** A viewer; `lost` offers and is gone at once: it never connects (its network failed, say). */
  async function viewer(peer, { lost = false } = {}) {
    const pc = new RTCPeerConnection({ iceUseIpv4: true, iceUseIpv6: false, codecs: { video: [new RTCRtpCodecParameters({ mimeType: 'video/H264', clockRate: 90000,
      rtcpFeedback: [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }], parameters: 'packetization-mode=1;profile-level-id=42e01f;level-asymmetry-allowed=1' })] } })
    const seen = { packets: 0, pc }
    viewers.push(seen)
    pc.addTransceiver('video', { direction: 'recvonly' }).onTrack.subscribe(track => track.onReceiveRtp.subscribe(() => { seen.packets++ }))
    await pc.setLocalDescription(await pc.createOffer())
    const offer = { sdp: pc.localDescription.sdp }
    const answer = new Promise(resolve => answers.set(peer, resolve))
    candidates.set(peer, message => { if (!lost && message.candidate) pc.addIceCandidate({ candidate: message.candidate, sdpMLineIndex: message.sdpMLineIndex }).catch(() => {}) })
    if (first) send({ offer, source: { kind: 'test' }, fps: 30, maxWidth: 320, startKbps: 600, minKbps: 300, maxKbps: 1500, iceServers: [], peer, trickle: true })
    else send({ type: 'peer', peer, offer, iceServers: [], trickle: true })
    first = false
    if (lost) { await pc.close(); return seen }
    await pc.setRemoteDescription({ type: 'answer', sdp: (await answer).sdp })
    return seen
  }
  async function close() {
    for (const { pc } of viewers) await pc.close().catch(() => {})
    child.stdin.end()
    await Promise.race([new Promise(resolve => child.once('exit', resolve)), wait(2000).then(() => child.kill())])
  }
  return { viewer, send, flows, close }
}

test('viewers that join after one that never connected get the picture, and the encoder keeps going', { skip, timeout: 40_000 }, async () => {
  const stream = screen()
  try {
    // The first viewer never connects (in the field: both ends relay-only, so ICE never came up), and it is still
    // there when the next ones join: before, the encoder stopped at their join and they got nothing, ever.
    await stream.viewer('lost', { lost: true })
    await wait(3000)
    const second = await stream.viewer('second')
    await wait(3000)
    const third = await stream.viewer('third')
    await wait(3000)
    assert.ok(second.packets > 30, `the second viewer got ${second.packets} RTP packets`)
    assert.ok(third.packets > 30, `the third viewer got ${third.packets} RTP packets`)
    // The lost one leaving changes nothing for them.
    stream.send({ type: 'peer-close', peer: 'lost' })
    const before = second.packets
    await wait(2000)
    assert.ok(second.packets > before + 20, 'the picture goes on once the lost viewer is gone')
    const flow = stream.flows.at(-1), earlier = stream.flows.at(-3)
    assert.ok(flow && earlier && flow.encoded > earlier.encoded + 30, `the encoder goes on (${JSON.stringify([earlier, flow])})`)
  } finally { await stream.close() }
})
