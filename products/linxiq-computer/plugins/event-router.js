import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const HOUR = 60 * 60_000
const MAX_WAIT_MS = 25_000
const MAX_TEXT_BYTES = 16 * 1024
const MAX_WAITERS = 64
const AUDIT_SIZE = 128
const OUTCOMES = ['delivered', 'failed', 'unknown', 'revoked', 'expired']
const IDENTIFIER = /^[^\s\p{C}]+$/u
const EVENT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/
const ECHO_FLAGS = ['self', 'isSelf', 'fromSelf', 'fromMe', 'outbound', 'isOutbound', 'echo', 'isEcho', 'bot', 'isBot', 'fromBot', 'generatedByPlugin']
const HASH = /^[0-9a-f]{64}$/
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const id = value => typeof value === 'string' && value.length <= 256 && IDENTIFIER.test(value)
const isPeer = targetId => targetId.startsWith('peer:')
/** An AI company of the person's account: linxiq itself fetches what is for it (index.js of company/), like a peer. */
export const isCompany = targetId => typeof targetId === 'string' && /^company:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(targetId)
/** What comes to fetch its events, rather than being handed them. */
export const isWake = value => typeof value === 'string' && /^wake:[\w.-]{1,128}$/.test(value)
const clean = (value, max) => typeof value === 'string' && value.trim() && value.length <= max && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value)
export function validWake(w) {
  return !!w && typeof w === 'object' && !Array.isArray(w) &&
    Object.keys(w).every(k => ['agent','cwd','session','reply','access','keyword','agentName','title','pin','chatName'].includes(k)) &&
    /^[a-z0-9][a-z0-9-]{0,59}$/.test(w.agent ?? '') && ['full','folder','read'].includes(w.access) &&
    ['none','review','auto'].includes(w.reply) && clean(w.cwd,800) && (w.cwd === '~' || /^(?:[a-z]:\\|\/)/i.test(w.cwd)) &&
    (!('session' in w) || /^(?:[0-9a-f]{8}|native-[a-f0-9]{64})$/.test(w.session)) && (!('keyword' in w) || clean(w.keyword,80)) &&
    clean(w.agentName,120) && clean(w.chatName,80) && (!('title' in w) || clean(w.title,100)) && /^[\w-]{43}$/.test(w.pin ?? '')
}
export function wakeFingerprint(rule) {
  const w = rule.wake
  return hash([rule.id,rule.pluginId,rule.accountId,rule.chatId,rule.targetId,w.agent,w.cwd,w.session,w.reply,w.access,w.keyword,w.pin])
}
const isFetched = targetId => isPeer(targetId) || isCompany(targetId) || isWake(targetId)
const isDrop = targetId => targetId === 'drop'
const validTarget = value => isDrop(value) || (id(value) && (!isPeer(value) || id(value.slice(5))) && (!value.startsWith('company:') || isCompany(value)))
const validTime = value => Number.isSafeInteger(value) && value >= 0
// A conversation is scoped to its plugin, event, account and exact resource.
// Group senders share a conversation; notifications to unrelated sinks do not.
export function agentRecipient(rule, targets = []) {
  return typeof rule?.targetId === 'string' && (isFetched(rule.targetId) ||
    targets.some(t => t.id === rule.targetId && ['codex', 'workspace-agent', 'dsh'].includes(t.type)))
}
export const exactAgentSource = (rule, targets) => agentRecipient(rule, targets) && id(rule.accountId) && id(rule.chatId) &&
  rule.accountId !== '*' && rule.chatId !== '*'
export const sourceKey = item => JSON.stringify([item.pluginId, item.name, item.accountId, item.chatId])

// Reserve the exact conversation before testing content, sender or fallback filters.
// Non-Agent sinks retain their original subscription semantics.
function assigned(access, event, ruleKey) {
  if (!access.agents?.has(ruleKey)) return true
  const reserved = access.chats.get(sourceKey(event))
  return reserved === undefined || reserved === ruleKey
}
const boundedInt = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max

