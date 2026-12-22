#requires -Version 7.2
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$InputApk,
  [Parameter(Mandatory)][string]$OutputApk,
  [string]$Sdk = $env:ANDROID_HOME,
  [string]$SigningDirectory = $env:EVA_ANDROID_SIGNING_DIR
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
if (!$Sdk) { $Sdk = "$env:LOCALAPPDATA/Android/Sdk" }
$signer = "$Sdk/build-tools/36.0.0/apksigner.bat"
$root = (Resolve-Path -LiteralPath "$PSScriptRoot/..").Path
$useDefault = !$SigningDirectory
if ($useDefault) { $SigningDirectory = Join-Path $env:LOCALAPPDATA 'EVA Remote/signing' }
if (![IO.Path]::IsPathFullyQualified($SigningDirectory)) { throw 'Use an absolute, external signing directory.' }
$tools = [IO.Path]::GetFullPath($SigningDirectory)
for ($parent = [IO.DirectoryInfo]::new($tools); $parent; $parent = $parent.Parent) {
  if ($parent.FullName.TrimEnd('\','/') -eq $root -or $parent.LinkTarget) {
    throw 'Choose a signing directory outside the project, without links or junctions.'
  }
}
[IO.Directory]::CreateDirectory($tools) | Out-Null
$sealed = Join-Path $tools 'local-test-signing.dpapi'
if ([IO.FileInfo]::new($sealed).LinkTarget) { throw 'Refusing a linked signing identity.' }
$key = Join-Path $tools ("throwaway-" + [Guid]::NewGuid().ToString('N') + ".p12")
$staging = "$key.dpapi"
$original = $env:EVA_ONETIME_PASS
$data = $random = $null
try {
  # The app's signing identity belongs to the Windows user, independent of checkout.
  # Import an old protected blob once, without deleting or modifying the original.
  $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
  $legacy = Join-Path $root '.build/local-test-signing.dpapi'
  $exists = Test-Path -LiteralPath $sealed -PathType Leaf
  $migrate = $useDefault -and (Test-Path -LiteralPath $legacy -PathType Leaf)
  if ($exists -or $migrate) {
    if ($exists -and $migrate -and (Get-FileHash -LiteralPath $sealed).Hash -ne (Get-FileHash -LiteralPath $legacy).Hash) {
      throw 'Two different signing identities exist. Verify the expected signer and explicitly select EVA_ANDROID_SIGNING_DIR.'
    }
    $source = if ($exists) { $sealed } else { $legacy }
    $cipher = [IO.File]::ReadAllBytes($source)
    $data = [Security.Cryptography.ProtectedData]::Unprotect($cipher, $null, $scope)
    if ($data.Length -le 32) { throw 'Invalid local signing identity.' }
    $env:EVA_ONETIME_PASS = [Convert]::ToBase64String($data, 0, 32)
    [IO.File]::WriteAllBytes($key, [byte[]]$data[32..($data.Length-1)])
  } else {
    $random = [Security.Cryptography.RandomNumberGenerator]::GetBytes(32)
    $env:EVA_ONETIME_PASS = [Convert]::ToBase64String($random)
    & keytool -genkeypair -noprompt -alias localtest -keyalg RSA -keysize 3072 -validity 3650 -storetype PKCS12 -keystore $key -dname "CN=EVA Local Test" -storepass:env EVA_ONETIME_PASS -keypass:env EVA_ONETIME_PASS
    if ($LASTEXITCODE) { throw "Cannot generate test signing identity" }
    $data = [byte[]]($random + [IO.File]::ReadAllBytes($key))
    $cipher = [Security.Cryptography.ProtectedData]::Protect($data, $null, $scope)
  }
  if (!$exists) {
    [IO.File]::WriteAllBytes($staging, $cipher)
    [IO.File]::Move($staging, $sealed)
  }
  & $signer sign --ks $key --ks-pass env:EVA_ONETIME_PASS --v4-signing-enabled false --out $OutputApk $InputApk
  if ($LASTEXITCODE) { throw "APK signing failed" }
} finally {
  if ($data) { [Array]::Clear($data, 0, $data.Length) }
  if ($random) { [Array]::Clear($random, 0, $random.Length) }
  [Environment]::SetEnvironmentVariable('EVA_ONETIME_PASS', $original)
  foreach ($file in @($key, $staging)) {
    if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }
  }
}
& $signer verify --verbose $OutputApk
if ($LASTEXITCODE) { throw "Signature verification failed" }
Get-FileHash -LiteralPath $OutputApk
