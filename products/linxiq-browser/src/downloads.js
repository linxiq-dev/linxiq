/**
 * Downloads a session's actions start (chrome.downloads). The browser does not say which tab started a download, so a
 * download created during an action of a session (or right after it) is that session's, preferably one whose page
 * (referrer) is the session tab's site. Each action's result names the downloads it started; downloads lists the
 * session's, waiting for those in progress when asked. A download the browser holds back as dangerous needs its own
 * download panel ("Keep"), which only the desktop tool reaches.
 */
const recent = [] // { id, at, referrer }
const bySession = new Map() // session → download ids
const claimed = new Set()
const SETTLE_MS = 500

// New code can run under an older manifest without the downloads permission (an update before the browser reloads
// the extension): it must still start and connect, so linxiq can reload it. Without the API, no downloads.
chrome.downloads?.onCreated.addListener(item => {
  recent.push({ id: item.id, at: Date.now(), referrer: item.referrer || item.url })
  if (recent.length > 200) recent.shift()
})

const origin = url => { try { return new URL(url).origin } catch { return '' } }

/** One download as the Agent sees it: where it is saved, how far, why it stopped. */
function describe(item) {
  const held = item.danger && !['safe', 'accepted'].includes(item.danger)
  return {
    id: item.id, file: item.filename || undefined, url: item.finalUrl || item.url, state: item.state,
    received: item.bytesReceived, ...(item.totalBytes > 0 ? { total: item.totalBytes } : {}),
    ...(held ? { held: item.danger } : {}), ...(item.error ? { error: item.error } : {}), ...(item.paused ? { paused: true } : {}),
  }
}

async function items(ids) {
  if (!chrome.downloads) return []
  return (await Promise.all(ids.map(id => chrome.downloads.search({ id })))).flat().map(describe)
}

const lastAction = new Map() // session → { start, site } of its latest write

/** The not yet claimed downloads created since `start` from `site` (or without a known page) become the session's. */
function claim(session, start, site) {
  const mine = recent.filter(entry => entry.at >= start && !claimed.has(entry.id) && (!site || !entry.referrer || origin(entry.referrer) === site))
  for (const entry of mine) claimed.add(entry.id)
  if (mine.length) bySession.set(session, [...(bySession.get(session) ?? []), ...mine.map(entry => entry.id)].slice(-50))
  return mine.map(entry => entry.id)
}

/**
 * The downloads an action of `session` (in a tab of `pageUrl`) started since `start`, now it is over. Nothing created
 * yet: no waiting (a download that starts later is the session's when it next lists its downloads).
 */
export async function startedBy(session, start, pageUrl) {
  const site = origin(pageUrl)
  lastAction.set(session, { start, site })
  if (!recent.some(entry => entry.at >= start && !claimed.has(entry.id))) return []
  await new Promise(resolve => setTimeout(resolve, SETTLE_MS))
  const ids = claim(session, start, site)
  return ids.length ? items(ids) : []
}

/** The session's downloads, newest last; with waitMs, after waiting (at most that long) for those in progress. */
export async function list(session, waitMs = 0) {
  const last = lastAction.get(session)
  if (last) claim(session, last.start, last.site)
  const deadline = Date.now() + Math.min(Math.max(Number(waitMs) || 0, 0), 120_000)
  let found = await items(bySession.get(session) ?? [])
  while (found.some(item => item.state === 'in_progress' && !item.paused && !item.held) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 500))
    found = await items(bySession.get(session) ?? [])
  }
  return found
}

/** What the person must see to: a download held back as dangerous waits for its download panel. */
export const heldBack = found => found.filter(item => item.held)
