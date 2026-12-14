/** This computer's screen video: dsh-screen when installed, else the werift engine (loaded on first use). */
import { attachFilesChannel, attachScreenInput, closeScreenStreams, screenInputAddresses, screenInputOpened, openScreenStream, ownsScreenStream, screenEngineBinary, screenEngineFeatures, screenStreamExit, screenStreamInput, screenStreamOperation, warmScreenAddresses, warmScreenStandby } from './screen-engine.js'
import { CAPTURE_REFUSED, captureRefusedMessage, localProblems } from '../problems.js'
let media
async function implementation() { return media ||= import('./video.js') }
/**
 * Desktop video uses the native dsh-screen helper when it is installed (low-latency H.264 with
 * congestion control); devices without it use the werift engine.
 */
export const videoOperation = async (args, options) => {
  // Asked before the viewer offers: trickle ICE needs dsh-screen 0.5.0+ (werift supports it).
  // A viewer is about to open the screen: have a standby ready for the next one if there is none (warmScreenStandby), and
  // this computer's addresses looked up (warmScreenAddresses).
  if (args?.action === 'features') { const binary = (args.source ?? 'desktop') === 'desktop' && screenEngineBinary(); if (binary) { warmScreenStandby(binary); warmScreenAddresses() } return binary ? screenEngineFeatures(binary) : { trickle: true } }
  // The viewer's input connection for a dsh-screen stream (see openInputPeer).
  if (args?.action === 'input-open') {
    if (!args.id || !ownsScreenStream(args.id)) throw new Error('Live input needs a running dsh-screen stream')
    const { openInputPeer, inputInterfaceAddress } = await implementation()
    const binding = { id: args.id }
    // Off the LAN, on the interface this computer's streams gather on (not a proxy's TUN interface).
    const interfaceAddress = inputInterfaceAddress(await screenInputAddresses(args.iceServers).catch(() => []), args.fastLan === true)
    const peer = await openInputPeer({ offer: args.offer, iceServers: args.iceServers, fastLan: args.fastLan === true, quick: args.gather === 'quick', interfaceAddress, onMessage: text => screenStreamInput(binding.id, text),
      onFiles: channel => attachFilesChannel(binding, channel), onOpen: () => { if (binding.id) screenInputOpened(binding.id) } })
    Object.assign(binding, { close: peer.close, send: peer.send })
    if (!attachScreenInput(args.id, binding)) { peer.close(); throw new Error('Video session expired') }
    return { answer: peer.answer, ...(peer.moves ? { moves: true } : {}) }
  }
  if (args?.id && ownsScreenStream(args.id)) return screenStreamOperation(args)
  const exit = args?.id && args.action !== 'close' && screenStreamExit(args.id)
  if (exit) throw new Error(`dsh-screen 推流已停止：${exit.reason}`)
  if (args?.action === 'open' && (args.source ?? 'desktop') === 'desktop' && screenEngineBinary()) {
    // A helper that cannot start (no GStreamer runtime, missing plugins) falls back to werift.
    try {
      const opened = await openScreenStream(args)
      if (process.platform === 'darwin') localProblems.captureWorked()
      return opened
    } catch (error) {
      // A service install's screen is moving to another session (or nobody is there): the viewer tries again; the
      // werift engine would run as the person and could not follow the screen.
      if (error?.code === 'NO_SESSION') throw error
      // macOS has no werift capture: say why (without Screen Recording the capture is 0×0).
      // The system refused the capture (Screen Recording, TCC): the viewer and the tray say so (problems.js).
      if (process.platform === 'darwin' && (CAPTURE_REFUSED.test(error.message) || /scaled size|not-negotiated|negotiation/i.test(error.message))) {
        localProblems.captureRefused()
        throw Object.assign(new Error(captureRefusedMessage()), { code: 'SCREEN_RECORDING_DENIED' })
      }
      if (process.platform === 'darwin') throw new Error(`dsh-screen：${error.message}`)
      process.emitWarning(`dsh-screen unavailable, using the werift engine: ${error.message}`)
    }
  }
  return (await implementation()).videoOperation(args, options)
}
export const closeVideo = () => { closeScreenStreams(); if (media) void media.then(m => m.closeVideo()).catch(() => {}) }
