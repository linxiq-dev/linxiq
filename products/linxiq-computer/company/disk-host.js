/** R2 control plane. Files travel directly between the requesting computer and the bucket. */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { companyError } from './service.js'
import { PART, diskRequest, diskProxy } from './disk-transfer.js'

const LIFE = 3 * 3600, algorithm = 'AWS4-HMAC-SHA256'
const hash = text => createHash('sha256').update(text).digest('hex')
const mac = (key, text) => createHmac('sha256', key).update(text).digest()
const encode = value => encodeURIComponent(value).replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase())
const sorted = params => Object.entries(params).map(([k, v]) => encode(k) + '=' + encode(v)).sort().join('&')
const invalid = message => { throw companyError('INVALID', message) }
const malformed = () => { throw companyError('BROKEN', '公司盘返回的文件信息不完整，请再试一次') }

/** Path-style S3, region auto. Sign the exact encoded path, query and required headers, without any network access. */
export function presign(keys, method, key, { query = {}, headers = {}, at = Date.now() } = {}) {
  const origin = keys.endpoint ?? `https://${keys.account}.r2.cloudflarestorage.com`
  const uri = '/' + [keys.bucket, ...key ? key.split('/') : []].map(encode).join('/')
  const stamp = new Date(at).toISOString().replace(/[-:]|\.\d{3}/g, ''), day = stamp.slice(0, 8), scope = day + '/auto/s3/aws4_request'
  const fields = { ...headers, host: new URL(origin).host }, names = Object.keys(fields).sort(), signed = names.join(';')
  const params = sorted({ ...query, 'X-Amz-Algorithm': algorithm, 'X-Amz-Credential': keys.accessKeyId + '/' + scope,
    'X-Amz-Date': stamp, 'X-Amz-Expires': LIFE, 'X-Amz-SignedHeaders': signed })
  const canonical = [method, uri, params, names.map(name => name + ':' + fields[name] + '\n').join(''), signed, 'UNSIGNED-PAYLOAD'].join('\n')
  const signing = [day, 'auto', 's3', 'aws4_request'].reduce(mac, 'AWS4' + keys.secretAccessKey)
  const signature = mac(signing, [algorithm, stamp, scope, hash(canonical)].join('\n')).toString('hex')
  return { url: origin + uri + '?' + params + '&X-Amz-Signature=' + signature, headers, expires: Math.floor(at / 1000) * 1000 + LIFE * 1000 }
}

// Only read the flat elements used by S3. Decode once, never expand XML entities or interpolate unescaped input.
const xml = s => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c])
const unxml = s => s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (_, v) => v.startsWith('#') ? String.fromCodePoint(Number(v.slice(1).replace(/^x/, '0x'))) : ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[v])
const field = (s, tag) => {
  const value = s.match(new RegExp('<' + tag + '>([^<]*)</' + tag + '>'))?.[1]
  return value === undefined ? undefined : unxml(value)
}
const number = value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : malformed()
const goodSha = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
const validSize = n => Number.isSafeInteger(n) && n >= 0 && n <= PART * 10000
const etag = value => typeof value === 'string' && /^"?[\w-]{1,128}"?$/.test(value)
const first = size => Array.from({ length: Math.min(4, Math.ceil(size / PART)) }, (_, i) => i + 1)