function normalizeEvent(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (ECHO_FLAGS.some(flag => value[flag] !== undefined && value[flag] !== false)) return null
  if (value.direction !== undefined && value.direction !== 'inbound') return null
  const { eventId, pluginId, name, accountId, chatId, timestamp, senderId, text } = value
  if (![eventId, pluginId, accountId, chatId].every(id) || !EVENT_NAME.test(typeof name === 'string' ? name : '')) return null
  if (typeof timestamp !== 'string' || !TIMESTAMP.test(timestamp) || !Number.isFinite(Date.parse(timestamp))) return null
  const day = new Date(`${timestamp.slice(0, 10)}T00:00:00Z`).getUTCDate()
  if (day !== Number(timestamp.slice(8, 10))) return null
  if (senderId !== undefined && !id(senderId)) return null
  if (text !== undefined && (typeof text !== 'string' || Buffer.byteLength(text) > MAX_TEXT_BYTES)) return null
  const event = { eventId, pluginId, name, accountId, chatId, timestamp }
  if (senderId !== undefined) event.senderId = senderId
  if (text !== undefined) event.text = text
  return event
}

export function normalizeRule(value) {
  if (!value || typeof value !== 'object') return null
  const { id: ruleId, pluginId, name, accountId, chatId, targetId, includeText, contains, senderId, exceptChatSuffix, fallback } = value
  if (![ruleId, pluginId, accountId, chatId].every(id) || !validTarget(targetId)) return null
  if (typeof name !== 'string' || !EVENT_NAME.test(name) || typeof includeText !== 'boolean') return null
  if (senderId !== undefined && !id(senderId)) return null
  if (exceptChatSuffix !== undefined && !id(exceptChatSuffix)) return null
  if (contains !== undefined && (typeof contains !== 'string' || !contains.length || contains.length > 256)) return null
  if (fallback !== undefined && typeof fallback !== 'boolean') return null
  const rule = { id: ruleId, pluginId, name, accountId, chatId, targetId, includeText }
  if (isWake(targetId)) {
    if (!UUID.test(ruleId) || !validWake(value.wake) || pluginId !== 'wechat' || name !== 'message.received' ||
        !/^wechat-account:[\w.@-]{1,160}$/.test(accountId) || !/^wechat-chat:[\w.@-]{1,160}$/.test(chatId) ||
        !includeText || contains !== undefined || senderId !== undefined || exceptChatSuffix !== undefined || fallback) return null
    rule.wake = Object.freeze({ ...value.wake })
  } else if (value.wake !== undefined || targetId.startsWith('wake:')) return null
  if (contains !== undefined) rule.contains = contains
  if (senderId !== undefined) rule.senderId = senderId
  if (exceptChatSuffix !== undefined) rule.exceptChatSuffix = exceptChatSuffix
  if (fallback === true) rule.fallback = true
  return Object.freeze(rule)
}

function matchesScope(rule, event) {
  return rule.pluginId === event.pluginId && rule.name === event.name &&
    (rule.accountId === '*' || rule.accountId === event.accountId) &&
    (rule.chatId === '*' || rule.chatId === event.chatId) &&
    (rule.exceptChatSuffix === undefined || !event.chatId.endsWith(rule.exceptChatSuffix))
}

function matches(rule, event, fromPeer) {
  return (!fromPeer || !(isPeer(rule.targetId) || isWake(rule.targetId))) && matchesScope(rule, event) &&
    (!rule.wake || (event.text?.trim() && (!rule.wake.keyword || event.text.includes(rule.wake.keyword)))) &&
    (rule.senderId === undefined || rule.senderId === event.senderId) &&
    (rule.contains === undefined || event.text?.includes(rule.contains) === true)
}

function project(event, includeText) {
  const { eventId, pluginId, name, accountId, chatId, timestamp, text, senderId } = event
  const result = { eventId, pluginId, name, accountId, chatId, timestamp }
  if (includeText && text !== undefined) result.text = text
  if (includeText && senderId !== undefined) result.senderId = senderId
  return result
}

function emptyState() {
  return { version: 1, receipts: [], pending: [], audit: [], totals: Object.fromEntries(OUTCOMES.map(outcome => [outcome, 0])) }
}

