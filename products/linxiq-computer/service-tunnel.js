/**
 * Cloudflare's connector (cloudflared) for the service workbench (services.js): the official release, pinned by
 * version and SHA-256 (a copy on the linxiq Server's hosting first, GitHub otherwise), kept under <home>/services/bin
 * and run with this computer's tunnel token (in its environment, not its command line). It restarts when it stops.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { untar } from './pet.js'

/** cloudflared 2026.12.0; the SHA-256 GitHub lists for each asset. */
export const CLOUDFLARED = {
  version: '2026.12.0',
  files: {
    'win32-x64': { file: 'cloudflared-windows-amd64.exe', sha256: 'd0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba', size: 55584112 },
    'darwin-arm64': { file: 'cloudflared-darwin-arm64.tgz', sha256: '898c3fbb9660b56c1badc03e9cb978e9c503c206dc9ce611126da681de726d60', size: 19979778 },
    'darwin-x64': { file: 'cloudflared-darwin-amd64.tgz', sha256: '09d1bf18ac1659e14d008e4111be2e312b0227173ace39f96219c8e1fa3bf5a7', size: 21901409 },
    'linux-x64': { file: 'cloudflared-linux-amd64', sha256: '55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef', size: 40420102 },
    'linux-arm64': { file: 'cloudflared-linux-arm64', sha256: '113022beb797eb4bb1fa4a32f451aac7ea013dbfad1a55ee22b59c424bf2d373', size: 37846263 },
  },
}
const RESOURCE = 'cloudflared'
/**
 * How cloudflared reaches Cloudflare: HTTP/2 over TCP by default (UDP, which QUIC uses, is often throttled on networks in
 * China and its connections time out when idle there); QUIC, or auto (QUIC first, HTTP/2 when it fails).
 */
export const TUNNEL_PROTOCOLS = ['http2', 'quic', 'auto']
export const DEFAULT_TUNNEL_PROTOCOL = 'http2'
const RESTART_MS = [2_000, 5_000, 15_000, 60_000]

/** cloudflared here: downloaded once (checked against the pinned SHA-256), then reused. */
export async function cloudflaredBinary({ home, server, token, log = () => {}, fetch: request = globalThis.fetch, platform = `${process.platform}-${process.arch}`, env = process.env }) {
  if (env.LINXIQ_CLOUDFLARED && existsSync(env.LINXIQ_CLOUDFLARED)) return env.LINXIQ_CLOUDFLARED
  const asset = CLOUDFLARED.files[platform]
  if (!asset) throw Object.assign(new Error(`这台电脑的系统（${platform}）没有可用的 Cloudflare 连接器`), { code: 'SERVICE_UNSUPPORTED' })
  const dir = join(home, 'services', 'bin')
  const path = join(dir, `cloudflared-${CLOUDFLARED.version}${process.platform === 'win32' ? '.exe' : ''}`)
  const marker = `${path}.sha256`
  if (existsSync(path) && existsSync(marker) && readFileSync(marker, 'utf8').trim() === asset.sha256) return path
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const sources = [
    async () => {
      const base = server?.()
      if (!base) throw new Error('no server')
      const headers = { authorization: `Bearer ${await token()}` }
      return request(new URL(`/api/v1/resources/${RESOURCE}/${encodeURIComponent(CLOUDFLARED.version)}/${encodeURIComponent(asset.file)}`, base), { headers, signal: AbortSignal.timeout(10 * 60_000) })
    },
    () => request(`https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED.version}/${asset.file}`, { signal: AbortSignal.timeout(10 * 60_000) }),
  ]
  let lastError
  for (const source of sources) {
    try {
      const response = await source()
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const hash = createHash('sha256'), chunks = []
      let size = 0
      for await (const chunk of response.body) {
        size += chunk.length
        if (size > asset.size + 1024) throw new Error('larger than expected')
        hash.update(chunk); chunks.push(chunk)
      }
      if (hash.digest('hex') !== asset.sha256) throw new Error('SHA-256 mismatch')
      let program = Buffer.concat(chunks)
      if (asset.file.endsWith('.tgz')) {
        program = untar(gunzipSync(program)).find(file => file.name === 'cloudflared' || file.name.endsWith('/cloudflared'))?.data
        if (!program) throw new Error('no cloudflared in the archive')
      }
      const part = `${path}.part`
      writeFileSync(part, program, { mode: 0o755 })
      if (process.platform !== 'win32') chmodSync(part, 0o755)
      rmSync(path, { force: true }); renameSync(part, path)
      writeFileSync(marker, asset.sha256)
      log(`services: cloudflared ${CLOUDFLARED.version} ready`)
      return path
    } catch (error) {
      lastError = error
      log(`services: cloudflared download: ${error.message}`)
    }
  }
  throw Object.assign(new Error(`没能下载 Cloudflare 连接器（${lastError?.message ?? '未知原因'}）`), { code: 'SERVICE_CONNECTOR_UNAVAILABLE' })
}

