/**
 * Web Remote Assist E2EE + WebCodecs Protocol (M3.5, §10.2).
 *
 * Wire protocol shared with React WebAssistPage.tsx and Go Data Plane internal/assist/:
 *   1. Go WS relay URL: wss://<origin>/ws/v1/assist
 *   2. First text frame auth:
 *      - Host:   { type: "assist.hello", role: "host", grantId, deviceId, deviceToken }
 *      - Helper: { type: "assist.hello", role: "helper", grantId, token }
 *   3. Server replies: { type: "assist.ready", grantId, peerOnline, expiresAt }
 *   4. E2EE handshake wrapped in opaque { type: "assist.e2ee", payload: { kind: "init"|"ack", version: 1, grantId, ... } }:
 *      - WebCrypto ECDH P-256 + HKDF-SHA256(salt=saltB64, info="linxiq-assist-v1:"+grantId) -> 64B -> [0..32]=k_h2c, [32..64]=k_c2h.
 *   5. Binary frames: [1B flags=0x01][4B BE seq][12B IV = dir(4B BE)||0x00000000||seq(4B BE)][AES-256-GCM ciphertext + 16B tag]
 *      with AAD = UTF-8(grantId) and strictly monotonic seq anti-replay.
 *   6. Decrypted payload: [1B channel][body]
 *      - 0x01 Video (Host->Web): [1B codec (1=H264, 2=VP8)][1B keyframe][8B BE timestampUs][2B BE width][2B BE height][chunk]
 *      - 0x02 Control/Input JSON (bidirectional)
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, webcrypto } from 'node:crypto'

export const ASSIST_FRAME_VERSION = 0x01
export const ASSIST_CHANNELS = Object.freeze({ VIDEO: 0x01, CONTROL: 0x02 })
export const ASSIST_CODECS = Object.freeze({ H264: 1, VP8: 2 })
export const ASSIST_DIR = Object.freeze({ HOST_TO_WEB: 1, WEB_TO_HOST: 2 })

const GCM_TAG_LEN = 16
const HEADER_LEN = 1 + 4 + 12 // flags(1) + seq(4) + iv(12)
const MAX_SEQ = 0xffff_ffff

const subtle = webcrypto.subtle

export function buildAssistIv(dir, seq) {
  if (!Number.isInteger(dir) || (dir !== ASSIST_DIR.HOST_TO_WEB && dir !== ASSIST_DIR.WEB_TO_HOST)) {
    throw new Error('Invalid assist E2EE direction')
  }
  if (!Number.isInteger(seq) || seq < 1 || seq > MAX_SEQ) {
    throw new Error('Invalid assist E2EE sequence number')
  }
  const iv = Buffer.alloc(12)
  iv.writeUInt32BE(dir, 0)
  iv.writeUInt32BE(0, 4)
  iv.writeUInt32BE(seq, 8)
  return iv
}

/**
 * Derives bidirectional 32-byte AES-256-GCM keys via HKDF-SHA256 matching browser WebCrypto deriveBits(512).
 */
export function deriveAssistKeys({ sharedSecretBytes, saltBytes, grantId }) {
  if (!grantId || typeof grantId !== 'string') throw new Error('grantId is required')
  const info = Buffer.from(`linxiq-assist-v1:${grantId}`, 'utf8')
  const derived = Buffer.from(hkdfSync('sha256', Buffer.from(sharedSecretBytes), Buffer.from(saltBytes), info, 64))
  return {
    kH2c: derived.subarray(0, 32),
    kC2h: derived.subarray(32, 64),
  }
}

export function encryptAssistFrame({ key, dir, seq, grantId, channel, payload }) {
  const iv = buildAssistIv(dir, seq)
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const plain = Buffer.allocUnsafe(1 + body.length)
  plain[0] = channel & 0xff
  body.copy(plain, 1)

  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(grantId, 'utf8'))
  const enc = Buffer.concat([cipher.update(plain), cipher.final()])
  const tag = cipher.getAuthTag()

  const out = Buffer.allocUnsafe(HEADER_LEN + enc.length + GCM_TAG_LEN)
  out[0] = ASSIST_FRAME_VERSION
  out.writeUInt32BE(seq, 1)
  iv.copy(out, 5)
  enc.copy(out, HEADER_LEN)
  tag.copy(out, HEADER_LEN + enc.length)
  return out
}

