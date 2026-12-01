param(
  [Parameter(Mandatory=$true)][string]$InstallDir,
  [Parameter(Mandatory=$true)][string]$StateDir
)
$ErrorActionPreference = 'Stop'
$tray = Join-Path $InstallDir 'linxiq-lab.exe'
$owned = @(
  $tray,
  (Join-Path $InstallDir 'node\node.exe'),
  (Join-Path $InstallDir 'linxiq-view.exe'),
  (Join-Path $StateDir 'device-drivers\screen\dsh-screen.exe')
)
# Stop the lab tray first so it cannot restart a closed runtime during an upgrade.
$processes = Get-Process -Name 'linxiq-lab','node','linxiq-view','dsh-screen' -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -and $owned -contains $_.Path } |
  Sort-Object @{Expression={ if ($_.Path -eq $tray) { 0 } else { 1 } }}
foreach ($process in $processes) {
  if ($process.HasExited) { continue }
  Stop-Process -InputObject $process -Force
  if (-not $process.WaitForExit(5000)) { throw 'The lab process did not exit' }
}
