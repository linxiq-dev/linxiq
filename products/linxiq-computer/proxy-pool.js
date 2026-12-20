/**
 * Account-wide proxy pool (账号级代理池底座): stores proxy sources (Clash YAML subscriptions, Base64/plain
 * multi-protocol URIs, residential sticky-session templates, custom nodes) inside the account's end-to-end
 * encrypted AccountVault (`proxy-pool` item) with a local 0o600 fallback when the vault is not open.
 *
 * Agents never see upstream URLs, subscription tokens, or proxy passwords — only sanitized node metadata
 * (id, name, bucket, country, city, timezone, lang, ipRisk, status, exitIp) and local loopback leases via
 * mihomo-gateway.js.
 */
import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from '../../core/sdk/write-file-atomic.js'

export const VAULT_ITEM = 'proxy-pool'
export const VALID_BUCKETS = Object.freeze(['residential', 'airport', 'custom'])
export const VALID_SOURCE_KINDS = Object.freeze(['subscription', 'uri-list', 'sticky-template'])
export const SUPPORTED_CLASH_TYPES = new Set([
  'ss', 'ssr', 'vmess', 'vless', 'trojan', 'hysteria', 'hysteria2', 'tuic',
  'socks5', 'http', 'snell', 'wireguard', 'anytls', 'mieru', 'ssh',
])

const SESSION_TOKEN_RE = /((?:lsid|sessid|session|sid)[-_:=])([A-Za-z0-9]{4,32})/i
const NODE_IDC_RE = /(?:\bIDC\b|\bBGP\b|\bVPS\b|机房|数据中心)/i

const RESIDENTIAL_ISP_KEYWORDS = [
  'residential', 'mass internet', 'hong kong telecommunications', 'hkt', 'pccw', 'netvigator',
  'hong kong cable', 'hkbn', 'smartone', 'csl', 'three hk', 'hgc',
  'chunghwa telecom', 'hinet', 'taiwan mobile', 'fareastone', 'kbro',
  'singtel', 'starhub', 'myrepublic', 'viewqwest', 'southeast asia telecom',
  'ntt', 'softbank', 'kddi', 'jcom', 'biglobe', 'nifty', 'sonet', 'ocn', 'optage', 'chubu',
  'sk broadband', 'kt corp', 'lg uplus',
  'comcast', 'xfinity', 'verizon', 'at&t', 'charter', 'spectrum', 'cox', 't-mobile',
  'bell canada', 'rogers', 'telus', 'telstra', 'optus', 'bt ', 'virgin media', 'sky uk',
  'deutsche telekom', 'vodafone', 'orange', 'free sas', 'sfr', 'kpn', 'ziggo',
  'broadband', 'telecom', 'communications', 'mobile', 'cellular', 'ftth', 'cable television',
]

const DATACENTER_KEYWORDS = [
  'gthost', 'digitalocean', 'amazon', 'aws', 'google', 'cloudflare', 'hetzner',
  'ovh', 'vultr', 'linode', 'akamai', 'choopa', 'alibaba', 'aliyun', 'tencent',
  'oracle', 'microsoft', 'azure', 'm247', 'datacamp', 'leaseweb', 'contabo',
  'netcup', 'quadranet', 'psychz', 'cogent', 'server', 'hosting', 'cloud', 'vps', 'datacenter',
  'gaofeng', 'fdcservers', 'teraswitch', 'constant company', 'airrabbit', 'aiyun',
  'brainstorm', 'dattatec', 'cdn77', 'zenlayer', 'packethub', 'melbikomas',
  'racknerd', 'colocrossing', 'multacom', 'sharktech', 'tzulo', 'it7', 'bandwagon',
]

