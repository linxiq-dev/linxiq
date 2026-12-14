/** At most this many spinners turn at once (the rest stand still): each keeps a layer drawing every frame. */
export const LIVE_SPINNERS = 3
/** A task card is in progress while it is connected and changed in the last two minutes: only then its spinners turn. */
export const STILL_AFTER_MS = 120_000
let spinners = 0

/** The cards with `live` set; `changes` (instance → { token, at }) remembers when each last changed. Starts a render. */
export function liveCards(cards, changes, now = Date.now()) {
  spinners = 0
  return cards.map(card => {
    const seen = changes.get(card.instance)
    if (!seen || seen.token !== card.token) changes.set(card.instance, { token: card.token, at: now })
    return { ...card, live: !card.detached && now - (changes.get(card.instance)?.at ?? now) < STILL_AFTER_MS }
  })
}

/**
 * When the first of these live cards stands still (ms since the epoch), or undefined: a render then stops its spinners.
 * Without one (nothing else changed on the page) they turned for good, the HUD composited every frame.
 */
export function stillAt(cards, changes) {
  let at
  for (const card of cards) {
    const changed = card.live ? changes.get(card.instance)?.at : undefined
    if (changed !== undefined && (at === undefined || changed + STILL_AFTER_MS < at)) at = changed + STILL_AFTER_MS
  }
  return at
}

/** Whether this spinner (of `card`, in render order) turns. */
export function takeSpinner(card) { return card.live !== false && spinners++ < LIVE_SPINNERS }
