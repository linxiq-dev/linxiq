/**
 * Computers with linxiq's companies on them (company/index.js and what it puts together), for tests: real programs, files and
 * letters; a Server of a few lines in between, the window and the link between them played. With the real Server and whole
 * linxiq: linxiq-remote tests/company-client.test.mjs, companies-elsewhere.test.mjs.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createCompanies } from '../products/linxiq-computer/company/index.js'
import { localKeeper } from '../products/linxiq-computer/vault.js'
import { until } from './company-bench.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
export const USER = 'u-olive'
const { text } = (await build({ absWorkingDir: root, entryPoints: ['core/sdk/remote-crypto/src/index.ts'], bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent' })).outputFiles[0]
export const crypto = await import(`data:text/javascript;base64,${Buffer.from(text).toString('base64')}`)
const { checkMailKey, companyMailKey, openLetter, proveMailKey, sealLetter, generateKeyPair } = crypto, letters = { checkMailKey, companyMailKey, openLetter, proveMailKey, sealLetter }
const QUICK = { home: { wait: 50, server: [50, 100, 200] }, backup: { gather: 10, retry: [50, 100] }, keeping: { stuck: 1_000, forget: 1_000 } }
const refuse = (code, status = 409) => { throw Object.assign(new Error(code), { code, status }) }

/** The Server, as far as companies go: where they are, their mail, notices. And the person's vault. */
export function cloud(t) {
  const dir = mkdtempSync(join(tmpdir(), 'lx-here-')), companies = new Map(), all = [], it = { dir, companies, notices: [], vault: new Map(), up: true, open: true, computers: all, approvals: new Map() }
  t.after(async () => { await Promise.all(all.map(one => one.linxiq?.close())); rmSync(dir, { recursive: true, force: true }) })
  const view = (id, one) => ({ id, mine: one.mine !== false, owner: USER, epoch: one.epoch, label: one.label, people: one.people, users: [{ user: USER }], mail: one.mail, wanted: one.wanted, left: one.left && { ...one.left, name: one.left.place.device }, settled: one.settled, openedAt: one.openedAt,
    place: one.place.hosted || !all.some(pc => pc.id === one.place.device) ? { online: false, ...one.place } : { ...one.place, name: one.place.device, endpoint: `${one.place.device}-host`, online: all.find(pc => pc.id === one.place.device)?.on === true, identityKey: all.find(pc => pc.id === one.place.device)?.host.publicKey } })
  /** One request, by a computer (`who`) with its host's sign-in or its controller's. */
  it.ask = async (who, from, method, path, body, { signal, raw } = {}) => {
    if (it.silent) await new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)))
    if (!it.up) throw new TypeError('fetch failed')
    if (!who.on) throw new Error('this computer is off')
    const url = new URL(path, 'http://x'), [, , , area, id, what] = url.pathname.split('/'), one = companies.get(id), holds = epoch => { if (!one) refuse('COMPANY_NOT_FOUND', 404); if (epoch < one.epoch) refuse('COMPANY_MOVED'); if (one.place.device !== who.id) refuse('COMPANY_ELSEWHERE', 403) }
    if (url.pathname === '/api/v1/me/ai-device-control') return { user: USER, identity: who.id, agent: false, person: true }
    if (url.pathname === '/api/v1/company-notice') { holds(body.epoch); it.notices.push(body); return {} }
    if (url.pathname === '/api/v1/device/vault') return { keyVersion: it.vaultVersion ?? 1 }
    if (url.pathname === '/api/v1/device/company-approval/verify') {
      const approved = it.approvals.get(body.id)
      if (approved?.company !== body.payload?.company || JSON.stringify(approved.payload) !== JSON.stringify(body.payload)) refuse('CONFIRMATION_NOT_FOUND', 404)
      return { user: USER }
    }
    if (area === 'company-backup') {
      if (!one) refuse('COMPANY_NOT_FOUND', 404)
      const files = one.files ??= new Map(), file = files.get(what) ?? Buffer.alloc(0), offset = Number(url.searchParams.get('offset'))
      if (!what) return { epoch: one.epoch, items: [...files].map(([name, bytes]) => ({ name, size: bytes.length, at: 1 })) }
      if (what === 'drop') { holds(body.epoch); for (const name of body.names) files.delete(name); return {} }
      if (method === 'PUT') { holds(Number(url.searchParams.get('epoch'))); if (file.length !== offset) return { size: file.length, taken: file.subarray(offset).equals(Buffer.from(body)) }; files.set(what, Buffer.concat([file, body])); return { size: offset + body.length, taken: true } }
      if (raw) return file.subarray(offset, offset + Number(url.searchParams.get('length')))
      return { size: file.length, sha256: createHash('sha256').update(file).digest('hex') }
    }
    if (area === 'companies' && what === 'want') { if (body.epoch !== one.epoch) refuse('COMPANY_MOVED'); one.wanted = body.place ? { place: body.place, at: 1 } : undefined; one.wake?.(); return view(id, one) }
    if (area === 'companies' && what === 'settle') { one.settled = body.epoch; return view(id, one) }
    if (area === 'companies' && !id) { if (method === 'GET') return { hosting: false, items: [...companies].map(([key, value]) => view(key, value)) }; if (!companies.has(body.id)) companies.set(body.id, { place: body.place, label: body.label, epoch: 1, people: 0, letters: [], seq: 0 }); return {} }
    if (area === 'companies' && what === 'open') { holds(body.epoch); Object.assign(one, { mail: body.mail, epoch: Math.max(one.epoch, body.epoch), openedAt: Date.now() }); return view(id, one) }
    if (area === 'companies' && what === 'move') { if (body.epoch !== one.epoch) refuse('COMPANY_MOVED'); Object.assign(one, { ...(one.place.device === body.place.device ? {} : { left: { place: one.place, epoch: one.epoch, at: 1 } }), epoch: one.epoch + 1, place: body.place, label: body.label, mail: undefined, wanted: undefined, openedAt: undefined }); if (it.lost) { it.lost = false; throw new TypeError('fetch failed') } return view(id, one) }
    if (area === 'companies' && method === 'DELETE') { companies.delete(id); return {} }
    if (area === 'companies' && method === 'PATCH') { holds(body.epoch); one.label = body.label; return {} }
    if (area === 'companies') return one ? view(id, one) : refuse('COMPANY_NOT_FOUND', 404)
    if (what === 'ack') { holds(body.epoch); one.letters = one.letters.filter(letter => letter.seq > body.upTo); return {} }
    if (method === 'POST') { if (!one?.mail) refuse('COMPANY_NOT_OPEN'); one.letters.push({ ...body, seq: ++one.seq, at: 1, from: { user: USER, ...from } }); one.wake?.(); return { seq: one.seq } }
    holds(Number(url.searchParams.get('epoch')))
    const after = Number(url.searchParams.get('after')), found = () => one.letters.filter(letter => letter.seq > after)
    if (!found().length && Number(url.searchParams.get('wait'))) await new Promise(resolve => { const timer = setTimeout(resolve, 300); one.wake = () => { clearTimeout(timer); resolve() }; signal?.addEventListener('abort', one.wake) })
    if (!who.on) throw new Error('this computer is off')
    holds(Number(url.searchParams.get('epoch')))
    return { items: found(), people: one.people, ...(one.wanted ? { wanted: one.wanted } : {}) }
  }
  it.guarded_password = 'the right one'
  const shelf = { isOpen: () => it.open, status: async () => ({ enabled: true, open: it.open }), read: async id => ({ value: it.vault.get(id) }), async update(id, merge) { it.vault.set(id, structuredClone(merge(it.vault.get(id)))) } }
  /** The Mac's vault guard: it gives a company's keys to the person alone. */
  Object.defineProperty(shelf, 'companyKeys', { get: () => it.guarded ? async (id, confirm) => { if (confirm?.password !== it.guarded_password) throw Object.assign(new Error('密码不对'), { code: 'PASSWORD_INVALID' }); return it.vault.get(id) } : undefined })
  /** A computer with linxiq on it. */
  it.computer = (id, more = {}) => {
    const keys = () => { const { publicKey, privateKey } = generateKeyPair(); return { publicKey, privateKey } }, name = id, pc = { id, name, on: true, host: keys(), client: keys(), logs: [], led: 0, sent: [], home: join(dir, id), windows: new Map() }
    const caller = (to, as) => ({ user: USER, name, identity: pc.id, agent: false, person: as === 'window' && !pc.rented, endpoint: `${id}-client`, key: pc.client.publicKey })
    const pages = { available: () => true, idle: async () => ({ idle: 0, locked: false }), isOpen: key => pc.windows.has(key), async open(spec) { pc.windows.set(spec.id, spec) }, send(key, message) { if (pc.windows.has(key)) pc.sent.push(message) }, close: key => pc.windows.delete(key) }
    pc.begin = () => { pc.linxiq = createCompanies({ home: pc.home, name: () => id, log: line => pc.logs.push(line), letters, pages, pause: 50, times: QUICK, account: () => pc.signedOut ? undefined : { server: 'http://x', account: 'olive@example.test' }, request: (...given) => it.ask(pc, { kind: 'device', window: !pc.rented, device: pc.id, endpoint: `${id}-host`, key: pc.host.publicKey }, ...given),
      host: () => ({ device: pc.id, endpoint: `${id}-host`, ...pc.host }), hostKnows: endpoint => all.find(one => `${one.id}-client` === endpoint)?.client.publicKey, keeper: localKeeper({ home: pc.home, platform: 'linux' }), vault: () => shelf, agents: async (...asked) => { (pc.asked ??= []).push(asked); return { agents: [{ id: 'demo', name: 'Demo' }], sessions: [] } }, openVault: () => { pc.led++ }, openUrl: url => { pc.opened = url },
      link: async () => ({ devices: async () => all.filter(one => one !== pc && one.linxiq).map(one => ({ deviceId: one.id, name: one.id, online: one.on })), self: async () => ({ endpoint: `${id}-client`, privateKey: pc.client.privateKey }), knows: endpoint => all.find(one => `${one.id}-host` === endpoint)?.host.publicKey,
        post: (path, body) => it.ask(pc, { kind: 'device', window: !pc.rented, device: id, endpoint: `${id}-client`, key: pc.client.publicKey }, 'POST', path, body),
        async connect(to) { const other = all.find(one => one.id === to); if (!other?.on) throw Object.assign(new Error('offline'), { code: 'HOST_OFFLINE' }); const { begun } = other; return { async rpc(method, params, _signal, { timeoutMs = 30_000 } = {}) { if (other.hung) return new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('timed out'), { code: 'REQUEST_TIMEOUT' })), timeoutMs).unref()); if (method === 'link.alive') { if (begun !== other.begun) throw Object.assign(new Error('no answer'), { code: 'TIMEOUT' }); return {} } if (!other.on) throw Object.assign(new Error('offline'), { code: 'HOST_OFFLINE' }); if (other.cut > 0) { other.cut--; throw Object.assign(new Error(`RPC ${method} terminated because the remote client closed`), { code: 'CLIENT_CLOSED' }) } return structuredClone(await other.linxiq.device(structuredClone(params), caller(to, params.as))) } } } }), ...more }); return pc.linxiq.sync() }
    pc.stop = async () => { pc.on = false; await pc.linxiq.close() }
    pc.start = async () => { pc.on = true; await pc.begin() }
    let n = 0
    /** As the pages in its window ask. */
    pc.call = async (op, args = {}) => {
      if (!pc.windows.has('company')) await pc.linxiq.show()
      const own = ++n + 1000 * all.indexOf(pc); pc.windows.get('company').heard({ n: own, op, args })
      const answer = await until(`${op} 有回音`, () => pc.sent.find(one => one.n === own), 20_000)
      if (answer.error) throw Object.assign(new Error(answer.error.message), answer.error)
      return answer.result
    }
    pc.ask = (company, action, params = {}, rest = {}) => pc.call('request', { company, action, params, ...rest })
    /** The new account-email path: preview, a confirmed receipt from Remote, then the original action. */
    pc.approve = async (company, action, params = {}, rest = {}) => {
      const look = await pc.call('preview', { company, action, params }), receipt = randomUUID()
      it.approvals.set(receipt, { company, payload: look.payload })
      return pc.ask(company, action, params, { ...rest, approval: { receipt, payload: look.payload } })
    }
    pc.file = name => { const at = join(pc.home, 'companies'); return readFileSync(join(at, readdirSync(at)[0], name), 'utf8') }
    all.push(pc)
    return pc
  }
  return it
}
export const programOf = (pc, id) => pc.linxiq.here.service(id), stateOf = (pc, id) => pc.linxiq.here.homes().find(one => one.id === id)?.home.status() ?? {}
export const opened = async (c, pc, at = pc.id) => (await pc.call('home.open', { plan: { name: '示例公司', place: { device: at } } })).id

