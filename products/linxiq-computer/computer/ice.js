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