export function decryptAssistFrame({ key, expectedDir, lastSeq = 0, grantId, frame }) {
  const buf = Buffer.isBuffer(frame) ? frame : Buffer.from(frame)
  if (buf.length < HEADER_LEN + 1 + GCM_TAG_LEN) {
    throw Object.assign(new Error('Truncated assist E2EE frame'), { code: 'ASSIST_E2EE_INVALID' })
  }
  if (buf[0] !== ASSIST_FRAME_VERSION) {
    throw Object.assign(new Error('Unsupported assist E2EE frame flags'), { code: 'ASSIST_E2EE_INVALID' })
  }
  const seq = buf.readUInt32BE(1)
  if (seq <= lastSeq) {
    throw Object.assign(new Error('Replayed or out-of-order assist E2EE frame'), { code: 'ASSIST_E2EE_REPLAY' })
  }
  const iv = buf.subarray(5, 17)
  const expectedIv = buildAssistIv(expectedDir, seq)
  if (!iv.equals(expectedIv)) {
    throw Object.assign(new Error('Assist E2EE IV/header mismatch'), { code: 'ASSIST_E2EE_INVALID' })
  }
  const tag = buf.subarray(buf.length - GCM_TAG_LEN)
  const ciphertext = buf.subarray(HEADER_LEN, buf.length - GCM_TAG_LEN)

  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAAD(Buffer.from(grantId, 'utf8'))
  decipher.setAuthTag(tag)
  let plain
  try {
    plain = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw Object.assign(new Error('Assist E2EE authentication failed'), { code: 'ASSIST_E2EE_AUTH_FAILED' })
  }
  if (plain.length < 1) {
    throw Object.assign(new Error('Empty assist E2EE payload'), { code: 'ASSIST_E2EE_INVALID' })
  }
  return {
    seq,
    channel: plain[0],
    payload: plain.subarray(1),
  }
}

export function encodeVideoChunk({ codec = ASSIST_CODECS.H264, keyframe = false, timestampUs = 0, width, height, data }) {
  const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data)
  const buf = Buffer.allocUnsafe(14 + chunk.length)
  buf[0] = codec & 0xff
  buf[1] = keyframe ? 1 : 0
  buf.writeBigUInt64BE(BigInt(Math.max(0, Math.trunc(timestampUs))), 2)
  buf.writeUInt16BE(width & 0xffff, 10)
  buf.writeUInt16BE(height & 0xffff, 12)
  chunk.copy(buf, 14)
  return buf
}

export function decodeVideoChunk(buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  if (data.length < 14) throw new Error('Invalid assist video chunk')
  return {
    codec: data[0],
    keyframe: data[1] === 1,
    timestampUs: Number(data.readBigUInt64BE(2)),
    width: data.readUInt16BE(10),
    height: data.readUInt16BE(12),
    data: data.subarray(14),
  }
}

/**
 * Stateful WebCrypto-compatible E2EE session for either 'host' (target device) or 'helper' (browser).
 */
