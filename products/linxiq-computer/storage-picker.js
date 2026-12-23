/** Only run in the signed-in person's session. No path, shell argument or script is supplied by HTTP. */
import { readImportFile } from './vault-import.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isAbsolute, join, parse } from 'node:path'
import { lstat, realpath } from 'node:fs/promises'

const run = promisify(execFile)

async function native(kind, title) {
  const options = { timeout: 65_000, windowsHide: true, maxBuffer: 16_384 }
  try {
    let result
    if (process.platform === 'darwin') {
      const code = kind === 'file'
        ? 'return POSIX path of (choose file with prompt labelText invisible true)'
        : kind === 'folder'
          ? 'return POSIX path of (choose folder with prompt labelText)'
          : 'display dialog labelText buttons {"取消", "确认"} default button "取消" cancel button "取消" with icon caution\nreturn "yes"'
      result = await run('/usr/bin/osascript', ['-e', 'on run argv\nset labelText to item 1 of argv\n' + code + '\nend run', '--', title], options)
    } else if (process.platform === 'win32') {
      const command = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $t=$env:LINXIQ_NATIVE_LABEL; ' + (
        kind === 'file'
          ? '$d=New-Object System.Windows.Forms.OpenFileDialog;$d.Title=$t;$d.Filter="配置文件|*.env;*.json|所有文件|*.*";if ($d.ShowDialog() -eq "OK") {$d.FileName}'
          : kind === 'folder'
            ? '$d=New-Object System.Windows.Forms.FolderBrowserDialog;$d.Description=$t;if ($d.ShowDialog() -eq "OK") {$d.SelectedPath}'
            : 'if([System.Windows.Forms.MessageBox]::Show($t,"灵栖 · 本机确认","OKCancel","Warning","Button2") -eq "OK"){"yes"}'
      )
      result = await run(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoProfile', '-STA', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
        { ...options, env: { ...process.env, LINXIQ_NATIVE_LABEL: title } })
    } else {
      result = await run('/usr/bin/zenity',
        kind === 'file' ? ['--file-selection', '--title=' + title]
          : kind === 'folder' ? ['--file-selection', '--directory', '--title=' + title]
            : ['--question', '--no-markup', '--default-cancel', '--text=' + title], options)
      if (kind === 'confirm') return 'yes'
    }
    return result.stdout.trim() || null
  } catch { return null }
}

export async function pickVaultImportFile() {
  const path = await native('file', '选择要导入保险箱的 .env 或 JSON 文件')
  if (!path) return null
  try {
    return { text: await readImportFile(path), format: path.toLowerCase().endsWith('.json') ? 'json' : 'env' }
  } catch { throw new Error('无法读取所选的配置文件。请选择大小不超过 512 KB 的普通文件。') }
}

/** Pick an existing non-root personal workspace folder for local Agents (no UNC paths or control chars). */
export async function pickAgentFolder() {
  const input = await native('folder', '在本机选择允许 Agent 使用的工作目录')
  if (!input || !isAbsolute(input) || /^[\\/]{2}/.test(input) || /[\p{Cc}]/u.test(input)) return null
  const actual = await realpath(input)
  if (parse(actual).root === actual || /^[\\/]{2}/.test(actual) || !(await lstat(actual)).isDirectory()) return null
  return actual
}
