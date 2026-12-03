# Authenticode-signs one file with the Vorion code-signing certificate.
# Called by the Tauri bundler (bundle.windows.signCommand) for the app binary
# and the installer, and by build-release.mjs for VorionSupervisor.exe.
#
# Certificate: ..\..\VorionSign\VorionSign.pfx (or $env:VORION_SIGN_PFX)
# Password:    $env:VORION_SIGN_PASSWORD
# Unsigned binaries are the #1 cause of antivirus false positives, so a
# release build fails when signing is not possible.
param([Parameter(Mandatory = $true)][string]$Path)
$ErrorActionPreference = 'Stop'

$pfx = if ($env:VORION_SIGN_PFX) { $env:VORION_SIGN_PFX } else { Join-Path $PSScriptRoot '..\..\VorionSign\VorionSign.pfx' }
if (-not (Test-Path $pfx)) {
  if ($env:VORION_ALLOW_UNSIGNED -eq '1') { Write-Warning "Signing skipped (no certificate): $Path"; exit 0 }
  throw "Code-signing certificate not found at $pfx. Set VORION_SIGN_PFX, or VORION_ALLOW_UNSIGNED=1 for a local test build."
}
if (-not $env:VORION_SIGN_PASSWORD) {
  if ($env:VORION_ALLOW_UNSIGNED -eq '1') { Write-Warning "Signing skipped (no password): $Path"; exit 0 }
  throw 'Set VORION_SIGN_PASSWORD to the PFX password.'
}

$signtool = Get-Command signtool.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source
if (-not $signtool) {
  $signtool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if (-not $signtool) { throw 'signtool.exe not found. Install "Windows SDK Signing Tools for Desktop Apps".' }

# Up to three attempts: timestamp servers occasionally time out.
for ($i = 1; $i -le 3; $i++) {
  & $signtool sign /f $pfx /p $env:VORION_SIGN_PASSWORD /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 /d 'Vorion Tracker' /du 'https://vorionsystems.com' $Path
  if ($LASTEXITCODE -eq 0) { exit 0 }
  Start-Sleep -Seconds (5 * $i)
}
throw "signtool failed for $Path"
