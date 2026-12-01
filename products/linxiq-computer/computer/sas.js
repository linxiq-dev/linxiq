/**
 * Ctrl+Alt+Del (the secure attention sequence) on this computer's screen: no injected key makes it. Windows sends it
 * for a service only (session 0, LocalSystem) and where the software SAS policy allows services, which the installer
 * sets: the service program does it (`linxiq-service.exe send-sas`), started by this runtime, which runs beside it.
 */
import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'

export const sasAvailable = () => process.platform === 'win32' && process.env.LINXIQ_MODE === 'service'

export function sendSas() {
  if (!sasAvailable()) return Promise.reject(new Error('Ctrl+Alt+Del is sent only by a Windows service install of linxiq'))
  const service = join(dirname(process.argv[1]), 'linxiq-service.exe')
  return new Promise((resolve, reject) => execFile(service, ['send-sas'], { windowsHide: true, timeout: 10_000 }, error => error ? reject(new Error(`Ctrl+Alt+Del was not sent: ${error.message}`)) : resolve()))
}