export const COUNTRY_LOCALES = Object.freeze({
  JP: { timezone: 'Asia/Tokyo', lang: 'ja-JP', acceptLanguage: 'ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7' },
  HK: { timezone: 'Asia/Hong_Kong', lang: 'zh-HK', acceptLanguage: 'zh-HK,zh-TW;q=0.9,en-HK;q=0.8,en;q=0.7' },
  TW: { timezone: 'Asia/Taipei', lang: 'zh-TW', acceptLanguage: 'zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7' },
  SG: { timezone: 'Asia/Singapore', lang: 'en-SG', acceptLanguage: 'en-SG,en;q=0.9,zh-SG;q=0.8' },
  US: { timezone: 'America/Los_Angeles', lang: 'en-US', acceptLanguage: 'en-US,en;q=0.9' },
  GB: { timezone: 'Europe/London', lang: 'en-GB', acceptLanguage: 'en-GB,en;q=0.9,en-US;q=0.8' },
  CA: { timezone: 'America/Toronto', lang: 'en-CA', acceptLanguage: 'en-CA,en;q=0.9,fr-CA;q=0.8' },
  AU: { timezone: 'Australia/Sydney', lang: 'en-AU', acceptLanguage: 'en-AU,en;q=0.9' },
  KR: { timezone: 'Asia/Seoul', lang: 'ko-KR', acceptLanguage: 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7' },
  DE: { timezone: 'Europe/Berlin', lang: 'de-DE', acceptLanguage: 'de-DE,de;q=0.9,en;q=0.8' },
  FR: { timezone: 'Europe/Paris', lang: 'fr-FR', acceptLanguage: 'fr-FR,fr;q=0.9,en;q=0.8' },
  NL: { timezone: 'Europe/Amsterdam', lang: 'nl-NL', acceptLanguage: 'nl-NL,nl;q=0.9,en;q=0.8' },
  ES: { timezone: 'Europe/Madrid', lang: 'es-ES', acceptLanguage: 'es-ES,es;q=0.9,en;q=0.8' },
  IT: { timezone: 'Europe/Rome', lang: 'it-IT', acceptLanguage: 'it-IT,it;q=0.9,en;q=0.8' },
  BR: { timezone: 'America/Sao_Paulo', lang: 'pt-BR', acceptLanguage: 'pt-BR,pt;q=0.9,en;q=0.8' },
  IN: { timezone: 'Asia/Kolkata', lang: 'en-IN', acceptLanguage: 'en-IN,en;q=0.9' },
})

const NAME_COUNTRY_HINTS = [
  ['HK', ['🇭🇰', '香港', 'HONG KONG', 'HONGKONG', '-HK-', '_HK_', ' HK ']],
  ['TW', ['🇹🇼', '台湾', '台灣', 'TAIWAN', 'HINET', '-TW-', '_TW_', ' TW ']],
  ['JP', ['🇯🇵', '日本', 'JAPAN', 'TOKYO', 'OSAKA', '-JP-', '_JP_', ' JP ']],
  ['SG', ['🇸🇬', '新加坡', '狮城', 'SINGAPORE', '-SG-', '_SG_', ' SG ']],
  ['US', ['🇺🇸', '美国', '美國', 'UNITED STATES', '-US-', '_US_', ' US ']],
  ['GB', ['🇬🇧', '英国', '英國', 'LONDON', '-GB-', '-UK-', ' UK ']],
  ['CA', ['🇨🇦', '加拿大', 'CANADA', '-CA-']],
  ['AU', ['🇦🇺', '澳大利亚', '澳洲', 'AUSTRALIA', '-AU-']],
  ['KR', ['🇰🇷', '韩国', '韓國', 'KOREA', '-KR-']],
  ['NL', ['🇳🇱', '荷兰', '荷蘭', 'NETHERLANDS', '-NL-']],
  ['DE', ['🇩🇪', '德国', '德國', 'GERMANY', '-DE-']],
  ['FR', ['🇫🇷', '法国', '法國', 'FRANCE', '-FR-']],
]

const invalid = (message, code = 'INVALID_ARGUMENT') => Object.assign(new Error(message), { code })

export function localeForCountry(country) {
  const code = String(country ?? '').trim().toUpperCase()
  if (Object.hasOwn(COUNTRY_LOCALES, code)) return { country: code, ...COUNTRY_LOCALES[code] }
  return { country: code || 'US', ...COUNTRY_LOCALES.US }
}

export function inferCountryFromName(name) {
  const raw = String(name ?? '')
  const up = ` ${raw.toUpperCase()} `
  for (const [code, tokens] of NAME_COUNTRY_HINTS) {
    if (tokens.some(token => raw.includes(token) || up.includes(token))) return code
  }
  return ''
}

export function classifyIpRisk(isp = '', nodeName = '') {
  if (nodeName && NODE_IDC_RE.test(nodeName)) return 'datacenter'
  const low = String(isp ?? '').toLowerCase()
  if (!low) return 'unknown'
  if (DATACENTER_KEYWORDS.some(kw => low.includes(kw))) return 'datacenter'
  if (RESIDENTIAL_ISP_KEYWORDS.some(kw => low.includes(kw))) return 'residential'
  return 'unknown'
}

export function hasStickyPlaceholder(proxyUrl) {
  const value = String(proxyUrl ?? '')
  return value.includes('{session}') || value.includes('{rand}') || value.includes('{rand8}') || SESSION_TOKEN_RE.test(value)
}

export function instantiateStickyProxy(proxyUrl, { dynamic = false, sessionKey = '' } = {}) {
  let out = String(proxyUrl ?? '').trim()
  if (!out) return ''
  const key = String(sessionKey ?? '').trim()
  const hex = len => key
    ? createHash('sha256').update(`${key}:${len}`).digest('hex').slice(0, len)
    : randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len)
  const digits = len => {
    const src = key ? createHash('sha256').update(`${key}:d:${len}`).digest() : randomBytes(len)
    return Array.from({ length: len }, (_, i) => String(src[i % src.length] % 10)).join('')
  }
  let replaced = false
  if (out.includes('{session}')) { out = out.replaceAll('{session}', hex(12)); replaced = true }
  if (out.includes('{rand}')) { out = out.replaceAll('{rand}', hex(8)); replaced = true }
  if (out.includes('{rand8}')) { out = out.replaceAll('{rand8}', digits(8)); replaced = true }
  if (replaced || !dynamic) return out
  return out.replace(SESSION_TOKEN_RE, (_all, prefix, oldToken) => {
    const fresh = /^\d+$/.test(oldToken) ? digits(oldToken.length) : hex(oldToken.length)
    return `${prefix}${fresh}`
  })
}

export function maskProxyUrl(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  // Subscription paths and query strings frequently contain bearer credentials.
  try {
    const url = new URL(raw)
    return url.host && /^(?:https?|socks5h?):$/.test(url.protocol) ? url.protocol + '//' + url.host : '地址已隐藏'
  } catch { return '地址已隐藏' }
}

function decodeBase64Utf8(text) {
  const clean = String(text ?? '').trim().replaceAll('-', '+').replaceAll('_', '/')
  const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4)
  return Buffer.from(padded, 'base64').toString('utf8')
}

export function normalizeProxyLine(raw) {
  const line = String(raw ?? '').trim()
  if (!line || line.startsWith('#')) return ''
  if (line.includes('://')) return line
  if (line.includes('@')) return `http://${line}`
  const parts = line.split(':')
  if (parts.length === 2 && /^\d+$/.test(parts[1].trim())) return `http://${parts[0].trim()}:${parts[1].trim()}`
  if (parts.length >= 4 && /^\d+$/.test(parts[1].trim())) {
    const host = parts[0].trim(), port = parts[1].trim(), user = parts[2].trim(), pass = parts.slice(3).join(':').trim()
    return `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`
  }
  return ''
}

