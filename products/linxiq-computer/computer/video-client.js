/** This computer's screen video: dsh-screen when installed, else the werift engine (loaded on first use). */
import { attachFilesChannel, attachInputSender, attachToScreenStream, closeScreenStreams, openScreenStream, ownsScreenStream, screenEngineBinary, screenEngineFeatures, screenStreamExit, screenStreamInput, screenStreamOperation } from './screen-engine.js'
let media
async function implementation() { return media ||= import('./video.js') }
/**
 * Desktop video uses the native dsh-screen helper when it is installed (low-latency H.264 with
 * congestion control); devices without it use the werift engine.
 */
export const videoOperation = async (args, options) => {
  // Asked before the viewer offers: trickle ICE needs dsh-screen 0.5.0+ (werift supports it).
  if (args?.action === 'features') { const binary = (args.source ?? 'desktop') === 'desktop' && screenEngineBinary(); return binary ? screenEngineFeatures(binary) : { trickle: true } }
  // The viewer's input connection for a dsh-screen stream (see openInputPeer).
  if (args?.action === 'input-open') {
    if (!args.id || !ownsScreenStream(args.id)) throw new Error('Live input needs a running dsh-screen stream')
    const { openInputPeer } = await implementation()
    const peer = await openInputPeer({ offer: args.offer, iceServers: args.iceServers, onMessage: text => screenStreamInput(args.id, text), onFiles: channel => attachFilesChannel(args.id, channel) })
    attachToScreenStream(args.id, peer.close)
    attachInputSender(args.id, peer.send)
    return { answer: peer.answer }
  }
  if (args?.id && ownsScreenStream(args.id)) return screenStreamOperation(args)
  const exit = args?.id && args.action !== 'close' && screenStreamExit(args.id)
  if (exit) throw new Error(`dsh-screen 推流已停止：${exit.reason}`)
  if (args?.action === 'open' && (args.source ?? 'desktop') === 'desktop' && screenEngineBinary()) {
    // A helper that cannot start (no GStreamer runtime, missing plugins) falls back to werift.
    try { return await openScreenStream(args) }
    catch (error) {
      // A service install's screen is moving to another session (or nobody is there): the viewer tries again; the
      // werift engine would run as the person and could not follow the screen.
      if (error?.code === 'NO_SESSION') throw error
      // macOS has no werift capture: say why (without Screen Recording the capture is 0×0).
      if (process.platform === 'darwin') throw new Error(/scaled size|not-negotiated|negotiation/i.test(error.message) ? '这台 Mac 还没有允许 linxiq 录制屏幕：系统设置 → 隐私与安全性 → 屏幕录制，打开 linxiq' : `dsh-screen：${error.message}`)
      process.emitWarning(`dsh-screen unavailable, using the werift engine: ${error.message}`)
    }
  }
  return (await implementation()).videoOperation(args, options)
}
export const closeVideo = () => { closeScreenStreams(); if (media) void media.then(m => m.closeVideo()).catch(() => {}) }
