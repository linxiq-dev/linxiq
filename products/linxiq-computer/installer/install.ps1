<#
.SYNOPSIS
  Linxiq 1.0 Unified Windows Installer (headed or headless, customizable directories + lightweight pointer + autostart).
.EXAMPLE
  .\install.ps1 --mode headed --install-dir D:\Apps\linxiq --data-dir D:\LinxiqData --drive-dir D:\LinxiqDrive --autostart true
#>
param(
  [string]$Mode = 'headed',
  [string]$InstallDir = '',
  [string]$DataDir = '',
  [string]$DriveDir = '',
  [string]$Autostart = 'true',
  [string]$Scope = 'user',
  [string]$SourceDir = ''
)

$ErrorActionPreference = 'Stop'

# Support POSIX-style --install-dir / --data-dir / --drive-dir / --autostart / --mode flags too
for ($i = 0; $i -lt $args.Count; $i++) {
  $a = [string]$args[$i]
  if ($a -match '^--install-dir=(.+)$') { $InstallDir = $Matches[1] }
  elseif ($a -eq '--install-dir' -and $i + 1 -lt $args.Count) { $InstallDir = [string]$args[++$i] }
  elseif ($a -match '^--data-dir=(.+)$') { $DataDir = $Matches[1] }
  elseif ($a -eq '--data-dir' -and $i + 1 -lt $args.Count) { $DataDir = [string]$args[++$i] }
  elseif ($a -match '^--drive-dir=(.+)$') { $DriveDir = $Matches[1] }
  elseif ($a -eq '--drive-dir' -and $i + 1 -lt $args.Count) { $DriveDir = [string]$args[++$i] }
  elseif ($a -match '^--autostart=(.+)$') { $Autostart = $Matches[1] }
  elseif ($a -eq '--autostart' -and $i + 1 -lt $args.Count) { $Autostart = [string]$args[++$i] }
  elseif ($a -match '^--mode=(.+)$') { $Mode = $Matches[1] }
  elseif ($a -eq '--mode' -and $i + 1 -lt $args.Count) { $Mode = [string]$args[++$i] }
  elseif ($a -match '^--scope=(.+)$') { $Scope = $Matches[1] }
  elseif ($a -eq '--scope' -and $i + 1 -lt $args.Count) { $Scope = [string]$args[++$i] }
}

if ($Mode -notin @('headed', 'headless')) {
  throw "Invalid --mode '$Mode'. Expected 'headed' or 'headless'."
}
$enableAutostart = ($Autostart.ToLowerInvariant() -notin @('false', '0', 'off', 'no'))

if (-not $InstallDir) {
  $InstallDir = if ($Scope -eq 'machine') { Join-Path $env:ProgramFiles 'linxiq' } else { Join-Path $env:LOCALAPPDATA 'Programs\linxiq' }
}
if (-not $DataDir) {
  $DataDir = Join-Path $env:LOCALAPPDATA 'linxiq'
}
if (-not $DriveDir) {
  $DriveDir = Join-Path $HOME 'LinxiqDrive'
}

$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$DataDir = [System.IO.Path]::GetFullPath($DataDir)
$DriveDir = [System.IO.Path]::GetFullPath($DriveDir)
$pointerMode = if ($Mode -eq 'headless') { 'headless' } elseif ($Scope -eq 'machine') { 'service' } else { 'user' }

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
New-Item -ItemType Directory -Force -Path $DriveDir | Out-Null

if ($SourceDir -and (Test-Path $SourceDir)) {
  Copy-Item -Path (Join-Path $SourceDir '*') -Destination $InstallDir -Recurse -Force
}

# Write read-only install.json mirror beside binaries
$pointerObj = [ordered]@{
  version    = 1
  installDir = $InstallDir
  dataDir    = $DataDir
  driveDir   = $DriveDir
  mode       = $pointerMode
  autostart  = $enableAutostart
  updatedAt  = (Get-Date).ToUniversalTime().ToString('o')
}
$pointerJson = $pointerObj | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText((Join-Path $InstallDir 'install.json'), $pointerJson + "`n", (New-Object System.Text.UTF8Encoding($false)))

# Write lightweight registry pointer (HKLM for machine/service, HKCU for user)
$regPath = if ($Scope -eq 'machine') { 'HKLM:\SOFTWARE\Linxiq' } else { 'HKCU:\SOFTWARE\Linxiq' }
if (-not (Test-Path $regPath)) { New-Item -Path $regPath -Force | Out-Null }
Set-ItemProperty -Path $regPath -Name 'InstallDir' -Value $InstallDir -Type String
Set-ItemProperty -Path $regPath -Name 'DataDir' -Value $DataDir -Type String
Set-ItemProperty -Path $regPath -Name 'DriveDir' -Value $DriveDir -Type String
Set-ItemProperty -Path $regPath -Name 'Mode' -Value $pointerMode -Type String

# Persist driveDir & autostart in DataDir/settings.json without clobbering existing user settings
$settingsPath = Join-Path $DataDir 'settings.json'
$settings = @{}
if (Test-Path $settingsPath) {
  try {
    $parsed = Get-Content -Raw -Path $settingsPath | ConvertFrom-Json
    foreach ($p in $parsed.PSObject.Properties) { $settings[$p.Name] = $p.Value }
  } catch {}
}
$settings['driveDir'] = $DriveDir
$settings['autostart'] = $enableAutostart
$settings['installMode'] = $Mode
[System.IO.File]::WriteAllText($settingsPath, (($settings | ConvertTo-Json -Depth 6) + "`n"), (New-Object System.Text.UTF8Encoding($false)))

# Configure autostart for user mode (service mode handled by installer.nsi / sc.exe)
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
if ($pointerMode -eq 'user') {
  if ($enableAutostart) {
    $trayExe = Join-Path $InstallDir 'linxiq-tray.exe'
    if (-not (Test-Path $runKey)) { New-Item -Path $runKey -Force | Out-Null }
    Set-ItemProperty -Path $runKey -Name 'Linxiq' -Value "`"$trayExe`"" -Type String
  } else {
    Remove-ItemProperty -Path $runKey -Name 'Linxiq' -ErrorAction SilentlyContinue
  }
}

Write-Output "Linxiq 1.0 installed ($Mode / $pointerMode)"
Write-Output "  InstallDir : $InstallDir"
Write-Output "  DataDir    : $DataDir"
Write-Output "  DriveDir   : $DriveDir"
Write-Output "  Autostart  : $enableAutostart"
Write-Output "  Pointer    : $regPath"
