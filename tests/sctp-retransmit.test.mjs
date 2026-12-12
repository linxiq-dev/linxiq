import assert from 'node:assert/strict'
import test from 'node:test'
import { RTCPeerConnection } from 'werift'

// patches/werift@0.26.0.patch: SCTP's retransmission timeout at least 0.2 s (RFC 4960's 1 s). An RPC is one message
// with nothing after it to trigger a fast retransmit, so its one lost packet waited for that timeout: 1 s more, on
// 2 of 10 opens across the internet.
test('a data channel message whose packet was lost arrives within a few hundred ms', { timeout: 15_000 }, async () => {
  const peer = () => new RTCPeerConnection({ iceUseIpv4: true, iceUseIpv6: false, iceInterfaceAddresses: { udp4: '127.0.0.1' } })
  const a = peer(), b = peer()
  try {
    const channel = a.createDataChannel('rpc', { ordered: true })
    const received = new Promise(resolve => b.onDataChannel.subscribe(c => c.onMessage.subscribe(() => resolve(performance.now()))))
    await a.setLocalDescription(await a.createOffer()); await b.setRemoteDescription(a.localDescription)
    await b.setLocalDescription(await b.createAnswer()); await a.setRemoteDescription(b.localDescription)
    await new Promise(resolve => { if (channel.readyState === 'open') resolve(); channel.stateChanged.subscribe(state => state === 'open' && resolve()) })
    await new Promise(resolve => setTimeout(resolve, 300))
    const connection = a.sctpTransport.dtlsTransport.iceTransport.connection
    const send = connection.send.bind(connection)
    let lose = true
    connection.send = data => { if (lose) { lose = false; return } return send(data) }
    const sent = performance.now()
    channel.send('screenOpen')
    const delay = (await received) - sent
    assert.ok(delay < 500, `arrived ${Math.round(delay)} ms after it was sent (1 s with SCTP's default minimum)`)
  } finally { await a.close(); await b.close() }
})
