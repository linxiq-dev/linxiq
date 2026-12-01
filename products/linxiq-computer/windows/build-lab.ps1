# Builds the lab tray and installer in a caller-supplied build directory.
# Support contains the Windows Node, remote view executable and pinned device drivers.
param(
  [Parameter(Mandatory=$true)][string]$Runtime,
  [Parameter(Mandatory=$true)][string]$Support,
  [Parameter(Mandatory=$true)][uri]$Server,
  [Parameter(Mandatory=$true)][string]$Output,
  [Parameter(Mandatory=$true)][string]$License
)
$ErrorActionPreference = 'Stop'
if ($Server.Scheme -notin @('http','https') -or $Server.UserInfo -or $Server.PathAndQuery -ne '/' -or $Server.Fragment) {
  throw 'Server must be an HTTP(S) origin'
}
$outputDir = [IO.Path]::GetFullPath($Output)
New-Item -ItemType Directory -Force $outputDir | Out-Null
$stage = Join-Path $outputDir 'lab-stage'
if (Test-Path $stage) { throw "Use a clean lab output directory: $outputDir" }
New-Item -ItemType Directory $stage | Out-Null
foreach ($item in 'node','linxiq-view.exe','device-drivers') { Copy-Item -LiteralPath (Join-Path $Support $item) -Destination $stage -Recurse }
Copy-Item -LiteralPath $Runtime -Destination (Join-Path $stage 'linxiq.mjs')
Copy-Item -LiteralPath $License -Destination (Join-Path $stage 'LICENSE')
Set-Content -LiteralPath (Join-Path $stage 'lab-server.txt') -Value $Server.GetLeftPart('Authority') -Encoding ASCII
$marker = Get-Content -Raw -LiteralPath (Join-Path $stage 'device-drivers\current.json') | ConvertFrom-Json
if ($marker.desktopVersion -ne '0.38.0' -or $marker.platform -ne 'win32' -or $marker.arch -ne 'x64') { throw 'Incorrect lab driver bundle' }
$cargo = (Get-Command cargo -ErrorAction Stop).Source
$nsis = (Get-Command makensis -ErrorAction Stop).Source
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
$vcvars = Join-Path $vs 'VC\Auxiliary\Build\vcvars64.bat'
if (-not (Test-Path $vcvars)) { throw 'MSVC x64 build tools are required' }
$env:CARGO_TARGET_DIR = Join-Path $outputDir 'target'
$traySource = Join-Path (Split-Path -Parent $PSScriptRoot) 'tray'
Push-Location $traySource
try {
  $build = 'call "' + $vcvars + '" && "' + $cargo + '" build --release --locked --bin linxiq-tray'
  & $env:ComSpec /d /c $build
  if ($LASTEXITCODE -ne 0) { throw 'Lab tray build failed' }
} finally { Pop-Location }
Copy-Item -LiteralPath (Join-Path $env:CARGO_TARGET_DIR 'release\linxiq-tray.exe') -Destination (Join-Path $stage 'linxiq-lab.exe')
$version = (Get-Content -Raw (Join-Path (Split-Path -Parent $PSScriptRoot) 'package.json') | ConvertFrom-Json).version + '-lab'
$setup = Join-Path $outputDir "linxiq-$version-setup.exe"
Push-Location $PSScriptRoot
try {
  & $nsis '-V2' '-INPUTCHARSET' 'UTF8' "-DVERSION=$version" "-DSTAGE=$stage" "-DOUTFILE=$setup" 'installer-lab.nsi'
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path $setup)) { throw 'Lab installer build failed' }
} finally { Pop-Location }
Get-FileHash -LiteralPath $setup -Algorithm SHA256
