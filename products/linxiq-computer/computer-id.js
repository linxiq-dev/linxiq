/**
 * The loopback server of this computer's linxiq (127.0.0.1, the first of three ports it may use, else any free port):
 * `GET /linxiq/computer` says who this computer is (device ID and name; no CORS headers, so web pages cannot read it),
 * and the browsers here connect their linxiq extension on the WebSocket /linxiq/browser (browsers.js).
 *
 * Windows reserves port ranges for Hyper-V, WSL and containers at each boot (netsh int ipv4 show excludedportrange),
 * anywhere in the dynamic range, which some computers start at 1024: a reserved port refuses listen with EACCES
 * (example-pc, 2026-11-28: 47729–47828 took all three). Then the server listens on a port the system gives, and the
 * extension learns it from its link.json (onPort; browser-install.js writes it there).
 */
import { createServer } from 'node:http'

/** Tried in order; the extension asks the same ports. */
export const COMPUTER_PORTS = [47821, 47822, 47823]

/**
 * @param who async () => ({ deviceId, name }) | null (null before sign-in)
 * @param options.upgrade (request, socket, head) => boolean: a WebSocket upgrade on this server (the browsers here,
 *   browsers.js); false leaves it refused
 */
export function serveComputerId(who, log = () => {}, { upgrade, onPort = () => {} } = {}) {
  let server, closed = false
  const listen = index => {
    if (closed) return
    const port = index < COMPUTER_PORTS.length ? COMPUTER_PORTS[index] : 0
    server = createServer(async (request, response) => {
      if (request.method !== 'GET' || request.url !== '/linxiq/computer') { response.writeHead(404).end(); return }
      const me = await Promise.resolve().then(who).catch(() => null)
      if (!me?.deviceId) { response.writeHead(404).end(); return }
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify({ product: 'linxiq', deviceId: me.deviceId, name: me.name ?? null }))
    })
    server.on('upgrade', (request, socket, head) => { if (!upgrade?.(request, socket, head)) socket.destroy() })
    server.once('error', error => {
      // In use, or reserved by the system (EACCES): the next port, at last one the system gives.
      if (port && ['EADDRINUSE', 'EACCES'].includes(error?.code)) { log(`computer-id: port ${port} unavailable (${error.code})`); listen(index + 1) }
      else log(`computer-id: ${error?.message ?? error}`)
    })
    server.once('listening', () => {
      if (closed) { server.close(); return }
      const actual = server.address()?.port
      if (!port) log(`computer-id: the usual ports are unavailable; listening on ${actual}`)
      try { onPort(actual) } catch (error) { log(`computer-id: ${error?.message ?? error}`) }
    })
    server.listen(port, '127.0.0.1')
  }
  listen(0)
  return () => { closed = true; server?.close(); server?.closeAllConnections() }
}
