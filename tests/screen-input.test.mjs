import assert from 'node:assert/strict'
import { once } from 'node:events'
import dgram from 'node:dgram'
import { networkInterfaces } from 'node:os'
import test from 'node:test'
import { RTCPeerConnection } from 'werift'
import { gatheredDescription } from '../products/linxiq-computer/computer/ice.js'
import { openInputPeer } from '../products/linxiq-computer/computer/video.js'

const types = sdp => [...new Set([...sdp.matchAll(/^a=candidate:.* typ (\w+)/gm)].map(match => match[1]))].sort()

/** A STUN server that answers every binding request after `delayMs` with the address 203.0.113.7:40000. */
async function slowStun(t, delayMs) {
  const socket = dgram.createSocket('udp4')
  let closed = false
  socket.on('message', (message, from) => {
    if (message.length < 20 || message.readUInt16BE(0) !== 0x0001) return
    const reply = Buffer.alloc(32)
    reply.writeUInt16BE(0x0101, 0); reply.writeUInt16BE(12, 2); message.copy(reply, 4, 4, 20)
    // XOR-MAPPED-ADDRESS (RFC 5389 15.2): port and address XOR the magic cookie.
    reply.writeUInt16BE(0x0020, 20); reply.writeUInt16BE(8, 22); reply.writeUInt8(0, 24); reply.writeUInt8(1, 25)
    reply.writeUInt16BE(40000 ^ 0x2112, 26)
    reply.writeUInt32BE((((203 << 24) | (0 << 16) | (113 << 8) | 7) ^ 0x2112A442) >>> 0, 28)
    setTimeout(() => { if (!closed) socket.send(reply, from.port, from.address) }, delayMs)
  })
  socket.bind(0, '0.0.0.0'); await once(socket, 'listening')
  t.after(() => { closed = true; socket.close() })
  return socket.address().port
}

const lanAddress = () => Object.values(networkInterfaces()).flat().find(item => item?.family === 'IPv4' && !item.internal)?.address

test('off the LAN the input channel offer waits for the STUN candidates (werift settles with the host ones first)',
  { skip: !lanAddress() && 'no LAN address to gather on' }, async t => {
  const port = await slowStun(t, 300)
  const iceServers = [{ urls: [`stun:${lanAddress()}:${port}`] }]
  const pc = new RTCPeerConnection({ iceServers, iceUseIpv4: true, iceUseIpv6: false })
  t.after(() => pc.close())
  pc.createDataChannel('input')
  await pc.setLocalDescription(await pc.createOffer())
  assert.deepEqual(types(pc.localDescription.sdp), ['host'], 'what the input channel sent before: private addresses only')
  const started = performance.now()
  const description = await gatheredDescription(pc, { iceServers, timeoutMs: 3000 })
  assert.deepEqual(types(description.sdp), ['host', 'srflx'])
  assert.match(description.sdp, /203\.0\.113\.7 40000 typ srflx/)
  assert.ok(performance.now() - started < 1500, 'it returns once the STUN candidate is in, not at werift\'s 5 s gathering end')
})

test('gatheredDescription: no servers, no wait; a TURN server waits for a relay candidate, at most its limit', async () => {
  const pc = { iceGatheringState: 'gathering', localDescription: { type: 'offer', sdp: 'v=0\r\na=candidate:1 1 udp 2116026367 192.168.1.2 50000 typ host generation 0\r\n' } }
  let started = performance.now()
  await gatheredDescription(pc, { iceServers: [], timeoutMs: 2000 })
  assert.ok(performance.now() - started < 50)
  const turn = [{ urls: ['stun:203.0.113.1:3478'] }, { urls: ['turn:203.0.113.1:3478?transport=udp'], username: 'u', credential: 'c' }]
  started = performance.now()
  assert.equal(await gatheredDescription(pc, { iceServers: turn, timeoutMs: 150 }), pc.localDescription)
  assert.ok(performance.now() - started >= 140, 'neither srflx nor relay came: it waited its limit')
  const later = gatheredDescription(pc, { iceServers: turn, timeoutMs: 2000 })
  started = performance.now()
  setTimeout(() => { pc.localDescription = { type: 'offer', sdp: pc.localDescription.sdp + 'a=candidate:2 1 udp 1 203.0.113.9 50001 typ srflx raddr 0.0.0.0 rport 0\r\na=candidate:3 1 udp 1 203.0.113.1 49170 typ relay raddr 203.0.113.9 rport 50001\r\n' } }, 60)
  assert.match((await later).sdp, /typ relay/)
  assert.ok(performance.now() - started < 500)
})

