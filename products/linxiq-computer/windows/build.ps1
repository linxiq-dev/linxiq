# Build the linxiq Windows installer natively on Windows (no Docker):
#
#   powershell -ExecutionPolicy Bypass -File products\linxiq-computer\windows\build.ps1 [-Runtime <linxiq.mjs>] [-Extension <browser-extension dir>] [-ScreenArchive <dsh-screen-win32-x64.tar.gz>] [-PluginBundle <plugin.lxp>] [-AppLocalCrt]
#   → .artifacts\linxiq\linxiq-setup-<version>.exe
#
# Needs: Visual Studio (C++ build tools: MSVC, dumpbin, lib), Rust (x86_64-pc-windows-msvc), Node 22+ with npm,
# NSIS (makensis on PATH or in the default place), tar (part of Windows), gh when the dsh-screen bundle is
# downloaded. The installer carries everything a computer needs: the runtime and its own Node, the tray, the
# remote desktop window (linxiq-view), the pinned desktop driver and dsh-screen (screen video and remote
# input, with the GStreamer the window uses as well). dsh-screen.exe is built from this repository
# (products/dsh-screen) against the bundle's GStreamer; the bundle supplies GStreamer and its plugins.
#
#   -Runtime        a built linxiq.mjs (default: node products/linxiq-computer/build.mjs, which needs the
#                   repository's dependencies installed)
#   -ScreenArchive  a local dsh-screen-win32-x64.tar.gz with SHA256SUMS next to it (default: the release
#                   named by products/dsh-screen/Cargo.toml, or -ScreenVersion, downloaded with gh from -Repository)
#   -PluginBundle   a trusted .lxp recognized by the supplied runtime, included beside it under bundled-plugins
#   -AppLocalCrt    include the x64 Visual C++ runtime DLLs from the installed Visual Studio redistributable
param(
  [string]$Runtime,
  [string]$Extension,
  [string]$WebUiDir,
  [string]$ScreenArchive,
  [string]$ScreenVersion,
  [string]$Repository = $(if ($env:GITHUB_REPOSITORY) { $env:GITHUB_REPOSITORY } else { 'linxiq-dev/linxiq' }),
  [string]$NodeVersion = '24.24.0',
  [string]$PluginBundle,
  [switch]$AppLocalCrt
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
  $env:PATH = "$env:USERPROFILE\.rustup\toolchains\stable-x86_64-pc-windows-msvc\bin;$env:USERPROFILE\.cargo\bin;" + $env:PATH
}
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$link = Split-Path -Parent $here
$root = Split-Path -Parent (Split-Path -Parent $link)
$out = Join-Path $root '.artifacts\linxiq'
$stage = Join-Path $out 'windows-stage'
$work = Join-Path $out 'windows-work'

$pluginFile = $null
if ($PluginBundle) {
  $pluginFile = Get-Item -LiteralPath $PluginBundle
  if ($pluginFile -isnot [IO.FileInfo] -or $pluginFile.Extension -ne '.lxp') {
    throw "PluginBundle must be a .lxp file: $PluginBundle"
  }
}

function Step($text) { Write-Host "== $text" }
# Native tools write progress to stderr; Windows PowerShell 5 would turn that into an error.
function Run($file, [string[]]$arguments) {
  $previous = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { & $file @arguments 2>&1 | ForEach-Object { "$_" } } finally { $ErrorActionPreference = $previous }
  if ($LASTEXITCODE -ne 0) { throw "$file exited with $LASTEXITCODE" }
}
function Sha256($file) { (Get-FileHash -Algorithm SHA256 $file).Hash.ToLower() }
function CheckSum($file, $sums) {
  $name = Split-Path -Leaf $file
  $line = Get-Content $sums | Where-Object { $_ -match "\s\*?$([regex]::Escape($name))$" } | Select-Object -First 1
  if (-not $line) { throw "$name is not listed in $sums" }
  if (($line -split '\s+')[0].ToLower() -ne (Sha256 $file)) { throw "$name does not match its SHA-256 in $sums" }
}

