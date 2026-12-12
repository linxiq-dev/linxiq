# 灵栖（linxiq）：把这台电脑上的 Agent 接入灵栖——为它们写好 linxiq 的 MCP 服务和 linxiq skill。
#
#   irm __LINXIQ_SERVER__/install/agent.ps1 | iex
#
# 装了灵栖桌面客户端时，用它自带的 linxiq 命令（C:\Program Files\linxiq\bin\linxiq.cmd）；否则下载 Agent CLI 包
# （要 Node.js 22 或更新版本），核对 SHA-256 后放到 %LOCALAPPDATA%\linxiq\cli，并把它的 bin 加进本人的 PATH。
# 最后运行 `linxiq agent setup`：只改 linxiq 自己的条目，改动前会备份 Agent 的配置文件。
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
    $dest = Join-Path $env:LOCALAPPDATA 'linxiq\cli'
    Remove-Item -Recurse -Force $dest -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force (Split-Path -Parent $dest) | Out-Null
    Copy-Item $runtime.DirectoryName $dest -Recurse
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

$installed = Join-Path ${env:ProgramFiles} 'linxiq\bin\linxiq.cmd'
$linxiq = if (Test-Path $installed) { $installed } else { Install-LinxiqCli }
& $linxiq agent setup
Write-Host '完成。请在各个 Agent 里重新加载 MCP 服务（或重启它们），然后让它调用 link_devices。'
Write-Host '还没登录灵栖时，Agent 会提示你在灵栖里登录。新开的终端里可以直接运行 linxiq。'
