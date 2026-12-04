# Authenticode-signs one file with the Vorion code-signing certificate.
# Called by the Tauri bundler (bundle.windows.signCommand) for the app binary
# and the installer, and by build-release.mjs for VorionSupervisor.exe.
#
# Signs with, in order:
#   1. the PFX file: ..\..\VorionSign\VorionSign.pfx (or $env:VORION_SIGN_PFX)
#      with $env:VORION_SIGN_PASSWORD, when the password is set;
#   2. otherwise the same certificate from the Windows certificate store
#      (Current User or Local Machine > Personal), when it is installed there
#      with its private key. The thumbprint comes from VorionPublic.cer (or
#      $env:VORION_SIGN_THUMBPRINT), so no other certificate is ever used.
# Unsigned binaries are the #1 cause of antivirus false positives, and the
# Electron agents only accept an update signed by this publisher, so a release
# build fails when signing is not possible.
param([Parameter(Mandatory = $true)][string]$Path)
$ErrorActionPreference = 'Stop'

$signDir = Join-Path $PSScriptRoot '..\..\VorionSign'
$pfx = if ($env:VORION_SIGN_PFX) { $env:VORION_SIGN_PFX } else { Join-Path $signDir 'VorionSign.pfx' }

$signArgs = $null
if ($env:VORION_SIGN_PASSWORD -and (Test-Path $pfx)) {
  $signArgs = @('/f', $pfx, '/p', $env:VORION_SIGN_PASSWORD)
} else {
  $thumb = $env:VORION_SIGN_THUMBPRINT
  $cer = Join-Path $signDir 'VorionPublic.cer'
  if (-not $thumb -and (Test-Path $cer)) {
    $thumb = (New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($cer)).Thumbprint
  }
  if ($thumb) {
    foreach ($scope in 'CurrentUser', 'LocalMachine') {
      $cert = Get-ChildItem "Cert:\$scope\My" -ErrorAction SilentlyContinue | Where-Object { $_.Thumbprint -eq $thumb -and $_.HasPrivateKey } | Select-Object -First 1
      if ($cert) {
        $signArgs = @('/sha1', $thumb, '/s', 'My')
        if ($scope -eq 'LocalMachine') { $signArgs += '/sm' }
        Write-Host "[sign] using certificate $thumb from $scope\My"
        break
      }
    }
  }
}

if (-not $signArgs) {
  if ($env:VORION_ALLOW_UNSIGNED -eq '1') { Write-Warning "Signing skipped (no certificate or password): $Path"; exit 0 }
  throw 'No signing key: set VORION_SIGN_PASSWORD for the PFX, or install the Vorion code-signing certificate (with its private key) in Personal certificates.'
}

$signtool = Get-Command signtool.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source
if (-not $signtool) {
  $signtool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if (-not $signtool) { throw 'signtool.exe not found. Install "Windows SDK Signing Tools for Desktop Apps".' }

# Up to three attempts: timestamp servers occasionally time out.
for ($i = 1; $i -le 3; $i++) {
  & $signtool sign @signArgs /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 /d 'HourKeepr Tracker' /du 'https://hourkeepr.com' $Path
  if ($LASTEXITCODE -eq 0) { exit 0 }
  Start-Sleep -Seconds (5 * $i)
}
throw "signtool failed for $Path"
