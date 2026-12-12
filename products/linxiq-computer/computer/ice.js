/** Validate WebRTC signaling configuration shared by the controller and target driver. */
export function validateIceServers(servers) {
  if (!Array.isArray(servers) || servers.length > 8) throw new Error('Use at most 8 ICE servers')
  return servers.map(server => {
    const urls = typeof server?.urls === 'string' ? [server.urls] : server?.urls
    if (!Array.isArray(urls) || !urls.length || urls.length > 8 || urls.some(url => typeof url !== 'string' || url.length > 2048 || !/^(stun|stuns|turn|turns):[^\s@]+$/i.test(url))) throw new Error('Use valid stun:, stuns:, turn: or turns: addresses without embedded credentials')
    if (server.username !== undefined && (typeof server.username !== 'string' || server.username.length > 512) || server.credential !== undefined && (typeof server.credential !== 'string' || server.credential.length > 2048)) throw new Error('Invalid ICE credentials')
    return { urls, ...(server.username ? { username: server.username } : {}), ...(server.credential ? { credential: server.credential } : {}) }
  })
}

/**
 * A werift offer or answer with the candidates the other computer can reach. werift (patches/werift@0.26.0.patch)
 * settles setLocalDescription once the host candidates are out and gathers the server reflexive (STUN) and relay
 * (TURN) ones after; its localDescription takes them as they come. A channel that sends one description and no
 * candidates after it (the screen's input channel) waits here until it carries a candidate of each kind its servers
 * give (srflx for STUN, relay for TURN) or the gathering ends, at most `timeoutMs`: off the LAN the host candidates are
 * private addresses the other computer cannot reach, and the TURN relay refuses them. Without servers it does not wait
 * (werift still ends that gathering only after its 5 s STUN timeout). `quick`: once a server reflexive candidate is in,
 * the relay one has `graceMs` more and the description goes without it after that (a TURN allocation that is slow or
 * fails held it the whole `timeoutMs`); a network without STUN answers still waits for the relay.
 */
export async function gatheredDescription(pc, { iceServers = [], timeoutMs = 3000, quick = false, graceMs = 300 } = {}) {
  const urls = iceServers.flatMap(server => Array.isArray(server?.urls) ? server.urls : [server?.urls]).filter(url => typeof url === 'string')
  const wanted = [...new Set(urls.flatMap(url => /^stuns?:/i.test(url) ? ['srflx'] : /^turns?:/i.test(url) ? ['relay'] : []))]
  const has = type => new RegExp(`^a=candidate:.* typ ${type}(?: |\\r?$)`, 'm').test(pc.localDescription?.sdp ?? '')
  let reflexiveAt
  const reflexive = () => quick && wanted.includes('srflx') && has('srflx') && Date.now() - (reflexiveAt ??= Date.now()) >= graceMs
  // A relay candidate reaches the other computer whatever its network: with one in, a quick description goes.
  const ready = () => pc.iceGatheringState === 'complete' || wanted.every(has) || (quick && has('relay')) || reflexive()
  for (const until = Date.now() + timeoutMs; !ready() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 20))
  return pc.localDescription
}
