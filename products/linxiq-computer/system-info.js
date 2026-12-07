/**
 * What this computer is (2026-12-07), for the Agents of the account (describe's `system`, link_devices): the system and
 * its version, the processor, the memory and the graphics cards. Looked up once when linxiq starts; a part that cannot
 * be read is left out. The apps on it are not listed (link_computer list_apps reads them when needed).
 */
import { execFile } from 'node:child_process'
import os from 'node:os'

const run = (file, args, timeoutMs = 15_000) => new Promise((resolve, reject) => execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(String(stdout))))

/** Display adapters that are not graphics cards (remote and virtual displays, the basic driver). */
const VIRTUAL = /basic (?:render|display)|remote display|virtual|parsec|indirect display|idd|meta|citrix|vmware svga|hyper-v/i
const clean = names => [...new Set(names.map(name => String(name ?? '').trim()).filter(name => name && !VIRTUAL.test(name)))]

/** Windows: Get-CimInstance Win32_VideoController … | ConvertTo-Json (one object or an array). */
export function windowsGpus(json) {
  let value; try { value = JSON.parse(json) } catch { return [] }
  return clean((Array.isArray(value) ? value : [value]).map(item => item?.Name))
}

/** macOS: system_profiler SPDisplaysDataType -json. */
export function macGpus(json) {
  let value; try { value = JSON.parse(json) } catch { return [] }
  return clean((value?.SPDisplaysDataType ?? []).map(item => item?.sppci_model ?? item?._name))
}

/** Linux: lspci lines of VGA, 3D and display controllers. */
export function linuxGpus(text) {
  return clean(String(text).split('\n').filter(line => /(VGA compatible|3D|Display) controller/i.test(line)).map(line => line.split(/controller(?: \[[0-9a-f]+\])?:\s*/i)[1]))
}

/** Windows 10 and 11 share version 10.0: 11 from build 22000. */
export function windowsName(release, version = '') {
  const build = Number(String(release).split('.')[2] ?? 0)
  const edition = /\b(Home|Pro|Enterprise|Education|Server [0-9]+[^,]*)\b/i.exec(version)?.[0]
  if (/server/i.test(version)) return `Windows ${edition ?? 'Server'}`
  return `Windows ${build >= 22000 ? '11' : '10'}${edition ? ` ${edition}` : ''}`
}

export async function systemInfo({ platform = process.platform, exec = run } = {}) {
  const cpus = os.cpus()
  const info = { arch: os.arch(), cores: cpus.length, memoryGB: Math.round(os.totalmem() / 2 ** 30), ...(cpus[0]?.model ? { cpu: cpus[0].model.trim().replace(/\s+/g, ' ') } : {}) }
  try {
    if (platform === 'win32') info.os = windowsName(os.release(), os.version())
    else if (platform === 'darwin') info.os = `macOS ${(await exec('sw_vers', ['-productVersion'])).trim()}`
    else info.os = `${os.type()} ${os.release()}`
  } catch { info.os = `${os.type()} ${os.release()}` }
  try {
    info.gpus = platform === 'win32' ? windowsGpus(await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_VideoController | Select-Object Name | ConvertTo-Json -Compress']))
      : platform === 'darwin' ? macGpus(await exec('system_profiler', ['SPDisplaysDataType', '-json']))
      : linuxGpus(await exec('lspci', []))
  } catch { info.gpus = [] }
  return info
}

/** One line for an Agent: "Windows 11 Pro · 32 GB · NVIDIA GeForce RTX 3060 Laptop GPU · 12th Gen Intel Core i7-12700H". */
export function systemLine(info) {
  if (!info || typeof info !== 'object') return ''
  // Apple silicon: the graphics and the processor are the same chip, named once.
  return [...new Set([info.os, Number.isFinite(info.memoryGB) ? `${info.memoryGB} GB` : '', ...(Array.isArray(info.gpus) ? info.gpus : []), info.cpu].filter(Boolean))].join(' · ')
}