export async function createAssistE2eeSession({
  role,
  grantId,
  displays = [],
  signTranscript,
  verifyTranscript,
}) {
  if (role !== 'host' && role !== 'helper') throw new Error('role must be host or helper')
  if (!grantId || typeof grantId !== 'string') throw new Error('grantId is required')

  const keyPair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
  const publicJwk = await subtle.exportKey('jwk', keyPair.publicKey)
  let keys = null
  let sendSeq = 0
  let recvSeq = 0
  let clientNonceB64 = null

  const sendDir = role === 'host' ? ASSIST_DIR.HOST_TO_WEB : ASSIST_DIR.WEB_TO_HOST
  const recvDir = role === 'host' ? ASSIST_DIR.WEB_TO_HOST : ASSIST_DIR.HOST_TO_WEB

  return {
    role,
    grantId,
    isReady: () => keys !== null,

    /** Helper step 1: generate assist.e2ee init envelope. */
    createInit() {
      if (role !== 'helper') throw new Error('Only helper creates init')
      clientNonceB64 = randomBytes(16).toString('base64')
      return {
        type: 'assist.e2ee',
        payload: {
          kind: 'init',
          version: 1,
          grantId,
          clientEphemeralPubJwk: publicJwk,
          nonceB64: clientNonceB64,
        },
      }
    },

    /** Reset cipher state when a peer leaves/joins so old-key frames can never be sent into a new peer's room. */
    reset() {
      keys = null
      sendSeq = 0
      recvSeq = 0
    },

    /** Host step 2: process helper init, derive keys, return assist.e2ee ack envelope. */
    async acceptInit(envelope) {
      if (role !== 'host') throw new Error('Only host accepts init')
      const p = envelope?.type === 'assist.e2ee' ? envelope.payload : envelope
      if (!p || p.kind !== 'init' || p.version !== 1 || p.grantId !== grantId || !p.clientEphemeralPubJwk || !p.nonceB64) {
        throw Object.assign(new Error('Invalid assist.e2ee init'), { code: 'ASSIST_E2EE_INVALID' })
      }
      const peerPub = await subtle.importKey('jwk', p.clientEphemeralPubJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
      const sharedBits = await subtle.deriveBits({ name: 'ECDH', public: peerPub }, keyPair.privateKey, 256)
      const salt = randomBytes(32)
      const nextKeys = deriveAssistKeys({ sharedSecretBytes: new Uint8Array(sharedBits), saltBytes: salt, grantId })
      const saltB64 = salt.toString('base64')
      const transcript = JSON.stringify({ grantId, nonceB64: p.nonceB64, saltB64, hostPub: publicJwk, clientPub: p.clientEphemeralPubJwk })
      const hostIdentitySigB64 = signTranscript ? await signTranscript(Buffer.from(transcript, 'utf8')) : ''
      // Publish new keys atomically only once ack is ready to be written (never expose half-established keys via isReady()).
      keys = nextKeys
      sendSeq = 0
      recvSeq = 0
      return {
        type: 'assist.e2ee',
        payload: {
          kind: 'ack',
          version: 1,
          grantId,
          hostEphemeralPubJwk: publicJwk,
          hostIdentitySigB64,
          saltB64,
          displays,
        },
      }
    },

    /** Helper step 3: process host ack, verify optional identity signature, derive keys. */
    async acceptAck(envelope) {
      if (role !== 'helper') throw new Error('Only helper accepts ack')
      const p = envelope?.type === 'assist.e2ee' ? envelope.payload : envelope
      if (!p || p.kind !== 'ack' || p.version !== 1 || p.grantId !== grantId || !p.hostEphemeralPubJwk || !p.saltB64) {
        throw Object.assign(new Error('Invalid assist.e2ee ack'), { code: 'ASSIST_E2EE_INVALID' })
      }
      if (verifyTranscript) {
        const transcript = JSON.stringify({ grantId, nonceB64: clientNonceB64, saltB64: p.saltB64, hostPub: p.hostEphemeralPubJwk, clientPub: publicJwk })
        const ok = await verifyTranscript(Buffer.from(transcript, 'utf8'), p.hostIdentitySigB64)
        if (!ok) throw Object.assign(new Error('Host identity signature verification failed'), { code: 'ASSIST_E2EE_AUTH_FAILED' })
      }
      const peerPub = await subtle.importKey('jwk', p.hostEphemeralPubJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
      const sharedBits = await subtle.deriveBits({ name: 'ECDH', public: peerPub }, keyPair.privateKey, 256)
      keys = deriveAssistKeys({
        sharedSecretBytes: new Uint8Array(sharedBits),
        saltBytes: Buffer.from(p.saltB64, 'base64'),
        grantId,
      })
      return { displays: p.displays ?? [] }
    },

    encryptVideo(videoSpec) {
      if (!keys) throw new Error('E2EE session not established')
      sendSeq += 1
      const key = role === 'host' ? keys.kH2c : keys.kC2h
      return encryptAssistFrame({
        key,
        dir: sendDir,
        seq: sendSeq,
        grantId,
        channel: ASSIST_CHANNELS.VIDEO,
        payload: encodeVideoChunk(videoSpec),
      })
    },

    encryptControl(message) {
      if (!keys) throw new Error('E2EE session not established')
      sendSeq += 1
      const key = role === 'host' ? keys.kH2c : keys.kC2h
      return encryptAssistFrame({
        key,
        dir: sendDir,
        seq: sendSeq,
        grantId,
        channel: ASSIST_CHANNELS.CONTROL,
        payload: Buffer.from(JSON.stringify(message), 'utf8'),
      })
    },

    decryptFrame(frame) {
      if (!keys) throw new Error('E2EE session not established')
      const key = role === 'host' ? keys.kC2h : keys.kH2c
      const decoded = decryptAssistFrame({ key, expectedDir: recvDir, lastSeq: recvSeq, grantId, frame })
      recvSeq = decoded.seq
      if (decoded.channel === ASSIST_CHANNELS.VIDEO) {
        return { kind: 'video', seq: decoded.seq, video: decodeVideoChunk(decoded.payload) }
      }
      if (decoded.channel === ASSIST_CHANNELS.CONTROL) {
        return { kind: 'control', seq: decoded.seq, message: JSON.parse(decoded.payload.toString('utf8')) }
      }
      throw Object.assign(new Error('Unknown assist E2EE channel'), { code: 'ASSIST_E2EE_INVALID' })
    },
  }
}

/**
 * Connects the target device host to Go Data Plane wss://<origin>/ws/v1/assist and runs the E2EE assist session.
 */
export async function connectAssistHostRelay({
  wsUrl,
  grantId,
  deviceId,
  deviceToken,
  displays = [],
  signTranscript,
  onControl = () => {},
  onPeerState = () => {},
  onEnded = () => {},
  WebSocketImpl = globalThis.WebSocket,
}) {
  const session = await createAssistE2eeSession({ role: 'host', grantId, displays, signTranscript })
  const ws = new WebSocketImpl(wsUrl)
  ws.binaryType = 'arraybuffer'
  let closedByUs = false, endedNotified = false, handshakeReady = false, initEpoch = 0
  let initChain = Promise.resolve()
  const fireEnded = reason => { if (!endedNotified) { endedNotified = true; onEnded(reason) } }
  const clearCipher = () => { handshakeReady = false; session.reset() }

  const sendJson = obj => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)) }
  const sendBinary = buf => { if (ws.readyState === 1) ws.send(buf) }

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Assist relay hello timed out')), 10_000)
    ws.onopen = () => {
      // deviceToken must be a string (JSON.stringify drops functions).
      sendJson({ type: 'assist.hello', role: 'host', grantId, deviceId, deviceToken: String(deviceToken) })
    }
    ws.onerror = err => {
      clearTimeout(timer)
      reject(err instanceof Error ? err : new Error('Assist relay socket error'))
    }
    ws.onmessage = async event => {
      if (typeof event.data === 'string') {
        let msg
        try { msg = JSON.parse(event.data) } catch { return }
        if (msg.type === 'assist.ready') {
          clearTimeout(timer)
          onPeerState({ peerOnline: msg.peerOnline === true, expiresAt: msg.expiresAt })
          resolve()
          return
        }
        if (msg.type === 'assist.peer_joined') {
          // A (new) helper socket joined the room: old cipher keys belong to a previous page/tab and must never be sent to it.
          clearCipher()
          onPeerState({ peerOnline: true })
          return
        }
        if (msg.type === 'assist.peer_left') {
          clearCipher()
          onPeerState({ peerOnline: false })
          return
        }
        if (msg.type === 'assist.error') {
          fireEnded(msg.code ?? 'assist.error')
          try { ws.close() } catch { /* ignore */ }
          return
        }
        if (msg.type === 'assist.ended') {
          fireEnded(msg.reason ?? 'ended')
          try { ws.close() } catch { /* ignore */ }
          return
        }
        if (msg.type === 'assist.e2ee' && msg.payload?.kind === 'init') {
          // Serialize handshakes and skip superseded ones so session.keys never interleaves across in-flight acceptInit calls.
          clearCipher()
          const epoch = ++initEpoch
          initChain = initChain.then(async () => {
            if (closedByUs || epoch !== initEpoch || ws.readyState !== 1) return
            try {
              const ack = await session.acceptInit(msg)
              if (closedByUs || epoch !== initEpoch || ws.readyState !== 1) return
              sendJson(ack)
              handshakeReady = true
              onPeerState({ e2eeReady: true })
            } catch (error) {
              clearCipher()
              onPeerState({ handshakeError: error.code ?? error.message })
            }
          }).catch(() => {})
        }
        return
      }
      // Binary frame -> E2EE decrypt (drop and report bad frames, same policy as WebAssistPage.tsx; never kill the session on one late frame)
      try {
        const frame = event.data instanceof ArrayBuffer ? Buffer.from(event.data) : Buffer.from(event.data)
        const decoded = session.decryptFrame(frame)
        if (decoded.kind === 'control') onControl(decoded.message)
      } catch (error) {
        onPeerState({ decryptError: error.code ?? error.message })
      }
    }
    ws.onclose = event => {
      clearTimeout(timer)
      fireEnded(closedByUs ? 'closed-by-host' : `closed${event?.code ? ` (${event.code})` : ''}`)
    }
  })

  return {
    session,
    isOpen: () => !closedByUs && ws.readyState === 1,
    isReady: () => handshakeReady && session.isReady(),
    bufferedAmount: () => Number(ws.bufferedAmount ?? 0),
    sendVideo: videoSpec => {
      if (!handshakeReady || !session.isReady()) return false
      sendBinary(session.encryptVideo(videoSpec))
      return true
    },
    sendControl: message => {
      if (!handshakeReady || !session.isReady()) return false
      sendBinary(session.encryptControl(message))
      return true
    },
    close: () => { closedByUs = true; clearCipher(); try { ws.close() } catch { /* ignore */ } },
  }
}
