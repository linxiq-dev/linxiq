import { execFile } from 'node:child_process'

const run = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: 2200, maxBuffer: 128 * 1024 }, (error, output) => error ? reject(error) : resolve(output))
})

export function profileBrowserPid(list, folder) {
  const flag = '--user-data-dir=' + folder
  const rows = String(list).split('\n').map(line => /^\s*(\d+)\s+(.*)$/.exec(line)).filter(Boolean)
  const matching = rows.filter(([, , command]) => !/\s--type(?:=|\s)/.test(command) &&
    (command.includes(' ' + flag + ' ') || command.endsWith(' ' + flag)))
  return matching.length === 1 ? Number(matching[0][1]) : undefined
}

/** The Agent profile's browser process and exact Chrome window bounds identify the native window. */
export async function bringAgentWindowHere({ platform = process.platform, profile, folder, bounds, binary, exec = run }) {
  if (platform !== 'darwin' || !profile?.agent && !profile?.id?.startsWith('agent-') || !folder || !binary) return false
  const rect = ['left', 'top', 'width', 'height'].map(key => bounds?.[key])
  if (!rect.every(value => Number.isSafeInteger(value) && Math.abs(value) <= 65536) || rect[2] <= 0 || rect[3] <= 0) return false
  try {
    const pid = profileBrowserPid(await exec('/bin/ps', ['-axo', 'pid=,command=']), folder)
    if (!pid) return false
    await exec(binary, ['move-browser-window', String(pid), ...rect.map(String)])
    return true
  } catch { return false }
}
