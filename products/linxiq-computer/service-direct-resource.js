const PATH = /^\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/
const RANGE = /^bytes=(?:[0-9]{1,15}-[0-9]{0,15}|-[0-9]{1,15})$/
const MIME = /^(?:(?:video|audio|image)\/[\w.+-]+|application\/(?:octet-stream|vnd\.apple\.mpegurl|dash\+xml)|text\/vtt)(?:\s*;|$)/i
const RESPONSE_HEADERS = ['accept-ranges', 'cache-control', 'content-length', 'content-range', 'content-type', 'etag', 'last-modified']

export const isLoopback = name => typeof name === 'string' && /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(name)

export function normalizeDirectPaths(paths) {
  if (!Array.isArray(paths) || paths.length > 8 || paths.some(path => {
    if (typeof path !== 'string' || path.length > 180 || path.startsWith('/_linxiq')) return true
    if (path.split('/').some(part => /^(?:api|mcp|sse)$/i.test(part))) return true
    return !PATH.test(path.replace(/\/$/, ''))
  })) throw Object.assign(new Error('直连最多允许 8 个明确的资源路径或目录'), { code: 'INVALID_ARGUMENT' })
  return [...new Set(paths)].sort()
}

export function directRequest(paths, spec) {
  if (!['GET', 'HEAD'].includes(spec.method) || typeof spec.path !== 'string' || spec.path.length > 512 || !PATH.test(spec.path) ||
      !paths.some(path => path.endsWith('/') ? spec.path.startsWith(path) : spec.path === path) ||
      spec.path.split('/').some(part => /^(?:api|mcp|sse)$/i.test(part)) ||
      !spec.headers || typeof spec.headers !== 'object' || Array.isArray(spec.headers)) return false
  return Object.entries(spec.headers).every(([key, value]) => {
    if (typeof value !== 'string' || /[^\x20-\x7e]/.test(value)) return false
    if (key === 'range') return RANGE.test(value)
    return key === 'accept' && value.length <= 256 && !/text\/event-stream/i.test(value)
  })
}

export function directResponse({ statusCode: status, headers }, spec) {
  if (![200, 206].includes(status) || !MIME.test(headers['content-type'] ?? '') || headers['set-cookie'] ||
      (headers.vary && String(headers.vary).trim().toLowerCase() !== 'accept-encoding') ||
      headers['content-encoding'] && headers['content-encoding'] !== 'identity' ||
      !/^\d{1,15}$/.test(headers['content-length'] ?? '') || status === 206 && !spec.headers.range) return undefined
  const length = Number(headers['content-length'])
  if (status === 206) {
    const part = /^bytes (\d{1,15})-(\d{1,15})\/(\d{1,15}|\*)$/.exec(headers['content-range'] ?? '')
    if (!part || Number(part[2]) - Number(part[1]) + 1 !== length || length <= 0 ||
        (part[3] !== '*' && Number(part[2]) >= Number(part[3]))) return undefined
  }
  const outgoing = {}
  for (const name of RESPONSE_HEADERS) {
    const value = headers[name]
    if (typeof value === 'string' && value.length <= 512) outgoing[name] = value
  }
  return { status, length, headers: { ...outgoing, 'cache-control': 'private, no-store' } }
}
