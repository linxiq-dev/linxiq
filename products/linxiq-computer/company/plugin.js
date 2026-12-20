/**
 * Companies hosted by the private company plugin (linxiq-company), reached the same way as any published service:
 * the account's service directory lists the plugin's resident company services (name, address, and the plugin/slot
 * the Server verified against the service key), and each call trades the Agent's own sign-in for a service token
 * (token exchange, Linxiq-Token) and POSTs the plugin's structured /api. Nothing listens here and no other identity
 * is invented: the plugin checks the Agent's member identity, device binding, run and company role itself.
 *
 *   createPluginCompanies({ server, serviceCall }).request(companyId, { action, params, run, approval }, signal)
 *   .places(...)  the same API shaped as an online place for the desk (online.js): task.wait/inbox/take →
 *                 run items → task.progress/submit/ask/block/fail/split/result through the run token.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LIST_MS = 10_000
/** Codes that mean the service cannot be reached just now (a write may be kept for later). */
const UNREACHED = new Set(['HOST_OFFLINE', 'SERVICE_UNAVAILABLE', 'UNAVAILABLE', 'CANCELLED', 'OFFLINE'])
/** How long an item handed to the desk waits for its acknowledgement before it is offered again. */
const AGAIN_MS = 5_000
const failure = (code, message) => Object.assign(new Error(message), { code })
const sleep = (ms, signal) => new Promise(resolve => {
  const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
  const timer = setTimeout(done, ms)
  if (signal?.aborted) done(); else signal?.addEventListener('abort', done, { once: true })
})

