# Development only: install the UIAccess desktop worker (linxiq-uia.exe) signed with our
# self-signed development certificate. Windows starts a uiAccess program only when it is signed by
# a trusted publisher and lives under Program Files, so this trusts the development certificate on
# this computer (LocalMachine Root and TrustedPublisher) and copies the worker there. Needs an
# administrator; it asks for one (UAC) when started normally. Production builds are signed with a
# purchased certificate instead and the installer places the worker.
#
#   powershell -ExecutionPolicy Bypass -File install-uia-dev.ps1 [-Uninstall]
#
# Files next to this script: linxiq-uia.exe (signed), linxiq-dev-codesign.cer.
param([switch]$Uninstall)
$ErrorActionPreference = 'Stop'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"")
  if ($Uninstall) { $arguments += '-Uninstall' }
  Start-Process powershell.exe -Verb RunAs -ArgumentList $arguments
  exit
}

$here = Split-Path -Parent $PSCommandPath
$target = Join-Path $env:ProgramFiles 'linxiq UIA'
$log = Join-Path $here 'install-uia-dev.log'
Start-Transcript -Path $log -Force | Out-Null
try {
  $certificate = New-Object Security.Cryptography.X509Certificates.X509Certificate2 (Join-Path $here 'linxiq-dev-codesign.cer')
  foreach ($store in 'Root', 'TrustedPublisher') {
    $path = "Cert:\LocalMachine\$store\$($certificate.Thumbprint)"
    if ($Uninstall) { if (Test-Path $path) { Remove-Item $path; "removed from $store" } }
    elseif (-not (Test-Path $path)) { Import-Certificate -FilePath (Join-Path $here 'linxiq-dev-codesign.cer') -CertStoreLocation "Cert:\LocalMachine\$store" | Out-Null; "trusted in $store" }
    else { "already trusted in $store" }
  }
  if ($Uninstall) { if (Test-Path $target) { Remove-Item -Recurse -Force $target; "removed $target" } }
  else {
    New-Item -ItemType Directory -Force -Path $target | Out-Null
    # A running worker locks its file; linxiq starts it again with its desktop driver.
    Get-Process -Name 'linxiq-uia' -ErrorAction SilentlyContinue | Stop-Process -Force
    Start-Sleep -Milliseconds 500
    Copy-Item -Force (Join-Path $here 'linxiq-uia.exe') (Join-Path $target 'linxiq-uia.exe')
    # Development: this user may replace the worker without another UAC prompt. Windows still starts
    # it with UIAccess only when it is signed by the trusted development certificate.
    icacls $target /grant "$($env:USERDOMAIN)\$($env:USERNAME):(OI)(CI)M" | Out-Null
    "granted $($env:USERNAME) modify on $target (development)"
    $signature = Get-AuthenticodeSignature (Join-Path $target 'linxiq-uia.exe')
    "installed $target\linxiq-uia.exe; signature: $($signature.Status) ($($signature.SignerCertificate.Subject))"
  }
  'done'
} catch { "failed: $($_.Exception.Message)" }
finally { Stop-Transcript | Out-Null }
