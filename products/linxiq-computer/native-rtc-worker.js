/**
 * Process-isolated native Rust WebRTC DataChannel worker adapter (Phase 4).
 *
 * Spawns `linxiq-rtc-worker` lazily on demand and communicates over stdin/stdout using
 * zero-base64 length-prefixed binary framing:
 *   [u32 BE total_len][u8 kind: 0x01=JSON | 0x02=BIN][payload...]
 *
 * If the native binary is absent, disabled (`LINXIQ_NATIVE_RTC=0`), or crashes, this module
 * cleanly fails/tears down without affecting `linxiqd`, allowing `service-browser-direct.js`
 * to fall back seamlessly to pure-JS `werift`.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

const EXE = process.platform === 'win32' ? 'linxiq-rtc-worker.exe' : 'linxiq-rtc-worker'
const FRAME_JSON = 0x01
const FRAME_BIN = 0x02
const MAX_FRAME_LEN = 4 * 1024 * 1024
const START_TIMEOUT_MS = 5000
const CALL_TIMEOUT_MS = 8000

export function rtcWorkerBinary(env = process.env) {
  if (env.LINXIQ_NATIVE_RTC === '0') return undefined
  if (env.LINXIQ_RTC_WORKER_BIN && existsSync(env.LINXIQ_RTC_WORKER_BIN)) return env.LINXIQ_RTC_WORKER_BIN
  const program = process.argv[1] ? dirname(process.argv[1]) : process.cwd()
  return [
    join(program, EXE),
    join(program, '..', 'MacOS', EXE),
    join(program, '..', '..', 'products', 'linxiq-computer', 'rtc-worker', 'target', 'release', EXE),
    join(process.cwd(), 'products', 'linxiq-computer', 'rtc-worker', 'target', 'release', EXE),
  ].find(existsSync)
}

function encodeJsonFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8')
  const frame = Buffer.allocUnsafe(5 + payload.length)
  frame.writeUInt32BE(1 + payload.length, 0)
  frame[4] = FRAME_JSON
  payload.copy(frame, 5)
  return frame
}

function encodeBinFrame(dcId, data) {
  const view = Buffer.isBuffer(data) ? data : Buffer.from(data)
  const frame = Buffer.allocUnsafe(9 + view.length)
  frame.writeUInt32BE(5 + view.length, 0)
  frame[4] = FRAME_BIN
  frame.writeUInt32BE(dcId >>> 0, 5)
  view.copy(frame, 9)
  return frame
}

export function createNativeRtcWorkerPool({ binary = rtcWorkerBinary, log = () => {} } = {}) {
  let child = null
  let starting = null
  let workerVersion = 0
  let reqSeq = 1
  let rxBuf = Buffer.alloc(0)
  const pendingReqs = new Map()
  const peers = new Map()
  const dcs = new Map()

  function failAll(reason) {
    const err = new Error(reason)
    for (const [, p] of pendingReqs) { clearTimeout(p.timer); p.reject(err) }
    pendingReqs.clear()
    for (const [, peer] of peers) {
      for (const fn of peer.onState) try { fn('failed') } catch {}
    }
    peers.clear()
    for (const [, dc] of dcs) {
      dc.readyState = 'closed'
      for (const fn of dc.onClose) try { fn() } catch {}
    }
    dcs.clear()
  }

  function dispatchFrame(kind, payload) {
    if (kind === FRAME_BIN) {
      if (payload.length < 4) return
      const dcId = payload.readUInt32BE(0)
      const dc = dcs.get(dcId)
      if (!dc) return
      const data = payload.subarray(4)
      for (const fn of dc.onMessage) try { fn(data) } catch {}
      return
    }
    if (kind !== FRAME_JSON) return
    let msg
    try { msg = JSON.parse(payload.toString('utf8')) } catch { return }
    if (!msg || typeof msg !== 'object') return

    if (msg.t === 'pong' || msg.t === 'answer' || msg.t === 'offer' || msg.t === 'ack') {
      const req = pendingReqs.get(msg.req)
      if (req) {
        clearTimeout(req.timer)
        pendingReqs.delete(msg.req)
        req.resolve(msg)
      }
      return
    }
    if (msg.t === 'err') {
      if (msg.req !== undefined) {
        const req = pendingReqs.get(msg.req)
        if (req) {
          clearTimeout(req.timer)
          pendingReqs.delete(msg.req)
          req.reject(new Error(msg.message || 'rtc worker error'))
        }
      }
      return
    }
    if (msg.t === 'ice') {
      const peer = peers.get(msg.peer)
      if (peer && msg.candidate) {
        for (const fn of peer.onIce) try { fn(msg.candidate) } catch {}
      }
      return
    }
    if (msg.t === 'state') {
      const peer = peers.get(msg.peer)
      if (peer) {
        for (const fn of peer.onState) try { fn(String(msg.state)) } catch {}
        if (msg.state === 'failed' || msg.state === 'closed') peers.delete(msg.peer)
      }
      return
    }
    if (msg.t === 'dc.open') {
      const peer = peers.get(msg.peer)
      if (!peer) return
      const dcObj = {
        id: msg.dc,
        peerId: msg.peer,
        label: msg.label,
        protocol: msg.protocol,
        readyState: 'open',
        bufferedAmount: 0,
        pipeBusy: false,
        onMessage: [],
        onOpen: [],
        onClose: [],
      }
      dcs.set(msg.dc, dcObj)
      const api = {
        label: dcObj.label,
        protocol: dcObj.protocol,
        get readyState() { return dcObj.readyState },
        get bufferedAmount() { return dcObj.pipeBusy ? 2 * 1024 * 1024 : dcObj.bufferedAmount },
        send(data) {
          if (dcObj.readyState !== 'open' || !child?.stdin?.writable) return
          if (typeof data === 'string') {
            child.stdin.write(encodeJsonFrame({ t: 'dc.text', dc: dcObj.id, text: data }))
          } else {
            const view = Buffer.isBuffer(data) ? data : Buffer.from(data)
            const ok = child.stdin.write(encodeBinFrame(dcObj.id, view))
            if (!ok && !dcObj.pipeBusy) {
              dcObj.pipeBusy = true
              child.stdin.once('drain', () => { dcObj.pipeBusy = false })
            }
          }
        },
        close() {
          if (dcObj.readyState === 'closed') return
          dcObj.readyState = 'closed'
          dcs.delete(dcObj.id)
          if (child?.stdin?.writable) child.stdin.write(encodeJsonFrame({ t: 'dc.close', dc: dcObj.id }))
        },
        onMessage(fn) { dcObj.onMessage.push(fn) },
        onOpen(fn) {
          dcObj.onOpen.push(fn)
          // dc.open means the DataChannel is already open in Rust; notify listener asynchronously.
          queueMicrotask(() => { if (dcObj.readyState === 'open') try { fn() } catch {} })
        },
        onClose(fn) { dcObj.onClose.push(fn) },
      }
      for (const fn of peer.onDc) try { fn(api) } catch {}
      return
    }
    if (msg.t === 'dc.text') {
      const dc = dcs.get(msg.dc)
      if (!dc) return
      for (const fn of dc.onMessage) try { fn(msg.text) } catch {}
      return
    }
    if (msg.t === 'dc.buffered') {
      const dc = dcs.get(msg.dc)
      if (dc) dc.bufferedAmount = Number(msg.amount ?? 0)
      return
    }
    if (msg.t === 'dc.close') {
      const dc = dcs.get(msg.dc)
      if (!dc) return
      dc.readyState = 'closed'
      dcs.delete(msg.dc)
      for (const fn of dc.onClose) try { fn() } catch {}
    }
  }

  function ensureRunning() {
    if (child && child.exitCode === null && !child.killed) return Promise.resolve(child)
    if (starting) return starting
    const bin = typeof binary === 'function' ? binary() : binary
    if (!bin) return Promise.resolve(null)
    starting = new Promise((resolve, reject) => {
      let settled = false
      const proc = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      proc.stdin.on('error', () => {})
      rxBuf = Buffer.alloc(0)
      const startTimer = setTimeout(() => {
        if (settled) return
        settled = true
        try { proc.kill() } catch {}
        reject(new Error('native rtc worker startup timeout'))
      }, START_TIMEOUT_MS)
      startTimer.unref?.()

      proc.stdout.on('data', chunk => {
        rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk
        while (rxBuf.length >= 4) {
          const total = rxBuf.readUInt32BE(0)
          if (total < 1 || total > MAX_FRAME_LEN) {
            try { proc.kill() } catch {}
            return
          }
          if (rxBuf.length < 4 + total) return
          const kind = rxBuf[4]
          const payload = rxBuf.subarray(5, 4 + total)
          rxBuf = rxBuf.subarray(4 + total)
          if (!settled && kind === FRAME_JSON) {
            try {
              const first = JSON.parse(payload.toString('utf8'))
              if (first?.t === 'ready') {
                settled = true
                clearTimeout(startTimer)
                workerVersion = Number(first.version ?? 1)
                child = proc
                resolve(proc)
                continue
              }
            } catch {}
          }
          dispatchFrame(kind, payload)
        }
      })
      proc.stderr.on('data', errChunk => {
        const line = errChunk.toString('utf8').trim()
        if (line) log(`rtc-worker: ${line.slice(0, 300)}`)
      })
      proc.on('error', err => {
        clearTimeout(startTimer)
        if (child === proc) child = null
        failAll(`rtc-worker error: ${err.message}`)
        if (!settled) { settled = true; reject(err) }
      })
      proc.on('exit', (code, sig) => {
        clearTimeout(startTimer)
        if (child === proc) child = null
        failAll(`rtc-worker exited (${code ?? sig})`)
        if (!settled) { settled = true; reject(new Error(`rtc-worker exited early (${code ?? sig})`)) }
      })
    }).finally(() => { starting = null })
    return starting
  }

  function callWorker(proc, payload, timeoutMs = CALL_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const req = reqSeq++
      const timer = setTimeout(() => {
        pendingReqs.delete(req)
        reject(new Error(`rtc-worker timeout on ${payload.t}`))
      }, timeoutMs)
      timer.unref?.()
      pendingReqs.set(req, { resolve, reject, timer })
      proc.stdin.write(encodeJsonFrame({ ...payload, req }))
    })
  }

  return {
    available: () => Boolean(typeof binary === 'function' ? binary() : binary),
    async ping() {
      const proc = await ensureRunning()
      if (!proc) return false
      const res = await callWorker(proc, { t: 'ping' }, 3000)
      return res?.t === 'pong'
    },
    async createPeerConnection({ iceServers = [] } = {}) {
      const proc = await ensureRunning()
      if (!proc) return null
      const peerId = randomBytes(12).toString('base64url')
      const slot = { id: peerId, onIce: [], onState: [], onDc: [] }
      peers.set(peerId, slot)
      return {
        async acceptOfferAndCreateAnswer(sdp) {
          const ans = await callWorker(proc, { t: 'create', peer: peerId, iceServers, offer: sdp })
          return ans.sdp
        },
        async addIceCandidate(candidate) {
          if (!candidate || !proc.stdin?.writable) return
          proc.stdin.write(encodeJsonFrame({ t: 'cand', peer: peerId, candidate }))
        },
        onIceCandidate(cb) { slot.onIce.push(cb) },
        onConnectionStateChange(cb) { slot.onState.push(cb) },
        onDataChannel(cb) { slot.onDc.push(cb) },
        close() {
          peers.delete(peerId)
          for (const [dcId, dc] of [...dcs]) {
            if (dc.peerId === peerId) {
              dc.readyState = 'closed'
              dcs.delete(dcId)
            }
          }
          if (proc.stdin?.writable) proc.stdin.write(encodeJsonFrame({ t: 'close', peer: peerId }))
        },
      }
    },
    async createOfferPeerConnection({ iceServers = [], label = 'linxiq-p2p', protocol = 'linxiq-mux-v2' } = {}) {
      const proc = await ensureRunning()
      if (!proc || workerVersion < 2) return null
      const peerId = randomBytes(12).toString('base64url')
      const slot = { id: peerId, onIce: [], onState: [], onDc: [] }
      peers.set(peerId, slot)
      return {
        async createOffer() {
          const res = await callWorker(proc, { t: 'create_offer', peer: peerId, iceServers, label, protocol })
          return res.sdp
        },
        async setRemoteAnswer(sdp) {
          await callWorker(proc, { t: 'set_answer', peer: peerId, answer: sdp })
        },
        async addIceCandidate(candidate) {
          if (!candidate || !proc.stdin?.writable) return
          proc.stdin.write(encodeJsonFrame({ t: 'cand', peer: peerId, candidate }))
        },
        onIceCandidate(cb) { slot.onIce.push(cb) },
        onConnectionStateChange(cb) { slot.onState.push(cb) },
        onDataChannel(cb) { slot.onDc.push(cb) },
        close() {
          peers.delete(peerId)
          for (const [dcId, dc] of [...dcs]) {
            if (dc.peerId === peerId) {
              dc.readyState = 'closed'
              dcs.delete(dcId)
            }
          }
          if (proc.stdin?.writable) proc.stdin.write(encodeJsonFrame({ t: 'close', peer: peerId }))
        },
      }
    },
    close() {
      failAll('pool closed')
      const proc = child
      child = null
      try { proc?.stdin?.end() } catch {}
      try { proc?.kill() } catch {}
    },
  }
}
