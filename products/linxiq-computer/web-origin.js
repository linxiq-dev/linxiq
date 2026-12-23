/**
 * Where the web console is, as the browsers have it: https://linxiq.example. What a passkey signs names that address, and
 * a computer may well be signed in at another one of the same Server (its IP address, an older name). So the Server is
 * asked, and what it says is kept for a while; while it does not answer, what it said last, or where this computer is
 * signed in. It is believed in this: whoever runs the Server serves the pages there too, and a passkey made for another
 * address has another key, which nobody here agreed to.
 */
const KEEP_MS = 10 * 60_000

/** @param {{ account: () => { server: string, account: string } | undefined, request: (method: string, path: string) => Promise<any>, now?: () => number }} options */
export function createWebOrigin({ account, request, now = Date.now }) {
  let known, asking
  const origin = (text, protocols) => { try { const url = new URL(text); return protocols.includes(url.protocol) ? url.origin : undefined } catch { return undefined } }
  return async () => {
    const own = account()
    if (!own) return undefined
    const signed = JSON.stringify(own), here = new URL(own.server)
    if (known?.signed !== signed) known = undefined
    if (!known || now() - known.at > KEEP_MS) {
      // Never from https to something weaker.
      const asked = asking?.signed === signed ? asking : asking = { signed, done: request('GET', '/api/v1/account/devices').then(({ serverUrl }) => origin(serverUrl, here.protocol === 'https:' ? ['https:'] : ['https:', 'http:']), () => undefined) }
      const found = await asked.done
      if (asking === asked) asking = undefined
      if (found && JSON.stringify(account()) === signed) known = { signed, origin: found, at: now() }
    }
    return known?.origin ?? here.origin
  }
}
