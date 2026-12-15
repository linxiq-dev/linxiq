import { createServer, createConnection } from 'node:net'
import { once } from 'node:events'

const LOOPBACK = '127.0.0.1'
const timeoutMs = 10_000
const failed = () => new Error('SOCKS5 转接握手失败')

function reader(socket) {
  return async length => {
    for (;;) {
      const bytes = socket.read(length)
      if (bytes?.length === length) return bytes
      if (socket.readableEnded || socket.destroyed) throw failed()
      await new Promise((resolve, reject) => {
        const clear = () => {
          socket.off('readable', ready); socket.off('end', stop); socket.off('close', stop); socket.off('error', stop)
        }
        const ready = () => { clear(); resolve() }
        const stop = () => { clear(); reject(failed()) }
        socket.once('readable', ready); socket.once('end', stop); socket.once('close', stop); socket.once('error', stop)
      })
    }
  }
}

async function destination(read, kind) {
  if (kind === 1) return read(6)
  if (kind === 4) return read(18)
  if (kind === 3) {
    const count = await read(1)
    if (!count[0]) throw failed()
    return Buffer.concat([count, await read(count[0] + 2)])
  }
  throw failed()
}

async function connectAuthenticated(upper, read, auth, request) {
  upper.write(Buffer.from([5, 1, 2]))
  if (!(await read(2)).equals(Buffer.from([5, 2]))) throw failed()
  upper.write(auth)
  if (!(await read(2)).equals(Buffer.from([1, 0]))) throw failed()
  upper.write(request)
  const reply = await read(4)
  if (reply[0] !== 5 || reply[2] !== 0) throw failed()
  return Buffer.concat([reply, await destination(read, reply[3])])
}

/** A dedicated loopback SOCKS5 endpoint. Destinations are passed unchanged to upstream DNS. */
export async function openSocksRelay(address, { username, password }) {
  const upstream = new URL(address)
  if (upstream.protocol !== 'socks5:' || upstream.username || upstream.password) throw failed()
  if (typeof username !== 'string' || typeof password !== 'string') throw failed()
  const user = Buffer.from(username), pass = Buffer.from(password)
  if (!user.length || !pass.length || user.length > 255 || pass.length > 255) throw failed()
  const auth = Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass])
  const sockets = new Set()
  const keep = socket => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.once('close', () => sockets.delete(socket))
    socket.setTimeout(timeoutMs, () => socket.destroy())
    return socket
  }
  const server = createServer(client => {
    if (sockets.size >= 128) { client.destroy(); return }
    keep(client)
    let upper
    client.once('close', () => upper?.destroy())
    void (async () => {
      const read = reader(client)
      const hello = await read(2)
      if (hello[0] !== 5 || !hello[1] || !(await read(hello[1])).includes(0)) {
        client.end(Buffer.from([5, 255]))
        return
      }
      client.write(Buffer.from([5, 0]))
      const head = await read(4)
      if (head[0] !== 5 || head[1] !== 1 || head[2] !== 0) throw failed()
      const request = Buffer.concat([head, await destination(read, head[3])])
      upper = keep(createConnection({ host: upstream.hostname.replace(/^\[|\]$/g, ''), port: Number(upstream.port || 1080) }))
      await once(upper, 'connect')
      const reply = await connectAuthenticated(upper, reader(upper), auth, request)
      client.write(reply)
      if (reply[1] !== 0) { client.end(); upper.destroy(); return }
      client.setTimeout(0); upper.setTimeout(0)
      upper.once('close', () => client.destroy())
      client.pipe(upper); upper.pipe(client)
    })().catch(() => {
      upper?.destroy()
      if (!client.destroyed) client.end(Buffer.from([5, 1, 0, 1, 0, 0, 0, 0, 0, 0]))
    })
  })
  server.listen(0, LOOPBACK)
  await once(server, 'listening')
  server.on('error', () => {})
  const url = 'socks5://' + LOOPBACK + ':' + server.address().port
  let closed = false
  return { url, close() {
    if (closed) return
    closed = true
    server.close()
    for (const socket of sockets) socket.destroy()
    auth.fill(0); user.fill(0); pass.fill(0)
  } }
}
