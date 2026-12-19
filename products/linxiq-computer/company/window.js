/**
 * The company's window (docs/ai-team/design.md 10): the pages of core/sdk/company/ui in linxiq-pages, and what they ask,
 * answered here. Only this window and linxiq's notes speak as the person; nothing on the control pipe or over a link
 * leads here.
 *
 *   page → linxiq   { n, op, args }, { cancel: n }
 *   linxiq → page   { n, result } | { n, error: { code, message, details? } } | { go: '#/c/<company>/…' }
 */
const ID = 'company'
/** What the person reads. Words of a program, in English, go into the log instead. */
const HAN = /\p{Script=Han}/u, said = error => HAN.test(error.message ?? '') ? error.message : '没有做成，再试一次。还是不行的话，把灵栖退出再打开。'

/**
 * @param {{ pages: ReturnType<typeof import('./pages.js').createPages>, file: () => string, where: ReturnType<typeof import('./where.js').createWhere>,
 *   connected?: Function, sign: (company: string, look: object) => Promise<object>, home: Record<string, (args: object, signal: AbortSignal) => Promise<any>>, log?: (line: string) => void }} options
 *   home: what the pages know of linxiq around a company (home.<name>)
 */
export function createCompanyWindow({ pages, file, where, sign, connected, home, log = () => {} }) {
  const running = new Map()
  const calls = {
    async request({ company, ...request }, signal) {
      const result = await where.request(company, request, signal)
      if (request.action === 'channel.connect' && result?.channel && connected) return connected(company, request.params, result.channel)
      return result
    },
    watch: ({ company, ...request }, signal) => where.watch(company, request, signal),
    preview: ({ company, action, params }, signal) => where.preview(company, action, params, signal),
    takeOver: ({ company, member }, signal) => where.send(company, 'takeOver', { member }, signal),
    sign: ({ company, payload, shown }) => sign(company, { payload, shown }),
  }
  async function heard(message) {
    if (message?.cancel !== undefined) { running.get(message.cancel)?.abort(); return }
    const { n, op, args = {} } = message ?? {}
    if (!Number.isSafeInteger(n)) return
    const stop = new AbortController(), answer = value => { if (!stop.signal.aborted) pages.send(ID, { n, ...value }) }
    const run = typeof op === 'string' && (op.startsWith('home.') ? Object.hasOwn(home, op.slice(5)) && home[op.slice(5)] : Object.hasOwn(calls, op) && calls[op])
    running.set(n, stop)
    try {
      if (!run) throw Object.assign(new Error('这台电脑上的灵栖还做不了这一步，请更新灵栖'), { code: 'ELSEWHERE' })
      answer({ result: await run(args, stop.signal) ?? null })
    } catch (error) {
      if (!error.code || !HAN.test(error.message)) log(`公司窗口 ${op}：${error.stack ?? error}`)
      answer({ error: { code: typeof error.code === 'string' ? error.code : 'INVALID', message: said(error), ...(error.details ? { details: error.details } : {}) } })
    } finally { running.delete(n) }
  }
  const leave = () => { for (const stop of running.values()) stop.abort(); running.clear() }

  return {
    /** Opens it, or brings it to the front; `to`: where in it, '/c/<company>/inbox'. */
    async show(to) {
      const known = pages.isOpen(ID)
      await pages.open({ id: ID, kind: 'company', title: 'AI 公司', file: file(), heard: message => void heard(message), closed: leave })
      if (to) pages.send(ID, { go: `#${to}` })
      return { opened: !known }
    },
    isOpen: () => pages.isOpen(ID),
    close() { leave(); pages.close(ID) },
  }
}