/** One cloudflared for this computer's tunnel; restarts when it stops until stop(). */
export function createTunnel({ binary, protocol = () => DEFAULT_TUNNEL_PROTOCOL, log = () => {}, run = spawn }) {
  let child, token, stopped = true, failures = 0, timer, connections = 0, lastLine = '', running = '', registered = { protocol: '', location: '' }
  function launch() {
    if (stopped || child) return
    const program = binary()
    const chosen = TUNNEL_PROTOCOLS.includes(protocol()) ? protocol() : DEFAULT_TUNNEL_PROTOCOL
    running = chosen
    const current = child = run(program, ['tunnel', '--no-autoupdate', '--loglevel', 'info', '--protocol', chosen, 'run'], {
      env: { ...process.env, TUNNEL_TOKEN: token }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
    })
    const started = Date.now()
    let buffer = ''
    current.stderr?.on('data', bytes => {
      buffer += bytes
      const lines = buffer.split('\n'); buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        lastLine = line.trim().slice(0, 300)
        if (/Registered tunnel connection/.test(line)) {
          connections++; failures = 0
          // "… location=hkg01 protocol=http2": what the connection actually uses (auto may end on either).
          registered = { protocol: /\bprotocol=(\w+)/.exec(line)?.[1] ?? '', location: /\blocation=(\w+)/.exec(line)?.[1] ?? '' }
        }
        if (/Unregistered tunnel connection|Connection terminated/.test(line)) connections = Math.max(0, connections - 1)
        if (/\b(ERR|WRN)\b/.test(line)) log(`cloudflared: ${lastLine}`)
      }
    })
    current.on('error', error => { log(`services: cloudflared could not start: ${error.message}`); lastLine = error.message })
    current.on('exit', code => {
      // A connector that was replaced (a new token) has ended: nothing more to do for it.
      if (child !== current) return
      child = undefined; connections = 0
      if (stopped) return
      if (Date.now() - started > 120_000) failures = 0
      const delay = RESTART_MS[Math.min(failures++, RESTART_MS.length - 1)]
      log(`services: cloudflared stopped (${code}); again in ${delay / 1000} s`)
      timer = setTimeout(launch, delay); timer.unref?.()
    })
  }
  return {
    start(runToken) {
      if (!stopped && runToken === token && child) return
      if (child && runToken !== token) { const old = child; child = undefined; old.kill() }
      token = runToken; stopped = false; failures = 0
      launch()
    },
    stop() { stopped = true; clearTimeout(timer); child?.kill(); child = undefined; connections = 0 },
    /** Runs again with the protocol now chosen (when it differs from the one running). */
    restart() {
      if (stopped || !token || running === protocol()) return
      const old = child; child = undefined; connections = 0; old?.kill()
      launch()
    },
    status: () => ({ running: Boolean(child), connections, protocol: running || protocol(), ...(registered.protocol ? { connected: registered } : {}), last: lastLine }),
  }
}
