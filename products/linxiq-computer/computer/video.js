/** WebRTC media is independent of the Cua input channel and runs in the same OS user desktop. */
import { inputInterfaceAddress } from '../ice-addresses.js'
import { RTCPeerConnection, RTCIceCandidate, MediaStreamTrack, useVP8 } from 'werift'
import { spawn } from 'node:child_process'
import { desktopSpawn } from '../../../core/sdk/desktop/spawn.js'
import dgram from 'node:dgram'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { desktopAction, closeDesktopWorkers } from '../../../core/sdk/desktop/index.js'
import { legacyPluginPath } from '../../../core/sdk/legacy-plugin-path.js'
import { gatheredDescription, validateIceServers } from './ice.js'

const streams = new Map(), limit = 8
const clock = () => Date.now()
function encoder() {
  if (process.env.DSH_DEVICE_FFMPEG) return process.env.DSH_DEVICE_FFMPEG
  const home = process.env.DSH_HOME || join(homedir(), '.dsh'), binary = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  const dedicated = join(home, 'video', binary); if (existsSync(dedicated)) return dedicated
  const folder = legacyPluginPath(home, 'media-downloader', 'data', 'runtime')
  try { for (const child of readdirSync(folder).reverse()) { const file = join(folder, child, binary); if (existsSync(file)) return file } } catch {}
  return binary
}
function stop(id) {
  const item = streams.get(id); if (!item) return { closed: true }
  streams.delete(id); clearTimeout(item.timer); clearInterval(item.heartbeat); clearTimeout(item.feedTimer)
  item.abort.abort(); item.child?.kill(); try { item.socket?.close() } catch {}; void item.pc.close()
  return { closed: true }
}
export async function videoOperation({ action, id, offer, source = 'desktop', iceServers, environment = {}, candidate, trickle } = {}) {
  if (action === 'close') return stop(id)
  if (action === 'input') return { input: null }
  // Trickle ICE: the viewer's candidates arrive after its offer.
  if (action === 'candidate') {
    const item = streams.get(id); if (!item) throw new Error('Video session expired'); item.seen = clock()
    if (!candidate || typeof candidate.candidate !== 'string' || candidate.candidate.length > 1000) throw new Error('Invalid ICE candidate')
    if (candidate.candidate) await item.pc.addIceCandidate(new RTCIceCandidate({ candidate: candidate.candidate, sdpMLineIndex: Number(candidate.sdpMLineIndex) || 0 }))
    return { added: true }
  }
  if (action === 'keepalive') { const item = streams.get(id); if (!item) throw new Error('Video session expired'); item.seen = clock(); return { active: true, connected: item.pc.connectionState, error: item.error } }
  if (action !== 'open' || !offer || offer.type !== 'offer' || typeof offer.sdp !== 'string' || offer.sdp.length > 100_000 || source !== 'desktop') throw new Error('Invalid WebRTC offer')
  if (streams.size >= limit) throw new Error('Too many video streams')
  if (source === 'desktop' && !['win32', 'linux'].includes(process.platform)) throw new Error('此平台尚未配置视频采集，请使用截图预览。')
  const servers = validateIceServers(iceServers || JSON.parse(process.env.DSH_DEVICE_ICE_SERVERS || '[]'))
  if (!environment || typeof environment !== 'object' || Object.entries(environment).some(([key, value]) => !['DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS'].includes(key) || typeof value !== 'string' || value.includes('\0'))) throw new Error('Invalid video environment')
  const pc = new RTCPeerConnection({ codecs: { video: [useVP8()] }, iceServers: servers, iceUseIpv4: true, iceUseIpv6: false,
    ...(process.env.DSH_DEVICE_ICE_ADDRESSES ? { iceAdditionalHostAddresses: process.env.DSH_DEVICE_ICE_ADDRESSES.split(',').map(s => s.trim()).filter(Boolean) } : {}) })
  const track = new MediaStreamTrack({ kind: 'video' }), streamId = randomUUID(), abort = new AbortController()
  const item = { pc, seen: clock(), abort, timer: null, heartbeat: null, child: null, socket: null, error: null }
  streams.set(streamId, item); pc.addTransceiver(track, { direction: 'sendonly' })
  item.heartbeat = setInterval(() => { if (clock() - item.seen > 60_000) stop(streamId) }, 10_000); item.heartbeat.unref()
  pc.connectionStateChange.subscribe(state => { if (['failed', 'closed'].includes(state)) stop(streamId) })
  try {
    const socket = item.socket = dgram.createSocket('udp4'); await new Promise(r => socket.bind(0, '127.0.0.1', r))
    socket.on('message', bytes => { try { track.writeRtp(bytes) } catch {} }); socket.on('error', () => { item.error = 'Media transport failed'; stop(streamId) })
    let input
    if (source === 'desktop') {
      const shot = await desktopAction({ action: 'call', driverTool: 'get_desktop_state', driverArgs: { max_image_dimension: 1600 }, environment, session: `video-${streamId}`, signal: abort.signal, timeoutMs: 20_000 })
      if (!shot.ok || !shot.data?.screen_width || !shot.data?.screen_height) throw new Error(desktopUnavailable(shot.error))
      const size = `${shot.data.screen_width}x${shot.data.screen_height}`
      input = process.platform === 'win32' ? ['-f', 'gdigrab', '-draw_mouse', '1', '-framerate', '15', '-offset_x', '0', '-offset_y', '0', '-video_size', size, '-i', 'desktop']
        : ['-f', 'x11grab', '-draw_mouse', '1', '-framerate', '15', '-video_size', size, '-i', environment.DISPLAY || process.env.DISPLAY || ':0']
    } else input = ['-f', 'image2pipe', '-vcodec', 'png', '-framerate', '5', '-i', 'pipe:0']
    // The desktop is captured in the person's session; a browser's frames come through its pipe here.
    const child = item.child = (source === 'desktop' ? desktopSpawn : spawn)(encoder(), ['-hide_banner', '-loglevel', 'error', ...input, '-an', '-vf', 'scale=w=min(1600\\,iw):h=-2', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-threads', '2', '-b:v', '1400k', '-g', '15', '-pix_fmt', 'yuv420p', '-payload_type', '96', '-f', 'rtp', `rtp://127.0.0.1:${socket.address().port}?pkt_size=1100`], { stdio: [source === 'browser' ? 'pipe' : 'ignore', 'ignore', 'pipe'], windowsHide: true, env: { ...process.env, ...environment } })
    child.stderr.on('data', bytes => { item.error = bytes.toString('utf8').slice(-500) }); child.once('error', () => { item.error = 'FFmpeg 视频编码器不可用，请安装设备运行环境。'; stop(streamId) }); child.once('close', () => stop(streamId))
    child.stdin?.on('error', () => {})
    await pc.setRemoteDescription(offer); await pc.setLocalDescription(await pc.createAnswer())
    if (!streams.has(streamId)) throw new Error(item.error || '视频采集启动失败。')
    return { id: streamId, answer: { type: 'answer', sdp: pc.localDescription.sdp }, codec: 'VP8', transport: 'webrtc', source, trickle: trickle === true }
  } catch (error) { stop(streamId); throw error }
}
/** Why the desktop cannot be shown, in the person's words (the driver says it in English). */
function desktopUnavailable(error) {
  if (/Remote Desktop session is disconnected/i.test(String(error ?? '')))
    return '这台电脑的远程桌面会话已断开，Windows 不再绘制它的桌面，看不到也操作不了。请重新连上远程桌面，或在电脑前登录；以后断开远程桌面时，用管理员身份运行 tscon %sessionname% /dest:console（桌面会转到这台电脑自己的屏幕上，不再锁定）。'
  return '当前用户桌面不可采集，请检查图形会话。'
}

/**
 * The viewer's keyboard and mouse arrive on their own WebRTC connection (one data channel named
 * "input"), answered here rather than by dsh-screen: GStreamer's data channels proved unreliable
 * (Windows 1.28: an SCTP packet with nowhere to go stops the whole stream).
 */
/**
 * Input from both of a viewer's channels in the order it was made: each message may lead with its number (q, viewers
 * since 0.10.22-rc.33), and a pointer move from the unreliable channel older than one already passed on is dropped (it
 * would pull the pointer back); everything from the reliable channel goes on. The number is taken off.
 */
export function inputSequencer(onMessage) {
  let last = 0
  return (text, unreliable = false) => {
    const lead = /^\{"q":(\d+),/.exec(text)
    if (!lead) { onMessage(text); return }
    const seq = Number(lead[1])
    if (unreliable && seq <= last) return
    if (seq > last) last = seq
    onMessage('{' + text.slice(lead[0].length))
  }
}

export { inputInterfaceAddress }

export async function openInputPeer({ offer, iceServers, fastLan = false, quick = false, interfaceAddress, onMessage, onFiles, onOpen }) {
  if (!offer || offer.type !== 'offer' || typeof offer.sdp !== 'string' || offer.sdp.length > 50_000) throw new Error('Invalid input offer')
  // Bound to the interface first; where that fails (the address gone meanwhile, say), on the wildcard as before.
  if (interfaceAddress) {
    try { return await answerInputPeer({ offer, iceServers, fastLan, quick, interfaceAddress, onMessage, onFiles, onOpen }) } catch { /* below */ }
  }
  return answerInputPeer({ offer, iceServers, fastLan, quick, onMessage, onFiles, onOpen })
}

async function answerInputPeer({ offer, iceServers, fastLan, quick, interfaceAddress, onMessage, onFiles, onOpen }) {
  let input = null
  const deliver = inputSequencer(onMessage)
  const servers = validateIceServers(iceServers || [])
  const pc = new RTCPeerConnection({ iceServers: servers, iceUseIpv4: true, iceUseIpv6: false,
    ...(fastLan ? { iceStunGatherTimeout: iceServers?.length ? 1 : 0.25 } : {}),
    ...(interfaceAddress ? { iceInterfaceAddresses: { udp4: interfaceAddress } } : {}),
    ...(process.env.DSH_DEVICE_ICE_ADDRESSES ? { iceAdditionalHostAddresses: process.env.DSH_DEVICE_ICE_ADDRESSES.split(',').map(s => s.trim()).filter(Boolean) } : {}) })
  pc.onDataChannel.subscribe(channel => {
    // "files": file transfer while the viewer controls this screen (file-transfer.js).
    if (channel.label === 'files') { onFiles?.(channel); return }
    // "moves": pointer moves, unordered and never sent again (a lost one is behind the next anyway).
    if (channel.label === 'moves') {
      channel.onMessage.subscribe(data => { const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8'); if (text.length <= 512) deliver(text, true) })
      return
    }
    if (channel.label !== 'input') return
    input = channel
    // Open: the viewer is told what it draws now (the pointer and its shape).
    if (channel.readyState === 'open') queueMicrotask(() => onOpen?.())
    else channel.stateChanged.subscribe(state => { if (state === 'open' && input === channel) onOpen?.() })
    // Input messages are small; clipboard pieces (clip-chunks.js) up to about 30 KB.
    channel.onMessage.subscribe(data => { const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8'); if (text.length <= 65_536) deliver(text) })
  })
  let description
  try {
    await pc.setRemoteDescription(offer); await pc.setLocalDescription(await pc.createAnswer())
    // werift binding an address it cannot use makes no candidate rather than failing.
    if (interfaceAddress && !/ typ host/.test(pc.localDescription?.sdp ?? '')) throw new Error(`no socket on ${interfaceAddress}`)
    // Off the LAN the answer carries this computer's STUN and TURN candidates too (sent once, no trickle).
    // `quick` (a viewer that falls back to a full gathering itself): once a server reflexive candidate is in.
    description = fastLan ? pc.localDescription : await gatheredDescription(pc, { iceServers: servers, timeoutMs: 3000, quick })
  } catch (error) { void pc.close(); throw error }
  // send: messages back to the viewer on the same channel (the pointer and its shape); false when not sent.
  const send = text => { try { if (input?.readyState === 'open') { input.send(text); return true } } catch { /* the channel is closing */ } return false }
  // moves: this computer takes pointer moves on a channel of their own (the viewer opens it only then).
  return { answer: { type: 'answer', sdp: description.sdp }, moves: true, ...(interfaceAddress ? { interfaceAddress } : {}), close: () => { void pc.close() }, send }
}
export function closeVideo() { for (const id of streams.keys()) stop(id); closeDesktopWorkers() }
