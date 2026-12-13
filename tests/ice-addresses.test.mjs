import assert from 'node:assert/strict'
import test from 'node:test'
import { createIceAddresses } from '../products/linxiq-computer/ice-addresses.js'

const nic = (address, netmask, mac, internal = false) => [{ address, netmask, mac, family: 'IPv4', internal }]
// TOWER-PC as it is: a wired LAN, Wi-Fi on the same LAN, Hyper-V, VMware and two tunnels named by their own apps.
const windows = {
  Tailscale: nic('100.74.113.25', '255.255.255.255', '00:00:00:00:00:00'),
  NodeBabyLink: nic('10.222.222.1', '255.255.255.255', '00:00:00:00:00:00'),
  'vEthernet (Default Switch)': nic('172.28.112.1', '255.255.240.0', '00:15:5d:bc:00:ad'),
  'VMware Network Adapter VMnet1': nic('192.168.163.1', '255.255.255.0', '00:50:56:c0:00:01'),
  以太网: nic('192.168.1.91', '255.255.255.0', '04:42:1a:d2:ef:b2'),
  WLAN: nic('192.168.1.92', '255.255.255.0', '34:6f:24:11:ad:01'),
  办公室: nic('10.8.0.20', '255.255.0.0', '34:6f:24:11:ad:02'),
  'Loopback Pseudo-Interface 1': nic('127.0.0.1', '255.0.0.0', '00:00:00:00:00:00', true),
}
const iceServers = [{ urls: ['stun:203.0.113.1:3478', 'turn:203.0.113.1:3478?transport=udp'] }]

test('Windows: tunnels and virtual adapters are left out, whatever they are called, and one address per subnet', async () => {
  const asked = []
  const route = async targets => { asked.push(...targets); return targets.map(target => target.includes('203.0.113.1') ? '10.222.222.1' : '192.168.1.92') }
  const addresses = createIceAddresses({ detectHostIpv4Candidates: () => assert.fail('not on Windows'), detectRouteHostIpv4Candidates: route, interfaces: () => windows, platform: 'win32' })
  // The tunnel that reaches the ICE servers is not used; of the LAN, the adapter the system routes it through.
  assert.deepEqual(await addresses(iceServers), ['192.168.1.92', '10.8.0.20'])
  assert.deepEqual(asked, ['udp://203.0.113.1:3478', 'udp://192.168.1.1:9'])
})

test('the address that reaches the ICE servers is first and wins its subnet', async () => {
  const route = async targets => targets.map(target => target.includes('203.0.113.1') ? '192.168.1.91' : assert.fail('no probe needed'))
  const addresses = createIceAddresses({ detectHostIpv4Candidates: () => [], detectRouteHostIpv4Candidates: route, interfaces: () => windows, platform: 'win32' })
  assert.deepEqual(await addresses(iceServers), ['192.168.1.91', '10.8.0.20'])
})

test('macOS: the physical interfaces the runtime ranks, one per subnet, not the proxy TUN that reaches the servers', async () => {
  const mac = { en8: nic('192.168.1.114', '255.255.255.0', 'aa:bb:cc:00:00:01'), en0: nic('192.168.1.161', '255.255.255.0', 'aa:bb:cc:00:00:02'),
    utun6: nic('198.18.0.1', '255.255.255.0', '00:00:00:00:00:00') }
  let preferred
  const host = (interfaces, routed) => { preferred = routed; return ['192.168.1.161', '192.168.1.114'] }
  const route = async targets => targets.map(target => target.includes('203.0.113.1') ? '198.18.0.1' : '192.168.1.114')
  const addresses = createIceAddresses({ detectHostIpv4Candidates: host, detectRouteHostIpv4Candidates: route, interfaces: () => mac, platform: 'darwin' })
  assert.deepEqual(await addresses(iceServers), ['192.168.1.114'])
  assert.deepEqual(preferred, [])
  // No ICE servers and no route: the ranked list, still one per subnet.
  const offline = createIceAddresses({ detectHostIpv4Candidates: host, detectRouteHostIpv4Candidates: async () => [], interfaces: () => mac, platform: 'darwin' })
  assert.deepEqual(await offline(), ['192.168.1.161'])
})
