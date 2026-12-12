import { networkInterfaces } from 'node:os'

// The IPv4 addresses this computer's video gathers ICE candidates on, both ways: the remote desktop window's
// (viewer.js initMessage) and this computer's screen (dsh-screen). Every interface paired with the remote ones is
// checked in turn, one per libnice tick, so a tunnel listed before the LAN delays the picture.
//
// The address that reaches the ICE servers comes first (not a proxy's TUN, 198.18.0.0/15), then the other physical
// interfaces. Windows names interfaces by locale: there the private addresses of adapters with a hardware address and a
// subnet are kept (tunnels such as Tailscale or another Wintun VPN have neither, whatever they are called), not those
// named as virtual (Hyper-V, WSL, VMware). One address per subnet: wired and Wi-Fi on the same LAN reach the same
// computers, and the pair ICE nominates first need not be the one the system routes through. None found: every
// interface, as before.
export const VIRTUAL_WINDOWS_ADAPTER = /vEthernet|Hyper-V|WSL|VMware|VirtualBox|Docker|Loopback|Tailscale|ZeroTier|WireGuard|OpenVPN|TAP-|Wintun|Clash|Mihomo|Npcap|Bluetooth|蓝牙/i
const PRIVATE_IPV4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/
const PROXY_TUN = /^198\.1[89]\./

export function createIceAddresses({ detectHostIpv4Candidates, detectRouteHostIpv4Candidates, interfaces: listInterfaces = networkInterfaces, platform = process.platform }) {
  return async function iceAddresses(iceServers = []) {
    const targets = (Array.isArray(iceServers) ? iceServers : []).flatMap(server => [server?.urls].flat()).filter(url => typeof url === 'string')
      .map(url => /^(?:stun|turns?):([^:?[\]]+):(\d+)/.exec(url)).filter(Boolean).map(([, host, port]) => `udp://${host}:${port}`)
    const routed = (await detectRouteHostIpv4Candidates([...new Set(targets)].slice(0, 2), 200)).filter(ip => !PROXY_TUN.test(ip))
    const interfaces = listInterfaces()
    let addresses
    if (platform !== 'win32') addresses = detectHostIpv4Candidates(interfaces, routed)
    else {
      const all = Object.entries(interfaces).flatMap(([name, list]) => (list ?? []).map(address => ({ ...address, name })))
        .filter(address => !address.internal && (address.family === 'IPv4' || address.family === 4))
      const physical = address => !VIRTUAL_WINDOWS_ADAPTER.test(address.name) && address.mac !== '00:00:00:00:00:00' && address.netmask !== '255.255.255.255'
      const virtual = new Set(all.filter(address => !physical(address)).map(address => address.address))
      addresses = [...routed.filter(ip => !virtual.has(ip)).slice(0, 1), ...all.filter(address => physical(address) && PRIVATE_IPV4.test(address.address)).map(address => address.address)]
    }
    return (await onePerSubnet([...new Set(addresses)], interfaces, routed, detectRouteHostIpv4Candidates)).slice(0, 3)
  }
}

const toInt = ip => ip.split('.').reduce((value, part) => value * 256 + Number(part), 0)
const toIp = value => [24, 16, 8, 0].map(shift => Math.floor(value / 2 ** shift) % 256).join('.')

// Of addresses on one subnet: the one that reaches the ICE servers, else the one the system routes the subnet through
// (asked with an unconnected UDP socket: no packet is sent), else the first.
async function onePerSubnet(addresses, interfaces, preferred, detectRouteHostIpv4Candidates) {
  const masks = new Map(Object.values(interfaces).flat().filter(address => address && (address.family === 'IPv4' || address.family === 4))
    .map(address => [address.address, address.netmask]))
  const groups = new Map()
  for (const ip of addresses) {
    const mask = masks.get(ip)
    const size = mask ? 2 ** 32 - toInt(mask) : 1
    const key = size > 1 ? `${toInt(ip) - toInt(ip) % size}/${size}` : ip
    groups.set(key, [...groups.get(key) ?? [], ip])
  }
  const chosen = await Promise.all([...groups].map(async ([key, group]) => {
    if (group.length === 1) return group[0]
    const routedHere = preferred.find(ip => group.includes(ip))
    if (routedHere) return routedHere
    const [network, size] = key.split('/').map(Number)
    let probe = network + 1
    while (probe < network + size - 1 && masks.has(toIp(probe))) probe++
    const [routedTo] = await detectRouteHostIpv4Candidates([`udp://${toIp(probe)}:9`], 100).catch(() => [])
    return group.includes(routedTo) ? routedTo : group[0]
  }))
  return addresses.filter(ip => chosen.includes(ip))
}

/**
 * The interface address the input connection's sockets are bound to, off the LAN (an IPv4 address of this computer's
 * own interfaces, ice-addresses.js), else none. werift's sockets are on the wildcard address by default: their STUN and
 * TURN requests then follow the default route, and behind a proxy's TUN interface (Clash, Surge, MacPacket: 198.18.x)
 * they got no answer, so the input connection had only host candidates and waited its whole gathering (3 s). Bound to
 * the interface, the server reflexive candidate came in 39 ms.
 */
export function inputInterfaceAddress(addresses, lan) {
  if (lan) return undefined
  return (Array.isArray(addresses) ? addresses : []).find(address => typeof address === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(address))
}
