import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { stepLabel } from '../../core/sdk/device/step-label.js'
import { hasScreen } from './presence.js'

const assets = {
  '': ['index.html', 'text/html; charset=utf-8'],
  'preview.css': ['preview.css', 'text/css; charset=utf-8'],
  'preview.js': ['preview.js', 'text/javascript; charset=utf-8'],
  'live-video.js': ['live-video.js', 'text/javascript; charset=utf-8'],
}
const viewingMethods = {
  previewKeepalive: 'screenKeepalive',
  previewRtcCandidate: 'screenRtcCandidate',
  previewRtcKeepalive: 'screenRtcKeepalive',
  previewRtcClose: 'screenRtcClose',
}
const MAX_REQUEST_BYTES = 128 * 1024

async function readRequest(request) {
  const chunks = []
  let length = 0
  for await (const chunk of request) {
    length += chunk.length
    if (length > MAX_REQUEST_BYTES) throw new Error('预览请求过大')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** A named Agent keeps its read-only previews in the same local process as its Remote controller. */
export function createAgentPreview({ controller, name, canUseDesktop, openDesktop, closeDesktop = async () => null, log = () => {} }) {
  if (!process.argv[1]) return
  const directory = join(dirname(process.argv[1]), 'preview')
  const viewsByDevice = new Map(), pages = new Map()
  /** Computers whose preview was ended: working on there does not bring it back, asking for it does. */
  const unwanted = new Set()
  let listening, origin, closed = false

  /** → whether that computer said that it is closed. */
  const closeView = view => view.rpc('screenClose', { viewId: view.id }).then(() => true, () => false)
  const prune = setInterval(() => {
    const deadline = Date.now() - 90_000
    for (const entry of pages.values()) {
      for (const view of entry.views.values()) {
        if (view.seen >= deadline) continue
        entry.views.delete(view.id)
        void closeView(view)
      }
    }
  }, 30_000)
  prune.unref()

  async function signal(entry, { method, args = {} }) {
    if (method === 'previewOpen') {
      const link = await controller()
      const peer = await link.connect(entry.device.deviceId)
      const rpc = (method, request) => peer.client.rpc('deviceTools/' + method, { request }, undefined, { timeoutMs: 15_000 })
      const value = await rpc('screenOpen', { source: 'desktop', from: name })
      const view = { id: value.id, link, peer, rpc, owner: 'agent-preview:' + randomUUID(), seen: Date.now() }
      if (closed || entry.ended) { await closeView(view); throw new Error('预览已关闭') }
      entry.views.set(value.id, view)
      return { id: value.id, video: value.video === true }
    }

    const view = entry.views.get(args.viewId)
    if (!view) {
      if (method === 'previewClose' || method === 'previewRtcClose') return {}
      throw new Error('预览已关闭')
    }
    view.seen = Date.now()
    const request = { viewId: view.id, owner: view.owner }
    if (method === 'previewRtcConfiguration') {
      const [iceServers, features] = await Promise.all([
        view.link.runtime.linkIceServers(view.peer).catch(() => []),
        view.rpc('screenRtcFeatures', request).catch(() => ({})),
      ])
      view.iceServers = iceServers
      view.trickle = features?.trickle === true
      return { iceServers, trickle: view.trickle }
    }
    if (method === 'previewRtcOpen') {
      return view.rpc('screenRtcOpen', { ...request, offer: args.offer, quality: 'smooth',
        iceServers: view.iceServers ?? [], trickle: view.trickle === true })
    }
    if (method === 'previewClose') {
      entry.views.delete(view.id)
      await closeView(view)
      return {}
    }
    if (!Object.hasOwn(viewingMethods, method)) throw new Error('未知的预览请求')
    return view.rpc(viewingMethods[method], { ...request, ...(method === 'previewRtcCandidate' ? { candidate: args.candidate } : {}) })
  }

  function json(response, status, data) {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    response.end(JSON.stringify(data))
  }

  async function handle(request, response) {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    const match = /^\/([a-f0-9-]+)\/([a-z.-]*)$/.exec(request.url ?? '')
    const entry = match && pages.get(match[1])
    if (!origin || request.headers.host !== new URL(origin).host || !entry) return json(response, 404, { error: '预览已关闭' })
    const path = match[2]
    if (request.method === 'GET' && Object.hasOwn(assets, path)) {
      const [file, type] = assets[path]
      response.setHeader('Content-Security-Policy',
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; media-src 'self' blob:; frame-ancestors 'none'")
      response.writeHead(200, { 'Content-Type': type })
      response.end(readFileSync(join(directory, file)))
      return
    }
    if (request.method === 'GET' && path === 'state') {
      return json(response, 200, { device: entry.device.name, operation: entry.operation })
    }
    if (request.method === 'POST' && path === 'rpc' && request.headers.origin === origin) {
      return json(response, 200, await signal(entry, await readRequest(request)))
    }
    json(response, 404, { error: '预览请求无效' })
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch(error => {
      if (!response.headersSent) json(response, 400, { error: String(error?.message ?? error) })
      else response.destroy()
    })
  })

  async function openWeb(entry) {
    if (closed) return
    listening ??= new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.unref()
        origin = 'http://127.0.0.1:' + server.address().port
        resolve(origin)
      })
    })
    const address = await listening
    if (closed || entry.ended) return
    entry.token ??= randomUUID()
    pages.set(entry.token, entry)
    return address + '/' + entry.token + '/'
  }

  function fallback(entry) {
    entry.desktop = false
    entry.ready = openWeb(entry).catch(error => { log(error.message); return undefined })
    return entry.ready
  }

  async function choose(entry) {
    const device = entry.device
    if (await canUseDesktop(device).catch(() => false)) {
      if (closed) return
      entry.desktop = true
      // A window the person had open already is theirs, not this preview's.
      entry.opening = openDesktop(device).then(result => { if (result) entry.window = result.already !== true; else void fallback(entry) }, () => { void fallback(entry) })
      return
    }
    return openWeb(entry)
  }

  function forDevice(device) {
    let entry = viewsByDevice.get(device.deviceId)
    if (!entry) {
      entry = { device, views: new Map(), reported: false, desktop: false }
      viewsByDevice.set(device.deviceId, entry)
      entry.ready = choose(entry).catch(error => { log(error.message); return undefined })
    }
    return entry
  }

  async function addressOf(entry) {
    const ready = entry.ready
    return await ready ?? (entry.ready !== ready ? await entry.ready : undefined)
  }

  return {
    async open(device) {
      if (closed || !device.online) throw new Error('目标电脑暂时无法预览')
      if (!hasScreen(device)) throw new Error(`${device.name} 没有桌面，没有画面可以预览`)
      unwanted.delete(device.deviceId)
      const entry = forDevice(device)
      const url = await addressOf(entry)
      if (url) { entry.reported = true; return { url } }
      if (entry.desktop) return { desktop: true }
      throw new Error('无法启动本机预览服务')
    },
    begin(device, args) {
      if (closed || !device.online || unwanted.has(device.deviceId) || !hasScreen(device) || typeof args.action !== 'string' ||
          ['status', 'tools', 'describe', 'get_guide', 'control'].includes(args.action)) return
      let labelArgs = args
      if (typeof args.args === 'string') {
        try { labelArgs = { ...args, args: JSON.parse(args.args) } } catch { /* The device validates the call. */ }
      }
      let text = args.action.slice(0, 120)
      try { text = stepLabel(labelArgs) || text } catch { /* A preview label must not affect its tool call. */ }
      const entry = forDevice(device)
      const operation = entry.operation = { text, status: 'running' }
      return {
        finish: status => { operation.status = status },
        link: async () => {
          const url = await addressOf(entry)
          if (url && !entry.reported) { entry.reported = true; return url }
        },
      }
    },
    /** Something of this preview may still show that computer's screen. */
    shows(deviceId) {
      const entry = viewsByDevice.get(deviceId)
      return Boolean(entry && (entry.views.size || entry.window))
    },
    /**
     * The preview of this computer is over: its page says so and takes no more of the screen, the window that linxiq here
     * opened for it goes. → { ended: whether there was one, sure: whether that computer said that nobody looks any more }
     */
    async end(device) {
      const entry = viewsByDevice.get(device.deviceId)
      unwanted.add(device.deviceId)
      if (!entry) return { ended: false, sure: true }
      viewsByDevice.delete(device.deviceId)
      entry.ended = true
      if (entry.token) pages.delete(entry.token)
      const views = [...entry.views.values()]
      entry.views.clear()
      const told = Promise.all(views.map(closeView))
      await entry.opening
      const gone = entry.window ? await closeDesktop(device).catch(() => null) : undefined
      return { ended: true, sure: (await told).every(Boolean) && gone !== null, ...(gone?.kept ? { kept: true } : {}) }
    },
    close() {
      closed = true
      clearInterval(prune)
      for (const entry of pages.values()) for (const view of entry.views.values()) void closeView(view)
      pages.clear()
      server.close()
      server.closeAllConnections()
    },
  }
}