function validState(state) {
  if (state?.version !== 1 || !Array.isArray(state.receipts) || !Array.isArray(state.pending) || !Array.isArray(state.audit)) return false
  if (!OUTCOMES.every(outcome => validTime(state.totals?.[outcome]))) return false
  if (!state.receipts.every(receipt => typeof receipt?.key === 'string' && HASH.test(receipt.key) && validTime(receipt.expiresAt))) return false
  if (!state.audit.every(entry => typeof entry?.deliveryId === 'string' && UUID.test(entry.deliveryId) && OUTCOMES.includes(entry.outcome) &&
    validTime(entry.at) && (entry.peer === undefined || (typeof entry.peer === 'string' && HASH.test(entry.peer) &&
      typeof entry.ruleKey === 'string' && HASH.test(entry.ruleKey))))) return false
  return state.pending.every(item => typeof item?.deliveryId === 'string' && UUID.test(item.deliveryId) && typeof item.ruleKey === 'string' &&
    HASH.test(item.ruleKey) && validTarget(item.targetId) && validTime(item.expiresAt) && validTime(item.availableAt) &&
    validTime(item.attempts) && ['queued', 'sending'].includes(item.phase) && normalizeEvent(item.event))
}

function recordOutcome(state, item, outcome, now) {
  const entry = { deliveryId: item.deliveryId, outcome, at: now }
  if (outcome === 'delivered' && isPeer(item.targetId)) {
    entry.peer = hash(item.targetId)
    entry.ruleKey = item.ruleKey
  }
  state.audit.push(entry)
  if (state.audit.length > AUDIT_SIZE) state.audit.shift()
  state.totals[outcome] += 1
}

