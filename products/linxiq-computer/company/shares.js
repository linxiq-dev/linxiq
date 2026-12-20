import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import { isSharedPermissionCard, paramsHash, sharedPermissionCard, sharedPermissionQuestion, sharedPermissionShown, shown } from '../../../core/sdk/company/approvals.js'
import { canonical } from '../../../core/sdk/company/canonical.js'
import { sha256 } from '../../../core/sdk/company/crypt.js'
import { withinHours } from '../../../core/sdk/company/shares.js'
import { AGENTS, accessWithin, keepsToFolder } from '../agent-runtime/catalog.js'
import { foreignMethodAllowed } from '../peer-grant.js'
import { verifyApproval } from './sign.js'

/** The holder reads one complete snapshot before handing in mail. A failed read must never look like a revocation. */
const devicesPath = id => '/api/v1/organizations/' + encodeURIComponent(id) + '/devices'
const approvalKeys = '/api/v1/device/company-approval-keys'
const approvalLifetime = 10 * 60_000

const identityText = ({ payload, signer, sig }, endpoint) =>
  'linxiq:company:shared-permission:v1\n' + canonical({ payload, signer, sig, endpoint })

export function signSharedPermission(approval, host, signWithIdentity) {
  if (approval.payload.action !== 'card.answer' || !isSharedPermissionCard(approval.payload.subject)) return approval
  if (!host?.endpoint || !host.privateKey) deny('这台灵栖电脑还没连上，暂时无法签名答复共享电脑')
  const { endpoint, privateKey } = host
  return { ...approval, deviceProof: { endpoint, sig: signWithIdentity(privateKey, identityText(approval, endpoint)) } }
}

function ownerSigned(proof, keys, binding, now, verifyIdentity) {
  const { approval, signer, computer, title } = proof ?? {}, payload = approval?.payload
  const { challenge, company, answer } = binding, card = sharedPermissionCard(challenge)
  if (!['允许', '不允许'].includes(answer) || !payload || payload.v !== 1 || payload.company !== company || payload.action !== 'card.answer' ||
      payload.subject !== `card:${card}@1` || payload.params !== paramsHash({ card, version: 1, values: { answer } }) ||
      typeof payload.nonce !== 'string' || !/^[\w-]{16,64}$/.test(payload.nonce) || !Number.isSafeInteger(payload.expires) ||
      payload.expires <= now || payload.expires > now + approvalLifetime || signer?.user !== keys.user ||
      typeof title !== 'string' || computer !== undefined && typeof computer !== 'string' ||
      payload.shown !== sha256(sharedPermissionShown({ ...binding, computer, title }))) return false
  if (signer.kind === 'passkey') {
    if (!keys.passkeys.some(one => one.credential === signer.credential && one.publicKey === signer.publicKey)) return false
  } else {
    const device = approval.deviceProof, trusted = keys.devices.find(one => one.endpoint === device?.endpoint)
    if (signer.kind !== 'device' || !trusted || !verifyIdentity?.(trusted.identityKey, identityText(approval, device.endpoint), device.sig)) return false
  }
  return verifyApproval({ approval, signers: [signer] }, keys.origin).ok
}

/** A local window offers exactly one choice for this pending ask. It is never wired to the Agent or the company link. */
export function confirmSharedPermission(pages, question, signal) {
  if (!pages?.available() || signal?.aborted) return
  const id = 'shared-permission-' + randomUUID(), buttons = ['不允许', '允许']
  return new Promise(resolve => {
    function finish(value) {
      signal?.removeEventListener('abort', abort)
      resolve(value)
      pages.close(id)
    }
    const abort = () => finish()
    signal?.addEventListener('abort', abort, { once: true })
    void pages.open({ id, kind: 'card', from: '这台电脑上的灵栖', turn: 1, buttons, wide: true,
      text: shown([['共享电脑上的 Agent 申请权限', question], ['范围', '只确认这一次']]),
      heard: message => { if (message?.turn === 1 && buttons.includes(message.button)) finish(message.button) },
      closed: abort }).catch(abort)
  })
}

