/**
 * Private encrypted recovery points on another computer of the owner. Keep them out of the
 * old writer's backup namespace and epoch. Neither caller can supply paths, key material,
 * or executable requests. Only an authenticated publisher may read or append a sealed file.
 */
import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import { createCopies } from '../../../core/sdk/company-backup/files.js'
import { companyError } from './service.js'

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const DIGEST = /^[a-f0-9]{64}$/
const valid = (pattern, value) => typeof value === 'string' && pattern.test(value)
const required = ok => { if (!ok) throw companyError('NOT_ALLOWED', '备份授权、发布电脑或目标已变化') }
const CHUNK = 192 * 1024
const MAX = 512 * 1024 * 1024
const piece = value => {
  required(typeof value === 'string' && value.length <= 4 * CHUNK / 3)
  const bytes = Buffer.from(value, 'base64')
  required(bytes.length > 0 && bytes.length <= CHUNK && bytes.toString('base64') === value)
  return bytes
}
const scope = p => {
  required(valid(UUID, p.companyId) && valid(UUID, p.serviceId) && valid(UUID, p.backup) && valid(DIGEST, p.digest) &&
    Number.isSafeInteger(p.bytes) && p.bytes > 0 && p.bytes <= MAX)
  return { companyId: p.companyId, serviceId: p.serviceId, backup: p.backup, digest: p.digest, bytes: p.bytes }
}
const part = (p, size) => {
  required(Number.isSafeInteger(p.offset) && p.offset >= 0 && p.offset < size)
  if (p.act === 'read') return { offset: p.offset }
  required(p.act === 'append')
  const bytes = piece(p.data)
  required(p.offset + bytes.length <= size)
  if (!p.offset) required(bytes.subarray(0, 11).equals(Buffer.from('LXCOMPANY1\n')))
  return { offset: p.offset, data: p.data }
}

export function createPluginCopies({ home, folder, prepare, me, computers, ask, request }) {
  let provider, serving
  const leases = new Map(), sending = new Map()
  const expire = cache => {
    const now = Date.now()
    for (const [id, lease] of cache) if (lease.expires <= now) cache.delete(id)
    required(cache.size < 128)
  }
  const choices = async () => (await computers()).filter(x => !x.here && typeof x.id === 'string' && x.id.length > 0 && x.id.length <= 100)
    .map(({ id, name, online }) => ({ id, name, online: online === true }))
  async function outbound(p, ctx, current) {
    required(ctx.pluginId === 'company' && current() && valid(UUID, p.companyId) && valid(UUID, p.serviceId))
    if (p.act === 'targets') {
      const devices = await choices()
      required(current())
      return { devices }
    }
    const fixed = scope(p), target = p.target
    const key = JSON.stringify([ctx.accountScope, target, fixed])
    expire(sending)
    if (p.act === 'start') {
      const allowed = (await choices()).find(x => x.id === target && x.online)
      required(allowed && current())
      const response = await ask(target, { op: 'resident.backup', act: 'start', ...fixed }, ctx.signal)
      required(current() && valid(UUID, response?.lease) && response.target === target && Number.isSafeInteger(response.size) &&
        response.size >= 0 && response.size <= fixed.bytes)
      sending.set(key, { lease: response.lease, expires: Date.now() + 60_000 })
      return { size: response.size }
    }
    const lease = sending.get(key)
    required(lease && current())
    const packet = { op: 'resident.backup', act: p.act, lease: lease.lease, ...fixed }
    if (p.act !== 'sum') Object.assign(packet, part(p, fixed.bytes))
    const answer = await ask(target, packet, ctx.signal)
    required(current())
    if (p.act === 'sum') {
      sending.delete(key)
      required(answer?.size === fixed.bytes && answer.sha256 === fixed.digest)
      return { verified: true }
    }
    if (p.act === 'read') {
      const got = piece(answer?.data)
      required(got.length === Math.min(CHUNK, fixed.bytes - p.offset))
      return { data: answer.data }
    }
    required(answer?.taken && answer.size === p.offset + piece(p.data).length)
    return { size: answer.size }
  }
  async function receive(p, caller, signal) {
    const account = folder(), own = await me(), fixed = scope(p)
    const current = () => required(account && folder() === account && !signal?.aborted && !caller.agent &&
      caller.user === own.user && caller.identity && caller.identity !== own.identity && caller.endpoint)
    current()
    const identity = JSON.stringify([account, caller.endpoint, caller.identity, fixed])
    const file = 'r.1.' + fixed.backup.replaceAll('-', '') + '.' + fixed.digest
    expire(leases)
    if (p.act === 'start') {
      const auth = await request('POST', '/api/v1/services/resident-publisher', { company: fixed.companyId, service: fixed.serviceId },
        { signal, timeoutMs: 8_000 })
      current()
      required(auth?.userId === own.user && auth.publisher?.identity === caller.identity)
      if (serving !== account) {
        const root = join(home, 'company-plugin-copies')
        await prepare?.(root)
        current()
        provider = createCopies({ folder: join(root, basename(account)) })
        serving = account
      }
      const store = provider.of(fixed.companyId, 1)
      const size = (await store.list()).items.find(x => x.name === file)?.size ?? 0
      current()
      const lease = randomUUID()
      leases.set(lease, { identity, expires: Date.now() + 65_000, store })
      return { lease, target: own.identity, size }
    }
    const session = leases.get(p.lease)
    required(session?.identity === identity)
    const { store } = session
    if (p.act === 'sum') {
      const answer = await store.sum(file)
      current()
      return answer
    }
    const check = part(p, fixed.bytes)
    if (p.act === 'read') {
      const bytes = await store.read(file, check.offset, Math.min(CHUNK, fixed.bytes - check.offset))
      current()
      return { data: bytes.toString('base64') }
    }
    return store.append(file, check.offset, piece(check.data))
  }
  return { receive, outbound }
}