export function sanitizeClashNode(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const type = String(raw.type ?? '').trim().toLowerCase()
  const server = String(raw.server ?? '').trim()
  const port = Number.parseInt(String(raw.port ?? ''), 10)
  if (!SUPPORTED_CLASH_TYPES.has(type) || !server || !(port > 0 && port <= 65535)) return null
  return { ...raw, type, server, port, name: String(raw.name || `${type}-${server}:${port}`).trim() }
}

/** Convert vless/vmess/trojan/ss/hy2/socks5/http URI into a Mihomo proxy dict. */
export function parseProxyUriToClash(rawUri) {
  const line = normalizeProxyLine(rawUri) || String(rawUri ?? '').trim()
  if (!line || !line.includes('://')) return null
  const scheme = line.split('://', 1)[0].toLowerCase()
  try {
    if (scheme === 'vmess') {
      const info = JSON.parse(decodeBase64Utf8(line.slice(8)))
      const server = String(info.add ?? '').trim()
      const port = Number.parseInt(String(info.port ?? ''), 10)
      const uuid = String(info.id ?? '').trim()
      if (!server || !port || !uuid) return null
      const node = {
        name: String(info.ps || `vmess-${server}:${port}`).trim(),
        type: 'vmess', server, port, uuid,
        alterId: Number.parseInt(String(info.aid ?? 0), 10) || 0,
        cipher: String(info.scy || 'auto'),
        tls: ['tls', '1', 'true'].includes(String(info.tls ?? '').toLowerCase()),
        'skip-cert-verify': true,
      }
      if (info.sni) node.servername = String(info.sni)
      const net = String(info.net || 'tcp').toLowerCase()
      if (net && net !== 'tcp') {
        node.network = net
        if (net === 'ws') node['ws-opts'] = { path: String(info.path || '/'), ...(info.host ? { headers: { Host: String(info.host) } } : {}) }
        else if (net === 'grpc' && info.path) node['grpc-opts'] = { 'grpc-service-name': String(info.path) }
      }
      return sanitizeClashNode(node)
    }

    if (scheme === 'ss') {
      const hashIdx = line.indexOf('#')
      const name = hashIdx >= 0 ? decodeURIComponent(line.slice(hashIdx + 1)).trim() : ''
      const body = (hashIdx >= 0 ? line.slice(5, hashIdx) : line.slice(5)).split('?', 1)[0]
      if (!body.includes('@')) {
        const decoded = decodeBase64Utf8(body)
        const at = decoded.lastIndexOf('@')
        if (at < 0) return null
        const cred = decoded.slice(0, at), addr = decoded.slice(at + 1)
        const colon = cred.indexOf(':'), pColon = addr.lastIndexOf(':')
        if (colon < 0 || pColon < 0) return null
        return sanitizeClashNode({
          name: name || `ss-${addr}`,
          type: 'ss', server: addr.slice(0, pColon).replace(/^\[|\]$/g, ''), port: Number.parseInt(addr.slice(pColon + 1), 10),
          cipher: cred.slice(0, colon), password: cred.slice(colon + 1),
        })
      }
    }

    const url = new URL(line)
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const port = Number.parseInt(url.port || (scheme === 'https' ? '443' : scheme === 'http' ? '80' : ''), 10)
    const name = decodeURIComponent(url.hash.replace(/^#/, '')).trim()
    if (!host || !(port > 0 && port <= 65535)) return null
    const q = key => url.searchParams.get(key) || ''

    if (scheme === 'ss') {
      const user = decodeURIComponent(url.username || '')
      let cipher, password
      if (url.password) { cipher = user; password = decodeURIComponent(url.password) }
      else {
        const dec = decodeBase64Utf8(user), idx = dec.indexOf(':')
        if (idx < 0) return null
        cipher = dec.slice(0, idx); password = dec.slice(idx + 1)
      }
      return sanitizeClashNode({ name: name || `ss-${host}:${port}`, type: 'ss', server: host, port, cipher, password })
    }

    if (scheme === 'trojan') {
      const password = decodeURIComponent(url.username || '')
      if (!password) return null
      const node = { name: name || `trojan-${host}:${port}`, type: 'trojan', server: host, port, password, sni: q('sni') || q('peer') || host, 'skip-cert-verify': true }
      if (q('type') === 'ws') node['ws-opts'] = { path: q('path') || '/', ...(q('host') ? { headers: { Host: q('host') } } : {}) }
      if (q('type') === 'ws') node.network = 'ws'
      else if (q('type') === 'grpc' && q('serviceName')) { node.network = 'grpc'; node['grpc-opts'] = { 'grpc-service-name': q('serviceName') } }
      return sanitizeClashNode(node)
    }

    if (scheme === 'vless') {
      const uuid = decodeURIComponent(url.username || '')
      if (!uuid) return null
      const sec = q('security').toLowerCase()
      const node = { name: name || `vless-${host}:${port}`, type: 'vless', server: host, port, uuid, tls: sec === 'tls' || sec === 'reality', 'skip-cert-verify': true, udp: true }
      if (q('sni')) node.servername = q('sni')
      if (q('flow')) node.flow = q('flow')
      if (q('fp')) node['client-fingerprint'] = q('fp')
      if (sec === 'reality') {
        const ro = {}
        if (q('pbk')) ro['public-key'] = q('pbk')
        if (q('sid')) ro['short-id'] = q('sid')
        if (Object.keys(ro).length) node['reality-opts'] = ro
      }
      const net = (q('type') || 'tcp').toLowerCase()
      if (net && net !== 'tcp') {
        node.network = net
        if (net === 'ws') node['ws-opts'] = { path: q('path') || '/', ...(q('host') ? { headers: { Host: q('host') } } : {}) }
        else if (net === 'grpc' && q('serviceName')) node['grpc-opts'] = { 'grpc-service-name': q('serviceName') }
      }
      return sanitizeClashNode(node)
    }

    if (scheme === 'hysteria2' || scheme === 'hy2') {
      const password = decodeURIComponent(url.username || '')
      if (!password) return null
      return sanitizeClashNode({ name: name || `hy2-${host}:${port}`, type: 'hysteria2', server: host, port, password, 'skip-cert-verify': true, ...(q('sni') ? { sni: q('sni') } : {}) })
    }

    if (['socks5', 'socks5h', 'http', 'https'].includes(scheme)) {
      const type = scheme.startsWith('socks5') ? 'socks5' : 'http'
      const node = { name: name || `${type}-${host}:${port}`, type, server: host, port }
      if (url.username) node.username = decodeURIComponent(url.username)
      if (url.password) node.password = decodeURIComponent(url.password)
      if (scheme === 'https') { node.tls = true; node['skip-cert-verify'] = true }
      return sanitizeClashNode(node)
    }
  } catch { return null }
  return null
}

/** Parse YAML scalar token (quoted string, number, boolean, null, or bare string). */
function parseYamlScalar(raw) {
  const s = String(raw ?? '').trim()
  if (s === '' || s === '~' || s === 'null') return null
  if (s === 'true') return true
  if (s === 'false') return false
  if (/^-?\d+$/.test(s)) return Number.parseInt(s, 10)
  if (/^-?\d+\.\d+$/.test(s)) return Number.parseFloat(s)
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    if (s.startsWith('"')) { try { return JSON.parse(s) } catch { return s.slice(1, -1) } }
    return s.slice(1, -1).replaceAll("''", "'")
  }
  return s
}

/** Split top-level comma-separated pairs inside a YAML flow mapping `{ a: 1, b: { c: 2 } }`. */
function parseFlowMap(text) {
  const inner = text.trim().replace(/^\{/, '').replace(/\}$/, '')
  const out = {}
  let depth = 0, quote = '', buf = ''
  const flush = () => {
    const part = buf.trim()
    buf = ''
    if (!part) return
    let q = '', d = 0, colon = -1
    for (let i = 0; i < part.length; i++) {
      const ch = part[i]
      if (q) { if (ch === q && part[i - 1] !== '\\') q = '' }
      else if (ch === '"' || ch === "'") q = ch
      else if (ch === '{' || ch === '[') d++
      else if (ch === '}' || ch === ']') d--
      else if (ch === ':' && d === 0) { colon = i; break }
    }
    if (colon < 0) return
    const key = String(parseYamlScalar(part.slice(0, colon))).trim()
    const valStr = part.slice(colon + 1).trim()
    if (!key) return
    if (valStr.startsWith('{') && valStr.endsWith('}')) out[key] = parseFlowMap(valStr)
    else if (valStr.startsWith('[') && valStr.endsWith(']')) {
      const items = valStr.slice(1, -1).split(',').map(v => parseYamlScalar(v)).filter(v => v !== null && v !== '')
      out[key] = items
    } else out[key] = parseYamlScalar(valStr)
  }
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (quote) { buf += ch; if (ch === quote && inner[i - 1] !== '\\') quote = '' }
    else if (ch === '"' || ch === "'") { quote = ch; buf += ch }
    else if (ch === '{' || ch === '[') { depth++; buf += ch }
    else if (ch === '}' || ch === ']') { depth--; buf += ch }
    else if (ch === ',' && depth === 0) flush()
    else buf += ch
  }
  flush()
  return out
}

