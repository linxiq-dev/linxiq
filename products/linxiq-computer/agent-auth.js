/**
 * An Agent's sign-in going bad under a running `linxiq mcp --as <name>` process (issue #64).
 *
 * The process keeps its controller (identity, credentials, Server connection) from the first call on. When the
 * Server stops taking that sign-in — the Agent was removed or signed in again elsewhere (a new identity), its
 * credentials ran past their 30 days, or a refresh lost a race — the connection stops for good and every call is
 * refused (ACCOUNT_AUTH_REQUIRED …), while a new process would work. Here a refused call drops the controller,
 * has linxiq on this computer sign the Agent in again (no password) and is tried once more.
 */

/** Server answers that mean an Agent's sign-in no longer works: it has to sign in again. Not SERVER_CREDENTIALS_BUSY:
 * another process of this computer is refreshing the same sign-in (an abandoned lock is taken over), and signing in
 * again would not help. */
export const AGENT_AUTH_LOST = new Set(['ACCOUNT_AUTH_REQUIRED', 'AUTH_REQUIRED', 'AUTH_INVALID', 'TOKEN_EXPIRED', 'DEVICE_REVOKED', 'DEVICE_OWNERSHIP_REQUIRED'])

export const authLost = error => AGENT_AUTH_LOST.has(error?.code) || AGENT_AUTH_LOST.has(String(error?.message ?? '').trim())

/**
 * @param {{ open(): Promise<object>, drop(stale: object): Promise<void> | void, signInAgain(): Promise<unknown>, help: string }} options
 *   open: the current controller (opened on first use); drop: forget `stale` if it is still the current one and
 *   close it; signInAgain: sign in again through linxiq; help: what to tell the Agent when that did not help.
 * @returns {(run: (controller: object, ...args: any[]) => Promise<any>) => (...args: any[]) => Promise<any>}
 */
export function healing({ open, drop, signInAgain, help }) {
  let renewing = null
  // Calls that fail together sign in again once.
  const renew = stale => (renewing ??= (async () => {
    await drop(stale)
    await signInAgain().catch(() => null)
  })().finally(() => { renewing = null }))
  return run => async (...args) => {
    const current = await open()
    try { return await run(current, ...args) }
    catch (error) {
      if (!authLost(error)) throw error
      await renew(current)
      try { return await run(await open(), ...args) }
      catch (again) {
        if (!authLost(again)) throw again
        throw new Error(`This Agent's linxiq sign-in no longer works (${again.code ?? again.message}), and signing in again through linxiq on this computer did not help. ${help}`)
      }
    }
  }
}
