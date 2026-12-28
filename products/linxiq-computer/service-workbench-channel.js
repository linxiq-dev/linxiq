/**
 * Outbound streaming publisher channel for the domestic `*.app.linxiq.cn:20444` workbench gateway.
 *
 * Wire protocol matches `@local/remote-protocol/workbench-stream` (v1):
 *   - Outbound WSS to `wss://publisher.app.linxiq.cn:20444/_linxiq/publisher` (or Server-provided URL),
 *     independent of `/ws/v1/connect`.
 *   - Control frames (UTF-8 JSON, <= 16 KiB):
 *       hello, ready, open (HTTP + upgrade:'websocket'), head, ack, end, cancel,
 *       rtc.offer, rtc.answer, rtc.candidates, rtc.connected, rtc.close
 *   - Binary DATA frames (both directions): `[0x01, id_u32_be(4), ...payload(1..16384)]`
 *   - Per-stream bidirectional 64 KiB credit window, 16 KiB max chunk, 8 MiB global queue cap,
 *     zero body buffering for SSE / Range 206 / WebSocket 101.
 *
 * All local forwarding, assertion verification and authorization stay in `service-gateway.js`.
 */
import { request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'

export const WORKBENCH_VERSION = 1
export const WORKBENCH_PUBLISHER_PATH = '/_linxiq/publisher'
export const WORKBENCH_PUBLISHER_HOST = 'publisher.app.linxiq.com'
export const WORKBENCH_CHUNK = 16 * 1024
export const WORKBENCH_WINDOW = 64 * 1024
export const WORKBENCH_QUEUE = 8 * 1024 * 1024
export const WORKBENCH_LIMITS = Object.freeze({ streams: 24, service: 6, visitor: 4, publishers: 8 })

const RETRY_MS = [500, 1500, 5000, 15_000, 30_000]
const AUTH_CLOSE_CODES = new Set([1008, 4001, 4003])
const MAX_WS_HEAD_BYTES = 32 * 1024
const HOP_HTTP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host'])
const HOP_UPGRADE_DROP = new Set(['host', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding'])
/** 1.0 accepts the device token (`lxq_dev_…`, ~51 chars) as publisher hello.ticket; legacy 43-char tickets also parse. */
const TICKET_RE = /^(?:[A-Za-z0-9_-]{43}|lxq_dev_[A-Za-z0-9_-]{16,120})$/
const RTC_ID_RE = /^[A-Za-z0-9_-]{16,64}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const METHOD_RE = /^[A-Z]{1,20}$/
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const HEADER_VALUE_RE = /^[^\x00-\x08\x0a-\x1f\x7f]*$/
const CANDIDATE_RE = /^[^\x00-\x1f\x7f]+$/
const utf8 = new TextDecoder('utf-8', { fatal: true })

export function workbenchPath(value) {
  return typeof value === 'string' && value.length <= 4096 && value.startsWith('/') && !value.startsWith('//') &&
    !/[\\#\x00-\x20\x7f]/.test(value) && !/%(?:00|0a|0d|2f|5c)/i.test(value.split('?', 1)[0])
}

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const isUint32 = v => Number.isInteger(v) && v >= 1 && v <= 0xffffffff
const isPosInt = v => Number.isSafeInteger(v) && v > 0
const onlyKeys = (obj, allowed) => Object.keys(obj).every(k => allowed.includes(k))

function validHeaders(list) {
  if (!Array.isArray(list) || list.length > 96) return false
  for (const pair of list) {
    if (!Array.isArray(pair) || pair.length !== 2) return false
    const [name, value] = pair
    if (typeof name !== 'string' || !name.length || name.length > 128 || !HEADER_NAME_RE.test(name)) return false
    if (typeof value !== 'string' || value.length > 8192 || !HEADER_VALUE_RE.test(value)) return false
  }
  return true
}

function validCandidates(list, min = 0) {
  return Array.isArray(list) && list.length >= min && list.length <= 16 &&
    list.every(item => typeof item === 'string' && item.length >= 1 && item.length <= 768 && CANDIDATE_RE.test(item))
}

/** Validate and parse a bounded text control frame matching `workbench-stream.ts`. */
export function parseWorkbenchMessage(bytes) {
  const text = typeof bytes === 'string' ? bytes : utf8.decode(bytes)
  if (Buffer.byteLength(text, 'utf8') > WORKBENCH_CHUNK) throw new RangeError('Workbench control frame too large')
  const msg = JSON.parse(text)
  if (!isObj(msg) || typeof msg.t !== 'string') throw new TypeError('Invalid workbench control frame')
  switch (msg.t) {
    case 'hello':
      if (!onlyKeys(msg, ['t', 'v', 'ticket']) || msg.v !== WORKBENCH_VERSION || typeof msg.ticket !== 'string' || !TICKET_RE.test(msg.ticket))
        throw new TypeError('Invalid hello frame')
      return msg
    case 'ready':
      if (!onlyKeys(msg, ['t', 'v']) || msg.v !== WORKBENCH_VERSION) throw new TypeError('Invalid ready frame')
      return msg
    case 'open':
      if (!onlyKeys(msg, ['t', 'id', 'method', 'path', 'headers', 'upgrade', 'localPort']) || !isUint32(msg.id) ||
          typeof msg.method !== 'string' || !METHOD_RE.test(msg.method) || !workbenchPath(msg.path) ||
          !validHeaders(msg.headers) || (msg.upgrade !== undefined && msg.upgrade !== 'websocket') ||
          (msg.localPort !== undefined && (!Number.isInteger(msg.localPort) || msg.localPort < 1 || msg.localPort > 65535)))
        throw new TypeError('Invalid open frame')
      return msg
    case 'head':
      if (!onlyKeys(msg, ['t', 'id', 'status', 'headers']) || !isUint32(msg.id) ||
          !Number.isInteger(msg.status) || msg.status < 101 || msg.status > 599 || !validHeaders(msg.headers))
        throw new TypeError('Invalid head frame')
      return msg
    case 'ack':
      if (!onlyKeys(msg, ['t', 'id', 'n']) || !isUint32(msg.id) || !Number.isInteger(msg.n) || msg.n < 1 || msg.n > WORKBENCH_WINDOW)
        throw new TypeError('Invalid ack frame')
      return msg
    case 'end':
    case 'cancel':
      if (!onlyKeys(msg, ['t', 'id']) || !isUint32(msg.id)) throw new TypeError(`Invalid ${msg.t} frame`)
      return msg
    case 'rtc.offer':
      if (!onlyKeys(msg, ['t', 'id', 'service', 'host', 'version', 'user', 'expiresAt', 'sdp', 'candidates']) ||
          typeof msg.id !== 'string' || !RTC_ID_RE.test(msg.id) ||
          typeof msg.service !== 'string' || !UUID_RE.test(msg.service) ||
          typeof msg.host !== 'string' || msg.host.length > 253 ||
          !isPosInt(msg.version) || typeof msg.user !== 'string' || !UUID_RE.test(msg.user) ||
          !isPosInt(msg.expiresAt) || typeof msg.sdp !== 'string' || !msg.sdp.length || msg.sdp.length > 12_000 ||
          !validCandidates(msg.candidates, 0))
        throw new TypeError('Invalid rtc.offer frame')
      return msg
    case 'rtc.answer':
      if (!onlyKeys(msg, ['t', 'id', 'sdp', 'candidates']) ||
          typeof msg.id !== 'string' || !RTC_ID_RE.test(msg.id) ||
          typeof msg.sdp !== 'string' || !msg.sdp.length || msg.sdp.length > 12_000 ||
          !validCandidates(msg.candidates, 0))
        throw new TypeError('Invalid rtc.answer frame')
      return msg
    case 'rtc.candidates':
      if (!onlyKeys(msg, ['t', 'id', 'candidates']) ||
          typeof msg.id !== 'string' || !RTC_ID_RE.test(msg.id) || !validCandidates(msg.candidates, 1))
        throw new TypeError('Invalid rtc.candidates frame')
      return msg
    case 'rtc.connected':
    case 'rtc.close':
      if (!onlyKeys(msg, ['t', 'id']) || typeof msg.id !== 'string' || !RTC_ID_RE.test(msg.id))
        throw new TypeError(`Invalid ${msg.t} frame`)
      return msg
    default:
      throw new TypeError(`Unknown workbench message type: ${msg.t}`)
  }
}

export function encodeWorkbenchData(id, data) {
  if (!isUint32(id)) throw new RangeError('Invalid workbench stream id')
  const view = data instanceof Uint8Array ? data : Buffer.from(data)
  if (!view.length || view.length > WORKBENCH_CHUNK) throw new RangeError('Invalid workbench data length')
  const frame = Buffer.allocUnsafe(view.length + 5)
  frame[0] = 1
  frame.writeUInt32BE(id, 1)
  frame.set(view, 5)
  return frame
}

export function decodeWorkbenchData(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : Buffer.from(bytes)
  if (view.length <= 5 || view.length > WORKBENCH_CHUNK + 5 || view[0] !== 1)
    throw new RangeError('Invalid workbench data frame')
  const id = new DataView(view.buffer, view.byteOffset, view.byteLength).getUint32(1)
  if (!isUint32(id)) throw new RangeError('Invalid workbench stream id')
  return { id, data: view.subarray(5) }
}

function toHeaderObject(pairs, port, upgrade) {
  const headers = {}
  const drop = upgrade ? HOP_UPGRADE_DROP : HOP_HTTP
  for (const [rawName, rawValue] of pairs) {
    const key = rawName.toLowerCase()
    if (drop.has(key)) continue
    if (headers[key] === undefined) headers[key] = rawValue
    else if (key === 'cookie') headers[key] = `${headers[key]}; ${rawValue}`
    else if (Array.isArray(headers[key])) headers[key].push(rawValue)
    else headers[key] = [headers[key], rawValue]
  }
  headers.host = `127.0.0.1:${port}`
  if (upgrade) {
    headers.connection = 'Upgrade'
    if (!headers.upgrade) headers.upgrade = 'websocket'
  }
  return headers
}

function rawHeadersToTuples(rawHeaders, preserveUpgrade = false) {
  const tuples = []
  for (let i = 0; i + 1 < rawHeaders.length && tuples.length < 96; i += 2) {
    const name = rawHeaders[i], value = rawHeaders[i + 1]
    const lower = name.toLowerCase()
    if (preserveUpgrade ? HOP_UPGRADE_DROP.has(lower) : HOP_HTTP.has(lower)) continue
    if (!name.length || name.length > 128 || !HEADER_NAME_RE.test(name)) continue
    const clean = String(value).replace(/[\x00-\x08\x0a-\x1f\x7f]/g, '')
    if (clean.length > 8192) continue
    tuples.push([name, clean])
  }
  return tuples
}

function parseRawHttpHead(buffer) {
  const text = buffer.toString('latin1')
  const lines = text.split('\r\n')
  const statusLine = lines[0] ?? ''
  const match = /^HTTP\/1\.[01] (\d{3})(?: .*)?$/.exec(statusLine)
  if (!match) return null
  const status = Number(match[1])
  if (status < 101 || status > 599) return null
  const pairs = []
  for (let i = 1; i < lines.length && pairs.length < 96; i++) {
    const line = lines[i]
    if (!line) continue
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim()
    const lower = name.toLowerCase()
    if (status === 101 ? HOP_UPGRADE_DROP.has(lower) : HOP_HTTP.has(lower)) continue
    if (!name.length || name.length > 128 || !HEADER_NAME_RE.test(name)) continue
    if (value.length > 8192 || !HEADER_VALUE_RE.test(value)) continue
    pairs.push([name, value])
  }
  return { status, headers: pairs }
}

/**
 * Outbound WSS publisher channel for `*.app.linxiq.cn:20444`.
 *
 * @param {{
 *   url?: string | (() => string | undefined),
 *   ticket: (fresh: boolean) => Promise<string | { ticket: string, url?: string }>,
 *   gatewayPort: () => number | undefined,
 *   direct?: () => { onOffer: Function, onCandidates?: Function, onClose?: Function } | undefined,
 *   WebSocketImpl?: typeof WebSocket,
 *   log?: (line: string) => void,
 *   timing?: { retryMs?: number[] },
 * }} options
 */
export function createWorkbenchChannel({
  url = `wss://${WORKBENCH_PUBLISHER_HOST}${WORKBENCH_PUBLISHER_PATH}`,
  ticket,
  gatewayPort,
  direct = () => undefined,
  WebSocketImpl = globalThis.WebSocket,
  log = () => {},
  timing = {},
}) {
  const retries = Array.isArray(timing.retryMs) && timing.retryMs.length ? timing.retryMs : RETRY_MS
  let socket, stopped = true, connected = false, ready = false, timer, failures = 0, lastError = ''
  let activeUrl = typeof url === 'function' ? url() : url
  let forceFreshTicket = false
  let queuedBytes = 0
  /** Active streams by uint32 id. */
  const streams = new Map()

  function sendJson(msg) {
    if (!socket || socket.readyState !== 1) return false
    const text = JSON.stringify(msg)
    if (Buffer.byteLength(text, 'utf8') > WORKBENCH_CHUNK) return false
    socket.send(text)
    return true
  }

  function sendBinary(frame) {
    if (!socket || socket.readyState !== 1) return false
    socket.send(frame)
    return true
  }

  function dropQueue(stream) {
    if (stream.outBytes > 0) {
      queuedBytes = Math.max(0, queuedBytes - stream.outBytes)
      stream.outBytes = 0
      stream.outQueue.length = 0
    }
  }

  function finishStream(id, notifyCancel = false) {
    const stream = streams.get(id)
    if (!stream) return
    streams.delete(id)
    stream.closed = true
    dropQueue(stream)
    try { stream.destroy() } catch { /* ignore */ }
    if (notifyCancel && ready) sendJson({ t: 'cancel', id })
  }

  function cancelAll(notify = false) {
    for (const id of [...streams.keys()]) finishStream(id, notify)
    queuedBytes = 0
  }

  function enqueueOutbound(stream, chunk) {
    if (stream.closed || !chunk.length) return
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (queuedBytes + buf.length > WORKBENCH_QUEUE) {
      finishStream(stream.id, true)
      return
    }
    stream.outQueue.push(buf)
    stream.outBytes += buf.length
    queuedBytes += buf.length
    flushOutbound(stream)
  }

  function flushOutbound(stream) {
    if (stream.closed || !ready) return
    while (stream.outQueue.length && stream.sendCredit > 0) {
      const head = stream.outQueue[0]
      const take = Math.min(WORKBENCH_CHUNK, stream.sendCredit, head.length)
      const slice = take === head.length ? stream.outQueue.shift() : head.subarray(0, take)
      if (take < head.length) stream.outQueue[0] = head.subarray(take)
      stream.outBytes -= take
      queuedBytes = Math.max(0, queuedBytes - take)
      stream.sendCredit -= take
      if (!sendBinary(encodeWorkbenchData(stream.id, slice))) {
        finishStream(stream.id, false)
        return
      }
    }
    if (stream.outBytes > 0 || stream.sendCredit === 0) {
      if (!stream.paused) {
        stream.paused = true
        stream.pauseSource?.()
      }
    } else if (stream.paused) {
      stream.paused = false
      stream.resumeSource?.()
    }
    if (stream.upstreamEnded && stream.outBytes === 0 && !stream.sentEnd) {
      stream.sentEnd = true
      sendJson({ t: 'end', id: stream.id })
      streams.delete(stream.id)
      stream.closed = true
    }
  }

  function sendRecvAck(id, n) {
    let remaining = n
    while (remaining > 0) {
      const grant = Math.min(WORKBENCH_WINDOW, remaining)
      remaining -= grant
      sendJson({ t: 'ack', id, n: grant })
    }
  }

  function handleOpenHttp(msg, port) {
    const { id, method, path, headers: pairs } = msg
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      method,
      path,
      headers: toHeaderObject(pairs, port, false),
    })

    const stream = {
      id,
      kind: 'http',
      req,
      res: null,
      headSent: false,
      outQueue: [],
      outBytes: 0,
      sendCredit: WORKBENCH_WINDOW,
      paused: false,
      upstreamEnded: false,
      sentEnd: false,
      closed: false,
      pendingDrainAck: 0,
      pauseSource: () => stream.res?.pause(),
      resumeSource: () => stream.res?.resume(),
      writeInbound(data) {
        if (stream.closed || req.writableEnded || req.destroyed) return
        const ok = req.write(data)
        if (ok) sendRecvAck(id, data.length)
        else stream.pendingDrainAck += data.length
      },
      endInbound() {
        if (!stream.closed && !req.writableEnded && !req.destroyed) req.end()
      },
      destroy() {
        req.destroy()
        stream.res?.destroy()
      },
    }
    streams.set(id, stream)

    req.on('drain', () => {
      if (stream.closed || !stream.pendingDrainAck) return
      const ack = stream.pendingDrainAck
      stream.pendingDrainAck = 0
      sendRecvAck(id, ack)
    })

    req.on('response', res => {
      if (stream.closed) { res.destroy(); return }
      stream.res = res
      stream.headSent = true
      const status = Math.min(599, Math.max(101, res.statusCode ?? 502))
      const headers = rawHeadersToTuples(res.rawHeaders ?? [], false)
      if (!sendJson({ t: 'head', id, status, headers })) {
        finishStream(id, false)
        return
      }
      res.on('data', chunk => enqueueOutbound(stream, chunk))
      res.on('end', () => {
        if (stream.closed) return
        stream.upstreamEnded = true
        flushOutbound(stream)
      })
      res.on('error', () => finishStream(id, true))
      res.on('close', () => {
        if (!stream.closed && !stream.upstreamEnded) finishStream(id, true)
      })
    })

    req.on('error', () => {
      if (stream.closed) return
      finishStream(id, true)
    })
  }

  function handleOpenUpgrade(msg, port) {
    const { id, method, path, headers: pairs } = msg
    const sock = netConnect(port, '127.0.0.1')
    let headBuf = Buffer.alloc(0)
    let upgraded = false
    let nonUpgradeFallback = false
    const earlyInbound = []

    const stream = {
      id,
      kind: 'ws',
      sock,
      headSent: false,
      outQueue: [],
      outBytes: 0,
      sendCredit: WORKBENCH_WINDOW,
      paused: false,
      upstreamEnded: false,
      sentEnd: false,
      closed: false,
      pendingDrainAck: 0,
      pauseSource: () => sock.pause(),
      resumeSource: () => sock.resume(),
      writeInbound(data) {
        if (stream.closed || sock.destroyed) return
        if (!upgraded) {
          if (nonUpgradeFallback) return
          earlyInbound.push(Buffer.from(data))
          return
        }
        const ok = sock.write(data)
        if (ok) sendRecvAck(id, data.length)
        else stream.pendingDrainAck += data.length
      },
      endInbound() {
        if (!stream.closed && !sock.destroyed) sock.end()
      },
      destroy() {
        sock.destroy()
      },
    }
    streams.set(id, stream)

    sock.on('drain', () => {
      if (stream.closed || !stream.pendingDrainAck) return
      const ack = stream.pendingDrainAck
      stream.pendingDrainAck = 0
      sendRecvAck(id, ack)
    })

    sock.once('connect', () => {
      if (stream.closed) return
      const headers = toHeaderObject(pairs, port, true)
      const lines = [`${method} ${path} HTTP/1.1`]
      for (const [name, value] of Object.entries(headers)) {
        for (const item of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${item}`)
      }
      sock.write(lines.join('\r\n') + '\r\n\r\n')
    })

    sock.on('data', chunk => {
      if (stream.closed) return
      if (stream.headSent) {
        enqueueOutbound(stream, chunk)
        return
      }
      headBuf = headBuf.length ? Buffer.concat([headBuf, chunk]) : Buffer.from(chunk)
      const marker = headBuf.indexOf('\r\n\r\n')
      if (marker === -1) {
        if (headBuf.length > MAX_WS_HEAD_BYTES) finishStream(id, true)
        return
      }
      const parsed = parseRawHttpHead(headBuf.subarray(0, marker))
      const leftover = headBuf.subarray(marker + 4)
      headBuf = Buffer.alloc(0)
      if (!parsed) { finishStream(id, true); return }
      stream.headSent = true
      if (!sendJson({ t: 'head', id, status: parsed.status, headers: parsed.headers })) {
        finishStream(id, false)
        return
      }
      if (parsed.status === 101) {
        upgraded = true
        for (const buffered of earlyInbound.splice(0)) stream.writeInbound(buffered)
      } else {
        nonUpgradeFallback = true
        earlyInbound.length = 0
      }
      if (leftover.length) enqueueOutbound(stream, leftover)
    })

    sock.on('end', () => {
      if (stream.closed) return
      if (!stream.headSent) { finishStream(id, true); return }
      stream.upstreamEnded = true
      flushOutbound(stream)
    })
    sock.on('error', () => { if (!stream.closed) finishStream(id, true) })
    sock.on('close', () => {
      if (!stream.closed && !stream.upstreamEnded) finishStream(id, true)
    })
  }

  function handleMessage(raw) {
    if (typeof raw !== 'string') {
      if (!ready) return
      let bytes
      if (raw instanceof ArrayBuffer) bytes = new Uint8Array(raw)
      else if (ArrayBuffer.isView(raw)) bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
      else return
      let frame
      try { frame = decodeWorkbenchData(bytes) } catch { return }
      const stream = streams.get(frame.id)
      if (!stream) { sendJson({ t: 'cancel', id: frame.id }); return }
      stream.writeInbound(frame.data)
      return
    }
    let msg
    try { msg = parseWorkbenchMessage(raw) } catch { return }
    if (msg.t === 'ready') {
      ready = true
      connected = true
      failures = 0
      forceFreshTicket = false
      lastError = ''
      log(`services: domestic workbench channel ready (${activeUrl})`)
      return
    }
    if (!ready) return

    if (msg.t === 'open') {
      const port = gatewayPort()
      if (!port || streams.has(msg.id) || streams.size >= WORKBENCH_LIMITS.streams) {
        sendJson({ t: 'cancel', id: msg.id })
        return
      }
      if (msg.upgrade === 'websocket') handleOpenUpgrade(msg, port)
      else handleOpenHttp(msg, port)
      return
    }
    if (msg.t === 'ack') {
      const stream = streams.get(msg.id)
      if (!stream) return
      if (stream.sendCredit + msg.n > WORKBENCH_WINDOW) { finishStream(msg.id, true); return }
      stream.sendCredit += msg.n
      flushOutbound(stream)
      return
    }
    if (msg.t === 'end') {
      streams.get(msg.id)?.endInbound()
      return
    }
    if (msg.t === 'cancel') {
      finishStream(msg.id, false)
      return
    }
    if (msg.t === 'rtc.offer') {
      const bridge = direct?.()
      if (!bridge?.onOffer) { sendJson({ t: 'rtc.close', id: msg.id }); return }
      const accepted = bridge.onOffer(msg, frame => {
        if (!ready) return false
        return sendJson(frame)
      })
      if (accepted === false) sendJson({ t: 'rtc.close', id: msg.id })
      return
    }
    if (msg.t === 'rtc.candidates') {
      direct?.()?.onCandidates?.(msg)
      return
    }
    if (msg.t === 'rtc.close') {
      direct?.()?.onClose?.(msg.id)
    }
  }

  async function connect() {
    if (stopped || socket) return
    let auth
    try {
      auth = await ticket(forceFreshTicket)
    } catch (error) {
      lastError = `ticket: ${error.message}`
      scheduleReconnect()
      return
    }
    if (stopped || socket) return
    const targetUrl = (typeof auth === 'object' && auth?.url) || (typeof url === 'function' ? url() : url) || `wss://${WORKBENCH_PUBLISHER_HOST}${WORKBENCH_PUBLISHER_PATH}`
    const ticketValue = typeof auth === 'string' ? auth : auth?.ticket
    if (typeof ticketValue !== 'string' || !TICKET_RE.test(ticketValue)) {
      lastError = 'invalid publisher ticket'
      forceFreshTicket = true
      scheduleReconnect()
      return
    }
    activeUrl = targetUrl
    let current
    try {
      current = socket = new WebSocketImpl(targetUrl)
    } catch (error) {
      socket = undefined
      lastError = error.message
      scheduleReconnect()
      return
    }
    current.binaryType = 'arraybuffer'
    current.onopen = () => {
      if (current !== socket) return
      try {
        current.send(JSON.stringify({ t: 'hello', v: WORKBENCH_VERSION, ticket: ticketValue }))
      } catch (error) {
        lastError = error.message
        try { current.close() } catch { /* ignore */ }
      }
    }
    current.onmessage = event => {
      if (current !== socket) return
      const payload = event?.data ?? event
      if (payload && typeof payload.arrayBuffer === 'function') {
        void payload.arrayBuffer().then(buf => { if (current === socket) handleMessage(buf) }).catch(() => {})
      } else {
        handleMessage(payload)
      }
    }
    current.onerror = event => {
      if (current !== socket) return
      lastError = event?.message ?? event?.error?.message ?? 'connection error'
    }
    current.onclose = event => {
      if (current !== socket) return
      const wasReady = ready
      socket = undefined
      ready = false
      connected = false
      cancelAll(false)
      const code = event?.code
      if (AUTH_CLOSE_CODES.has(code) || !wasReady) forceFreshTicket = true
      if (code === 4001) lastError = 'publisher ticket rejected'
      else if (code) lastError = `closed (${code}${event?.reason ? ` ${event.reason}` : ''})`
      if (!stopped) scheduleReconnect()
    }
  }

  function scheduleReconnect() {
    if (stopped || timer) return
    const wait = retries[Math.min(failures++, retries.length - 1)]
    timer = setTimeout(() => { timer = undefined; void connect() }, wait)
    timer.unref?.()
  }

  return {
    start() {
      if (!stopped) return
      stopped = false
      failures = 0
      void connect()
    },
    stop() {
      stopped = true
      clearTimeout(timer); timer = undefined
      cancelAll(false)
      const current = socket
      socket = undefined
      ready = false
      connected = false
      try { current?.close(1000, 'stopped') } catch { /* ignore */ }
    },
    cancelAll: () => cancelAll(true),
    status: () => ({
      running: !stopped,
      connected,
      activeStreams: streams.size,
      queuedBytes,
      ...(lastError ? { last: lastError } : {}),
    }),
  }
}
