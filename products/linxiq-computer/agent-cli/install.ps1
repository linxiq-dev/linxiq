# 灵栖（linxiq）1.0 统一安装脚本（支持自定义安装目录、数据目录、云盘目录、设备名与开机自启开关）：
#
#   irm __LINXIQ_SERVER__/install.ps1 | iex
#
# 可选环境变量/参数：LINXIQ_INSTALL_DIR、LINXIQ_DATA_DIR、LINXIQ_DRIVE_DIR、LINXIQ_AUTOSTART (on|off)
# 登录建议：linxiq login --name "<设备短名>"（最多 7 个汉字或 16 个英文/数字字符；登录后随时可 linxiq rename <新名称> 改名）
param(
  [string]$InstallDir = $env:LINXIQ_INSTALL_DIR,
  [string]$DataDir = $env:LINXIQ_DATA_DIR,
  [string]$DriveDir = $env:LINXIQ_DRIVE_DIR,
  [string]$Autostart = $env:LINXIQ_AUTOSTART
)
$ErrorActionPreference = 'Stop'
$Server = '__LINXIQ_SERVER__'

function Install-LinxiqCli {
  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $node) { throw "没有找到灵栖桌面客户端，也没有 Node.js。请先安装灵栖（$Server），或安装 Node.js 22 或更新版本后再运行。" }
  $major = [int](& $node -p "process.versions.node.split('.')[0]")
  if ($major -lt 22) { throw "Node.js 版本太旧（$(& $node -v)），需要 22 或更新版本。" }
  $site = Invoke-RestMethod -UseBasicParsing "$Server/api/v1/site"
  $file = @($site.downloads.agent) | Where-Object { $_.file -like '*.zip' } | Select-Object -First 1
  if (-not $file) { throw "这个站点还没有发布 Agent 包（$Server），请先安装灵栖桌面客户端。" }
  # The official site names the GitHub asset as url and its own checked copy as mirror: the copy first.
  $url = ([Uri]::new([Uri]$Server, [string]$(if ($file.mirror) { $file.mirror } else { $file.url }))).AbsoluteUri
  $work = Join-Path $env:TEMP "linxiq-agent-$PID"
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force $work | Out-Null
  try {
    Write-Host "下载灵栖 Agent CLI $($file.version)…"
    $zip = Join-Path $work 'agent.zip'
    Invoke-WebRequest -UseBasicParsing $url -OutFile $zip
    if ((Get-FileHash $zip -Algorithm SHA256).Hash.ToLower() -ne $file.sha256) { throw '下载的文件 SHA-256 不符，已停止。' }
    Expand-Archive $zip (Join-Path $work 'x')
    $runtime = Get-ChildItem (Join-Path $work 'x') -Recurse -Filter linxiq.mjs | Select-Object -First 1
    if (-not $runtime) { throw 'Agent 包里没有 linxiq.mjs' }
    $dest = if ($InstallDir) { $InstallDir } else { Join-Path $env:LOCALAPPDATA 'linxiq\cli' }
    Remove-Item -Recurse -Force $dest -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force (Split-Path -Parent $dest) | Out-Null
    Copy-Item $runtime.DirectoryName $dest -Recurse
    if ($InstallDir -or $DataDir -or $DriveDir) {
      $regPath = 'HKCU:\SOFTWARE\Linxiq'
      New-Item -Path $regPath -Force | Out-Null
      Set-ItemProperty -Path $regPath -Name 'InstallDir' -Value $dest
      if ($DataDir) { Set-ItemProperty -Path $regPath -Name 'DataDir' -Value $DataDir }
      if ($DriveDir) { Set-ItemProperty -Path $regPath -Name 'DriveDir' -Value $DriveDir }
      Set-ItemProperty -Path $regPath -Name 'Mode' -Value 'user'
      $ptrJson = @{
        installDir = $dest
        dataDir = $(if ($DataDir) { $DataDir } else { Join-Path $env:LOCALAPPDATA 'linxiq' })
        driveDir = $(if ($DriveDir) { $DriveDir } else { Join-Path $env:USERPROFILE 'LinxiqDrive' })
        mode = 'user'
      } | ConvertTo-Json
      Set-Content -Encoding UTF8 -Path (Join-Path $dest 'install.json') -Value $ptrJson
    }
  } finally { Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue }
  $bin = Join-Path $dest 'bin'
  New-Item -ItemType Directory -Force $bin | Out-Null
  $cmd = Join-Path $bin 'linxiq.cmd'
  Set-Content -Encoding ASCII -Path $cmd -Value "@echo off`r`n`"$node`" `"%~dp0..\linxiq.mjs`" %*"
  # Their own PATH, read and written as it is in the registry (REG_EXPAND_SZ kept).
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
  $path = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  if (-not (($path -split ';') -contains $bin)) { $key.SetValue('Path', (($path.TrimEnd(';') + ';' + $bin).TrimStart(';')), [Microsoft.Win32.RegistryValueKind]::ExpandString) }
  $key.Close()
  return $cmd
}

$installed = if ($InstallDir) { Join-Path $InstallDir 'bin\linxiq.cmd' } else { Join-Path ${env:ProgramFiles} 'linxiq\bin\linxiq.cmd' }
$linxiq = if (Test-Path $installed) { $installed } else { Install-LinxiqCli }
if ($Autostart -in @('on','true','1')) { & $linxiq autostart on }
elseif ($Autostart -in @('off','false','0')) { & $linxiq autostart off }
& $linxiq agent setup
Write-Host '完成。请在各个 Agent 里重新加载 MCP 服务（或重启它们），然后让它调用 link_devices。'
Write-Host '还没登录灵栖时，请运行 linxiq login --name "<设备短名>"（≤7 汉字 / 16 英文，Agent 可按身份或用途命名）。新开的终端里可以直接运行 linxiq。'