/** Zero-dependency Clash YAML `proxies:` extractor (handles JSON, flow maps, and indented block YAML). */
export function parseClashYamlProxies(text) {
  const body = String(text ?? '').trim()
  if (!body) return []
  if (body.startsWith('{')) {
    try {
      const parsed = JSON.parse(body)
      if (Array.isArray(parsed?.proxies)) return parsed.proxies.map(sanitizeClashNode).filter(Boolean)
    } catch { /* fall through */ }
  }
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  const start = lines.findIndex(line => /^proxies\s*:\s*$/.test(line.trim()))
  if (start < 0) return []

  const items = []
  let current = null, subKey = null, subIndent = -1
  for (let i = start + 1; i < lines.length; i++) {
    const raw = lines[i]
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = raw.length - raw.trimStart().length
    if (indent === 0 && !trimmed.startsWith('-')) break

    if (trimmed.startsWith('- ')) {
      const rest = trimmed.slice(2).trim()
      if (rest.startsWith('{') && rest.endsWith('}')) {
        const node = sanitizeClashNode(parseFlowMap(rest))
        if (node) items.push(node)
        current = null; subKey = null
        continue
      }
      if (current) { const node = sanitizeClashNode(current); if (node) items.push(node) }
      current = {}; subKey = null; subIndent = -1
      const colon = rest.indexOf(':')
      if (colon > 0) {
        const k = String(parseYamlScalar(rest.slice(0, colon))).trim()
        const v = rest.slice(colon + 1).trim()
        if (v) current[k] = v.startsWith('{') && v.endsWith('}') ? parseFlowMap(v) : parseYamlScalar(v)
        else { current[k] = {}; subKey = k; subIndent = indent + 2 }
      }
      continue
    }
    if (!current) continue
    const colon = trimmed.indexOf(':')
    if (colon < 0) continue
    const k = String(parseYamlScalar(trimmed.slice(0, colon))).trim()
    const v = trimmed.slice(colon + 1).trim()
    if (subKey && indent > subIndent) {
      if (typeof current[subKey] !== 'object' || current[subKey] === null) current[subKey] = {}
      current[subKey][k] = v.startsWith('{') && v.endsWith('}') ? parseFlowMap(v) : parseYamlScalar(v)
    } else {
      subKey = null; subIndent = -1
      if (!v) { current[k] = {}; subKey = k; subIndent = indent }
      else current[k] = v.startsWith('{') && v.endsWith('}') ? parseFlowMap(v) : parseYamlScalar(v)
    }
  }
  if (current) { const node = sanitizeClashNode(current); if (node) items.push(node) }
  return items
}

