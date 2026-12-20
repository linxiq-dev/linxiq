/** Only run in the signed-in person's session. No path, shell argument or script is supplied by HTTP. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isAbsolute, join, parse } from 'node:path'
import { lstat, realpath } from 'node:fs/promises'

const run = promisify(execFile)
const cancelled = () => Object.assign(new Error('未完成本机确认。请在宿主电脑前操作。'), { code: 'CANCELLED' })
const clean = s => String(s ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 100)
async function native(kind, title) {
  const options = { timeout: 65_000, windowsHide: true, maxBuffer: 16_384 }
  try {
    let result
    if (process.platform === 'darwin') {
      const code = kind === 'folder' ? 'return POSIX path of (choose folder with prompt labelText)' :
        kind === 'url' ? 'return text returned of (display dialog labelText default answer "https://" buttons {"取消", "下一步"} default button "下一步" cancel button "取消")' :
          'display dialog labelText buttons {"取消", "确认"} default button "取消" cancel button "取消" with icon caution\nreturn "yes"'
      result = await run('/usr/bin/osascript', ['-e', 'on run argv\nset labelText to item 1 of argv\n' + code + '\nend run', '--', title], options)
    } else if (process.platform === 'win32') {
      const command = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $t=$env:LINXIQ_NATIVE_LABEL; ' +
        (kind === 'folder' ? '$d=New-Object System.Windows.Forms.FolderBrowserDialog;$d.Description=$t;if ($d.ShowDialog() -eq "OK") {$d.SelectedPath}' :
          kind === 'url' ? 'Add-Type -AssemblyName Microsoft.VisualBasic;[Microsoft.VisualBasic.Interaction]::InputBox($t,"灵栖 · 公司用途","https://")' :
            'if([System.Windows.Forms.MessageBox]::Show($t,"灵栖 · 本机确认","OKCancel","Warning","Button2") -eq "OK"){"yes"}')
      result = await run(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoProfile', '-STA', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], { ...options, env: { ...process.env, LINXIQ_NATIVE_LABEL: title } })
    } else {
      result = await run('/usr/bin/zenity', kind === 'folder' ? ['--file-selection', '--directory', '--title=' + title] :
        kind === 'url' ? ['--entry', '--no-markup', '--entry-text=https://', '--text=' + title] :
          ['--question', '--no-markup', '--default-cancel', '--text=' + title], options)
      if (kind === 'confirm') return 'yes'
    }
    return result.stdout.trim() || null
  } catch { return null }
}

export async function pickCompanyFolder({ kind = 'workspace', company } = {}) {
  const input = await native('folder', kind === 'storage' ? '为「' + clean(company) + '」选择公司盘父目录。将在里面新建独立目录，不共享已有文件。' : '在本机选择允许企业 Agent 使用的工作目录')
  if (!input || !isAbsolute(input) || /^[\\/]{2}/.test(input) || /[\p{Cc}]/u.test(input)) return null
  const actual = await realpath(input)
  if (parse(actual).root === actual || /^[\\/]{2}/.test(actual) || !(await lstat(actual)).isDirectory()) return null
  return actual
}

export async function chooseCompanyStorage({ company, companyId, kind, quotaGiB, visibility, purposeName, deviceName }) {
  if (!/^[0-9a-f-]{36}$/.test(companyId)) throw cancelled()
  const label = '灵栖公司「' + clean(company) + '」'
  if (kind === 'local') {
    const parent = await pickCompanyFolder({ kind: 'storage', company })
    if (!parent) throw cancelled()
    const message = label + '\n在 ' + parent + ' 下新建或接回已确认的独立公司盘，文件保存在分块数据库中。原目录其他文件不会共享。' +
      '\n容量 ' + quotaGiB + ' GiB · 单份上限 200 MiB · ' + (visibility === 'owner' ? '仅负责人可访问' : '公司成员按权限访问，Agent 仅限在办任务') +
      '\n公司快照不含盘内文件。需另外备份该目录。确认继续？'
    if (await native('confirm', message) === 'yes') return { parent }
  } else if (kind === 'purpose') {
    const url = await native('url', label + '\n为「' + clean(purposeName) + '」填写固定的 HTTPS 检查地址。不要填写口令、密钥、查询参数或内部地址。')
    if (url && await native('confirm', label + '\n用途「' + clean(purposeName) + '」 · 获准设备「' + clean(deviceName) + '」\n核准并绑定凭据后，只向此地址发送携带凭据的 HTTPS 读取请求，不向 Agent 提供原值。\n' + url) === 'yes') return { url }
  } else if (kind === 'detach' && await native('confirm', label + '\n停止使用本机目录。保留原文件与原有 R2 配置，不迁移、删除或合并任何数据。') === 'yes') return { detach: true }
  else if (kind === 'removePurpose' && await native('confirm', label + '\n停用本机定义的用途「' + clean(purposeName) + '」。不再接受新调用，保留凭据记录。') === 'yes') return { remove: true }
  throw cancelled()
}
