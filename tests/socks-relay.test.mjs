import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer, createConnection } from 'node:net'
import { once } from 'node:events'
import { openSocksRelay } from '../products/linxiq-computer/socks-relay.js'

test('the local SOCKS5 relay authenticates upstream and passes the unresolved destination', async t => {
  const clients = new Set()
  let authenticated = false, preservesDomain = false
  const upstream = createServer(socket => {
    clients.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => clients.delete(socket))
    socket.once('data', greeting => {
      if (!greeting.equals(Buffer.from([5, 1, 2]))) { socket.destroy(); return }
      socket.write(Buffer.from([5, 2]))
      socket.once('data', auth => {
        authenticated = auth[0] === 1 && auth.subarray(2, 2 + auth[1]).equals(Buffer.from('fixture')) &&
          auth.subarray(3 + auth[1]).equals(Buffer.from('fixture-only'))
        socket.write(Buffer.from([1, authenticated ? 0 : 1]))
        socket.once('data', request => {
          preservesDomain = request[3] === 3 && request.subarray(5, 5 + request[4]).toString() === 'shop.example.test'
          socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
          socket.on('data', bytes => socket.write(bytes))
        })
      })
    })
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => { for (const socket of clients) socket.destroy(); upstream.close() })
  const relay = await openSocksRelay('socks5://127.0.0.1:' + upstream.address().port, { username: 'fixture', password: 'fixture-only' })
  t.after(() => relay.close())
  const address = new URL(relay.url)
  assert.equal(address.hostname, '127.0.0.1')
  const client = createConnection({ host: address.hostname, port: Number(address.port) })
  client.on('error', () => {})
  client.setTimeout(5000, () => client.destroy(new Error('fixture timed out')))
  t.after(() => client.destroy())
  await once(client, 'connect')
  const exchange = async message => {
    const answer = once(client, 'data')
    client.write(message)
    return (await answer)[0]
  }
  assert.deepEqual(await exchange(Buffer.from([5, 1, 0])), Buffer.from([5, 0]))
  const domain = Buffer.from('shop.example.test')
  const connected = await exchange(Buffer.concat([Buffer.from([5, 1, 0, 3, domain.length]), domain, Buffer.from([0, 80])]))
  assert.equal(connected[1], 0)
  assert.ok(authenticated && preservesDomain)
  assert.equal((await exchange('fixture request')).toString(), 'fixture request')
  const closed = once(client, 'close')
  relay.close()
  await closed
})