/** Parse Clash YAML, Base64 subscription payload, or plain URI list into Mihomo proxy dicts. */
export function parseSubscriptionText(text) {
  const body = String(text ?? '').trim()
  if (!body) return []
  const fromYaml = parseClashYamlProxies(body)
  if (fromYaml.length) return fromYaml

  let decoded = body
  const nonEmpty = body.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'))
  if (nonEmpty.length === 1 && !nonEmpty[0].includes('://') && nonEmpty[0].length > 20) {
    try {
      const candidate = decodeBase64Utf8(nonEmpty[0])
      if (candidate.includes('://')) decoded = candidate
    } catch { /* plain text */ }
  }
  const nodes = []
  for (const line of decoded.split(/\r?\n/)) {
    const parsed = parseProxyUriToClash(line)
    if (parsed) nodes.push(parsed)
  }
  return nodes
}

export function nodeEndpointKey(clash, rawUrl = '') {
  if (rawUrl && hasStickyPlaceholder(rawUrl)) return ''
  if (!clash?.server || !clash?.port) return ''
  return `${String(clash.type || 'proxy').toLowerCase()}|${String(clash.server).toLowerCase()}:${clash.port}`
}

export function stableNodeId(sourceId, clash, index = 0) {
  const hash = createHash('sha256')
    .update(JSON.stringify([sourceId, clash.type, clash.server, clash.port, clash.name, index]))
    .digest('hex')
    .slice(0, 12)
  return `nd-${hash}`
}

const emptyDoc = () => ({ version: 1, sources: {}, nodes: {} })

function sourceProblem(message) {
  const code = /^HTTP ([1-5]\d\d)\b/.exec(String(message))?.[1]
  if (code) return 'HTTP ' + code + (['401','403'].includes(code) ? '，请核对订阅是否有效及访问限制。' : '，请检查订阅服务。')
  if (message === '没有识别到节点，请核对订阅格式。') return message
  if (message === '无法解析家宽动态代理模板') return message
  return '同步失败，请检查网络和代理源设置后重试。'
}

export function sanitizeSource(source) {
  return {
    id: source.id,
    name: source.name,
    bucket: source.bucket,
    kind: source.kind,
    enabled: source.enabled !== false,
    maskedUrl: source.url ? maskProxyUrl(source.url) : '',
    hasContent: Boolean(source.content),
    hasFrontProxy: Boolean(source.frontProxy),
    nodeCount: source.nodeCount ?? 0,
    lastSyncedAt: source.lastSyncedAt ?? null,
    lastError: source.lastError ? sourceProblem(source.lastError) : null,
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
    by: source.by,
  }
}

export function sanitizeNode(node) {
  return {
    id: node.id,
    sourceId: node.sourceId,
    name: node.name,
    bucket: node.bucket,
    type: node.clash?.type ?? node.type ?? 'proxy',
    dynamicSession: Boolean(node.dynamicSession),
    status: node.status ?? 'unknown',
    exitIp: node.exitIp ?? '',
    ipv4: node.ipv4 ?? '',
    hasIpv6Drift: Boolean(node.hasIpv6Drift),
    country: node.country ?? '',
    city: node.city ?? '',
    timezone: node.timezone ?? '',
    lang: node.lang ?? '',
    isp: node.isp ?? '',
    ipRisk: node.ipRisk ?? 'unknown',
    latencyMs: node.latencyMs ?? null,
    checkedAt: node.checkedAt ?? null,
  }
}

