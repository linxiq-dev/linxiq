/** HTTP-to-stdio bridge for a signed resident plugin. Only the verified gateway supplies claims. */

const MAX = 128 * 1024
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'])
const SAFE_TYPES = new Set(['text/html', 'text/css', 'text/javascript', 'application/javascript', 'application/json', 'text/plain'])
const DEVICE = /^[\w-]{1,256}$/
const forbidden = () => Object.assign(new Error('没有有效的服务访问身份'), { status: 403 })

export function principalOf(claims) {
  if (typeof claims?.u !== 'string' || !DEVICE.test(claims.u)) throw forbidden()
  if (claims.k === 'browser') return { kind: 'person', user: claims.u }
  if (claims.k !== 'device') throw forbidden()
  const endpoint = typeof claims.g === 'string' && claims.g.startsWith('device:') ? claims.g.slice(7) : ''
  const actor = typeof claims.a === 'string' && claims.a.startsWith('device:') ? claims.a.slice(7) : endpoint
  if (!DEVICE.test(endpoint) || !DEVICE.test(actor)) throw forbidden()
  // A device token does not acquire the person's browser role, even in the same account.
  return { kind: 'agent', identity: actor, device: endpoint, user: claims.u }
}

async function textBody(req) {
  let length = 0
  const chunks = []
  for await (const chunk of req) {
    length += chunk.length
    if (length > MAX) throw Object.assign(new Error('请求正文太长'), { status: 413 })
    chunks.push(chunk)
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length)) }
  catch { throw Object.assign(new Error('只支持 UTF-8 文本'), { status: 400 }) }
}

export function residentServiceHandler({ key, dispatch }) {
  return async (req, res, claims) => {
    const stop = new AbortController()
    res.once('close', () => stop.abort())
    const reply = (statusCode, body, kind = 'text/plain') => {
      if (res.destroyed || res.writableEnded) return
      res.writeHead(statusCode, { 'Content-Type': `${kind}; charset=utf-8`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'` })
      res.end(req.method === 'HEAD' ? undefined : body)
    }
    try {
      const actor = principalOf(claims), path = req.url
      if (!METHODS.has(req.method) || typeof path !== 'string' || path.length > 2048 || !path.startsWith('/') || path.startsWith('//') || /[\\\r\n#]/.test(path)) return reply(400, '服务请求无效')
      let body
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        if (actor.kind === 'person' && req.headers.origin !== `https://${claims.h}`) throw forbidden()
        if (Number(req.headers['content-length']) > MAX) return reply(413, '请求正文太长')
        if (req.headers['content-type']?.split(';')[0]?.toLowerCase() !== 'application/json') return reply(415, '需要 JSON 请求')
        body = await textBody(req)
      }
      if (stop.signal.aborted) return
      const answer = await dispatch({ key, serviceId: claims.s, method: req.method === 'HEAD' ? 'GET' : req.method, path, actor, ...(body !== undefined ? { body } : {}) }, stop.signal, req.headers['linxiq-assertion'])
      const contentType = typeof answer?.contentType === 'string' && answer.contentType.toLowerCase().replace(/;\s*charset=utf-8$/, '')
      if (!answer || !Number.isInteger(answer.status) || answer.status < 200 || answer.status > 599 || !SAFE_TYPES.has(contentType) ||
          typeof answer.body !== 'string' || Buffer.byteLength(answer.body) > MAX) return reply(502, '插件返回了不支持的响应')
      reply(answer.status, answer.body, contentType)
    } catch (error) {
      reply([400, 403, 413].includes(error?.status) ? error.status : 503,
        error?.status === 403 ? '无权访问这项服务' : '插件暂时没有响应，请稍后重试')
    }
  }
}