export function companyShares(request, log = () => {}) {
  const homes = new Map()
  function open(company) {
    let people, devices = new Map(), pending, closed = false
    const former = new Set()
    async function refresh(number) {
      if (pending) await pending
      if (closed || people !== undefined && (number === undefined || people === number)) return
      const read = async () => {
        const view = await request('GET', '/api/v1/companies/' + encodeURIComponent(company.id))
        const found = view.organization ? (await request('GET', devicesPath(view.organization))).devices : []
        const next = new Map()
        for (const item of found) {
          const rules = item.permissions?.company
          if (rules?.companies.includes(company.id)) next.set(item.deviceId, {
            device: item.deviceId, owner: item.ownerId, name: item.displayName || item.name, rules, online: item.online === true })
        }
        if (closed) return
        // Make the new routing available before the core can dispatch. Keep the last snapshot until a complete read.
        const old = devices
        devices = next
        for (const id of old.keys()) if (!next.has(id)) former.add(id)
        try { await company.tell('devices.update', { devices: [...next.values()].map(({ online, ...one }) => one) }) }
        catch (error) { devices = old; throw error }
        people = number ?? view.people
      }
      pending = read().catch(error => { log('没能刷新共享电脑，下次取信再试：' + error.message) }).finally(() => { pending = undefined })
      await pending
    }
    homes.set(company.id, refresh)
    return {
      refresh,
      close() { closed = true; if (homes.get(company.id) === refresh) homes.delete(company.id) },
      computers: listed => [...devices.values()].map(({ device: id, name, online }) => ({ id, name, online: listed.find(one => one.deviceId === id)?.online ?? online })),
      /** The employee runner calls these agents and wait. Only a scoped description and a single scoped session cross the link. */
      ask(send) {
        return async (device, params, signal) => {
          if (!devices.has(device)) {
            if (former.has(device)) throw Object.assign(new Error('这台电脑已经停止共享'), { code: 'NO_SESSION' })
            return send(device, params, signal)
          }
          const action = params.action === 'agents' ? 'describe' : params.action === 'wait' ? 'sessions' : params.action
          return send(device, { ...params, action, work: { ...params.work, company: company.id } }, signal)
        }
      },
    }
  }
  return {
    open,
    async request(method, path, ...args) {
      const got = await request(method, path, ...args)
      const id = method === 'GET' && /^\/api\/v1\/company-mail\/([^/?]+)\?/.exec(path)?.[1]
      if (id) await homes.get(id)?.(got.people)
      return got
    },
  }
}

function deny(message) { throw Object.assign(new Error(message), { code: 'PERMISSION_DENIED' }) }
const local = path => typeof path === 'string' && isAbsolute(path) && !/^[\\/]{2}|[\0\r\n]/.test(path) && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path))
async function directory(path) {
  if (!local(path)) return
  try {
    const full = await realpath(path)
    if (local(full) && (await stat(full)).isDirectory()) return full
  } catch { /* Missing or inaccessible. Do not tell a peer which it is. */ }
}

async function inside(cwd, folders) {
  const here = await directory(cwd)
  if (here) for (const path of folders) {
    const root = await directory(path)
    if (!root) continue
    const rest = relative(root, here)
    if (!isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep)) return here
  }
  deny('只能在主人共享的文件夹里启动 Agent，请检查文件夹和链接指向的位置')
}

const active = session => ['starting', 'running', 'waiting'].includes(session.state) || session.queued > 0
const prefixOf = ({ organization, grant, company, device }) => 'company/' + organization + '/' + grant + '/' + company + '/' + device + '/'
const belongs = (one, prefix) => one.requests?.at(-1)?.id.startsWith(prefix)
const missing = () => { throw Object.assign(new Error('这家公司没有这段对话'), { code: 'NO_SESSION' }) }

