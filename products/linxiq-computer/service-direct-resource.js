/**
 * Strict fail-closed policy for browser WebRTC direct resource acceleration (Layer 3).
 *
 * Only safe, idempotent, non-HTML GET/HEAD resource reads (including Range 206) are eligible
 * for direct WebRTC DataChannel delivery. Any auth challenge (401/403), redirect (301/302),
 * cookie mutation (Set-Cookie), or HTML document fails closed with `POLICY` so the browser
 * seamlessly falls back to the authenticated Layer 1 proxy tunnel.
 */
import { workbenchPath } from './service-workbench-channel.js'

export const DIRECT_MODES = new Set(['off', 'opt_in', 'auto_sw'])
const FORBIDDEN_PREFIXES = ['/_linxiq', '/api/', '/mcp', '/sse']
const SAFE_STATIC_EXT_RE = /\.(?:mp4|m4v|webm|mov|mkv|ts|m4s|mp3|m4a|flac|wav|ogg|opus|png|jpe?g|webp|avif|gif|svg|ico|woff2?|ttf|otf|wasm|bin|onnx|safetensors|gguf|zip|tar|gz|pdf|css|mjs|js|map)$/i
const FORBIDDEN_CONTENT_TYPE_RE = /^(?:text\/html|application\/xhtml\+xml|text\/event-stream)\b/i
const ALLOWED_REQ_HEADERS = new Set(['range', 'if-none-match', 'if-modified-since', 'accept'])
const ALLOWED_RES_HEADERS = new Set([
  'content-type', 'content-length', 'content-range', 'accept-ranges',
  'etag', 'last-modified', 'content-disposition', 'content-encoding',
])
const HEADER_VALUE_RE = /^[^\x00-\x08\x0a-\x1f\x7f]{1,1024}$/

export function normalizeDirectMode(raw) {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return DIRECT_MODES.has(v) ? v : 'auto_sw'
}

export function normalizeDirectPaths(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    let p = item.trim()
    if (!p || p.length > 128 || !p.startsWith('/') || p.startsWith('//')) continue
    if (/[\\?#\x00-\x20\x7f]/.test(p) || p.includes('..')) continue
    const lower = p.toLowerCase()
    if (lower === '/_linxiq' || FORBIDDEN_PREFIXES.some(bad => lower === bad || lower.startsWith(bad.endsWith('/') ? bad : bad + '/'))) continue
    if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1)
    if (seen.has(p)) continue
    seen.add(p)
    out.push(p)
    if (out.length >= 16) break
  }
  return out
}

function matchesDirectPath(pathname, paths) {
  const lower = pathname.toLowerCase()
  if (lower === '/_linxiq' || FORBIDDEN_PREFIXES.some(bad => lower === bad || lower.startsWith(bad.endsWith('/') ? bad : bad + '/'))) {
    return false
  }
  if (Array.isArray(paths) && paths.length > 0) {
    return paths.some(prefix => prefix === '/' || pathname === prefix || pathname.startsWith(prefix + '/'))
  }
  return SAFE_STATIC_EXT_RE.test(pathname)
}

/**
 * Validates and sanitizes an incoming browser direct resource request.
 * Never carries visitor cookies or visitor Authorization headers.
 */
export function directRequest({ mode, paths }, spec) {
  const resolvedMode = normalizeDirectMode(mode)
  if (resolvedMode === 'off') return { ok: false, code: 'POLICY', reason: 'direct disabled' }
  const method = String(spec?.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') return { ok: false, code: 'POLICY', reason: 'method not allowed' }
  const path = String(spec?.path ?? '')
  if (!workbenchPath(path)) return { ok: false, code: 'POLICY', reason: 'invalid path' }
  const pathname = path.split('?', 1)[0]
  const cleanPaths = normalizeDirectPaths(paths)
  if (!matchesDirectPath(pathname, cleanPaths)) {
    return { ok: false, code: 'POLICY', reason: 'path outside direct allowlist' }
  }
  const headers = {}
  const rawHeaders = spec?.headers && typeof spec.headers === 'object' ? spec.headers : {}
  for (const [k, v] of Object.entries(rawHeaders)) {
    const key = String(k).toLowerCase()
    if (!ALLOWED_REQ_HEADERS.has(key)) continue
    const val = String(v ?? '').trim()
    if (!HEADER_VALUE_RE.test(val)) continue
    headers[key] = val
  }
  return { ok: true, method, path, headers }
}

/**
 * Fail-closed validation of the upstream local service response before sending a single byte over WebRTC.
 * Rejects 401/403/302, Set-Cookie, WWW-Authenticate, HTML documents, and SSE streams.
 */
export function directResponse(res) {
  const status = Number(res?.statusCode ?? 0)
  if (status !== 200 && status !== 206 && status !== 304) {
    return { ok: false, code: 'POLICY', reason: `status ${status} requires proxy` }
  }
  const raw = res?.headers && typeof res.headers === 'object' ? res.headers : {}
  if (raw['set-cookie'] !== undefined || raw['www-authenticate'] !== undefined) {
    return { ok: false, code: 'POLICY', reason: 'auth or cookie response requires proxy' }
  }
  const contentType = String(raw['content-type'] ?? '').trim()
  if (FORBIDDEN_CONTENT_TYPE_RE.test(contentType)) {
    return { ok: false, code: 'POLICY', reason: 'html or event-stream requires proxy' }
  }
  const headers = []
  for (const [k, v] of Object.entries(raw)) {
    const key = k.toLowerCase()
    if (!ALLOWED_RES_HEADERS.has(key) || v === undefined) continue
    const val = Array.isArray(v) ? v.join(', ') : String(v)
    if (!HEADER_VALUE_RE.test(val)) continue
    headers.push([key, val])
  }
  headers.push(['cache-control', 'private, no-store'])
  return { ok: true, status, headers }
}