$version = (Get-Content (Join-Path $link 'package.json') -Raw | ConvertFrom-Json).version
$desktopVersion = [regex]::Match((Get-Content (Join-Path $link 'computer\drivers.js') -Raw), "desktop: '([^']*)'").Groups[1].Value
if (-not $ScreenVersion) { $ScreenVersion = [regex]::Match((Get-Content (Join-Path $root 'products\dsh-screen\Cargo.toml') -Raw), '(?m)^version = "([^"]*)"').Groups[1].Value }
if (-not $desktopVersion -or -not $ScreenVersion) { throw 'Could not read the pinned desktop driver or dsh-screen version' }
Step "linxiq $version (desktop driver $desktopVersion, dsh-screen $ScreenVersion)"

Remove-Item -Recurse -Force $stage, $work -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $stage, $work | Out-Null

# The runtime: one file for plain Node.
if (-not $Runtime) {
  Step 'runtime (build.mjs)'
  Run node @((Join-Path $link 'build.mjs'), '--out', (Join-Path $out 'linxiq.mjs'))
  $Runtime = Join-Path $out 'linxiq.mjs'
}
if (-not (Test-Path $Runtime)) { throw "No runtime at $Runtime" }
Copy-Item $Runtime (Join-Path $stage 'linxiq.mjs')
if ($pluginFile) {
  $bundledPlugins = Join-Path $stage 'bundled-plugins'
  New-Item -ItemType Directory -Force $bundledPlugins | Out-Null
  Copy-Item -LiteralPath $pluginFile.FullName -Destination $bundledPlugins
}
# The Agents linxiq runs here (agent-runtime/): their keeper, and what an Agent needs to speak ACP.
$keeper = Join-Path (Split-Path -Parent $Runtime) 'linxiq-agent-keeper.mjs'
if (-not (Test-Path $keeper)) { throw "No linxiq-agent-keeper.mjs next to $Runtime (products/linxiq-computer/build.mjs writes it)" }
Copy-Item $keeper $stage
Copy-Item (Join-Path (Split-Path -Parent $Runtime) 'linxiq-storage-user.mjs') $stage
# Beside the runtime (build.mjs writes them there): the live preview page, skills, adapters, terminal and canvas offline libraries.
foreach ($name in 'preview', 'skills', 'adapters', 'terminal', 'canvas') {
  $from = Join-Path (Split-Path -Parent $Runtime) $name
  if (-not (Test-Path $from)) { throw "No $name next to $Runtime (products/linxiq-computer/build.mjs writes it)" }
  Copy-Item $from (Join-Path $stage $name) -Recurse -Force
}
# Local bundled React WebUI static files for linxiq-webview-shell (§3.5 isolated local origin)
if (-not $WebUiDir) {
  $siblingWebUi = Join-Path (Split-Path -Parent $root) 'linxiq-remote\products\remote-server\dist\public'
  if (Test-Path (Join-Path $siblingWebUi 'index.html')) { $WebUiDir = $siblingWebUi }
}
if ($WebUiDir -and (Test-Path (Join-Path $WebUiDir 'index.html'))) {
  Step "local WebUI static bundle ($WebUiDir)"
  Copy-Item $WebUiDir (Join-Path $stage 'webui') -Recurse -Force
}
# The linxiq command for terminals (installer.nsi puts bin on the PATH): this install's Node and runtime.
New-Item -ItemType Directory -Force (Join-Path $stage 'bin') | Out-Null
Set-Content -Encoding ASCII -Path (Join-Path $stage 'bin\linxiq.cmd') -Value "@echo off`r`n`"%~dp0..\node\node.exe`" `"%~dp0..\linxiq.mjs`" %*"

# The browser extension linxiq installs into the browsers here (browser-install.js): built where its development
# key is (products/linxiq-browser/build.mjs, so it keeps its ID) and passed in like the runtime.
if (-not $Extension) { $Extension = Join-Path $out 'browser-extension' }
if (-not (Test-Path (Join-Path $Extension 'manifest.json'))) { throw "No browser extension at $Extension (node products/linxiq-browser/build.mjs --out <dir>, then -Extension <dir>)" }
Copy-Item $Extension (Join-Path $stage 'browser-extension') -Recurse -Force

