const ID = /^[a-f\d-]{36}$/i
const SESSION = /^browser:([A-Za-z0-9_.-]{1,64})$/

/** Public invitation metadata lives only while the extension is waiting. Values are forwarded once. */
export function createBrowserVerification({ call, show = () => {}, connected = () => true, now = Date.now }) {
  const requests = new Map()
  const refused = () => new Error('验证码求助已结束或正在处理')
  const validCode = value => typeof value === 'string' && value.trim() && [...value].length <= 32 && !/[\u0000-\u001f\u007f]/.test(value)

  function refresh() {
    for (const [id, entry] of requests) {
      if (entry.info.expiresAt <= now() || !connected(entry.browser)) clear(id, false)
    }
    show([...requests.values()].at(-1)?.info ?? null)
  }

  function clear(id, publish = true) {
    const entry = requests.get(id)
    if (!entry) return
    clearTimeout(entry.timer)
    requests.delete(id)
    if (publish) refresh()
  }

  function event(browser, event) {
    const data = event?.data
    if (!ID.test(data?.id ?? '')) return
    if (event.kind === 'handoff.completed') {
      if (requests.get(data.id)?.browser === browser) clear(data.id)
      return
    }
    const session = SESSION.exec(data.screen ?? '')?.[1]
    if (event.kind !== 'handoff' || !data.needsCode || !session ||
      !Number.isSafeInteger(data.expiresAt) || data.expiresAt <= now() || data.expiresAt > now() + 605_000 ||
      typeof data.url !== 'string' || data.url.length > 2000 || requests.has(data.id)) return
    const info = { id: data.id, reason: String(event.body ?? '').slice(0, 500), url: data.url, expiresAt: data.expiresAt,
      ...(data.windowElsewhere ? { windowElsewhere: true } : {}) }
    const entry = { info, browser, session, timer: setTimeout(() => clear(info.id), info.expiresAt - now()), answering: false }
    entry.timer.unref?.()
    requests.set(info.id, entry)
    refresh()
  }

  async function answer(id, value) {
    if (!validCode(value)) throw new Error('请输入有效的验证码')
    const entry = requests.get(id)
    if (!entry || entry.answering || entry.info.expiresAt <= now() || !connected(entry.browser)) throw refused()
    entry.answering = true
    try {
      await call(entry.browser, { id, session: entry.session, value })
      clear(id)
      return { accepted: true }
    } catch { throw new Error('验证码未填入，请检查目标页面') }
    finally { entry.answering = false }
  }

  return { event, answer, refresh, status(id) {
    const entry = requests.get(id)
    return entry && entry.info.expiresAt > now() && connected(entry.browser) ? entry.info : null
  } }
}
