/** Which of a person's computers they are at: the one somebody touched last and that is not locked. Asked by what wants to be seen by them (company/reminders.js, link_canvas). */

/** Whether a computer has a screen to show something on, as it says itself. One with an older linxiq does not say: no Linux has one. */
export const hasScreen = device => device.describe?.desktop ?? (device.describe?.platform ?? device.platform) !== 'linux'

/** Somebody touched the computer within this time and it is not locked: they are there. */
export const HERE_MS = 3 * 60_000

/** @param {{ idle: number, locked: boolean }[]} seen  → the same, the one they are at (or were last) first */
export const nearestFirst = seen => [...seen].sort((a, b) => Number(a.locked) - Number(b.locked) || a.idle - b.idle)
export const isThere = one => Boolean(one) && !one.locked && one.idle < HERE_MS