test('the screen host answers an input offer off the LAN and the channel opens', async t => {
  const viewer = new RTCPeerConnection({ iceServers: [], iceUseIpv4: true, iceUseIpv6: false })
  t.after(() => viewer.close())
  const channel = viewer.createDataChannel('input', { ordered: true })
  await viewer.setLocalDescription(await viewer.createOffer())
  const offer = await gatheredDescription(viewer)
  const received = []
  let opened = 0
  const host = await openInputPeer({ offer: { type: 'offer', sdp: offer.sdp }, iceServers: [], fastLan: false, onMessage: text => received.push(text), onOpen: () => opened++ })
  t.after(() => host.close())
  assert.deepEqual(types(host.answer.sdp), ['host'], 'no servers: the host candidates, at once')
  await viewer.setRemoteDescription(host.answer)
  if (channel.readyState !== 'open') await new Promise(resolve => channel.stateChanged.subscribe(state => { if (state === 'open') resolve() }))
  channel.send(JSON.stringify({ t: 'k', key: 'a' }))
  for (let i = 0; i < 100 && !received.length; i++) await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(received, [JSON.stringify({ t: 'k', key: 'a' })])
  assert.equal(opened, 1)
})

test('pointer moves come on their own channel; a late one never pulls the pointer back, clicks and keys always go', async t => {
  const { inputSequencer } = await import('../products/linxiq-computer/computer/video.js')
  const passed = []
  const deliver = inputSequencer(text => passed.push(text))
  deliver('{"q":1,"t":"m","x":0.1,"y":0.1}', true)
  deliver('{"q":3,"t":"m","x":0.3,"y":0.3}', true)
  deliver('{"q":2,"t":"m","x":0.2,"y":0.2}', true) // late: dropped
  deliver('{"q":2,"t":"b","b":"l","d":1,"x":0.2,"y":0.2}') // reliable, older than the move: still goes
  deliver('{"t":"k","c":"KeyA","d":1}') // an older viewer: no number
  assert.deepEqual(passed, ['{"t":"m","x":0.1,"y":0.1}', '{"t":"m","x":0.3,"y":0.3}', '{"t":"b","b":"l","d":1,"x":0.2,"y":0.2}', '{"t":"k","c":"KeyA","d":1}'])

  // Over werift: the viewer's two channels, the computer's answer says it takes moves.
  const viewer = new RTCPeerConnection({ iceServers: [], iceUseIpv4: true, iceUseIpv6: false })
  t.after(() => viewer.close())
  const input = viewer.createDataChannel('input', { ordered: true }), moves = viewer.createDataChannel('moves', { ordered: false, maxRetransmits: 0 })
  await viewer.setLocalDescription(await viewer.createOffer())
  const received = []
  const host = await openInputPeer({ offer: { type: 'offer', sdp: viewer.localDescription.sdp }, iceServers: [], fastLan: true, onMessage: text => received.push(text) })
  t.after(() => host.close())
  assert.equal(host.moves, true)
  await viewer.setRemoteDescription(host.answer)
  for (const channel of [input, moves]) if (channel.readyState !== 'open') await new Promise(resolve => channel.stateChanged.subscribe(state => { if (state === 'open') resolve() }))
  moves.send('{"q":1,"t":"m","x":0.5,"y":0.5}')
  input.send('{"q":2,"t":"b","b":"l","d":1,"x":0.5,"y":0.5}')
  for (let i = 0; i < 100 && received.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(received.sort(), ['{"t":"b","b":"l","d":1,"x":0.5,"y":0.5}', '{"t":"m","x":0.5,"y":0.5}'])
})