export function checkSourceInput(input = {}) {
  const name = String(input.name ?? '').trim()
  if (!name || [...name].length > 64) throw invalid('代理源名称为 1–64 个字符')
  const bucket = VALID_BUCKETS.includes(input.bucket) ? input.bucket : 'airport'
  const kind = VALID_SOURCE_KINDS.includes(input.kind) ? input.kind : (input.content ? 'uri-list' : 'subscription')
  const url = typeof input.url === 'string' ? input.url.trim() : ''
  const content = typeof input.content === 'string' ? input.content.trim() : ''
  const frontProxy = typeof input.frontProxy === 'string' ? input.frontProxy.trim() : ''
  if (/^sub:\/\//i.test(url) || /^\s*sub:\/\//im.test(content)) throw invalid('这是 sub:// 分享链接。请在服务商处复制原始订阅网址（建议 HTTPS），不要粘贴分享口令。')
  if (kind === 'subscription' && (!/^https?:\/\//i.test(url) || !URL.canParse(url) || /\s/.test(url)))
    throw invalid('请粘贴返回 Clash YAML 或 Base64 内容的原始订阅网址，建议使用 HTTPS。')
  if (kind === 'sticky-template' && !url) throw invalid('动态家宽模板需要填写代理模板地址')
  if (kind === 'uri-list' && !content && !url) throw invalid('节点列表需要填写节点文本或地址')
  if (frontProxy && !parseProxyUriToClash(frontProxy)) throw invalid('前置代理地址格式无效')
  return { name, bucket, kind, url, content, frontProxy, enabled: input.enabled !== false }
}

function normalizeProxyUrl(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  if (/^(?:https?|socks5h?|socks4a?):\/\//i.test(s)) return s
  return `http://${s}`
}

function hostMatchesNoProxy(hostname, noProxy) {
  if (!noProxy || !hostname) return false
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  for (const part of String(noProxy).split(',')) {
    const rule = part.trim().toLowerCase()
    if (!rule) continue
    if (rule === '*') return true
    const clean = rule.replace(/^\./, '')
    if (host === clean || host.endsWith(`.${clean}`)) return true
  }
  return false
}

function isLoopbackHost(hostname) {
  const h = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '')
  return h === 'localhost' || h === '::1' || h === '127.0.0.1' || h.startsWith('127.')
}

function resolveEnvProxy(targetUrl, env = process.env) {
  let u
  try { u = new URL(targetUrl) } catch { return '' }
  const noProxy = env.NO_PROXY || env.no_proxy || ''
  if (hostMatchesNoProxy(u.hostname, noProxy)) return ''
  if (isLoopbackHost(u.hostname)) return ''
  const raw = u.protocol === 'https:'
    ? (env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || '')
    : (env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || '')
  return normalizeProxyUrl(raw)
}

function parseWindowsProxyServer(proxyServer, protocol = 'https:') {
  const text = String(proxyServer ?? '').trim()
  if (!text) return ''
  if (!text.includes('=')) return normalizeProxyUrl(text)
  const map = {}
  for (const entry of text.split(';')) {
    const idx = entry.indexOf('=')
    if (idx <= 0) continue
    map[entry.slice(0, idx).trim().toLowerCase()] = entry.slice(idx + 1).trim()
  }
  const want = protocol === 'https:' ? ['https', 'http', 'socks'] : ['http', 'https', 'socks']
  for (const key of want) {
    if (!map[key]) continue
    return key === 'socks' && !/^[a-z0-9+.-]+:\/\//i.test(map[key]) ? `socks5h://${map[key]}` : normalizeProxyUrl(map[key])
  }
  return ''
}

function readWindowsSystemProxy(targetUrl, { exec = execFile } = {}) {
  let u
  try { u = new URL(targetUrl) } catch { return Promise.resolve('') }
  if (isLoopbackHost(u.hostname)) return Promise.resolve('')
  return new Promise(resolve => {
    const cmd = "$p = Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -ErrorAction SilentlyContinue; "
      + "if ($p -and $p.ProxyEnable -eq 1 -and $p.ProxyServer) { Write-Output $p.ProxyServer }"
    exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { timeout: 5000, windowsHide: true }, (err, stdout) => {
      if (err) { resolve(''); return }
      resolve(parseWindowsProxyServer(String(stdout ?? '').trim(), u.protocol))
    })
  })
}

function extractHttpErrorDetail(bodyText) {
  const trimmed = String(bodyText ?? '').trim()
  if (!trimmed) return ''
  try {
    const json = JSON.parse(trimmed)
    const msg = json?.error || json?.message || json?.msg || json?.detail
    if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, 140)
  } catch { /* plain text */ }
  const firstLine = trimmed.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  return firstLine ? firstLine.slice(0, 120) : ''
}

function curlFetchText(url, { proxyUrl = '', timeoutMs = 15_000, platform = process.platform, exec = execFile } = {}) {
  const bin = platform === 'win32' ? 'curl.exe' : 'curl'
  const sec = Math.max(3, Math.ceil(timeoutMs / 1000))
  const marker = '__LINXIQ_HTTP_STATUS__:'
  const args = [
    '-sS', '-L',
    '--connect-timeout', String(Math.min(10, sec)),
    '--max-time', String(sec),
    '-A', 'clash-verge/v1.7.7',
    ...(proxyUrl ? ['--noproxy', '', '--proxy', proxyUrl] : ['--noproxy', '*']),
    '-w', `\n${marker}%{http_code}`,
    url,
  ]
  return new Promise((resolve, reject) => {
    exec(bin, args, { timeout: timeoutMs + 3000, maxBuffer: 16 << 20, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(String(stderr || error.message || '订阅拉取失败').trim().slice(0, 200)))
        return
      }
      const out = String(stdout ?? '')
      const idx = out.lastIndexOf(`\n${marker}`)
      if (idx === -1) { resolve(out); return }
      const body = out.slice(0, idx)
      const status = Number.parseInt(out.slice(idx + marker.length + 1).trim(), 10)
      if (!Number.isFinite(status) || status < 200 || status >= 300) {
        const detail = extractHttpErrorDetail(body)
        reject(Object.assign(new Error(`HTTP ${status || 0}${detail ? ` (${detail})` : ''}`), { status }))
        return
      }
      resolve(body)
    })
  })
}

/**
 * Fetch subscription content while honoring source `frontProxy`, environment `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`,
 * and Windows WinINET system proxy (Node's built-in undici `fetch` ignores proxy env/system settings).
 */
export async function fetchSubscriptionText(url, {
  frontProxy = '',
  timeoutMs = 15_000,
  env = process.env,
  platform = process.platform,
  fetchFn = fetch,
  exec = execFile,
  readWinProxy = readWindowsSystemProxy,
} = {}) {
  const explicitProxy = normalizeProxyUrl(frontProxy)
  const envProxy = explicitProxy ? '' : resolveEnvProxy(url, env)
  const preferredProxy = explicitProxy || envProxy

  if (preferredProxy) {
    return curlFetchText(url, { proxyUrl: preferredProxy, timeoutMs, platform, exec })
  }

  let directError = null
  try {
    const response = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'clash-verge/v1.7.7' } })
    const body = await response.text()
    if (response.ok) return body
    const detail = extractHttpErrorDetail(body)
    directError = Object.assign(new Error(`HTTP ${response.status}${detail ? ` (${detail})` : ''}`), { status: response.status })
  } catch (err) {
    directError = err
  }

  // Fallback: on Windows (or if direct fetch got 403/network error), try system proxy via curl when configured.
  if (platform === 'win32') {
    const sysProxy = await readWinProxy(url, { exec }).catch(() => '')
    if (sysProxy) {
      return curlFetchText(url, { proxyUrl: sysProxy, timeoutMs, platform, exec })
    }
  }
  throw directError
}