export function bucketClient(keys, { home, signal, now = Date.now } = {}) {
  const sign = (method, key, options) => presign(keys, method, key, { at: now(), ...options })
  async function call(method, key, query = {}, headers = {}, body) {
    const { url } = sign(method, key, { query, headers })
    const response = await diskRequest(url, { method, headers, body, signal, proxy: diskProxy(home, url), timeout: 24000 })
    if (response.status === 404) throw companyError('NOT_FOUND', '公司盘里没有这个文件，或上传已过期')
    if (response.status === 412) throw companyError('TAKEN', '交付文件不能覆盖，请换个文件名')
    if (response.status < 200 || response.status >= 300) throw companyError('BROKEN', `公司盘没有接受请求（${response.status}），请核对钥匙和桶的设置`)
    if (method === 'HEAD') return response.headers
    const result = response.body.toString()
    if (/<Error[ >]/.test(result)) malformed()
    return result
  }
  async function list(prefix, continuation) {
    const result = await call('GET', '', { 'list-type': 2, 'max-keys': 1000, prefix, ...(continuation ? { 'continuation-token': continuation } : {}) })
    if (!result.includes('<ListBucketResult')) malformed()
    const items = [...result.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map(([, item]) => {
      const path = field(item, 'Key'), size = number(field(item, 'Size')), at = Date.parse(field(item, 'LastModified'))
      if (!path?.startsWith(prefix) || !Number.isFinite(at)) malformed()
      return { path, size, at }
    })
    const more = field(result, 'NextContinuationToken') ?? null
    if (field(result, 'IsTruncated') === 'true' && (!more || more === continuation)) malformed()
    return { items, more }
  }
  async function head(key, expectedLog) {
    const headers = await call('HEAD', key), sha256 = headers['x-amz-meta-sha256']
    if (expectedLog && headers['x-amz-meta-linxiq-log'] !== expectedLog) throw companyError('NOT_FOUND', '这次上传还没有完成')
    if (!goodSha(sha256)) throw companyError('INVALID', '这个文件缺少校验码，请用灵栖重新交一次')
    return { size: number(headers['content-length']), sha256 }
  }
  async function uploaded(key, uploadId) {
    const parts = []
    let marker
    do {
      const result = await call('GET', key, { uploadId, ...(marker ? { 'part-number-marker': marker } : {}) })
      for (const [, part] of result.matchAll(/<Part>([\s\S]*?)<\/Part>/g)) {
        const tag = field(part, 'ETag')
        if (!etag(tag)) malformed()
        parts.push({ n: number(field(part, 'PartNumber')), etag: tag, size: number(field(part, 'Size')) })
      }
      const next = field(result, 'IsTruncated') === 'true' ? number(field(result, 'NextPartNumberMarker')) : null
      if (next !== null && (next <= (marker ?? 0) || next > 10000)) malformed()
      marker = next
    } while (marker)
    return parts
  }
  return { sign, call, list, head, uploaded }
}

export async function measureDisk(bucket, tell) {
  const at = Date.now()
  let bytes = 0, objects = 0, token
  do {
    const { items, more } = await bucket.list('', token)
    for (const item of items) { bytes += item.size; objects++ }
    token = more
  } while (token)
  await tell('disk.stored', { bytes, objects, at })
}

// A resumable upload must belong to this company, caller and key. The ticket holds no credential or URL.
function ticket(keys, company, actor, key, data) {
  const scope = [company, actor.kind, actor.user ?? actor.identity ?? actor.run, actor.device, key, data]
  return mac(keys.secretAccessKey, 'linxiq-disk-v1\n' + JSON.stringify(scope)).toString('base64url')
}
function resume(keys, company, actor, key, value) {
  const [data, proof, extra] = typeof value === 'string' ? value.split('.') : []
  if (!data || !/^[a-zA-Z0-9_-]{43}$/.test(proof ?? '') || extra !== undefined || !timingSafeEqual(Buffer.from(proof), Buffer.from(ticket(keys, company, actor, key, data)))) invalid('这次分块上传不属于这个文件或这台电脑')
  return JSON.parse(Buffer.from(data, 'base64url'))
}

export async function diskOperation({ company, actor, handle, readKeys, home, signal, hosted }, p) {
  if (hosted) throw companyError('ELSEWHERE', '托管的公司还不能用公司盘')
  const core = (action, params) => handle({ actor, via: 'linxiq', action, params })
  const report = (log, state, more = {}) => core('disk.report', { log, state, ...more })
  const { act, path, size, sha256, task, upload } = p
  if (act === 'report') return report(p.log, p.state, { bytes: p.bytes, sha256, why: p.state === 'failed' ? '这次传输没有完成' : undefined })
  const params = { op: act, path, task, ...(act === 'put' ? { size, sha256 } : {}), ...(act === 'get' && p.log ? { log: p.log } : {}), ...(upload ? { upload } : {}) }
  const { log, key } = await core('disk.allow', params)
  try {
    const keys = await readKeys()
    if (!keys) throw companyError('BAD_KEY', '请在放公司的那台电脑上填写公司盘钥匙，搬家后要重新填写')
    const bucket = bucketClient(keys, { home, signal })
    if (act === 'list') {
      if (p.continuation && (typeof p.continuation !== 'string' || p.continuation.length > 8192)) invalid('请重新列出目录')
      const page = await bucket.list(key, p.continuation)
      await report(log, 'done')
      return page
    }
    if (act === 'get') {
      const meta = await bucket.head(key)
      await core('disk.allow', { ...params, ...meta, log })
      return { ...bucket.sign('GET', key), ...meta, log }
    }
    function links({ size, uploadId }, want) {
      if (!Array.isArray(want) || want.length > 64) invalid('一次最多要 64 块')
      const parts = {}
      let expires
      for (const n of want) {
        if (!Number.isInteger(n) || n < 1 || n > Math.ceil(size / PART)) invalid('分块编号不对')
        const signed = bucket.sign('PUT', key, { query: { uploadId, partNumber: n }, headers: { 'content-length': String(Math.min(PART, size - (n - 1) * PART)) } })
        parts[n] = signed.url
        expires ??= signed.expires
      }
      return { partSize: PART, parts, expires }
    }
    if (act === 'put') {
      if (!validSize(size) || !goodSha(sha256)) invalid('交文件先核对文件大小和校验码')
      const headers = { 'x-amz-meta-sha256': sha256 }
      if (size <= PART) return { log, ...bucket.sign('PUT', key, { headers: { ...headers, 'content-length': String(size), ...(key.startsWith('交付/') ? { 'if-none-match': '*' } : {}) } }) }
      const uploadId = field(await bucket.call('POST', key, { uploads: '' }, { ...headers, 'x-amz-meta-linxiq-log': log }), 'UploadId') ?? malformed()
      const data = Buffer.from(JSON.stringify({ uploadId, size, sha256, log })).toString('base64url')
      return { log, upload: data + '.' + ticket(keys, company, actor, key, data), ...links({ uploadId, size }, first(size)) }
    }
    const plan = resume(keys, company, actor, key, upload), query = { uploadId: plan.uploadId }
    async function completed() {
      const found = await bucket.head(key, plan.log)
      if (found.size !== plan.size || found.sha256 !== plan.sha256) invalid('交上去的文件大小或校验码不对')
      await report(plan.log, 'done', { bytes: found.size, sha256: found.sha256 })
    }
    if (act === 'parts') {
      const signed = links(plan, p.want ?? [])
      let uploaded
      try { uploaded = await bucket.uploaded(key, plan.uploadId) } catch (error) {
        if (error.code !== 'NOT_FOUND') throw error
        // A lost completion response and an expired upload both make ListParts say 404.
        try { await completed() } catch (cause) {
          if (cause.code === 'NOT_FOUND') await report(plan.log, 'failed', { bytes: 0, why: '分块上传已过期' })
          throw cause
        }
        await report(log, 'done')
        return { done: true }
      }
      await report(log, 'done')
      return { ...signed, uploaded }
    }
    if (act === 'abort') {
      await bucket.call('DELETE', key, query)
      await report(plan.log, 'failed', { bytes: 0, why: '已放弃这次分块上传' })
    } else if (act === 'done') {
      if (!Array.isArray(p.parts) || p.parts.length !== Math.ceil(plan.size / PART) ||
        p.parts.some((part, i) => part?.n !== i + 1 || !etag(part.etag))) invalid('请按顺序交齐每块的编号和回执')
      const body = '<CompleteMultipartUpload>' + p.parts.map(({ n, etag }) => `<Part><PartNumber>${n}</PartNumber><ETag>${xml(etag)}</ETag></Part>`).join('') + '</CompleteMultipartUpload>'
      await bucket.call('POST', key, query, { 'content-type': 'application/xml' }, body)
      await completed()
    } else invalid('没有这个公司盘操作')
    await report(log, 'done')
    return {}
  } catch (error) {
    await report(log, 'failed', { bytes: 0, why: '公司盘没有办成这次请求' }).catch(() => {})
    throw error
  }
}

/** One instance per open company. Closing a company cancels its inventory, including on a move. */
export function createDiskHost({ company, home, keys, log }) {
  const stop = new AbortController(), readKeys = () => keys.take(company.folder, company.id)
  let timer, measuring, saving = false
  async function measure() {
    const credentials = await readKeys()
    if (credentials) await measureDisk(bucketClient(credentials, { home, signal: stop.signal }), company.tell)
  }
  const scan = () => measuring ??= measure().catch(() => log('公司盘用量没有量到，请检查连接和钥匙')).finally(() => { measuring = undefined })
  return {
    begin() { void scan(); timer = setInterval(scan, 86400000); timer.unref() },
    close() { clearInterval(timer); stop.abort() },
    async connect(caller, given, { onlyNew = false } = {}) {
      if (!caller.person || caller.agent || caller.user !== company.owner) throw companyError('NOT_ALLOWED', '只有老板本人能在放公司的这台电脑上填钥匙')
      if (saving) throw companyError('BUSY', '正在保存公司盘钥匙')
      saving = true
      try {
        if (onlyNew && await readKeys()) throw companyError('TAKEN', '公司已有钥匙，请在公司盘设置里管理')
        if (stop.signal.aborted) throw companyError('CLOSED', '公司已关闭')
        await keys.keep(company.folder, company.id, given)
      } finally { saving = false }
      await measuring
      void scan()
      return { connected: true }
    },
    call: (actor, handle, params, signal) => diskOperation({ company: company.id, actor, handle, readKeys, home, signal: signal ? AbortSignal.any([stop.signal, signal]) : stop.signal }, params),
  }
}
