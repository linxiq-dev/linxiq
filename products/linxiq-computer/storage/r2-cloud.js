/**
 * Linxiq 1.0 R2 Cloud Drive HTTP Adapter & Runtime Wrapper (M2.2/M2.3).
 *
 * Bridges `createDriveSyncEngine` (`storage/sync.js`) directly to the Control Plane's
 * 1.0 R2 Cloud Drive API (`/api/v1/storage/{objects,direct,uploads,download,delete,restore,quota,revisions}`).
 *
 * Preserves exact 409 CONFLICT metadata (`currentRev`, `sha256`, `updatedAt`, `updatedByDevice`)
 * so `storage/sync.js` pauses ONLY the conflicting path without creating conflict copies.
 */
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createDriveSyncEngine } from './sync.js'

function parseConflictError(status, payload, fallbackMessage) {
  const errObj = payload?.error ?? payload ?? {}
  const details = errObj.details ?? payload?.details ?? {}
  const code = errObj.code ?? (status === 409 ? 'CONFLICT' : 'STORAGE_ERROR')
  const message = errObj.message ?? fallbackMessage ?? `Storage API error (HTTP ${status})`
  return Object.assign(new Error(message), {
    status,
    code,
    ...(details.currentRev !== undefined ? { currentRev: details.currentRev } : {}),
    ...(details.sha256 !== undefined ? { sha256: details.sha256 } : {}),
    ...(details.updatedAt !== undefined ? { updatedAt: details.updatedAt } : {}),
    ...(details.updatedByDevice !== undefined ? { updatedByDevice: details.updatedByDevice } : {}),
    details,
  })
}

/**
 * Creates a `cloud` adapter compatible with `createDriveSyncEngine` (`storage/sync.js`).
 */
export function createR2CloudAdapter({
  server,
  token,
  fetchImpl = globalThis.fetch,
} = {}) {
  const resolveServer = () => (typeof server === 'function' ? server() : server)
  const resolveToken = async () => (typeof token === 'function' ? await token() : token)

  async function api(method, path, body) {
    const base = resolveServer()
    if (!base) throw Object.assign(new Error('请先登录 Linxiq 账号'), { code: 'NOT_SIGNED_IN' })
    const bearer = await resolveToken()
    const headers = { authorization: `Bearer ${bearer}` }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetchImpl(new URL(path, base), {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const payload = await res.json().catch(() => null)
    if (!res.ok) {
      throw parseConflictError(res.status, payload, `Storage ${method} ${path} failed (${res.status})`)
    }
    return payload
  }

  return {
    async list({ prefix, includeDeleted = true } = {}) {
      const items = []
      let cursor = null
      for (let page = 0; page < 100; page++) {
        const qs = new URLSearchParams({ limit: '200' })
        if (includeDeleted) qs.set('includeDeleted', '1')
        if (prefix) qs.set('prefix', prefix)
        if (cursor) qs.set('cursor', cursor)
        const res = await api('GET', `/api/v1/storage/objects?${qs.toString()}`)
        if (Array.isArray(res?.items)) items.push(...res.items)
        if (!res?.nextCursor) break
        cursor = res.nextCursor
      }
      return { items }
    },

    async putDirect({ path, baseRev, bytes }) {
      const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
      const res = await api('PUT', '/api/v1/storage/direct', {
        path,
        baseRev,
        contentBase64: buf.toString('base64'),
      })
      return res?.object ?? res
    },

    async initUpload({ path, baseRev, sizeBytes, sha256 }) {
      const res = await api('POST', '/api/v1/storage/uploads', {
        path,
        baseRev,
        sizeBytes,
        sha256,
      })
      return {
        ...res,
        putUrl: res.putUrl ?? res.uploadUrl,
        uploadUrl: res.uploadUrl ?? res.putUrl,
      }
    },

    async uploadToPresignedUrl(putUrl, filePath, { sizeBytes, sha256, headers = {} } = {}) {
      const bytes = await readFile(filePath)
      const putHeaders = { ...headers }
      if (sizeBytes !== undefined && !putHeaders['content-length'] && !putHeaders['Content-Length']) {
        putHeaders['content-length'] = String(bytes.byteLength)
      }
      if (sha256 && !putHeaders['x-amz-content-sha256'] && !putHeaders['X-Amz-Content-Sha256']) {
        // Only pass custom headers returned by Control Plane unless absent
      }
      const res = await fetchImpl(putUrl, {
        method: 'PUT',
        headers: putHeaders,
        body: bytes,
        redirect: 'error',
        signal: AbortSignal.timeout(10 * 60_000),
      })
      if (!res.ok) {
        throw Object.assign(new Error(`Presigned R2 PUT failed (HTTP ${res.status})`), {
          status: res.status,
          code: 'STORAGE_UPLOAD_FAILED',
        })
      }
    },

    async finalizeUpload(uploadId) {
      const res = await api('POST', `/api/v1/storage/uploads/${encodeURIComponent(uploadId)}/finalize`, {})
      return res?.object ?? res
    },

    async download(path, { rev } = {}) {
      const qs = new URLSearchParams({ path })
      if (rev !== undefined) qs.set('rev', String(rev))
      const meta = await api('GET', `/api/v1/storage/download?${qs.toString()}`)
      const targetUrl = meta?.url ?? meta?.downloadUrl
      if (!targetUrl) {
        throw Object.assign(new Error('Storage download URL missing'), { code: 'STORAGE_DOWNLOAD_FAILED' })
      }
      const res = await fetchImpl(targetUrl, {
        method: 'GET',
        redirect: 'follow',
        signal: AbortSignal.timeout(5 * 60_000),
      })
      if (!res.ok) {
        throw Object.assign(new Error(`R2 download failed (HTTP ${res.status})`), {
          status: res.status,
          code: 'STORAGE_DOWNLOAD_FAILED',
        })
      }
      const buf = Buffer.from(await res.arrayBuffer())
      if (meta?.sha256) {
        const actual = createHash('sha256').update(buf).digest('hex')
        if (actual !== String(meta.sha256).toLowerCase()) {
          throw Object.assign(new Error(`R2 checksum mismatch for ${path}`), { code: 'STORAGE_CHECKSUM_MISMATCH' })
        }
      }
      return buf
    },

    async delete({ path, baseRev }) {
      const res = await api('POST', '/api/v1/storage/delete', { path, baseRev })
      return res?.object ?? res
    },

    async restore({ path, baseRev, targetRev }) {
      const body = { path, baseRev, ...(targetRev !== undefined ? { targetRev } : {}) }
      const res = await api('POST', '/api/v1/storage/restore', body)
      return res?.object ?? res
    },

    async quota() {
      return api('GET', '/api/v1/storage/quota')
    },

    async revisions(path) {
      return api('GET', `/api/v1/storage/revisions?path=${encodeURIComponent(path)}`)
    },
  }
}

/**
 * Convenience lifecycle helper binding `createR2CloudAdapter` + `createDriveSyncEngine`.
 */
export async function startV1DriveSync({
  metaDir,
  driveDir,
  server,
  token,
  deviceId = 'local',
  isOnline = () => true,
  registerSidebarShortcut = true,
  fetchImpl = globalThis.fetch,
  log = () => {},
}) {
  const cloud = createR2CloudAdapter({ server, token, fetchImpl })
  const engine = await createDriveSyncEngine({
    metaDir,
    driveDir,
    cloud,
    deviceId,
    isOnline,
    registerSidebarShortcut,
    log,
  })
  return { cloud, engine }
}
