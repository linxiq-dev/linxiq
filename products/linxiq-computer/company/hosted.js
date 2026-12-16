/**
 * This computer for companies that are hosted (linxiq-remote docs/ai-team/design.md 5, 托管的公司): its linxiq holds one
 * request open at the Server (core/sdk/device/company-work.js) and gets what is for it: an Agent to start here, one to stop,
 * an answer for a program that asked, a note for the person. Nothing waits where the person is in no hosted company.
 *
 * A company can name any computer of the people in it. Whose computer it is decides: the first time somebody else's company
 * wants an Agent here, in a folder, with certain rights, the person at this computer is asked; their own has been signed for.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createCompanyWork } from '../../../core/sdk/device/company-work.js'
import { writeFileAtomic } from '../../../core/sdk/write-file-atomic.js'
import { createEmployees } from './employees.js'

const OFFER_MS = 5 * 60_000
const REFUSED_MS = 24 * 3600_000
const ACCESS = { folder: '只在文件夹里改', read: '只看', edit: '可以改' }

/**
 * @param {{ folder: string, ask: (body: object, signal?: AbortSignal) => Promise<any>, agents: (device: string, params: object, signal?: AbortSignal) => Promise<any>,
 *   self: () => Promise<{ id: string, name: string }>, nameOf?: (company: string) => Promise<string>, notes?: { show: Function, take: Function }, present?: () => Promise<boolean>,
 *   confirm?: (step: { title: string, details: string[] }) => Promise<any>, tested?: (agent: string) => boolean, events?: (company: string) => Promise<{ items: object[], notes: string[] }>, log?: (line: string) => void }} options
 *   folder: where this account's companies are kept here; ask: POST /api/v1/company-work; agents: as in employees.js;
 *   present: whether the person is at this computer now; events: what happens here that could begin work there (events.js)
 */
export function createHostedWork({ folder, ask, agents, self, nameOf = async () => 'AI 公司', notes, present = async () => false, confirm, tested = () => false, events = async () => ({ items: [], notes: [] }), log = () => {}, pause }) {
  const file = `${folder}/hosted.json`, asking = new Set(), refused = new Map()
  let allowed = [], offer, offeredAt = 0, running = false
  try { allowed = JSON.parse(readFileSync(file, 'utf8')).allowed } catch { /* nobody yet */ }

  /** May this company have this Agent work here like this? Asked once; until then it is told that the person has to. */
  async function admit({ company, name, mine, reach }) {
    if (mine) return
    const what = createHash('sha256').update(JSON.stringify([company, reach.agent, reach.cwd, reach.access])).digest('hex').slice(0, 32)
    if (allowed.includes(what)) return
    // The company tries again and again: whoever has just said no is not asked each time.
    if (Math.abs(Date.now() - refused.get(what)) < REFUSED_MS) throw new Error('这台电脑的主人没有同意')
    if (confirm && !asking.has(what)) {
      asking.add(what)
      void confirm({ title: `公司“${name}”想让 ${reach.agent} 在这台电脑上干活`, details: ['这是别人的公司，派来的活会在你的电脑上做', `文件夹：${reach.cwd}`, `权限：${ACCESS[reach.access] ?? reach.access}`, '同意以后，同样的不再问'] })
        .then(() => { allowed.push(what); writeFileAtomic(file, JSON.stringify({ version: 1, allowed }) + '\n', 0o600) }, error => { if (error.refused) refused.set(what, Date.now()); log(`没有同意“${name}”在这里干活：${error.message}`) }).finally(() => asking.delete(what))
    }
    throw new Error('等这台电脑的主人点头')
  }

  const employees = createEmployees({ file: `${folder}/hosted-members.json`, company: () => '托管的公司', ask: agents, log,
    computers: async () => { const { id, name } = await self(); return [{ id, name, online: true, here: true }] },
    report: ({ run, key, company, update }) => work.report({ company, run, key }, update) })

  async function take(item) {
    switch (item.type) {
      case 'run': await admit(item); await employees.runStart(item); return { ok: true }
      case 'stop': await employees.runStop(item); return { ok: true }
      case 'answer': await employees.runAnswer(item); return { ok: true }
      case 'events': return { ok: true, events: await events(item.company) }
      case 'try': await admit(item); return employees.memberTry(item)
      case 'note': {
        // Seen, only with the person there: else the Server sends word its own way.
        if (!notes || !await present().catch(() => false)) return { ok: true }
        await notes.show(item.company, item.name ?? await nameOf(item.company).catch(() => 'AI 公司'), { ...item, id: item.note, turn: item.turn ?? Date.now() })
        return { ok: true, shown: true }
      }
      case 'unnote': notes?.take(item.company, item.note); return { ok: true }
      default: return { ok: false, why: '这台电脑上的灵栖还不会做这个，请更新灵栖' }
    }
  }
  /** The Agents here, for whoever hires: looked at now and then, said only when it changed. */
  function offered() {
    if (Date.now() - offeredAt > OFFER_MS) {
      offeredAt = Date.now()
      void employees.roster().then(([one]) => { offer = one?.agents.map(agent => ({ id: agent.id, name: agent.name, folder: agent.folder === true, tested: tested(agent.id) })) }, error => { offeredAt = 0; log(`这台电脑上的 Agent 没列出来：${error.message}`) })
    }
    const now = offer
    offer = undefined
    return now
  }
  const work = createCompanyWork({ ask, take, agents: offered, log, ...(pause ? { pause } : {}) })

  return {
    /** count: in how many hosted companies the person is. */
    sync(count) {
      if (count > 0 && !running) { running = true; employees.start(); work.start() }
      else if (count === 0 && running) { running = false; void work.stop() }
    },
    async close() { running = false; await Promise.all([work.stop(), employees.close()]) },
  }
}
