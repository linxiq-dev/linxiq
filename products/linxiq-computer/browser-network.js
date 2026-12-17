import { execFile } from 'node:child_process'
import { isIP } from 'node:net'

const failure = () => new Error('代理未通过连通性检查，浏览器未启动')

export function checkBrowserNetwork(input = {}) {
  const mode = input.mode ?? 'system'
  if (!['system', 'direct', 'proxy', 'pool'].includes(mode)) throw new Error('请选择跟随系统、直连、单条代理或代理池')
  if (mode === 'pool') {
    const country = typeof input.country === 'string' ? input.country.trim().toUpperCase() : ''
    if (country && !/^[A-Z]{2}$/.test(country)) throw new Error('代理池国家代码应为两位字母（如 JP、TW、US）')
    const bucket = typeof input.bucket === 'string' && ['residential', 'airport', 'custom'].includes(input.bucket) ? input.bucket : undefined
    const nodeId = typeof input.nodeId === 'string' && input.nodeId.trim() ? input.nodeId.trim().slice(0, 64) : undefined
    return {
      mode: 'pool',
      ...(country ? { country } : {}),
      ...(bucket ? { bucket } : {}),
      ...(nodeId ? { nodeId } : {}),
      ...(input.pinNode === true ? { pinNode: true } : {}),
      ...(input.pinNode === true && isIP(String(input.expectedExitIp ?? '')) ? { expectedExitIp: input.expectedExitIp } : {}),
      preferResidential: input.preferResidential !== false,
      preferIpv4: input.preferIpv4 !== false,
      sticky: input.sticky !== false,
    }
  }
  if (mode !== 'proxy') return { mode }
  let url
  try { url = new URL(input.url) } catch { throw new Error('请输入代理地址') }
  if (!['http:', 'socks5:'].includes(url.protocol) || url.username || url.password ||
    !url.hostname || url.search || url.hash || !['', '/'].includes(url.pathname)) throw new Error('代理地址只接受 http:// 或 socks5://，账号密码请放在保险箱')
  const secret = typeof input.secret === 'string' ? input.secret.trim() : ''
  if (secret.length > 64) throw new Error('保险箱条目名称过长')
  return { mode, url: `${url.protocol}//${url.host}`, ...(secret ? { secret } : {}) }
}

/**
 * Chrome's and Edge's name for it. The one with "force-" in front is the headless shell's alone: they start with it, say
 * nothing, and WebRTC tells pages the address the proxy hides (tests/browser-webrtc.test.mjs).
 */
const WEBRTC = '--webrtc-ip-handling-policy=disable_non_proxied_udp'

export function browserNetworkArgs(network = { mode: 'system' }) {
  switch (network.mode) {
    case 'direct': return ['--no-proxy-server', WEBRTC]
    case 'proxy': {
      const url = new URL(network.url)
      return [`--proxy-server=${network.url}`, WEBRTC, ...(url.protocol === 'socks5:' ?
        [`--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE ${url.hostname}`] : [])]
    }
    default: return []
  }
}

export function matchProxyChallenge(network, challenge) {
  if (network?.mode !== 'proxy' || !network.secret || !challenge) return false
  const url = new URL(network.url)
  const host = value => String(value).replace(/^\[|\]$/g, '').toLowerCase()
  return url.protocol === 'http:' && host(url.hostname) === host(challenge.host) && Number(challenge.port) === Number(url.port || 80)
}

function curlProbe(config, { call = execFile } = {}) {
  return new Promise((resolve, reject) => {
    const proc = call(process.platform === 'win32' ? 'curl.exe' : 'curl', ['--disable', '--config', '-'],
      { timeout: 10_000, maxBuffer: 8192, windowsHide: true }, (error, output) => error ? reject(failure()) : resolve(output))
    proc.stdin.on('error', () => {})
    proc.stdin.end(config)
  })
}

export async function probeBrowserProxy(network, address, { credentials, request = curlProbe } = {}) {
  try {
    const doubleQuote = (value) => {
      if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) throw failure()
      return JSON.stringify(value)
    }
    const config = ['silent', 'fail', 'connect-timeout = 5', 'max-time = 8', 'noproxy = ""',
      `proxy = ${doubleQuote(network.url.replace(/^socks5:/, 'socks5h:'))}`, `url = ${doubleQuote(new URL('/api/v1/network/source-ip', address).href)}`]
    if (network.secret) {
      const { username, password } = await credentials(network)
      if (username.includes(':')) throw failure()
      if (network.url.startsWith('http:')) config.push('proxy-anyauth')
      config.push(`proxy-user = ${doubleQuote(username + ':' + password)}`)
    }
    const { ip, country } = JSON.parse(await request(config.join('\n') + '\n'))
    if (!isIP(ip ?? '')) throw failure()
    const local = /^(::1$|127\.|::ffff:127\.)/i.test(ip)
    const region = local ? '本机' : typeof country === 'string' && /^[A-Z]{2}$/.test(country) && country !== 'ZZ' ?
      new Intl.DisplayNames(['zh-CN'], { type: 'region', fallback: 'none' }).of(country) : undefined
    return { ip, region }
  } catch { throw failure() }
}
