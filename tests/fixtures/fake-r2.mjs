/** An independent verifier and in-memory S3 subset. Binds only to loopback. */
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'

export const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const escape = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const encode = s => [...Buffer.from(s)].map(b => /[a-zA-Z0-9_.~-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : '%' + b.toString(16).padStart(2, '0').toUpperCase()).join('')
function valid(req, url, keys, now) {
  const q = url.searchParams, stamp = q.get('X-Amz-Date') ?? '', ttl = Number(q.get('X-Amz-Expires'))
  const at = Date.parse(stamp.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z'))
  const day = stamp.slice(0, 8), scope = day + '/auto/s3/aws4_request'
  if (!Number.isFinite(at) || now < at - 60000 || now >= at + ttl * 1000 || !(ttl > 0 && ttl <= 10800) ||
    q.get('X-Amz-Credential') !== keys.accessKeyId + '/' + scope || q.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256') return false
  const names = q.get('X-Amz-SignedHeaders')?.split(';') ?? []
  if (!names.includes('host') || names.some(name => !req.headers[name]) || req.headers['x-amz-meta-sha256'] && !names.includes('x-amz-meta-sha256') || req.headers['x-amz-checksum-sha256'] && !names.includes('x-amz-checksum-sha256')) return false
  const signed = names.map(name => name + ':' + req.headers[name].trim().replace(/\s+/g, ' ')).join('\n')
  const query = [...q].filter(([k]) => k !== 'X-Amz-Signature').map(([k, v]) => encode(k) + '=' + encode(v)).sort().join('&')
  const path = url.pathname.split('/').map(part => encode(decodeURIComponent(part))).join('/')
  const request = `${req.method}\n${path}\n${query}\n${signed}\n\n${names.join(';')}\nUNSIGNED-PAYLOAD`
  let key = Buffer.from('AWS4' + keys.secretAccessKey)
  for (const word of scope.split('/')) key = createHmac('sha256', key).update(word).digest()
  return createHmac('sha256', key).update(`AWS4-HMAC-SHA256\n${stamp}\n${scope}\n${sha(request)}`).digest('hex') === q.get('X-Amz-Signature')
}

export async function fakeR2(t, { lock = true, pageSize = 1000 } = {}) {
  const keys = { account: '0123456789abcdef0123456789abcdef', bucket: 'example-bucket', accessKeyId: 'example-key-id', secretAccessKey: 'example-secret' }
  const objects = new Map(), uploads = new Map(), requests = []
  const api = { keys, requests, objects, uploads, now: Date.now, active: 0, max: 0, corrupt: 0, disconnect: null, expire: null,
    seed(path, body, sha256 = sha(body)) { objects.set(path, { body, sha256, at: api.now() }) } }
  async function handle(req, res) {
    const url = new URL(req.url, keys.endpoint), q = url.searchParams, { method, headers } = req
    const send = (code, bytes = '', fields = {}) => { res.writeHead(code, fields); res.end(bytes) }
    if (!valid(req, url, keys, api.now())) return send(403)
    const [, bucket, ...rest] = url.pathname.split('/'), path = decodeURIComponent(rest.join('/'))
    if (bucket !== keys.bucket) return send(404)
    const id = q.get('uploadId'), upload = uploads.get(id), item = objects.get(path)
    const protectedKey = lock && path.startsWith('交付/') && item && api.now() - item.at < 30 * 86400000
    const range = headers.range?.match(/^bytes=(\d+)-(\d+)$/), n = range ? 1 + Number(range[1]) / (16 * 1024 * 1024) : Number(q.get('partNumber'))
    requests.push({ method, path, n, range: headers.range, id })
    if (api.expire === method && path && !q.has('list-type')) { api.expire = null; req.resume(); return send(403) }
    if (q.has('list-type')) {
      const start = Number(q.get('continuation-token') || 0), prefix = q.get('prefix'), list = [...objects.keys()].filter(key => key.startsWith(prefix)).sort()
      const end = start + Math.min(Number(q.get('max-keys')), pageSize), more = end < list.length
      const contents = list.slice(start, end).map(key => `<Contents><Key>${escape(key)}</Key><Size>${objects.get(key).body.length}</Size><LastModified>${new Date(objects.get(key).at).toISOString()}</LastModified></Contents>`).join('')
      return send(200, `<ListBucketResult><IsTruncated>${more}</IsTruncated>${contents}${more ? '<NextContinuationToken>' + end + '</NextContinuationToken>' : ''}</ListBucketResult>`)
    }
    if (id && (!upload || upload.path !== path)) return send(404)
    if (method === 'POST' && q.has('uploads')) {
      const id = randomUUID()
      uploads.set(id, { path, log: headers['x-amz-meta-linxiq-log'], sha256: headers['x-amz-meta-sha256'], parts: new Map() })
      return send(200, `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`)
    }
    if (method === 'DELETE' && id) { uploads.delete(id); return send(204) }
    if (id && method === 'GET') {
      const list = [...upload.parts].map(([n, part]) => `<Part><PartNumber>${n}</PartNumber><ETag>${escape(part.tag)}</ETag><Size>${part.body.length}</Size></Part>`)
      return send(200, '<ListPartsResult>' + list.join('') + '</ListPartsResult>')
    }
    if (method === 'HEAD') return item ? send(200, '', { 'content-length': item.body.length, 'x-amz-meta-sha256': item.sha256, ...(item.sha256 ? { 'x-amz-checksum-sha256': Buffer.from(item.sha256, 'hex').toString('base64') } : {}), ...(item.log ? { 'x-amz-meta-linxiq-log': item.log } : {}) }) : send(404)
    if (method === 'DELETE') {
      if (protectedKey) return send(403)
      objects.delete(path)
      return send(204)
    }
    api.active++
    api.max = Math.max(api.active, api.max)
    try {
      if (n) await sleep(25)
      if (api.disconnect?.method === method && api.disconnect.n === n) { api.disconnect = null; req.socket.destroy(); return }
      if (method === 'GET') {
        if (!item) return send(404)
        const start = range ? Number(range[1]) : 0, end = range ? Number(range[2]) : item.body.length - 1
        if (range && (start > end || end >= item.body.length)) return send(416)
        let body = item.body.subarray(start, end + 1)
        if (api.corrupt > 0) { api.corrupt--; body = Buffer.from(body); body[0] ^= 1 }
        return send(range ? 206 : 200, body, range ? { 'content-range': `bytes ${start}-${end}/${item.body.length}` } : {})
      }
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      if (id && method === 'PUT') {
        const tag = '"' + sha(body) + '"'
        upload.parts.set(n, { body, tag })
        return send(200, '', { etag: tag })
      }
      if (protectedKey || item && headers['if-none-match'] === '*') return send(412)
      if (id && method === 'POST') {
        const parts = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>(.*?)<\/ETag>/g)].map(([, n, tag], i) => {
          const piece = upload.parts.get(Number(n))
          return Number(n) === i + 1 && piece && escape(piece.tag) === tag ? piece.body : null
        })
        if (!parts.length || parts.includes(null)) return send(400)
        api.seed(path, Buffer.concat(parts), upload.sha256)
        objects.get(path).log = upload.log
        uploads.delete(id)
        if (api.dropCompletion) { api.dropCompletion = false; req.socket.destroy(); return }
        return send(200, '<CompleteMultipartUploadResult/>')
      }
      if (method !== 'PUT') return send(400)
      api.seed(path, body, headers['x-amz-meta-sha256'] ?? (headers['x-amz-checksum-sha256'] ? Buffer.from(headers['x-amz-checksum-sha256'], 'base64').toString('hex') : undefined))
      return send(200)
    } finally { api.active-- }
  }
  const server = createServer((req, res) => handle(req, res).catch(() => res.destroy()))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  keys.endpoint = 'http://127.0.0.1:' + server.address().port
  t.after(() => { server.closeAllConnections(); server.close() })
  return api
}
