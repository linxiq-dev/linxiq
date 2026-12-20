/**
 * An Agent's own way to its account's companies (linxiq-remote docs/ai-team/design.md 5, 7), from a process signed in as that
 * Agent: where they are and one request() for all of them (where.js), what could not be delivered kept and sent later
 * (outbox.js), and the lines on which work comes (../online.js places).
 *
 * The company takes an Agent for who its connection is; nothing here can speak for a person.
 */
import { dirname, join } from 'node:path'
import { createOutbox, UNREACHED } from './outbox.js'
import { companyError } from './service.js'
import { createWhere } from './where.js'

const NOWHERE = { has: () => false, runs: () => false, list: () => [], call: async () => { throw companyError('OFFLINE', '公司不在这台电脑上') } }
const WAIT_MS = 40_000, AWAY_MS = 10_000
const pause = (ms, signal) => new Promise(resolve => { const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }, timer = setTimeout(done, ms); if (signal?.aborted) done(); else signal?.addEventListener('abort', done, { once: true }) })
/** company-work.js does not say a report again that can never be taken. */
const final = error => ['NOT_ALLOWED', 'NOT_FOUND', 'INVALID'].includes(error.code) ? Object.assign(error, { status: 403 }) : error

/**
 * @param {{ home: string, server(method: string, path: string, body?: object, options?: object): Promise<any>, connect(device: string): Promise<{ rpc: Function }>, drop(device: string): unknown,
 *   self?(): Promise<{ endpoint: string, privateKey: string, knows(endpoint: string): string | undefined }>, letters?: object, box?: boolean, awayMs?: number, log?(line: string): void }} options
 *   server: a request with the Agent's sign-in, errors carry the Server's code; box: this process keeps what cannot be
 *   delivered now; only one for each Agent may (its desk)
 */
export function createAgentCompanies({ home, server, connect, drop, self, letters, box = false, awayMs = AWAY_MS, log = () => {} }) {
  const where = createWhere({ file: () => join(home, 'companies.json'), here: NOWHERE, server, me: async () => ({}), isHere: () => false, connect, drop, outbox: () => outbox, log })
  const outbox = !box ? { count: () => 0, flush: async () => {}, put: async () => { throw companyError('OFFLINE', '公司现在够不着') } }
    : createOutbox({ file: join(home, 'company-outbox.json'), letters, self, log,
      async place(id) { const { place, epoch, mail } = await where.get(id); return { epoch, mail, identityKey: (await self()).knows(place.endpoint) } },
      post: (id, letter) => server('POST', `/api/v1/company-mail/${id}`, letter), deliver: (id, letter) => where.send(id, 'letter', letter),
      settled({ company }, error) { if (error) log(`先前存下的一件事，公司 ${company} 没有收：${error.message}`) } })
  const send = async (id, op, body, signal) => {
    try { return await where.send(id, op, body, signal, WAIT_MS) } catch (error) {
      // It is off, or on its way back: looked for again in a while, not all the time.
      if (op === 'online' && UNREACHED.includes(error.code)) await pause(awayMs, signal)
      throw final(error)
    }
  }

  return {
    /** [{ id, name, hosted }] of the companies of this account. */
    async list(options) { return Promise.all((await where.list(options)).map(async one => ({ id: one.id, hosted: Boolean(one.place.hosted), online: Boolean(one.place.hosted) || one.place.online !== false, name: await where.name(one) }))) },
    // Transfers use the Agent's existing sign-in. A signed URL must never enter the outbox.
    home: dirname(dirname(home)),
    disk: (id, body, signal) => send(id, 'disk', { ...body, as: 'agent' }, signal),
    request: where.request, stored: () => outbox.count(), flush: () => outbox.flush(), close: () => outbox.close?.(),

    /** Where work comes from: one line to every company on a computer, one for all that are hosted. */
    async places() {
      const all = await where.list({ fresh: true }), places = []
      for (const one of all.filter(one => !one.place.hosted)) places.push({ id: one.id, company: one.id, name: await where.name(one), ask: ({ op, ...body }, signal) => send(one.id, op === 'wait' ? 'online' : 'run', body, signal) })
      if (all.some(one => one.place.hosted)) places.push({ id: 'hosted', name: '灵栖托管的公司', async ask(body, signal) {
        try { return await server('POST', '/api/v1/company-work', body, { signal, timeoutMs: WAIT_MS }) } catch (error) { throw final(error) }
      } })
      return places
    },
    /** How the task of a run stands, asked with that run's own key. */
    look: ({ company, run, key, task }) => where.send(company, 'request', { action: 'task.get', params: { task: task.id }, run: `${run}.${key}` }, AbortSignal.timeout(10_000)),
  }
}