export class ProxyPool {
  /**
   * @param {{ home: string, vault?: () => import('./vault.js').AccountVault | undefined, device?: () => string,
   *   fetchText?: (url: string, options?: object) => Promise<string>, now?: () => number, log?: (line: string) => void }} options
   */
  constructor({ home, vault = () => undefined, device = () => '', fetchText, now = Date.now, log = () => {} }) {
    Object.assign(this, { home, vault, device, now, log })
    this.localFile = join(home, 'proxy-pool.json')
    this.fetchText = fetchText ?? ((url, opts = {}) => fetchSubscriptionText(url, opts))
  }

  async vaultOpen() {
    try {
      const v = this.vault()
      if (!v) return false
      const st = await v.status()
      return st?.enabled === true && st?.open === true
    } catch { return false }
  }

  readLocal() {
    try {
      const parsed = JSON.parse(readFileSync(this.localFile, 'utf8'))
      return parsed && typeof parsed === 'object' ? { version: 1, sources: parsed.sources ?? {}, nodes: parsed.nodes ?? {} } : emptyDoc()
    } catch { return emptyDoc() }
  }

  writeLocal(doc) {
    mkdirSync(dirname(this.localFile), { recursive: true })
    writeFileAtomic(this.localFile, JSON.stringify(doc, null, 2) + '\n', 0o600)
  }

  async readDoc() {
    if (await this.vaultOpen()) {
      const res = await this.vault().read(VAULT_ITEM)
      if (res?.value) return { version: 1, sources: res.value.sources ?? {}, nodes: res.value.nodes ?? {} }
    }
    return this.readLocal()
  }

  async updateDoc(mutate) {
    let result
    if (await this.vaultOpen()) {
      await this.vault().update(VAULT_ITEM, current => {
        const doc = current ? { version: 1, sources: { ...(current.sources ?? {}) }, nodes: { ...(current.nodes ?? {}) } } : this.readLocal()
        result = mutate(doc)
        return doc
      })
      this.writeLocal(await this.readDoc())
      return result
    }
    const doc = this.readLocal()
    result = mutate(doc)
    this.writeLocal(doc)
    return result
  }

  async listSources() {
    const doc = await this.readDoc()
    const counts = {}
    for (const node of Object.values(doc.nodes)) counts[node.sourceId] = (counts[node.sourceId] ?? 0) + 1
    return Object.values(doc.sources)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(s => sanitizeSource({ ...s, nodeCount: counts[s.id] ?? 0 }))
  }

  async listNodes({ bucket, country, status, onlyHealthy = false } = {}) {
    const doc = await this.readDoc()
    return Object.values(doc.nodes)
      .filter(n => (!bucket || n.bucket === bucket)
        && (!country || String(n.country || '').toUpperCase() === String(country).toUpperCase())
        && (!status || n.status === status)
        && (!onlyHealthy || n.status === 'healthy'))
      .sort((a, b) => (a.ipRisk === 'residential' ? 0 : 1) - (b.ipRisk === 'residential' ? 0 : 1)
        || (a.hasIpv6Drift ? 1 : 0) - (b.hasIpv6Drift ? 1 : 0)
        || (a.latencyMs ?? 99999) - (b.latencyMs ?? 99999))
      .map(sanitizeNode)
  }

  /** Raw node including Clash config (for local Mihomo gateway only; never exposed to Agents). */
  async rawNodes({ bucket, country, includeDead = false } = {}) {
    const doc = await this.readDoc()
    const enabledSources = new Set(Object.values(doc.sources).filter(s => s.enabled !== false).map(s => s.id))
    return Object.values(doc.nodes)
      .filter(n => (!n.sourceId || enabledSources.has(n.sourceId))
        && (!bucket || n.bucket === bucket)
        && (!country || String(n.country || '').toUpperCase() === String(country).toUpperCase())
        && (includeDead || n.status !== 'dead'))
  }

  async rawNode(id) {
    const doc = await this.readDoc()
    return doc.nodes[id] ?? null
  }

  async addSource(input) {
    const checked = checkSourceInput(input)
    const now = this.now(), by = String(this.device() ?? '').slice(0, 64)
    const id = input.id && /^src-[\da-f]{8,16}$/.test(input.id) ? input.id : `src-${randomUUID().replaceAll('-', '').slice(0, 12)}`
    const saved = await this.updateDoc(doc => {
      const existing = doc.sources[id] ?? Object.values(doc.sources).find(s => s.name.toLowerCase() === checked.name.toLowerCase())
      const targetId = existing?.id ?? id
      doc.sources[targetId] = {
        id: targetId, ...checked,
        createdAt: existing?.createdAt ?? now, updatedAt: now, by,
        lastSyncedAt: existing?.lastSyncedAt ?? null, lastError: null,
      }
      return doc.sources[targetId]
    })
    return sanitizeSource(saved)
  }

  async removeSource(idOrName) {
    const wanted = String(idOrName ?? '').trim().toLowerCase()
    const removed = await this.updateDoc(doc => {
      const found = Object.values(doc.sources).find(s => s.id.toLowerCase() === wanted || s.name.toLowerCase() === wanted)
      if (!found) throw invalid(`没有找到代理源 ${idOrName}`, 'SOURCE_NOT_FOUND')
      delete doc.sources[found.id]
      for (const [nid, node] of Object.entries(doc.nodes)) if (node.sourceId === found.id) delete doc.nodes[nid]
      return found
    })
    return { removed: removed.id, name: removed.name }
  }

