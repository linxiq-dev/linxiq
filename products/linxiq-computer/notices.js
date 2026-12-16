/**
 * The account's notices on this computer's screen (linxiq-remote notices.ts): a new device signed in to the account,
 * a step one of the person's computers holds for them (answered in 权限 here, or on that computer). A long poll while
 * this computer is signed in; each notice a system notification:
 *
 *   macOS    osascript display notification
 *   Windows  a balloon from the notification area, in the person's session (a service install runs it there)
 *   Linux    notify-send, where there is one
 */
import { spawn } from 'node:child_process'
import { desktopSpawn } from '../../core/sdk/desktop/spawn.js'
import { personEnvironment } from './person-env.js'

/** A system notification; never throws (a computer without one just does not show it). */
export function showNotification(title, text, { platform = process.platform, run = spawn, runAsPerson = desktopSpawn } = {}) {
  // A test or development linxiq does not speak up on the screen of whoever works at this computer.
  if (process.env.LINXIQ_NOTIFICATIONS === '0') return
  const quiet = child => { child.on?.('error', () => {}); child.unref?.() }
  try {
    if (platform === 'darwin') {
      quiet(run('/usr/bin/osascript', ['-e', `display notification ${JSON.stringify(text)} with title ${JSON.stringify(title)}`], { stdio: 'ignore', detached: true }))
    } else if (platform === 'win32') {
      const quote = value => `'${String(value).replaceAll("'", "''")}'`
      const script = ['Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing',
        '$n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true',
        `$n.ShowBalloonTip(15000, ${quote(title)}, ${quote(text)}, [System.Windows.Forms.ToolTipIcon]::Info); Start-Sleep -Seconds 15; $n.Dispose()`].join('\n')
      quiet(runAsPerson('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        { stdio: 'ignore', windowsHide: true, env: personEnvironment(), person: true }))
    } else {
      quiet(run('notify-send', ['--app-name=灵栖', title, text], { stdio: 'ignore', detached: true }))
    }
  } catch { /* no notifications here */ }
}

/**
 * @param {{ server: () => string | undefined, token: () => Promise<string>, onHosted?: (count: number) => void, show?: typeof showNotification,
 *   fetch?: typeof fetch, log?: (line: string) => void, pause?: number }} options
 *   onHosted: in how many companies that are hosted the person is, with every answer (company/hosted.js)
 */
export function createNotices({ server, token, onHosted = () => {}, show = showNotification, fetch: request = globalThis.fetch, log = () => {}, pause = 10_000 }) {
  let running = false, stopping
  async function loop() {
    let after = 0, base
    while (running) {
      const now = server()
      // Another Server (signed in again elsewhere): from now on there.
      if (now !== base) { base = now; after = 0 }
      if (!base) { await sleep(pause); continue }
      try {
        const response = await request(new URL(`/api/v1/device/notices?after=${after}&wait=25000`, base), { headers: { authorization: `Bearer ${await token()}` },
          signal: AbortSignal.any([AbortSignal.timeout(40_000), stopping.signal]) })
        // A Server without notices: asked again much later.
        if (response.status === 404) { await response.body?.cancel(); await sleep(60 * pause); continue }
        if (!response.ok) { await response.body?.cancel(); await sleep(pause); continue }
        const { items = [], next, hosted } = await response.json()
        if (Number.isSafeInteger(hosted)) onHosted(hosted)
        for (const notice of items) show(String(notice.title ?? '灵栖'), String(notice.text ?? ''))
        if (Number.isSafeInteger(next)) after = next
      } catch (error) {
        if (!running) return
        log(`notices: ${error.cause?.code ?? error.message}`)
        await sleep(pause)
      }
    }
  }
  const sleep = ms => new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); stopping?.signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true }) })
  return {
    start() { if (running) return; running = true; stopping = new AbortController(); void loop() },
    stop() { running = false; stopping?.abort() },
  }
}