/** Only the runtime supplies these functions. In particular a peer cannot claim to be idle or to hold a company. */
export function companyGuard({ request, idle, owner = () => '主人', now = Date.now, platform = process.platform, interval = 15_000, verifyIdentity, confirmHere, log = () => {} }) {
  const watching = new Map()
  let closed = false
  async function current({ organization, grant, company, device }) {
    if (closed) return
    const view = await request('GET', devicesPath(organization), undefined, { timeoutMs: 8000 })
    return !closed && device && view.holders?.[company] === device && view.devices.find(one =>
      one.mine && one.grantId === grant && one.permissions?.company?.companies.includes(company))
  }

  async function keysOf(owner, signal) {
    const keys = await request('GET', approvalKeys, undefined, { signal, timeoutMs: 8000 })
    return keys?.user === owner && Array.isArray(keys.devices) && Array.isArray(keys.passkeys) ? keys : undefined
  }

  const askScope = ({ controller, ...share }) => ({ ...share, device: controller })
  async function localPermission(item, answer, signal) {
    if (!confirmHere || signal.aborted) return
    const scope = askScope(item.share), shared = await current(scope).catch(() => undefined)
    if (!shared || signal.aborted) return
    const question = sharedPermissionQuestion(item), keys = await keysOf(shared.ownerId, signal).catch(() => undefined)
    if (keys && (keys.devices.length || keys.passkeys.length) && item.share.run && question.length <= 8000) return
    const word = await confirmHere(question, signal)
    if (word && !signal.aborted && (await current(scope).catch(() => undefined))?.deviceId === shared.deviceId && !signal.aborted) {
      await answer(word === '允许' ? 'allow' : 'reject', item.share.challenge)
    }
  }

  // Revoking an organization grant disconnects the controller first, so a remote stop alone cannot be relied on.
  function watch(info, scope, call) {
    if (!info || !active(info) || watching.has(info.id)) return
    const session = info.id, prefix = prefixOf(scope)
    let timer
    const plan = () => { timer = setTimeout(check, interval); timer.unref?.() }
    const done = () => { clearTimeout(timer); watching.delete(session) }
    watching.set(session, done)
    async function check() {
      try {
        const { session: state } = await call({ action: 'wait', session, waitMs: 0 })
        if (!active(state) || !belongs(state, prefix)) return done()
        const ok = await current(scope).catch(error => {
          if (error.code === 'ORGANIZATION_NOT_FOUND') return false
          throw error
        })
        if (!ok) {
          // The entire shared session, including queued turns, is revoked.
          await call({ action: 'stop', session })
          return done()
        }
      } catch (error) { if (['NO_SESSION', 'SESSION_CLOSED'].includes(error.code)) return done() }
      if (watching.has(session)) plan()
    }
    plan()
  }

  async function resume(call) {
    const { sessions } = await call({ action: 'sessions', request: 'company/' })
    for (const one of sessions) {
      const match = /^company\/([\w-]+)\/([\w-]+)\/([\w-]+)\/([\w-]+)\//.exec(one.requests?.at(-1)?.id)
      if (!match || !active(one)) continue
      const [, organization, grant, company, device] = match
      watch(one, { organization, grant, company, device }, call)
    }
  }

  async function handle({ grant, device } = {}, params, call, signal) {
    if (!device || !grant?.grantId || !grant.organization?.organizationId || !foreignMethodAllowed('link.agents', grant, params)) deny('这份共享不允许这样操作 Agent')
    const { action, work, session } = params, company = work?.company
    if (!grant.permissions.company.companies.includes(company)) deny('主人没有把这台电脑共享给这家公司')
    const scope = { organization: grant.organization.organizationId, grant: grant.grantId, company, device }
    const shared = await current(scope).catch(() => undefined)
    if (!shared) deny('共享已失效，或请求不是从放公司的那台电脑发来的')
    const rules = shared.permissions.company
    signal?.throwIfAborted()
    const prefix = prefixOf(scope)
    const inScope = share => share && prefixOf(askScope(share)) === prefix
    function clean(one) {
      const requests = one.requests?.filter(item => item.id.startsWith(prefix)).map(item => ({ ...item, id: item.id.slice(prefix.length) }))
      const asks = one.asks?.filter(item => !item.share || inScope(item.share)).map(({ share, ...item }) => {
        if (!share) return item
        const { run, turn, challenge } = share
        return { ...item, permission: { run, session: one.id, turn, challenge } }
      })
      return { ...one, requests, ...(asks ? { asks } : {}) }
    }
    if (action === 'describe') {
      const { agents, limit } = await call({ action: 'agents' }, signal)
      return { agents: agents.filter(one => rules.agents.includes(one.id)), limit: limit && accessWithin(limit, rules.access) ? limit : rules.access }
    }
    if (action === 'sessions' && !session) {
      // A hiring probe checks the folder. The Agent's native history is private.
      if (params.history) {
        if (!rules.agents.includes(params.agent)) deny('主人没有允许公司使用这个 Agent')
        await inside(params.cwd, rules.folders)
        return { sessions: [] }
      }
      const result = await call({ action: 'sessions', request: prefix + (params.request ?? '') }, signal)
      const mine = result.sessions.filter(one => belongs(one, prefix) && rules.agents.includes(one.agent))
      for (const one of mine) watch(one, scope, call)
      return { sessions: mine.map(clean) }
    }
    let prior
    if (action !== 'start') {
      if (!session || typeof session !== 'string') missing()
      const { sessions } = await call({ action: 'sessions', request: prefix }, signal)
      prior = sessions.find(one => one.id === session && belongs(one, prefix))
      if (!prior || !rules.agents.includes(prior.agent)) missing()
      if (action === 'answer') {
        const { session: info } = await call({ action: 'wait', session, waitMs: 0 }, signal)
        if (!belongs(info, prefix)) missing()
        const item = info.asks.find(one => one.id === params.ask)
        if (!item) throw Object.assign(new Error('这次提问已经结束'), { code: 'ASK_GONE' })
        if (item.kind === 'question') {
          const result = await call({ action, session, ask: item.id, values: params.values, by: params.by,
            ...(params.decision === 'reject' ? { decision: 'reject' } : {}) }, signal)
          return { session: clean(result.session) }
        }
        const refused = () => {
          log('共享电脑忽略了一份无法核验的权限答复')
          throw Object.assign(new Error('无法核验这次答复，请到共享电脑上确认'), { code: 'ASK_APPROVAL_BAD' })
        }
        const share = item.share, question = sharedPermissionQuestion(item), answer = params.answer
        if (!inScope(share) || !share.run || question.length > 8000 || !params.proof) return refused()
        const keys = await keysOf(shared.ownerId, signal)
        const binding = { ...share, session, device: shared.deviceId, ask: item.id, question, answer }
        if (!keys || !ownerSigned(params.proof, keys, binding, now(), verifyIdentity)) return refused()
        if ((await current(scope))?.deviceId !== shared.deviceId) deny('共享已失效')
        signal?.throwIfAborted()
        const result = await call({ action, session, ask: item.id, by: '电脑主人签名', decision: answer === '允许' ? 'allow' : 'reject' }, signal, share.challenge)
        return { session: clean(result.session) }
      }
      if (action === 'sessions' || action === 'stop') {
        const question = action === 'stop' ? { action, session, turn: params.turn } : { action: 'wait', session, after: params.after, waitMs: params.waitMs }
        const result = await call(question, signal)
        if (!belongs(result.session, prefix)) missing()
        watch(result.session, scope, call)
        return { session: clean(result.session) }
      }
    }
    const { agent, cwd, access = 'folder' } = prior ?? params
    if (!rules.agents.includes(agent)) deny('主人没有允许公司使用这个 Agent')
    if (params.resume || params.images) deny('不能借用电脑上的其他对话或文件')
    const folder = await inside(cwd, rules.folders)
    if (!['read', 'folder', 'ask', 'edit'].includes(access) || access === 'ask' && rules.access !== 'edit' || !accessWithin(access, rules.access ?? 'folder')) deny('要的权限超过了主人允许的档位')
    if (access === 'folder' && !keepsToFolder(AGENTS.find(one => one.id === agent) ?? {}, platform)) deny('这台电脑的系统不能把这个 Agent 限制在文件夹里')
    if (!withinHours(rules.hours, now())) deny('这台电脑现在不在可用时段')
    if (rules.whileUsed !== 'take') {
      const state = await idle().catch(() => undefined)
      if (!Number.isFinite(state?.idle)) deny('暂时看不出主人是否正在用这台电脑，等一会儿再试')
      if (state.idle < 120_000) deny(owner() + '正在用这台电脑')
    }
    signal?.throwIfAborted()
    const { title, task, model, effort, by, text, queue, ref, maxMs, maxSteps } = params
    const requestId = prefix + (params.requestId ?? randomUUID())
    const input = action === 'start' ? { agent, cwd: folder, access: access === 'edit' ? 'ask' : access, title, task, model, effort, by, depth: 0 } : { session, text, queue }
    const result = await call({ action, ...input, work, ref, maxMs, maxSteps, requestId }, signal).catch(error => {
      // If the controller disconnected during startup the keeper may already have the session.
      if (signal?.aborted) void resume(call).catch(() => {})
      throw error
    })
    watch(result.session, scope, call)
    return { ...result, session: clean(result.session) }
  }
  return { handle, resume, localPermission, close() { closed = true; for (const done of watching.values()) done() } }
}

// One runtime and one set of company services per computer process.
let guard, waiting, guardReady
export function resumeShares(call) {
  if (!guard) { waiting = call; return }
  void guard.resume(call).catch(() => {})
}
export function guardShares(options) {
  const here = guard = companyGuard(options)
  guardReady?.resolve(here); guardReady = undefined
  if (waiting) { resumeShares(waiting); waiting = undefined }
  return () => { if (guard === here) guard = undefined; here.close() }
}
export function sharedAgent(...args) {
  if (!guard) deny('还没有连上公司，请稍后再试')
  return guard.handle(...args)
}
export async function askSharedPermissionHere(...args) {
  const here = guard ?? await (guardReady ??= Promise.withResolvers()).promise
  return here.localPermission(...args)
}
