/** Which of a person's computers they are at: the one somebody touched last and that is not locked. Asked by what wants to be seen by them (company/reminders.js, link_canvas). */

/** Somebody touched the computer within this time and it is not locked: they are there. */
export const HERE_MS = 3 * 60_000

/** @param {{ idle: number, locked: boolean }[]} seen  → the same, the one they are at (or were last) first */
export const nearestFirst = seen => [...seen].sort((a, b) => Number(a.locked) - Number(b.locked) || a.idle - b.idle)
export const isThere = one => Boolean(one) && !one.locked && one.idle < HERE_MS
