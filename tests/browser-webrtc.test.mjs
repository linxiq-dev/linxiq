/**
 * What an Agent browser behind a proxy tells the world through WebRTC, with a real Chromium (Playwright's, headless, a
 * profile of its own): a page is loaded through a proxy here and gathers ICE candidates from a STUN server here. A STUN
 * request that arrives came past the proxy, and would have told the server the address the proxy hides.
 *
 * Playwright's Chromium and not its headless shell: the shell knows the switch by another name than Chrome and Edge.
 */
import { spawn } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { browserNetworkArgs } from '../products/linxiq-computer/browser-network.js'

const BROWSER = (() => { try { return chromium.executablePath() } catch { return '' } })()
const PAGE = stun => `<!doctype html><script>
const candidates = [], peer = new RTCPeerConnection({ iceServers: [{ urls: ${JSON.stringify(stun)} }] })
let told = false
const done = () => { if (!told) { told = true; fetch('/gathered', { method: 'POST', body: JSON.stringify(candidates) }) } }
peer.onicecandidate = ({ candidate }) => candidate ? candidates.push(candidate.candidate) : done()
peer.createDataChannel('x')
peer.createOffer().then(offer => peer.setLocalDescription(offer))
setTimeout(done, 8000)
</script>`

/** Opens the page in a browser started with these switches: how many STUN requests came, and what the page gathered. */
async function gather(t, args) {
  const data = mkdtempSync(join(tmpdir(), 'linxiq-webrtc-')), stun = createSocket('udp4')
  let requests = 0, child
  stun.on('message', (message, from) => {
    if (message.length < 20 || message.readUInt16BE(0) !== 1) return
    requests++
    // A binding response: the address the request came from (XOR-MAPPED-ADDRESS).
    const reply = Buffer.alloc(32)
    reply.writeUInt16BE(0x0101, 0); reply.writeUInt16BE(12, 2); message.copy(reply, 4, 4, 20)
    reply.writeUInt16BE(0x0020, 20); reply.writeUInt16BE(8, 22); reply[25] = 1
    reply.writeUInt16BE(from.port ^ 0x2112, 26)
    from.address.split('.').forEach((part, i) => { reply[28 + i] = Number(part) ^ message[4 + i] })
    stun.send(reply, from.port, from.address)
  })
  await new Promise(resolve => stun.bind(0, '0.0.0.0', resolve))
  const address = Object.values(networkInterfaces()).flat().find(item => item.family === 'IPv4' && !item.internal)?.address ?? '127.0.0.1'
  let gathered
  const answer = new Promise(resolve => { gathered = resolve })
  // The proxy: it is asked for the page by its full address, and is the site as well.
  const proxy = createServer((request, response) => {
    if (request.url === 'http://page.test/') return response.setHeader('content-type', 'text/html').end(PAGE(`stun:${address}:${stun.address().port}`))
    if (request.url !== 'http://page.test/gathered') return response.writeHead(404).end()
    let body = ''
    request.on('data', part => { body += part }).on('end', () => { response.end(); gathered(JSON.parse(body)) })
  })
  proxy.on('connect', (_request, socket) => socket.destroy())
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) { const gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone }
    proxy.closeAllConnections(); proxy.close(); stun.close()
    rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  child = spawn(BROWSER, ['--headless=new', `--user-data-dir=${data}`, '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-networking', '--use-mock-keychain', '--password-store=basic',
    ...(process.platform === 'linux' ? ['--no-sandbox'] : []), ...args(`http://127.0.0.1:${proxy.address().port}`), 'http://page.test/'], { stdio: 'ignore' })
  const ended = new Promise((_, reject) => child.once('exit', code => reject(new Error(`the browser ended (${code})`))).once('error', reject))
  ended.catch(() => {})
  let timer
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('the page gathered nothing in time')), 40_000) })
  const candidates = await Promise.race([answer, ended, late]).finally(() => clearTimeout(timer))
  return { requests, candidates }
}

test('behind a proxy WebRTC sends nothing past it; with the headless shell\'s name for the switch it does', { skip: !existsSync(BROWSER) && 'no Chromium in the Playwright cache' }, async t => {
  const settings = url => browserNetworkArgs({ mode: 'proxy', url })
  // The measure itself: with the name linxiq had, the same browser reaches the STUN server and tells the page its address.
  const leaky = await gather(t, url => settings(url).map(arg => arg.replace('--webrtc-ip', '--force-webrtc-ip')))
  assert.ok(leaky.requests > 0, 'the STUN server is within reach')
  assert.ok(leaky.candidates.some(candidate => / udp .* typ (?:srflx|host) /.test(candidate)), leaky.candidates.join('\n'))
  const kept = await gather(t, settings)
  assert.equal(kept.requests, 0)
  assert.deepEqual(kept.candidates.filter(candidate => / udp /i.test(candidate)), [])
})
