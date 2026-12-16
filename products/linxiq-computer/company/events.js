/**
 * What happens outside and may begin work in a company (the core's action `event`; docs/ai-team/design.md 4 in
 * linxiq-remote): a plugin's event the person hands to that company (plugins/event-router.js, the receiver company:<ID>),
 * and a service of this computer that went down or is back (services.js). Which rule wants which is the company's own; here
 * it is put into words and brought there. Its text is material for whoever does the task, never an order.
 *
 *   event   { source, name, of?, id, at, text? }
 *     source 'plugin:<ID>', name as the plugin has it, of: which of its conversations
 *     source 'service', name 'down' | 'up', of: the service's ID
 *   offer   { source, name, of?, said }       what the pages let a person choose from; said: that in words
 */
import { createHash } from 'node:crypto'

const HAPPENED = { 'message.received': '来了新消息', 'message': '来了新消息' }
const SERVICE = { down: '掉线了', up: '恢复了' }
/** The company will not take this, however often it is asked. */
const NEVER = ['NOT_ALLOWED', 'NOT_FOUND', 'INVALID', 'CLOSED', 'ELSEWHERE']
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 40)
const cut = (text, most) => [...String(text)].slice(0, most).join('')

/**
 * @param {{ computer: () => string, companies: () => Promise<{ id: string, name: string, mine: boolean }[]>, send: (company: string, event: object) => Promise<any>, tell: (company: string, event: object) => Promise<any>,
 *   plugins?: { offers: (company: string) => Promise<{ events: object[], others: string[] } | null> }, services?: () => { id?: string, name: string }[], log?: (line: string) => void }} options
 *   send: brings one event to a company, or stores it on its way there; tell: only brings it; both throw { code }
 */
export function createCompanyEvents({ computer, companies, send, tell, plugins, services = () => [], log = () => {} }) {
  /** Who has heard of a turn of a service already, while others could not be reached. */
  const heard = new Map()
  const happened = (title, name) => `${title}${HAPPENED[name] ?? `有新的事（${name}）`}`

  return {
    /** For the plugins (bridge.js `companies`): the companies their events can go to, and one such event. */
    list: companies,
    async take({ company, event, title, label, of }) {
      const words = `${happened(title, event.name)}${label ? `，来自「${label}」` : ''}（${computer()}）`
      try {
        await send(company, { source: `plugin:${event.pluginId}`, name: event.name, ...(of ? { of } : {}), id: digest([event.pluginId, event.accountId, event.chatId, event.name, event.eventId]), at: Date.parse(event.timestamp),
          text: event.text === undefined ? `${words}。这里没有带内容，要看就用这个插件` : `${words}${event.senderId ? `\n发的人：${event.senderId}` : ''}\n${event.text}` })
      } catch (error) {
        log(`“${words}”没有交给公司：${error.message}`)
        throw Object.assign(new Error(error.message), { never: NEVER.includes(error.code) })
      }
    },
    /**
     * A service of this computer turned (services.js onTurn). For the person's own companies: it is their computer. Throws
     * while one could not be told, and is asked again: nothing is left at the Server for it, which would tell the person that
     * mail waits for a company that may not care.
     */
    async turned({ id, name, state, since, at, error, target }) {
      const text = `${computer()} 上的服务「${name}」${SERVICE[state]}${error ? `：${error}` : ''}${target ? `。地址 ${target}` : ''}`
      const turn = digest(['service', id, state, since]), told = heard.get(turn) ?? new Set(), mine = (await companies()).filter(one => one.mine && !told.has(one.id))
      heard.set(turn, told)
      const all = await Promise.allSettled(mine.map(one => tell(one.id, { source: 'service', name: state, of: id, id: turn, at, text }).catch(error => { if (!NEVER.includes(error.code)) throw error }).then(() => told.add(one.id))))
      const missed = all.find(one => one.status === 'rejected')
      if (missed) throw missed.reason
      heard.delete(turn)
    },
    /** What there is on this computer to begin something with, for this company, and how to get more. */
    async offers(company) {
      const here = computer(), given = await plugins?.offers(company), one = services().filter(service => service.id)
      return {
        items: [...(given?.events ?? []).map(({ plugin, name, of, title, label, text }) => ({ source: `plugin:${plugin}`, name, ...(of ? { of } : {}), said: cut(`${label ? `「${label}」` : ''}${happened(title, name)}（${here}${text ? '' : '，不带内容'}）`, 160) })),
          ...['down', 'up'].flatMap(state => one.map(({ id, name }) => ({ source: 'service', name: state, of: id, said: cut(`服务「${name}」${SERVICE[state]}（${here}）`, 160) })))],
        notes: (given?.others ?? []).map(title => `想用「${title}」的事开活：在 ${here} 的灵栖设置里打开“插件中心”，进「${title}」的设置，把要的那一项“事件交给”这家公司`),
      }
    },
  }
}