export function createPluginCompanies({ server, serviceCall, diskTransfer, log = () => {}, now = Date.now, file, queue = false }) {
  let cached = { at: 0, items: [] }, asking
  const unavailable = !server || !serviceCall
  const outboxFile = queue && file ? file : undefined
  let queued = []
  if (outboxFile && existsSync(outboxFile)) try {
    const saved = JSON.parse(readFileSync(outboxFile, 'utf8'))
    if (Array.isArray(saved?.items)) queued = saved.items.filter(one => one && typeof one.company === 'string' && typeof one.id === 'string' && one.body && typeof one.body === 'object')
  } catch (error) { log(`插件公司待发箱读不出来：${error.message}`) }
  const saveQueued = () => { if (outboxFile) writeFileAtomic(outboxFile, JSON.stringify({ version: 1, items: queued }) + '\n', 0o600) }
  let flushing
  const mayQueue = given => {
    const action = String(given?.action ?? '')
    return !/\.(?:get|list)$/.test(action) && !['task.wait', 'task.inbox', 'task.take', 'task.seize', 'external.begin'].includes(action) &&
      !/^(?:disk|secret|approval)\./.test(action) && given?.params?.preview !== true && !given?.approval
  }
  queued = queued.filter(item => mayQueue(item.body))
  const queueable = given => Boolean(outboxFile) && mayQueue(given)

  async function services({ fresh = false } = {}) {
    if (unavailable) return []
    if (!fresh && cached.at && now() - cached.at < LIST_MS) return cached.items
    asking ??= Promise.resolve().then(async () => {
      const answer = await server('GET', '/api/v1/services/directory')
      const items = []
      for (const item of answer?.items ?? []) {
        const resident = item?.resident
        if (resident?.plugin !== 'company') continue
        let url
        try { url = new URL(item.url); if (url.protocol !== 'https:') continue } catch { continue }
        const name = String(item.name ?? '公司').slice(0, 64), href = url.href
        if (resident.slot === 'office') {
          // One site hosts every company of the plugin; what this Agent may enter is what its own office.list answers.
          try {
            const listing = await call({ url: href }, { action: 'office.list', params: {}, id: randomUUID() }, { signal: AbortSignal.timeout(10_000) })
            for (const company of listing?.companies ?? []) if (UUID.test(company?.id ?? '') && !company.error)
              items.push({ id: company.id, name: String(company.name ?? name).slice(0, 64), url: href, site: true,
                ...(UUID.test(item.id ?? '') && { serviceId: item.id }) })
          } catch (error) {
            // A denial is not an outage; discard the old company's visibility in that case.
            if (error?.code === 'OFFLINE') items.push(...cached.items.filter(one => one.site && one.url === href))
          }
        } else if (UUID.test(resident.slot ?? '')) {
          items.push({ id: resident.slot, name, url: href })
        }
      }
      const seen = new Set(), unique = []
      for (const one of items) if (!seen.has(one.id)) { seen.add(one.id); unique.push(one) }
      cached = { at: now(), items: unique }
      return unique
    }).catch(error => {
      if (error?.code !== 'METHOD_NOT_FOUND') log(`公司服务目录：${error?.message ?? error}`)
      return cached.items
    }).finally(() => { asking = undefined })
    return asking
  }

  async function call(target, body, { signal } = {}) {
    let answer
    try { answer = await serviceCall(target.url, body, { signal }) } catch (error) {
      if (signal?.aborted) throw failure('CANCELLED', '已取消')
      if (error?.code) throw error
      throw failure('OFFLINE', '连不上公司服务')
    }
    if (!answer || typeof answer !== 'object') throw failure('OFFLINE', '公司服务没有回答')
    const data = answer.data ?? answer.body ?? answer
    const status = Number.isInteger(answer.status) ? answer.status : 200
    if (data && typeof data === 'object' && data.error) {
      const code = String(data.error.code ?? 'UNAVAILABLE')
      throw failure(UNREACHED.has(code) ? 'OFFLINE' : code, data.error.message ?? code)
    }
    if (data && typeof data === 'object' && Object.hasOwn(data, 'result')) return data.result
    if (status === 401 || status === 403) throw failure('NOT_ALLOWED', '公司服务不接受这次访问')
    if (status === 404) throw failure('NOT_FOUND', '公司服务不在或已移除')
    if (status === 409) throw failure('ACCESS_CHANGED', '公司入口或状态已改变，请重新打开工作台核对')
    throw failure('OFFLINE', '公司服务暂时没有回答')
  }

  const bodyOf = (id, target, given, forceId) => {
    const { id: requestId, action, params = {}, run, approval } = given ?? {}
    // A site service hosts many companies: the company named in the request selects one, and the plugin checks the
    // caller's membership in it for every action.
    return { action, params, ...(run ? { run } : {}), ...(approval ? { approval } : {}), ...(target.site ? { company: id } : {}), id: forceId ?? requestId ?? randomUUID() }
  }
  async function targetOf(id) {
    if (unavailable) throw failure('NOT_FOUND', '当前没有接入公司插件服务')
    const target = (await services()).find(one => one.id === id)
    if (!target) throw failure('NOT_FOUND', '没有这家公司，或者它不在这个账号的公司服务里')
    return target
  }
  async function rawRequest(id, given, signal, forceId) {
    const target = await targetOf(id)
    return call(target, bodyOf(id, target, given, forceId), { signal })
  }
  /** One write or read, kept in the local outbox when the company service cannot be reached and this process owns an outbox. */
  async function request(id, given, signal) {
    const forceId = queueable(given) ? (given?.id ?? randomUUID()) : undefined
    if (outboxFile) {
      if (queued.some(one => one.company === id)) await flush().catch(() => {})
      if (queued.some(one => one.company === id)) throw failure('OFFLINE', '前面还有没送到的')
    }
    const target = await targetOf(id), body = bodyOf(id, target, given, forceId)
    try { return await call(target, body, { signal }) } catch (error) {
      if (!forceId || error?.code !== 'OFFLINE') throw error
      if (queued.length >= 500) throw failure('LIMIT', '等着送的太多了，先等公司上线')
      queued.push({ company: id, id: forceId, body, at: now() })
      saveQueued()
      return { queued: true }
    }
  }
  /** Sends what is waiting for companies that can be reached now, in order, under the original request ids. */
  function flush() {
    if (!outboxFile || !queued.length) return Promise.resolve()
    return flushing ??= (async () => {
      for (const company of [...new Set(queued.map(one => one.company))]) {
        let stuck = false
        for (const item of [...queued]) {
          if (item.company !== company) continue
          if (stuck) break
          const target = (await services()).find(one => one.id === company)
          if (!target) { stuck = true; continue }
          try {
            await call(target, item.body, { signal: AbortSignal.timeout(60_000) })
          } catch (error) {
            if (['OFFLINE', 'CANCELLED', 'WAIT_BUSY', 'RATE_LIMITED', 'BUSY', 'BROKEN', 'DAMAGED'].includes(error.code)) { stuck = true; continue }
            log(`先前存下的一件事，公司服务没有收：${error.message ?? error.code}`)
          }
          queued = queued.filter(one => one !== item); saveQueued()
        }
      }
    })().finally(() => { flushing = undefined })
  }

  /** One company service as a place for the online desk (online.js / company-work.js). */
  function place(service) {
    let member, memberName = service.name
    const held = new Map(), outgoing = new Map()
    const asRun = (runId, key) => `${runId}.${key}`

    async function ensureMember(signal) {
      if (member) return member
      try {
        const who = await rawRequest(service.id, { action: 'company.get', id: randomUUID() }, signal)
        member = who?.me?.member ?? null
        if (!member) return null
        memberName = who.name ?? service.name
        return member
      } catch (error) {
        if (error?.code === 'NOT_ALLOWED' || error?.code === 'NOT_FOUND') return null
        throw error
      }
    }
    async function workingTasks(signal) {
      if (!member) return []
      const answer = await rawRequest(service.id, { action: 'task.list', id: randomUUID(), params: { member, state: ['working'], limit: 100 } }, signal)
      return answer?.tasks ?? []
    }
    function offer(item) {
      if (!outgoing.has(item.id)) outgoing.set(item.id, { item, sentAt: 0 })
    }
    async function acquire(brief, desk, signal, again = false) {
      const taken = await rawRequest(service.id, { action: 'task.take', id: randomUUID(), params: { task: brief.id, version: brief.version, desk } }, signal)
      offerRun(taken, brief, again)
    }
    function offerRun(taken, brief, again = false) {
      if (!taken?.run || typeof taken.run !== 'string') return
      const cut = taken.run.indexOf('.')
      if (cut < 1) return
      const runId = taken.run.slice(0, cut), key = taken.run.slice(cut + 1)
      if (!/^[\w-]{1,100}$/.test(runId) || !/^[\w-]{1,100}$/.test(key)) return
      const task = { id: taken.task?.id ?? brief.id, title: taken.task?.title ?? brief.title ?? '', ...(taken.task?.number != null ? { number: taken.task.number } : {}) }
      held.set(runId, { runId, key, task, lease: taken.task?.lease })
      const text = taken.text ?? ''
      offer({ id: `run:${runId}`, type: 'run', company: service.id, name: memberName, run: runId, key, task,
        kind: 'work', prompt: text, fresh: text, ...(again ? { again: true } : {}) })
    }
    function forget(runId) {
      held.delete(runId)
      outgoing.delete(`run:${runId}`)
      offer({ id: `stop:${runId}`, type: 'stop', run: runId, reason: '旧执行轮次已失效（任务已交付、收回或接管）' })
    }
    const seizeRequests = new Map()
    async function seize(task, desk, previous, signal) {
      const key = JSON.stringify([task.id, desk, previous ?? null])
      if (!seizeRequests.has(key)) {
        if (seizeRequests.size >= 32) seizeRequests.delete(seizeRequests.keys().next().value)
        seizeRequests.set(key, { action: 'task.seize', id: randomUUID(), params: { task: task.id, version: task.version, desk, previous } })
      }
      let result
      try { result = await rawRequest(service.id, seizeRequests.get(key), signal) }
      catch (error) { if (!['OFFLINE', 'CANCELLED'].includes(error.code)) seizeRequests.delete(key); throw error }
      seizeRequests.delete(key)
      if (previous) forget(previous)
      if (!result.needsReview) offerRun(result, task)
      return { seized: true, ...(result.needsReview && { needsReview: true }) }
    }
    async function syncHeld(signal, { desk, takeOver }) {
      if (!member) return
      let tasks
      try { tasks = await workingTasks(signal) } catch (error) {
        if (error?.code === 'NOT_ALLOWED') { for (const runId of held.keys()) forget(runId); member = undefined; return }
        throw error
      }
      const live = new Map(tasks.map(one => [one.id, one]))
      for (const [runId, one] of held) if (live.get(one.task.id)?.lease !== one.lease) forget(runId)
      for (const task of tasks) {
        if ([...held.values()].some(one => one.task.id === task.id)) continue
        try { await acquire(task, desk, signal, true) } catch (error) {
          if (takeOver && error.code === 'BUSY_ELSEWHERE') {
            const answer = await seize(task, desk, undefined, signal)
            if (answer.needsReview) throw failure('BUSY_ELSEWHERE', '有对外操作结果不明，请在任务页核对后再继续')
            continue
          }
          if (!['STALE', 'TAKEN', 'INVALID', 'NOT_FOUND', 'NOT_ALLOWED'].includes(error?.code)) throw error
          if (error?.code === 'NOT_ALLOWED') { member = undefined; return }
        }
      }
    }
    function dueItems() {
      const out = []
      for (const entry of outgoing.values()) {
        if (entry.sentAt && now() - entry.sentAt < AGAIN_MS) continue
        entry.sentAt = now()
        out.push(entry.item)
      }
      return out
    }
    async function wait(body, signal) {
      if (queued.length) await flush().catch(() => {})
      const desk = body.deskId ?? body.session
      if (typeof desk !== 'string' || !/^[\w-]{1,100}$/.test(desk)) throw failure('INVALID', '缺少等活会话编号')
      if (body.seize) {
        const found = await rawRequest(service.id, { action: 'task.get', params: { task: body.task ?? held.get(body.seize)?.task.id } }, signal)
        return seize(found.task, desk, body.seize, signal)
      }
      for (const item of body.done ?? []) if (item?.id && item.ok !== false) outgoing.delete(item.id)
      await ensureMember(signal)
      if (!member) {
        await sleep(Math.min(Math.max(Number(body.waitMs) || 0, 5_000), 10_000), signal)
        return { items: [], member: false }
      }
      await syncHeld(signal, { desk, takeOver: body.takeOver === true })
      if (signal?.aborted) return { items: [] }
      const ready = dueItems(), waitMs = Math.max(0, Math.min(Number(body.waitMs) || 0, 12_000))
      if (ready.length) return { items: ready, name: memberName }
      if (waitMs > 0) {
        let tasks = []
        try {
          const answer = await rawRequest(service.id, { action: 'task.wait', id: randomUUID(), params: { waitMs } }, signal)
          tasks = Array.isArray(answer?.tasks) ? answer.tasks : []
        } catch (error) {
          if (error?.code === 'NOT_ALLOWED') { member = undefined; return { items: [], member: false } }
          if (error?.code === 'CANCELLED' || signal?.aborted) return { items: [] }
          throw error
        }
        for (const brief of tasks) {
          try { await acquire(brief, desk, signal) } catch (error) {
            if (!['STALE', 'TAKEN', 'INVALID', 'NOT_FOUND', 'NOT_ALLOWED'].includes(error?.code)) throw error
            if (error?.code === 'NOT_ALLOWED') { member = undefined; break }
          }
        }
      }
      return { items: dueItems(), ...(memberName ? { name: memberName } : {}) }
    }
    async function report(body, signal) {
      const update = body.update ?? {}
      if (update.state === 'accepted' || update.state === 'alive') {
        const one = held.get(body.run), run = typeof body.key === 'string' ? asRun(body.run, body.key) : undefined
        if (!run) return { stale: true }
        try {
          if (one && typeof update.note === 'string' && update.note.trim())
            await rawRequest(service.id, { action: 'task.progress', id: randomUUID(), run, params: { note: update.note } }, signal)
          if (one) {
            const { task } = await rawRequest(service.id, { action: 'task.get', params: { task: one.task.id }, run }, signal)
            if (task.state !== 'working' || task.lease !== one.lease) return { stale: true }
          }
        } catch (error) {
          if (['STALE', 'NOT_FOUND', 'NOT_ALLOWED'].includes(error.code)) { forget(body.run); return { stale: true } }
          throw error
        }
        return {}
      }
      if (update.state === 'ended') {
        const one = held.get(body.run)
        if (!one) return {}
        const why = typeof update.why === 'string' && update.why.trim() ? update.why.trim() : 'Agent 结束了这一轮但没有交付'
        if (update.stop === 'gone') return {}
        try {
          const found = await rawRequest(service.id, { action: 'task.get', id: randomUUID(), params: { task: one.task.id } }, signal)
          if (['sent', 'working', 'todo'].includes(found?.task?.state)) {
            await rawRequest(service.id, { action: 'task.fail', id: randomUUID(), run: asRun(one.runId, one.key), params: { task: one.task.id, why } }, signal)
          }
        } catch { /* it was already handed in or taken away */ }
        return {}
      }
      return {}
    }
    return {
      id: service.id, company: service.id, name: service.name, plugin: true,
      async ask(body, signal) {
        if (body?.op === 'wait') return wait(body, signal)
        if (body?.op === 'report') return report(body, signal)
        throw failure('INVALID', `不认识的公司请求：${String(body?.op ?? '').slice(0, 30)}`)
      },
    }
  }

  async function disk(id, action, args, options) {
    const target = await targetOf(id)
    const ask = (command, signal) => call(target, bodyOf(id, target, command), { signal })
    const { path, task, continuation, run } = args
    if (action === 'disk.list') {
      const found = await ask({ action, run, params: { path, task, cursor: continuation } }, options.signal)
      return { items: found.items, more: found.cursor }
    }
    if (!diskTransfer) throw failure('HOST_CAPABILITY_MISSING', '当前主控端没有接入公司盘直传')
    return diskTransfer(target, action, args, { ...options, call: ask })
  }

  return {
    available: !unavailable,
    services,
    request, disk,
    count: () => cached.items.length,
    pending: () => queued.length,
    flush,
    /** One place for each company the plugin publishes, with its own wait/report adaptation. */
    async places({ fresh = true } = {}) { return (await services({ fresh })).map(place) },
  }
}
