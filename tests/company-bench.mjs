/** A real company core with a real file for the tests of what linxiq does around it (company/). Its one person signs with "signed". */
import { mkdtemp, rm } from 'node:fs/promises'
import { randomBytes, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCompany } from '../core/sdk/company/company.js'

export const pause = ms => new Promise(done => setTimeout(done, ms))
export async function until(what, look, ms = 10_000) {
  for (const end = Date.now() + ms; ;) { const found = await look(); if (found) return found; if (Date.now() > end) throw new Error(`等不到：${what}`); await pause(20) }
}
/** The block an Agent ends its answer with. */
export const block = result => `做完了。\n\n\`\`\`linxiq\n${JSON.stringify(result)}\n\`\`\``
export const DONE = { status: 'done', summary: '看过了，没有问题', deliverables: [{ type: 'output', title: '结果', text: '1 passed' }] }

/**
 * host: what is given to the core besides verify. → { ask, tell, hire, task, state, reports, close, … }; tell(action, params) is
 * the host's word; every run.update that came in stands in `reports`.
 */
export async function openCompany(t, host = {}, { times = {}, id = 'co-demo', name = '示例公司' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'lxc-')), file = join(dir, 'company.db'), key = randomBytes(32), logs = [], reports = [], person = { kind: 'person', user: 'olive' }
  const seen = { ...host, verify: async ({ approval, signers }) => ({ ok: approval.sig === 'signed', user: signers[0]?.user, signer: approval.signer }) }
  const open = more => createCompany({ file, key, host: seen, log: line => logs.push(line), ...more })
  const c = { core: await open({ create: { id, name, owner: { user: 'olive', name: '阿榄' }, signer: { kind: 'device', publicKey: 'demo', label: '示例' } } }), logs, reports, id, name, deaf: false,
    handle(request) { return c.deaf ? Promise.reject(Object.assign(new Error('the company is not there'), { code: 'CLOSED' })) : c.core.handle(request) },
    ask: (action, params = {}, more) => c.handle({ actor: person, action, params, ...more }),
    async tell(action, params) { const answer = await c.handle({ actor: { kind: 'host' }, action, params }); if (action === 'run.update') reports.push({ ...params, answer }); return answer },
    /** As the person does it: look, sign, ask. */
    async signed(action, params) { const { payload } = await c.ask(action, { ...params, preview: true }), { signers } = await c.ask('company.get'); return c.ask(action, params, { approval: { payload, signer: signers[0].id, sig: 'signed' } }) },
    async hire(name, reach, more = {}) {
      const { member } = await c.ask('member.propose', { name, role: '示例', description: `${name} 做事`, reach, ...more })
      await c.signed('member.approve', { member: member.id, yes: true })
      return until(`${name} 到岗`, async () => (await c.member(name)).state === 'active' && member.id)
    },
    member: async name => (await c.ask('members.list')).members.find(one => one.name === name),
    give: async (to, title = '看一看', more = {}) => (await c.ask('task.create', { title, description: `${title}，说说怎么样`, to, ...more })).task.id,
    task: async id => c.ask('task.get', { task: id }), state: async id => (await c.task(id)).task.state,
    reach: (id, state, ms) => until(`${id} 变成 ${state}`, async () => { await c.core.tick(); return await c.state(id) === state }, ms).catch(async error => { throw new Error(`${error.message}，现在是 ${await c.state(id)}\n${JSON.stringify(reports)}\n${logs.join('\n')}`) }),
    async times(given) { const { version } = await c.ask('company.get'); return c.ask('company.update', { settings: { times: given }, version }) },
    async restart() { await c.core.close(); c.core = await open() }, uuid: randomUUID }
  t.after(async () => { await c.core.close(); await rm(dir, { recursive: true, force: true }) })
  if (Object.keys(times).length) await c.times(times)
  return c
}
