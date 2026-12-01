/**
 * Starting a program that needs the person's desktop (the desktop driver, the screen streamer, a window, a command in
 * their session). In a Windows service install of linxiq the runtime runs as SYSTEM in session 0, which has no
 * desktop: the session host in the person's session starts it there instead (products/linxiq-computer/session-link.js).
 * Everywhere else it starts here. Shared across bundles through a global, like the other bridges in core/shared.
 */
import { spawn } from 'node:child_process'

const KEY = Symbol.for('linxiq.desktopSpawn')

/** Route desktop programs through [launcher] ({ spawn(file, args, options), session(), call(name, args) }); returns the undo. */
export function useDesktopLauncher(launcher) {
  globalThis[KEY] = launcher
  return () => { if (globalThis[KEY] === launcher) delete globalThis[KEY] }
}

/**
 * child_process.spawn for a program that needs the person's desktop. With `screen: true` in [options], one that captures
 * the screen and puts a remote person's input there: a service install runs it where it also reaches the sign-in screen
 * and UAC prompts (SYSTEM in the session on the screen), even when nobody is signed in.
 */
export function desktopSpawn(file, args = [], options = {}) {
  const launcher = globalThis[KEY]
  return launcher ? launcher.spawn(file, args, options) : spawn(file, args, options)
}

/**
 * Run [local]([args]) as the person: in their session when it is not this process's own (the session host's handler
 * [name], e.g. file access with their rights, not SYSTEM's), else here.
 */
export function asPerson(name, args, local) {
  const launcher = globalThis[KEY]
  return launcher ? launcher.call(name, args) : local(args)
}

/**
 * The session the desktop programs (spawned with [options]) run in, when it is not this process's own: { user, profile,
 * desktop, localAppData, temp }, or null (then this process's own folders are theirs).
 */
export function desktopSession(options = {}) {
  return globalThis[KEY]?.session(options) ?? null
}

const KEEP = Symbol.for('linxiq.desktopKeep')

/** Route the programs opened for the person to keep (desktopKeep) through [open](file, args); returns the undo. */
export function useKeptLauncher(open) {
  globalThis[KEEP] = open
  return () => { if (globalThis[KEEP] === open) delete globalThis[KEEP] }
}

/**
 * Open a program for the person that stays when linxiq's own processes end (a browser window opened for them). In a
 * Windows service install the session host runs in a job that ends everything it starts with it, at every restart or
 * update of linxiq: the service starts such a program itself, outside that job (products/linxiq-computer/service).
 * Everywhere else it starts detached here.
 */
export function desktopKeep(file, args = []) {
  const open = globalThis[KEEP]
  if (open) return open(file, args)
  desktopSpawn(file, args, { stdio: 'ignore', detached: true, windowsHide: false }).unref?.()
}
