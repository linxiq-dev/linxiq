/**
 * What this computer can do for the account's controllers (deviceTools/capabilities). `unavailable` names why the
 * desktop is off: desktop-driver-missing, no-display (Linux without DISPLAY / WAYLAND_DISPLAY).
 */
import { platform } from 'node:os'
import { managedDeviceDrivers } from './drivers.js'

export function localCapabilities(env = process.env, os = platform()) {
  const desktopDriver = !!(managedDeviceDrivers(env).desktop || env.DSH_CUA_SDK)
  const display = os !== 'linux' || !!(env.DISPLAY || env.WAYLAND_DISPLAY)
  const unavailable = !desktopDriver ? { computer: 'desktop-driver-missing' } : !display ? { computer: 'no-display' } : {}
  return { platform: os, computer: desktopDriver && display, ...(Object.keys(unavailable).length ? { unavailable } : {}) }
}