# Node for Windows, checked against nodejs.org's SHA-256 list.
Step "Node $NodeVersion"
$nodeName = "node-v$NodeVersion-win-x64"
$nodeCache = Join-Path $out "node-$NodeVersion"
New-Item -ItemType Directory -Force $nodeCache | Out-Null
foreach ($file in "$nodeName.zip", 'SHASUMS256.txt') {
  $target = Join-Path $nodeCache $file
  if (-not (Test-Path $target)) { Invoke-WebRequest -UseBasicParsing "https://nodejs.org/dist/v$NodeVersion/$file" -OutFile $target }
}
CheckSum (Join-Path $nodeCache "$nodeName.zip") (Join-Path $nodeCache 'SHASUMS256.txt')
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::OpenRead((Join-Path $nodeCache "$nodeName.zip"))
New-Item -ItemType Directory -Force (Join-Path $stage 'node') | Out-Null
try {
  foreach ($name in 'node.exe', 'LICENSE') {
    [IO.Compression.ZipFileExtensions]::ExtractToFile($zip.GetEntry("$nodeName/$name"), (Join-Path $stage "node\$name"), $true)
  }
} finally { $zip.Dispose() }

# The desktop driver exactly as the lockfile pins it.
Step 'desktop driver'
$drivers = Join-Path $stage 'drivers'
New-Item -ItemType Directory -Force $drivers | Out-Null
Copy-Item (Join-Path $link 'computer\driver-deps\package.json'), (Join-Path $link 'computer\driver-deps\package-lock.json') $drivers
Push-Location $drivers
try { cmd /c 'npm ci --ignore-scripts --no-audit --no-fund 2>&1'; if ($LASTEXITCODE -ne 0) { throw 'npm ci failed for the desktop driver' } } finally { Pop-Location }
if (-not (Test-Path (Join-Path $drivers 'node_modules\@trycua\cua-driver-win32-x64-msvc'))) { throw 'The Windows desktop driver package is missing' }

# dsh-screen: the screen video, and the GStreamer the remote desktop window runs on.
Step 'dsh-screen'
$asset = 'dsh-screen-win32-x64.tar.gz'
$screenCache = Join-Path $out "dsh-screen-$ScreenVersion"
New-Item -ItemType Directory -Force $screenCache | Out-Null
if ($ScreenArchive) {
  Copy-Item $ScreenArchive (Join-Path $screenCache $asset) -Force
  Copy-Item (Join-Path (Split-Path -Parent $ScreenArchive) 'SHA256SUMS') (Join-Path $screenCache 'SHA256SUMS') -Force
} elseif (-not (Test-Path (Join-Path $screenCache $asset)) -or -not (Test-Path (Join-Path $screenCache 'SHA256SUMS'))) {
  Run gh @('release', 'download', "dsh-screen-v$ScreenVersion", '-R', $Repository, '-p', $asset, '-p', 'SHA256SUMS', '-D', $screenCache, '--clobber')
}
CheckSum (Join-Path $screenCache $asset) (Join-Path $screenCache 'SHA256SUMS')
$unpack = Join-Path $work 'screen'
New-Item -ItemType Directory -Force $unpack | Out-Null
Run tar @('-xzf', (Join-Path $screenCache $asset), '-C', $unpack)
$top = Get-ChildItem $unpack -Directory | Select-Object -First 1
Move-Item $top.FullName (Join-Path $stage 'screen')
$screen = Join-Path $stage 'screen'
if (-not (Test-Path (Join-Path $screen 'dsh-screen.exe')) -or -not (Test-Path (Join-Path $screen 'plugins'))) { throw 'The dsh-screen bundle has no dsh-screen.exe or plugins' }
# dsh-screen.exe itself is replaced below by the one built from this repository (same version as Cargo.toml).
$screenJson = @{ version = $ScreenVersion; asset = $asset; sha256 = (Sha256 (Join-Path $screenCache $asset)); verified = $true; source = 'installer'; executable = 'built' } | ConvertTo-Json -Compress
[IO.File]::WriteAllText((Join-Path $screen 'screen.json'), $screenJson)

