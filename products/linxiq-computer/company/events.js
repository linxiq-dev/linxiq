/**
 * What happens outside and may begin work in a company (the core's action `event`; docs/ai-team/design.md 4 in
 * linxiq-remote): a plugin's event the person hands to that company (plugins/event-router.js, the receiver company:<ID>),
 * and a service of this computer that went down or is back (services.js). Which rule wants which is the company's own; here
 * it is put into words and brought there. Its text is material for whoever does the task, never an order.
 *
 *   event   { source, name, of?, id, at, text?, sender?, account?, chat?, device? }
 *     source 'plugin:<ID>', name as the plugin has it, of: which of its conversations
 *     source 'service', name 'down' | 'up', of: the service's ID
 *   offer   { source, name, of?, said }       what the pages let a person choose from; said: that in words
 */
import { createHash } from 'node:crypto'

const HAPPENED = { 'message.received': '来了新消息', 'message': '来了新消息' }
const SERVICE = { down: '掉线了', up: '恢复了' }
/** The company will not take this, however often it is asked. */
const NEVER = ['NOT_ALLOWED', 'NOT_FOUND', 'INVALID', 'CLOSED', 'ELSEWHERE', 'EMPTY']
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 40)
// Same address and digest as plugins/host.js companyEvents, before stripping any WeChat prefixes.
export const eventOf = (account, chat) => digest([account, chat]).slice(0, 24)
const cut = (text, most) => [...String(text)].slice(0, most).join('')

/**
 * @param {{ computer: () => string, device?: () => Promise<string>, companies: () => Promise<{ id: string, mine: boolean }[]>, find: (company: string) => Promise<{ mine: boolean }>, nameOf: (company: object) => Promise<string>, send: (company: string, event: object) => Promise<any>, tell: (company: string, event: object) => Promise<any>,
 *   plugins?: { offers: (company: string) => Promise<{ events: object[], others: string[] } | null> }, services?: () => { id?: string, name: string }[], log?: (line: string) => void }} options
 *   send: brings one event to a company, or stores it on its way there; tell: only brings it; both throw { code }
 */
export function createCompanyEvents({ computer, device, companies, find, nameOf, send, tell, plugins, services = () => [], log = () => {} }) {
  const happened = (title, name) => `${title}${HAPPENED[name] ?? `有新的事（${name}）`}`

  return {
    /** For the plugins (bridge.js `companies`): the companies their events can go to, and one such event. */
    list: async () => Promise.all((await companies()).map(async one => ({ id: one.id, mine: one.mine === true, name: await nameOf(one) }))),
    async take({ company, event, title, label, of }) {
      const words = `${happened(title, event.name)}${label ? `，来自「${label}」` : ''}（${computer()}）`
      try {
        const chat = event.resourceId ?? event.chatId, account = event.accountId
        // A private rule covers the account. Only the core resolves it, even when the bridge names the individual chat.
        if (event.pluginId === 'wechat' && chat && !chat.endsWith('@chatroom')) of = undefined
        else of ??= account && chat && eventOf(account, chat)
        await send(company, { source: `plugin:${event.pluginId}`, name: event.name, ...(of ? { of } : {}), id: digest([event.pluginId, account, chat, event.name, event.eventId]), at: Date.parse(event.timestamp),
          sender: event.senderId, account, chat, device: await device?.(),
          text: event.text === undefined ? `${words}。这里没有带内容，要看就用这个插件` : `${words}${event.senderId ? `\n发的人：${event.senderId}` : ''}\n${event.text}` })
      } catch (error) {
        log(`“${words}”没有交给公司：${error.message}`)
        throw Object.assign(new Error(error.message), { never: NEVER.includes(error.code) })
      }
    },
    /**
     * A service of this computer turned (services.js onTurn). For the person's own companies: it is their computer. `told`:
     * those that have heard that it went down; only they are to hear that it is back. `asked`: those that may have heard it
     * (the answer got lost, linxiq ended meanwhile): they hear first that it went down, which counts once, however often it
     * is said. → { told, asked, missed? }: who has heard of this now, who may have, and why somebody has not: that one is for
     * the next time. `heard` gets each as it has heard: another company may take half a minute not to answer. Nothing is left
     * at the Server for it, which would tell the person that mail waits for a company that may not care.
     */
    async turned({ id, name, state, since, at, error, target, told = [], asked = [] }, { asking = () => {}, heard = () => {} } = {}) {
      const back = state === 'up', text = state => `${computer()} 上的服务「${name}」${SERVICE[state]}${error ? `：${error}` : ''}${target ? `。地址 ${target}` : ''}`
      const say = (one, state, at) => tell(one, { source: 'service', name: state, of: id, id: digest(['service', id, state, since]), at, text: text(state) }).catch(error => { if (!NEVER.includes(error.code)) throw error })
      const due = (await companies()).filter(one => one.mine && (told.includes(one.id) || back && asked.includes(one.id)) === back).map(one => one.id)
      if (due.length) asking(due)
      const all = await Promise.allSettled(due.map(async one => { if (back && !told.includes(one)) await say(one, 'down', since); await say(one, state, at); heard(one) }))
      const missed = due.map((one, n) => ({ one, error: all[n].reason })).filter(({ error }) => error)
      return { told: due.filter((_, n) => all[n].status === 'fulfilled'), asked: missed.filter(({ error }) => !error.details?.away).map(({ one }) => one), missed: missed[0]?.error }
    },
    /** What there is on this computer to begin something with, for this company, and how to get more. */
    async offers(company) {
      const here = computer(), given = await plugins?.offers(company), { mine } = await find(company).catch(() => ({}))
      // Of its services only the person's own companies hear (turned).
      const published = mine ? services().filter(service => service.id) : []
      return {
        items: [...(given?.events ?? []).map(({ plugin, name, of, title, label, text }) => ({ source: `plugin:${plugin}`, name, ...(of ? { of } : {}), said: cut(`${label ? `「${label}」` : ''}${happened(title, name)}（${here}${text ? '' : '，不带内容'}）`, 160) })),
          ...['down', 'up'].flatMap(state => published.map(({ id, name }) => ({ source: 'service', name: state, of: id, said: cut(`服务「${name}」${SERVICE[state]}（${here}）`, 160) })))],
        notes: (given?.others ?? []).map(title => `想用「${title}」的事开活：在 ${here} 的灵栖设置里打开“插件中心”，进「${title}」的设置，把要的那一项“事件交给”这家公司`),
      }
    },
  }
}
