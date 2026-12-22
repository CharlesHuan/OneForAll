#requires -Version 7.2
[CmdletBinding()]
param(
  [ValidateSet('arm64-v8a','x86_64')][string]$Abi = 'arm64-v8a',
  [string]$Sdk = $(if ($env:ANDROID_HOME) { $env:ANDROID_HOME } elseif ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { "$env:LOCALAPPDATA/Android/Sdk" }),
  [switch]$Offline,
  [switch]$SkipInstall,
  [switch]$SkipNative
)
$ErrorActionPreference='Stop'
$root = (Resolve-Path "$PSScriptRoot/..").Path
$sdkPath = (Resolve-Path -LiteralPath $Sdk).Path
$environment = @{}
foreach ($name in 'PATH','ANDROID_HOME','ANDROID_SDK_ROOT','CI','EXPO_NO_TELEMETRY','EXPO_NO_DOTENV',
                  'EXPO_NO_CLIENT_ENV_VARS','NODE_ENV','EXPO_OFFLINE','COREPACK_ENABLE_NETWORK') {
  $environment[$name] = [Environment]::GetEnvironmentVariable($name)
}
function Test-EvaCommand([string]$step) {
  if ($LASTEXITCODE) { throw "$step failed ($LASTEXITCODE)" }
}
function Test-EvaGradleCache([string]$distribution, [string]$kind) {
  $homeDir = if ($env:GRADLE_USER_HOME) { $env:GRADLE_USER_HOME } else { "$env:USERPROFILE/.gradle" }
  $cache = "$homeDir/wrapper/dists/$distribution-$kind"
  foreach ($hash in Get-ChildItem -LiteralPath $cache -Directory -ErrorAction SilentlyContinue) {
    if ((Test-Path -LiteralPath "$($hash.FullName)/$distribution/bin/gradle.bat") -and
        (Test-Path -LiteralPath "$($hash.FullName)/$distribution-$kind.zip.ok")) { return $true }
  }
  return $false
}
Push-Location -LiteralPath $root
try {
  $env:ANDROID_HOME = $sdkPath
  $env:ANDROID_SDK_ROOT = $sdkPath
  $env:CI='1'
  $env:EXPO_NO_TELEMETRY='1'
  $env:EXPO_NO_DOTENV='1'
  $env:EXPO_NO_CLIENT_ENV_VARS='1'
  $env:NODE_ENV='production'
  if ($Offline) {
    $env:EXPO_OFFLINE='1'
    $env:COREPACK_ENABLE_NETWORK='0'
  }
  $config = (Get-Content apps/android/app.json -Raw | ConvertFrom-Json).expo
  if ($config.android.package -ne 'app.eva.remote.clean') { throw 'Unexpected application id' }
  # A stock Node installation can include Corepack without enabling its
  # command shims. Expose pnpm to nested package scripts for this build only.
  if (!(Get-Command pnpm -CommandType Application -ErrorAction SilentlyContinue)) {
    $corepack = Get-Command corepack.cmd -ErrorAction SilentlyContinue
    if ($corepack) {
      $shims = Join-Path (Split-Path $corepack.Source) 'node_modules/corepack/shims'
      if (Test-Path -LiteralPath "$shims/pnpm.cmd") { $env:PATH += ";$shims" }
    }
  }
  $pnpm = (Get-Command pnpm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  $manager = (Get-Content package.json -Raw | ConvertFrom-Json).packageManager
  if (!$pnpm -or "pnpm@$(& $pnpm --version | Select-Object -Last 1)" -ne $manager) {
    throw "Install $manager or enable the pnpm shim with corepack enable pnpm."
  }
  New-Item -ItemType Directory -Force .build,output | Out-Null
  if (!$SkipInstall) {
    [string[]]$flags = if ($Offline) { @('--offline') } else { @() }
    & $pnpm install --frozen-lockfile --prod=false --ignore-scripts --package-import-method=copy @flags
    Test-EvaCommand 'Install'
  }
  if (!$SkipNative) {
    & ./apps/android/plugins/eva-zerotier/build.ps1 -Abi $Abi -Sdk $env:ANDROID_HOME -Offline:$Offline
    Test-EvaCommand 'libzt'
  }
  if (!(Test-Path ".build/zt/dist/jniLibs/$Abi/libeva_zt.so")) { throw 'Missing ZeroTier library' }
  & $pnpm --filter @dsh-remote/android --fail-if-no-match run prepare:workspace
  Test-EvaCommand 'Prepare'
  $native = [IO.Path]::GetFullPath("$root/apps/android/android")
  if (Test-Path -LiteralPath $native) {
    # Only rotate generated output with this project's id. Keep the old build for diagnosis.
    $file = "$native/app/build.gradle"
    if ((Resolve-Path -LiteralPath $native).Path -ne "$root\apps\android\android" -or
      (Get-Item -LiteralPath $native).LinkType -or !(Test-Path -LiteralPath $file) -or
      !(Select-String -Path $file -SimpleMatch "applicationId 'app.eva.remote.clean'" -Quiet)) {
      throw 'Unexpected Android folder. Build in a fresh source directory.'
    }
    $previous = [IO.Path]::GetFullPath("$root/.build/previous-" + [Guid]::NewGuid().ToString('N'))
    if (!$previous.StartsWith("$root\.build\") -or (Get-Item -LiteralPath "$root/.build").LinkType) { throw 'Invalid build directory' }
    [IO.Directory]::Move($native, $previous)
  }
  Push-Location apps/android
  try {
    & $pnpm exec expo prebuild --platform android --no-install
    Test-EvaCommand 'Expo prebuild'
  } finally { Pop-Location }
  $props="$native/gradle/wrapper/gradle-wrapper.properties"
  $wrapper = Get-Content -LiteralPath $props -Raw
  # Use Expo's smaller default on a new machine. Existing installations may
  # only have the full distribution cached for the same Gradle release.
  if ($wrapper -match '(?m)^distributionUrl=.+/(gradle-[0-9.]+)-bin\.zip\s*$') {
    $distribution = $Matches[1]
    if (!(Test-EvaGradleCache $distribution 'bin')) {
      if ($wrapper -notmatch 'distributionSha256Sum=' -and (Test-EvaGradleCache $distribution 'all')) {
        $wrapper.Replace("$distribution-bin.zip","$distribution-all.zip") | Set-Content -LiteralPath $props -NoNewline
      } elseif ($Offline) {
        throw "Offline builds require a cached $distribution-bin distribution. Run once online."
      }
    }
  }
  [string[]]$gradleFlags = if ($Offline) { @('--offline') } else { @() }
  Push-Location $native
  try {
    & ./gradlew.bat @gradleFlags --no-daemon --max-workers=5 "-Dorg.gradle.jvmargs=-Xmx4608m -XX:MaxMetaspaceSize=1024m" "-PreactNativeArchitectures=$Abi" "-PreactNativeDevServerIp=127.0.0.1" :app:assembleRelease -x test -x lint
    Test-EvaCommand 'Release'
  } finally { Pop-Location }
  $unsigned = "$native/app/build/outputs/apk/release/app-release-unsigned.apk"
  $out = "$root/output/EVA-$($config.version)-$Abi.apk"
  & ./scripts/sign-local.ps1 -InputApk $unsigned -OutputApk $out -Sdk $env:ANDROID_HOME
  python scripts/check-clean.py --apk $out --abi $Abi
  Test-EvaCommand 'Privacy audit'
} finally {
  Pop-Location
  foreach ($entry in $environment.GetEnumerator()) {
    if ($null -eq $entry.Value) { Remove-Item -LiteralPath "Env:$($entry.Key)" -ErrorAction SilentlyContinue }
    else { [Environment]::SetEnvironmentVariable($entry.Key, $entry.Value) }
  }
}