# Import libraries for the window's GStreamer, made from the bundle's own DLLs (the ABI it runs with).
Step 'GStreamer import libraries'
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $vs) { throw 'Visual Studio with the C++ build tools is required' }
if ($AppLocalCrt) {
  Step 'application-local Visual C++ runtime'
  $redistVersions = Join-Path $vs 'VC\Redist\MSVC'
  $redist = Get-ChildItem -LiteralPath $redistVersions -Directory | Where-Object { $_.Name -match '^\d+(\.\d+){1,3}$' } |
    Sort-Object { [version]$_.Name } -Descending |
    ForEach-Object { Join-Path $_.FullName 'x64\Microsoft.VC143.CRT' } | Where-Object { Test-Path -LiteralPath $_ -PathType Container } |
    Select-Object -First 1
  if (-not $redist) { throw 'Visual Studio x64 VC143 redistributable files are required for -AppLocalCrt' }
  $crtFiles = foreach ($name in 'vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll') {
    $file = Join-Path $redist $name
    $signature = Get-AuthenticodeSignature -LiteralPath $file
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.GetNameInfo('SimpleName', $false) -notin @('Microsoft Windows', 'Microsoft Corporation')) {
      throw "The Visual C++ redistributable does not have a valid Microsoft signature: $file"
    }
    $file
  }
  $appCrt = Join-Path $stage 'app-local-crt'
  New-Item -ItemType Directory -Force $appCrt | Out-Null
  # Keep the CRT beside the executable or native Node add-on that loads it. GStreamer also prepends
  # its own folder to PATH for the screen helper and plugin scanner.
  $nativeAddons = @(Get-ChildItem -LiteralPath (Join-Path $drivers 'node_modules'), (Join-Path $stage 'terminal') -Filter '*.node' -File -Recurse |
    Select-Object -ExpandProperty DirectoryName -Unique)
  foreach ($target in (@($appCrt, $screen) + $nativeAddons)) {
    Copy-Item -LiteralPath $crtFiles -Destination $target
  }
}
$msvc = Get-ChildItem (Join-Path $vs 'VC\Tools\MSVC') -Directory | Sort-Object Name -Descending | Select-Object -First 1
$bin = Join-Path $msvc.FullName 'bin\Hostx64\x64'
Step 'Cloud Files provider'
$vcvars = Join-Path $vs 'VC\Auxiliary\Build\vcvars64.bat'
$provider = Join-Path $link 'windows\storage-provider.cpp'
$buildProvider = Join-Path $work 'storage-provider.cmd'
Set-Content -Path $buildProvider -Encoding ASCII -Value @"
@echo off
call "$vcvars"
if errorlevel 1 exit /b 1
cl /nologo /EHsc /std:c++17 /utf-8 /MT /O2 "$provider" /Fo:"$work\storage-provider.obj" /Fe:"$stage\linxiq-storage.exe"
"@
& $buildProvider
if ($LASTEXITCODE -ne 0) { throw 'Cloud Files provider build failed' }
$libs = Join-Path $work 'lib'
New-Item -ItemType Directory -Force $libs | Out-Null
$deps = [ordered]@{ GLIB_2_0 = 'glib-2.0'; GOBJECT_2_0 = 'gobject-2.0'; GIO_2_0 = 'gio-2.0'; GSTREAMER_1_0 = 'gstreamer-1.0'; GSTREAMER_BASE_1_0 = 'gstbase-1.0'
  GSTREAMER_APP_1_0 = 'gstapp-1.0'; GSTREAMER_VIDEO_1_0 = 'gstvideo-1.0'; GSTREAMER_WEBRTC_1_0 = 'gstwebrtc-1.0'; GSTREAMER_SDP_1_0 = 'gstsdp-1.0'; GSTREAMER_RTP_1_0 = 'gstrtp-1.0' }