/** A private, single-process queue. Peer identities must come from the authenticated transport. */
export function createEventRouter({
  directory, rules, deliver, enabled = () => true, isTargetAuthorized = () => true,
  reservedWechat, agentTargets = [],
  maxPending = 128, maxReceipts = 8192, maxEventAgeMs = HOUR, futureSkewMs = 60_000,
  peerLeaseMs = 30_000, deliveryTimeoutMs = 30_000, retryBaseMs = 1_000, maxAttempts = 5,
  maxConcurrentDeliveries = 4, recheckMs = 1_000,
} = {}) {
  if (typeof directory !== 'string' || !directory.length || (!Array.isArray(rules) && typeof rules !== 'function')) {
    throw new TypeError('Event router requires a directory and routing rules')
  }
  for (const [value, min, max] of [
    [maxPending, 1, 1024], [maxReceipts, 1, 100_000], [maxEventAgeMs, 1, 7 * 24 * HOUR], [futureSkewMs, 0, 5 * 60_000],
    [peerLeaseMs, 1, 10 * 60_000], [deliveryTimeoutMs, 1, 10 * 60_000], [retryBaseMs, 1, HOUR], [maxAttempts, 1, 20],
    [maxConcurrentDeliveries, 1, 32], [recheckMs, 1, 60_000],
  ]) {
    if (!boundedInt(value, min, max)) throw new RangeError('Invalid event router limit')
  }

  const file = join(directory, 'plugin-events.json')
  const temporary = join(directory, 'plugin-events.next')
  let state, timer, nextPump = Infinity, closed = false, storageError = false
  const active = new Map()
  const waiters = new Set()

  function load() {
    // Any temporary file here belongs to the previous process and was never committed.
    rmSync(temporary, { force: true })
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      if (!validState(saved)) throw new Error('Invalid event router state')
      return saved
    } catch (error) {
      if (error.code === 'ENOENT') return emptyState()
      throw error
    }
  }

  function save(candidate) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const handle = openSync(temporary, 'wx', 0o600)
    try {
      try {
        writeFileSync(handle, `${JSON.stringify(candidate)}\n`)
        fsyncSync(handle)
      } finally {
        closeSync(handle)
      }
      renameSync(temporary, file)
      if (process.platform !== 'win32') {
        const parent = openSync(directory, 'r')
        try { fsyncSync(parent) } finally { closeSync(parent) }
      }
    } finally {
      rmSync(temporary, { force: true })
    }
  }

  function policy() {
    const allowed = new Map()
    try {
      if (enabled() !== true) return { enabled: false, allowed }
      const configured = typeof rules === 'function' ? rules() : rules
      if (!Array.isArray(configured)) return { enabled: false, allowed }
      const counts = new Map(), chats = new Map(), agents = new Set()
      for (const value of configured) {
        if (id(value?.id)) counts.set(value.id, (counts.get(value.id) ?? 0) + 1)
      }
      // The resident channel never enters the general queue. Its reservation
      // still masks wildcard rules and deliveries already waiting in the queue.
      if (reservedWechat) for (const rule of reservedWechat()) chats.set(sourceKey(rule), null)
      for (const value of configured) {
        const rule = normalizeRule(value)
        if (reservedWechat && exactAgentSource(rule, agentTargets)) {
          const key = sourceKey(rule)
          chats.set(key, chats.has(key) ? null : hash(rule))
        }
        if (!rule || counts.get(rule.id) !== 1 || (!isFetched(rule.targetId) && !isDrop(rule.targetId) && typeof deliver !== 'function')) continue
        try {
          if (isTargetAuthorized(rule.targetId, rule) === true) {
            const ruleKey = hash(rule)
            allowed.set(ruleKey, rule)
            if (reservedWechat && agentRecipient(rule, agentTargets)) agents.add(ruleKey)
          }
        } catch { /* Skip any target whose authorization cannot be checked. */ }
      }
      return { enabled: true, allowed, chats, agents }
    } catch {
      return { enabled: false, allowed: new Map() }
    }
  }

  function wakePollers() {
    for (const wake of waiters) wake()
  }

  function purge(candidate, access, now) {
    let changed = false
    candidate.receipts = candidate.receipts.filter(receipt => {
      if (receipt.expiresAt > now) return true
      changed = true
      return false
    })
    candidate.pending = candidate.pending.filter(item => {
      const rule = access.allowed.get(item.ruleKey)
      const authorized = rule?.targetId === item.targetId && assigned(access, item.event, item.ruleKey) && matchesScope(rule, item.event)
      const alive = active.has(item.deliveryId)
      if (authorized && item.expiresAt > now && (item.phase === 'queued' || alive)) return true
      if (alive) active.get(item.deliveryId).controller.abort()
      const outcome = item.phase === 'sending' ? 'unknown' : authorized ? 'expired' : 'revoked'
      recordOutcome(candidate, item, outcome, now)
      changed = true
      return false
    })
    return changed
  }

  function transaction(work, { shutdown = false } = {}) {
    try {
      state ??= load()
      const candidate = structuredClone(state)
      const now = Date.now()
      const access = shutdown ? undefined : policy()
      let changed = shutdown ? false : purge(candidate, access, now)
      const markChanged = () => { changed = true }
      const result = work(candidate, access, now, markChanged)
      if (changed) {
        save(candidate)
        state = candidate
        wakePollers()
      }
      storageError = false
      return result
    } catch {
      state = undefined
      storageError = true
      return undefined
    }
  }

  function schedule(delay) {
    const at = Date.now() + delay
    if (closed || at >= nextPump) return
    clearTimeout(timer)
    nextPump = at
    timer = setTimeout(pump, delay)
    timer.unref()
  }

  function finish(item, outcome) {
    if (!closed) {
      transaction((candidate, _access, now, changed) => {
        const index = candidate.pending.findIndex(entry => entry.deliveryId === item.deliveryId && entry.phase === 'sending')
        if (index === -1) return
        const entry = candidate.pending[index]
        const delay = Math.min(60_000, retryBaseMs * 2 ** (entry.attempts - 1))
        if (outcome === 'retry' && entry.attempts < maxAttempts && now + delay < entry.expiresAt) {
          entry.phase = 'queued'
          entry.availableAt = now + delay
        } else {
          candidate.pending.splice(index, 1)
          recordOutcome(candidate, entry, outcome === 'retry' ? 'failed' : outcome, now)
        }
        changed()
      })
    }
    active.delete(item.deliveryId)
    schedule(0)
  }

  function startDelivery(item) {
    const controller = new AbortController()
    active.set(item.deliveryId, { ruleKey: item.ruleKey, controller })
    const deadline = setTimeout(() => controller.abort(), deliveryTimeoutMs)
    deadline.unref()
    let onAbort
    const aborted = new Promise(resolve => {
      onAbort = () => resolve('unknown')
      controller.signal.addEventListener('abort', onAbort, { once: true })
    })
    const attempt = Promise.resolve().then(async () => {
      if (closed || controller.signal.aborted) return 'unknown'
      if (item.expiresAt <= Date.now()) return 'expired'
      const access = policy(), rule = access.allowed.get(item.ruleKey)
      if (!rule || rule.targetId !== item.targetId || !assigned(access, item.event, item.ruleKey) || !matchesScope(rule, item.event)) return 'revoked'
      try {
        await deliver(item.targetId, project(item.event, rule.includeText), item.deliveryId, { signal: controller.signal })
        return 'delivered'
      } catch (error) {
        return error?.retryable === true ? 'retry' : 'unknown'
      }
    })
    function settled(outcome) {
      clearTimeout(deadline)
      controller.signal.removeEventListener('abort', onAbort)
      finish(item, outcome)
    }
    void Promise.race([attempt, aborted]).then(settled, () => settled('unknown'))
  }

  function pump() {
    nextPump = Infinity
    if (closed) return
    const items = transaction((candidate, _access, now, changed) => {
      const claims = []
      const activeRules = new Set(Array.from(active.values(), current => current.ruleKey))
      for (const item of candidate.pending) {
        if (active.size + claims.length >= maxConcurrentDeliveries) break
        if (isFetched(item.targetId) || item.phase !== 'queued' || item.availableAt > now || activeRules.has(item.ruleKey)) continue
        item.phase = 'sending'
        item.attempts += 1
        claims.push(item)
        activeRules.add(item.ruleKey)
        changed()
      }
      return claims
    })
    for (const item of items ?? []) startDelivery(item)
    if (storageError || state?.pending.length) schedule(recheckMs)
  }

  function waitForPoll(delay, signal) {
    return new Promise(resolve => {
      function done() {
        clearTimeout(timeout)
        signal?.removeEventListener('abort', done)
        waiters.delete(done)
        resolve()
      }
      const timeout = setTimeout(done, delay)
      waiters.add(done)
      signal?.addEventListener('abort', done, { once: true })
    })
  }

  /** The next event that may go out for one of these targets now: lent for a while, and given again until it is settled. */
  function lend(candidate, access, now, wanted, lease) {
    let next = Infinity
    for (const item of candidate.pending) {
      if (!wanted(item.targetId, item.event)) continue
      if (item.availableAt > now) { next = Math.min(next, item.availableAt); continue }
      item.attempts += 1
      item.availableAt = now + lease
      const rule = access.allowed.get(item.ruleKey)
      return { item, event: project(item.event, rule.includeText) }
    }
    return { next }
  }

  schedule(0)
  return {
    async publish(value, { fromPeer = false } = {}) {
      const event = normalizeEvent(value)
      if (!event) return { accepted: false, reason: 'invalid' }
      if (closed) return { accepted: false, reason: 'disabled' }
      const result = transaction((candidate, access, now, changed) => {
        if (!access.enabled) return { accepted: false, reason: 'disabled' }
        const timestamp = Date.parse(event.timestamp)
        const expiresAt = timestamp + maxEventAgeMs
        if (timestamp > now + futureSkewMs || expiresAt <= now) return { accepted: false, reason: 'expired' }
        const key = hash([event.pluginId, event.accountId, event.chatId, event.name, event.eventId])
        if (candidate.receipts.some(receipt => receipt.key === key)) return { accepted: true, reason: 'duplicate', queued: 0 }
        const matched = Array.from(access.allowed).filter(([ruleKey, rule]) => assigned(access, event, ruleKey) && matches(rule, event, fromPeer))
        const direct = matched.filter(([, rule]) => rule.fallback !== true)
        const effective = direct.length ? direct : matched
        const routes = effective.filter(([, rule]) => !isDrop(rule.targetId))
        if (candidate.receipts.length >= maxReceipts || candidate.pending.length + routes.length > maxPending) return { accepted: false, reason: 'full' }

        candidate.receipts.push({ key, expiresAt })
        for (const [ruleKey, rule] of routes) {
          candidate.pending.push({ deliveryId: randomUUID(), ruleKey, targetId: rule.targetId, event: project(event, rule.includeText),
            expiresAt, availableAt: now, attempts: 0, phase: 'queued' })
        }
        changed()
        if (routes.length) return { accepted: true, queued: routes.length }
        return { accepted: true, reason: effective.length ? 'dropped' : 'unmatched', queued: 0 }
      })
      if (result?.queued || storageError) schedule(0)
      return result ?? { accepted: false, reason: 'storage' }
    },

    // A single suspended request, separate from the bounded events/next poll.
    // Wait for a committed change, a matching lease becoming due, or cancellation.
    async wait(peerId, { plugin, name, timeoutMs, signal }) {
      if (!id(peerId) || peerId.length > 251 || !id(plugin) || name !== undefined && !EVENT_NAME.test(name) ||
          !boundedInt(timeoutMs, 1, 86_400_000)) return { refused: true }
      const target = `peer:${peerId}`, until = Date.now() + timeoutMs
      const matches = (to, event) => to === target && event.pluginId === plugin && (!name || name === event.name)
      while (!closed && !signal?.aborted) {
        const result = transaction((candidate, access, now, changed) => {
          if (!Array.from(access.allowed.values()).some(rule => matches(rule.targetId, rule))) return { refused: true }
          if (now >= until) return { idle: true }
          const { item, event, next } = lend(candidate, access, now, matches, peerLeaseMs)
          if (!item) return { wakeAt: Math.min(next, until) }
          changed()
          return { deliveryId: item.deliveryId, event }
        })
        if (!result) return { unavailable: true }
        if (!result.wakeAt) return result
        if (waiters.size >= MAX_WAITERS) return { busy: true }
        await waitForPoll(Math.max(0, result.wakeAt - Date.now()), signal)
      }
      return { cancelled: true }
    },

    async poll(peerId, { waitMs = 0, leaseMs, signal } = {}) {
      if (!id(peerId) || peerId.length > 251) return null
      const targetId = `peer:${peerId}`
      const until = Date.now() + (Number.isSafeInteger(waitMs) ? Math.max(0, Math.min(MAX_WAIT_MS, waitMs)) : 0)
      while (!closed && !signal?.aborted) {
        const result = transaction((candidate, access, now, changed) => {
          if (!Array.from(access.allowed.values()).some(rule => rule.targetId === targetId)) return null
          // The receiver may need longer than usual to say that it has it (local-mcp.js: an Agent between two calls).
          const { item, event, next } = lend(candidate, access, now, target => target === targetId, Number.isSafeInteger(leaseMs) ? Math.max(peerLeaseMs, Math.min(10 * 60_000, leaseMs)) : peerLeaseMs)
          if (!item) return { next: Math.min(next, until) }
          changed()
          return { delivery: { deliveryId: item.deliveryId, event } }
        })
        if (!result) return null
        if (result.delivery) return result.delivery
        const delay = result.next - Date.now()
        // Only the end of the waiting is an answer: an event that came due just now is looked at once more.
        if (delay <= 0 && result.next >= until || waiters.size >= MAX_WAITERS) return null
        if (delay > 0) await waitForPoll(Math.min(delay, recheckMs), signal)
      }
      return null
    },

    async ack(peerId, deliveryId) {
      if (closed || !id(peerId) || peerId.length > 251 || typeof deliveryId !== 'string' || !UUID.test(deliveryId)) return false
      const targetId = `peer:${peerId}`
      return transaction((candidate, access, now, changed) => {
        if (!Array.from(access.allowed.values()).some(rule => rule.targetId === targetId)) return false
        const index = candidate.pending.findIndex(item => item.targetId === targetId && item.deliveryId === deliveryId && item.attempts > 0)
        if (index === -1) {
          const peer = hash(targetId)
          return candidate.audit.some(entry => entry.deliveryId === deliveryId && entry.peer === peer && access.allowed.has(entry.ruleKey))
        }
        const [item] = candidate.pending.splice(index, 1)
        recordOutcome(candidate, item, 'delivered', now)
        changed()
        return true
      }) ?? false
    },

    /** The next event for an AI company, but for none of `except`: { deliveryId, company, event } or null. Until settled it
     *  comes again, like a peer's. */
    // Only the source host can lease an automatic turn. An earlier delivery always
    // blocks its own conversation, even when it is waiting for the other computer.
    wakeDue: () => !closed && state?.pending.some(item => isWake(item.targetId) && item.availableAt <= Date.now()) === true,
    wakeNext() {
      return transaction((candidate, access, now, changed) => {
        const seen = new Set()
        for (const item of candidate.pending) {
          if (!isWake(item.targetId) || seen.has(item.ruleKey)) continue
          seen.add(item.ruleKey)
          if (item.availableAt > now) continue
          const rule = access.allowed.get(item.ruleKey)
          if (!rule || !assigned(access, item.event, item.ruleKey)) continue
          item.attempts++
          item.availableAt = now + 4_000
          changed()
          return { deliveryId:item.deliveryId, expires:item.expiresAt, rule, event:item.event }
        }
        return null
      }) ?? null
    },
    wakeCheck(deliveryId, finish) {
      return transaction((candidate, access, now, changed) => {
        const index = candidate.pending.findIndex(i => i.deliveryId === deliveryId && isWake(i.targetId) && i.attempts > 0)
        if (index < 0) return null
        const item = candidate.pending[index], rule = access.allowed.get(item.ruleKey)
        if (!rule || !assigned(access,item.event,item.ruleKey) || item.expiresAt <= now) return null
        if (finish !== undefined) {
          candidate.pending.splice(index, 1)
          recordOutcome(candidate, item, finish ? 'delivered' : 'failed', now)
          changed()
        }
        return rule
      }) ?? null
    },

    async companyNext(except = []) {
      return transaction((candidate, access, now, changed) => {
        const { item, event } = lend(candidate, access, now, target => isCompany(target) && !except.includes(target.slice('company:'.length)), peerLeaseMs)
        if (!item) return null
        changed()
        return { deliveryId: item.deliveryId, company: item.targetId.slice('company:'.length), event }
      }) ?? null
    },
    companyDue: () => !closed && state?.pending.some(item => isCompany(item.targetId) && item.availableAt <= Date.now()) === true,
    /** The company has it (or it is kept on its way there), or will never take it. */
    async companySettled(deliveryId, taken) {
      return transaction((candidate, _access, now, changed) => {
        const index = candidate.pending.findIndex(item => item.deliveryId === deliveryId && isCompany(item.targetId) && item.attempts > 0)
        if (index === -1) return false
        const [item] = candidate.pending.splice(index, 1)
        recordOutcome(candidate, item, taken ? 'delivered' : 'failed', now)
        changed()
        return true
      }) ?? false
    },

    async status() {
      const result = transaction((candidate, access) => ({
        enabled: !closed && access?.enabled === true, storageError: false, pending: candidate.pending.length,
        inFlight: candidate.pending.filter(item => item.phase === 'sending').length, receipts: candidate.receipts.length, ...candidate.totals,
      }), { shutdown: closed })
      return result ?? { enabled: false, storageError: true }
    },

    async close() {
      if (closed) return
      closed = true
      clearTimeout(timer)
      wakePollers()
      for (const { controller } of active.values()) controller.abort()
      active.clear()
      transaction((candidate, _access, now, changed) => {
        candidate.pending = candidate.pending.filter(item => {
          if (item.phase !== 'sending') return true
          recordOutcome(candidate, item, 'unknown', now)
          changed()
          return false
        })
      }, { shutdown: true })
    },
  }
}