  /** Sync one source (or all enabled sources) into normalized Clash nodes, deduplicated by physical endpoint. */
  async syncSource(idOrName) {
    const doc = await this.readDoc()
    const targets = idOrName
      ? Object.values(doc.sources).filter(s => s.id === idOrName || s.name.toLowerCase() === String(idOrName).toLowerCase())
      : Object.values(doc.sources).filter(s => s.enabled !== false)
    if (idOrName && !targets.length) throw invalid(`没有找到代理源 ${idOrName}`, 'SOURCE_NOT_FOUND')

    const summary = []
    for (const src of targets) {
      try {
        let parsedNodes = []
        if (src.kind === 'sticky-template') {
          const sampleUrl = instantiateStickyProxy(src.url, { dynamic: true })
          const clash = parseProxyUriToClash(sampleUrl)
          if (!clash) throw new Error('无法解析家宽动态代理模板')
          parsedNodes = [{ clash: { ...clash, name: src.name }, rawUrl: src.url, dynamicSession: true }]
        } else {
          const rawText = src.content || (src.url ? await this.fetchText(src.url, { frontProxy: src.frontProxy }) : '')
          parsedNodes = parseSubscriptionText(rawText).map(clash => ({ clash, rawUrl: '', dynamicSession: false }))
        }

        if (!parsedNodes.length) throw new Error('没有识别到节点，请核对订阅格式。')
        const frontDict = src.frontProxy ? parseProxyUriToClash(src.frontProxy) : null
        const now = this.now()
        const count = await this.updateDoc(cur => {
          const prevByEp = new Map()
          for (const [nid, n] of Object.entries(cur.nodes)) {
            if (n.sourceId === src.id) {
              if (n.endpointKey) prevByEp.set(n.endpointKey, n)
              delete cur.nodes[nid]
            }
          }
          const seenEp = new Set()
          let added = 0
          for (let i = 0; i < parsedNodes.length; i++) {
            const { clash, rawUrl, dynamicSession } = parsedNodes[i]
            const ep = nodeEndpointKey(clash, rawUrl)
            if (ep && seenEp.has(ep)) continue
            if (ep) seenEp.add(ep)
            const prev = ep ? prevByEp.get(ep) : undefined
            const nid = prev?.id ?? stableNodeId(src.id, clash, i)
            const hintCountry = prev?.country || inferCountryFromName(clash.name)
            const loc = localeForCountry(hintCountry || 'US')
            cur.nodes[nid] = {
              id: nid,
              sourceId: src.id,
              name: clash.name,
              bucket: src.bucket,
              endpointKey: ep,
              clash,
              ...(rawUrl ? { templateUrl: rawUrl } : {}),
              ...(frontDict ? { frontProxy: frontDict } : {}),
              dynamicSession,
              status: prev?.status ?? 'unknown',
              exitIp: prev?.exitIp ?? '',
              ipv4: prev?.ipv4 ?? '',
              hasIpv6Drift: prev?.hasIpv6Drift ?? false,
              country: hintCountry,
              city: prev?.city ?? '',
              timezone: prev?.timezone || (hintCountry ? loc.timezone : ''),
              lang: prev?.lang || (hintCountry ? loc.lang : ''),
              acceptLanguage: prev?.acceptLanguage || (hintCountry ? loc.acceptLanguage : ''),
              isp: prev?.isp ?? '',
              ipRisk: prev?.ipRisk ?? (src.bucket === 'residential' ? 'residential' : classifyIpRisk('', clash.name)),
              latencyMs: prev?.latencyMs ?? null,
              checkedAt: prev?.checkedAt ?? null,
              updatedAt: now,
            }
            added++
          }
          if (cur.sources[src.id]) {
            cur.sources[src.id].lastSyncedAt = now
            cur.sources[src.id].lastError = null
          }
          return added
        })
        summary.push({ id: src.id, name: src.name, nodes: count, ok: true })
      } catch (error) {
        const message = sourceProblem(error.message)
        await this.updateDoc(cur => { if (cur.sources[src.id]) cur.sources[src.id].lastError = message })
        summary.push({ id: src.id, name: src.name, nodes: 0, ok: false, error: message })
      }
    }
    return summary
  }

  /** Persist live GeoIP / latency / IPv4-vs-IPv6 drift probe metrics for a node. */
  async recordProbe(nodeId, probe) {
    return this.updateDoc(doc => {
      const node = doc.nodes[nodeId]
      if (!node) return null
      const country = String(probe.country || node.country || '').toUpperCase()
      const loc = localeForCountry(country || 'US')
      Object.assign(node, {
        status: probe.ok ? 'healthy' : 'dead',
        ...(probe.exitIp ? { exitIp: probe.exitIp } : {}),
        ...(probe.ipv4 ? { ipv4: probe.ipv4 } : {}),
        hasIpv6Drift: Boolean(probe.hasIpv6Drift),
        ...(country ? { country } : {}),
        ...(probe.city ? { city: probe.city } : {}),
        timezone: probe.timezone || node.timezone || loc.timezone,
        lang: probe.lang || node.lang || loc.lang,
        acceptLanguage: probe.acceptLanguage || node.acceptLanguage || loc.acceptLanguage,
        ...(probe.isp ? { isp: probe.isp } : {}),
        ipRisk: probe.isp ? classifyIpRisk(probe.isp, node.name) : node.ipRisk,
        latencyMs: Number.isFinite(probe.latencyMs) ? Math.round(probe.latencyMs) : node.latencyMs,
        checkedAt: this.now(),
      })
      return sanitizeNode(node)
    })
  }
}
