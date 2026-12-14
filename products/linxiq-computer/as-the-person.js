/**
 * The person's own operations on a service install (the Agent 接入 page, `linxiq control agentSetup|jev`, the skill and
 * Jev refresh after start): run through the session host of the person signed in to Windows, never as SYSTEM.
 *
 * Always a promise. With nobody signed in it rejects (NO_PERSON) instead of throwing: a caller that handles only a
 * rejection — the refresh 6 s after the runtime starts — then skips it. It threw before, and that refresh took the whole
 * runtime down: on a service restarted before the person's session came back (after an update, or a restart at the
 * sign-in screen) the runtime went down every minute, so the session host never connected and the computer stayed
 * offline until someone signed in.
 *
 * @param {{ service: boolean, desktopSession: () => unknown, asPerson: (name: string, args: unknown, local: Function) => unknown,
 *   nobody: () => Error }} options
 */
export function createAsThePerson({ service, desktopSession, asPerson, nobody }) {
  return async (name, args, local) => {
    if (service && !desktopSession()) throw nobody()
    return asPerson(name, args, local)
  }
}
