import assert from 'node:assert/strict'
import test from 'node:test'
import { RTCPeerConnection } from 'werift'
import { inputInterfaceAddress } from '../products/linxiq-computer/ice-addresses.js'
import { openInputPeer } from '../products/linxiq-computer/computer/video.js'

const hosts = sdp => [...sdp.matchAll(/^a=candidate:\S+ \d \S+ \d+ (\S+) \d+ typ host/gm)].map(match => match[1])

async function viewerOffer() {
  const pc = new RTCPeerConnection({ iceUseIpv4: true, iceUseIpv6: false, iceInterfaceAddresses: { udp4: '127.0.0.1' } })
  pc.createDataChannel('input')
  await pc.setLocalDescription(await pc.createOffer())
  return { pc, offer: { type: 'offer', sdp: pc.localDescription.sdp } }
}

test('the input connection is bound to an interface only off the LAN, to the first IPv4 address of the video\'s', () => {
  assert.equal(inputInterfaceAddress(['192.168.1.2', '198.51.100.2'], false), '192.168.1.2')
  assert.equal(inputInterfaceAddress(['192.168.1.2'], true), undefined, 'the LAN keeps every interface (no STUN there)')
  assert.equal(inputInterfaceAddress(['fe80::1', 'not an address', '198.51.100.2'], false), '198.51.100.2')
  assert.equal(inputInterfaceAddress([], false), undefined)
  assert.equal(inputInterfaceAddress(undefined, false), undefined)
})

test('the computer answers the input connection from the interface it was given, and on every address when it cannot use it', async () => {
  const { pc, offer } = await viewerOffer()
  const bound = await openInputPeer({ offer, iceServers: [], interfaceAddress: '127.0.0.1', onMessage: () => {} })
  try {
    assert.equal(bound.interfaceAddress, '127.0.0.1')
    assert.deepEqual([...new Set(hosts(bound.answer.sdp))], ['127.0.0.1'], 'its host candidate is the interface only')
  } finally { bound.close() }
  // An address this computer does not have (gone meanwhile): werift makes no candidate there, so the wildcard as before.
  const fallback = await openInputPeer({ offer, iceServers: [], interfaceAddress: '203.0.113.1', onMessage: () => {} })
  try {
    assert.equal(fallback.interfaceAddress, undefined)
    assert.ok(hosts(fallback.answer.sdp).length > 0, 'host candidates on its own addresses')
    assert.ok(!hosts(fallback.answer.sdp).includes('203.0.113.1'))
  } finally { fallback.close(); await pc.close() }
})