foreach ($key in $deps.Keys) {
  $name = $deps[$key]
  $dll = "$name-0.dll"
  if (-not (Test-Path (Join-Path $screen $dll))) { throw "The dsh-screen bundle has no $dll" }
  $exports = & (Join-Path $bin 'dumpbin.exe') /nologo /exports (Join-Path $screen $dll)
  $names = $exports | ForEach-Object { if ($_ -match '^\s+\d+\s+[0-9A-F]+\s+[0-9A-F]{8}\s+(\S+)') { $Matches[1] } }
  if (-not $names) { throw "No exports read from $dll" }
  $def = Join-Path $libs "$name.def"
  [IO.File]::WriteAllLines($def, @("LIBRARY $dll", 'EXPORTS') + $names)
  & (Join-Path $bin 'lib.exe') /nologo /machine:x64 "/def:$def" "/out:$(Join-Path $libs "$name.lib")" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "lib.exe failed for $name" }
  Set-Item "env:SYSTEM_DEPS_${key}_NO_PKG_CONFIG" '1'
  Set-Item "env:SYSTEM_DEPS_${key}_LIB" $name
  Set-Item "env:SYSTEM_DEPS_${key}_SEARCH_NATIVE" $libs
}

# The tray, the remote desktop window, what Agents run as their linxiq MCP server, the
# web/terminal windows (linxiq-pages), 1.0 system WebView shell (linxiq-webview-shell), the service and dsh-screen (MSVC).
$env:CARGO_TARGET_DIR = Join-Path $out 'cargo-target-msvc'
foreach ($crate in (Join-Path $link 'tray'), (Join-Path $link 'view'), (Join-Path $link 'mcp'), (Join-Path $link 'pages'), (Join-Path $link 'webview-shell'), (Join-Path $link 'rtc-worker'), (Join-Path $link 'service'), (Join-Path $root 'products\dsh-screen')) {
  Step "cargo build ($(Split-Path -Leaf $crate))"
  Push-Location $crate
  try { cmd /c 'cargo build --release --locked 2>&1'; if ($LASTEXITCODE -ne 0) { throw "cargo build failed in $crate" } } finally { Pop-Location }
}
Copy-Item (Join-Path $env:CARGO_TARGET_DIR 'release\linxiq-tray.exe'), (Join-Path $env:CARGO_TARGET_DIR 'release\linxiq-view.exe'), (Join-Path $env:CARGO_TARGET_DIR 'release\linxiq-mcp.exe'), (Join-Path $env:CARGO_TARGET_DIR 'release\linxiq-pages.exe'), (Join-Path $env:CARGO_TARGET_DIR 'release\linxiq-webview-shell.exe'), (Join-Path $env:CARGO_TARGET_DIR 'release\linxiq-rtc-worker.exe'), (Join-Path $env:CARGO_TARGET_DIR 'release\linxiq-service.exe') $stage
Copy-Item (Join-Path $env:CARGO_TARGET_DIR 'release\dsh-screen.exe') (Join-Path $screen 'dsh-screen.exe') -Force

# The installer.
Step 'installer'
$makensis = (Get-Command makensis -ErrorAction SilentlyContinue).Source
if (-not $makensis) { $makensis = Join-Path ${env:ProgramFiles(x86)} 'NSIS\makensis.exe' }
if (-not (Test-Path $makensis)) { throw 'NSIS (makensis) is required' }
$setup = Join-Path $out "linxiq-setup-$version.exe"
$definitions = @("-DVERSION=$version", "-DSTAGE=$stage", "-DOUTFILE=$setup", "-DDESKTOP_VERSION=$desktopVersion")
if ($pluginFile) { $definitions += '-DBUNDLED_PLUGIN' }
if ($AppLocalCrt) { $definitions += '-DAPP_LOCAL_CRT' }
Run $makensis (@('-V2', '-INPUTCHARSET', 'UTF8') + $definitions + (Join-Path $here 'installer.nsi'))
Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
$size = [math]::Round((Get-Item $setup).Length / 1MB, 1)
Write-Host "$setup  $size MB  sha256 $(Sha256 $setup)"
