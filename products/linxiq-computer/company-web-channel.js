/** The Hangzhou Remote sends approved browser requests to the local company gateway. */
import { request as httpRequest } from 'node:http'
import { setTimeout as pause } from 'node:timers/promises'

const PATH = '/api/v1/services/company-web-channel'
const LIMIT = 128 * 1024
const headersFrom = ['content-type', 'content-security-policy', 'content-disposition', 'referrer-policy']
const bad = id => ({ id, status: 503, headers: { 'content-type':'text/plain; charset=utf-8' }, body: Buffer.from('公司电脑暂时无法处理请求').toString('base64') })

export function startCompanyWebChannel({ call, gatewayPort, setKey, log = () => {} }) {
  const stop = new AbortController()
  const signal = stop.signal
  function request(item) {
    const { id, method, path, assertion, contentType, body } = item
    if (!/^[a-f0-9-]{36}$/.test(id) || !['GET','HEAD','POST'].includes(method) || typeof path !== 'string' || !path.startsWith('/') ||
        path.startsWith('//') || typeof assertion !== 'string' || assertion.length > 4096) return Promise.resolve(bad(id))
    return new Promise(resolve => {
      try {
        const claims = JSON.parse(Buffer.from(assertion.split('.')[0], 'base64url').toString())
        if (!/^[a-z0-9.-]+$/.test(claims.h)) { resolve(bad(id)); return }
        const bytes = typeof body === 'string' ? Buffer.from(body, 'base64') : Buffer.alloc(0)
        if (bytes.length > LIMIT) { resolve(bad(id)); return }
        const req = httpRequest({ host: '127.0.0.1', port: gatewayPort(), method, path,
          signal: AbortSignal.any([signal, AbortSignal.timeout(24_000)]), headers: {
            'linxiq-assertion': assertion, origin: 'https://' + claims.h,
            ...(contentType && { 'content-type': contentType }),
            ...(bytes.length && { 'content-length': bytes.length }),
          } }, res => {
          const parts = []
          let size = 0
          res.on('data', chunk => {
            size += chunk.length
            if (size > LIMIT) { resolve(bad(id)); res.destroy(); return }
            parts.push(chunk)
          })
          res.on('error', () => resolve(bad(id)))
          res.on('end', () => {
            const headers = Object.fromEntries(headersFrom.flatMap(name => typeof res.headers[name] === 'string' ? [[name, res.headers[name]]] : []))
            resolve({ id, status: res.statusCode, headers, body: Buffer.concat(parts).toString('base64') })
          })
        })
        req.on('error', () => resolve(bad(id)))
        req.end(bytes)
      } catch { resolve(bad(id)) }
    })
  }
  async function receive() {
    let failures = 0
    const running = new Set()
    while (!signal.aborted) {
      try {
        if (running.size >= 20) await Promise.race(running)
        const answer = await call('GET', PATH, undefined, { signal })
        if (signal.aborted) break
        if (!Array.isArray(answer.items) || answer.items.length > 4 || !/^[A-Za-z0-9_-]{43}$/.test(answer.key ?? '')) throw new Error('无有效回程')
        setKey(answer.key)
        failures = 0
        for (const item of answer.items) {
          const work = request(item).then(reply => signal.aborted ? undefined : call('POST', PATH, reply, { signal }))
            .catch(() => {}).finally(() => running.delete(work))
          running.add(work)
        }
      } catch {
        if (signal.aborted) break
        if (!failures++) log('公司工作台的杭州直连暂不可用，正在重连')
        await pause(Math.min(1500 * failures, 30_000), undefined, { signal }).catch(() => {})
      }
    }
  }
  void receive()
  return () => stop.abort()
}
