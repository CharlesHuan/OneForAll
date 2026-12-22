[CmdletBinding()]
param(
  [ValidateSet('arm64-v8a','x86_64')][string]$Abi = 'arm64-v8a',
  [string]$Sdk = $(if ($env:ANDROID_HOME) { $env:ANDROID_HOME } elseif ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { "$env:LOCALAPPDATA/Android/Sdk" }),
  [switch]$BuildTests,
  [switch]$Offline,
  [int]$Jobs = 6
)
$ErrorActionPreference = 'Stop'
$base = [IO.Path]::GetFullPath("$PSScriptRoot/../../../../.build/zt")
$source = "$base/libzt"
$rev = 'a707ea6ae0910efdc1125d04758c411e2e9ea4f9'
$cmake = "$Sdk/cmake/3.22.1/bin"
$ndk = "$Sdk/ndk/28.2.13676358"
$build = "$base/build-$Abi"
$out = "$base/dist"
New-Item -Type Directory -Force $base, "$out/jniLibs/$Abi", "$out/assets/licenses" | Out-Null
if (!(Test-Path -LiteralPath "$source/.git")) {
  if ($Offline) { throw 'Offline builds require a previously populated SDK checkout' }
  git init -q $source
  if ($LASTEXITCODE) { throw 'Cannot initialize libzt source directory' }
}
if ((git -C $source rev-parse --verify -q HEAD) -ne $rev) {
  if (git -C $source rev-parse --verify -q HEAD) { throw 'Unexpected SDK revision' }
  if ($Offline) { throw 'Offline builds require the pinned libzt revision' }
  git -C $source fetch --depth=1 https://github.com/zerotier/libzt.git $rev
  if ($LASTEXITCODE) { throw 'Cannot fetch libzt' }
  git -C $source checkout --detach $rev
  if ($LASTEXITCODE) { throw 'Cannot checkout libzt' }
}
if (git -C $source submodule status | Where-Object { $_ -match '^-' }) {
  if ($Offline) { throw 'Offline builds require all libzt submodules' }
  git -C $source submodule update --init --depth 1 --jobs 3
  if ($LASTEXITCODE) { throw 'Cannot fetch libzt dependencies' }
}
if ((git -C $source rev-parse HEAD) -ne $rev -or (git -C $source submodule status | Where-Object { $_ -notmatch '^ ' }) -or
    (git -C $source status --porcelain --untracked-files=all) -or $LASTEXITCODE) { throw 'Unexpected libzt source or dependency version' }
& "$cmake/cmake.exe" -S $PSScriptRoot -B $build -G Ninja "-DCMAKE_MAKE_PROGRAM=$cmake/ninja.exe" "-DCMAKE_TOOLCHAIN_FILE=$ndk/build/cmake/android.toolchain.cmake" "-DLIBZT=$source" "-DANDROID_ABI=$Abi" -DANDROID_PLATFORM=android-26 -DANDROID_STL=c++_static -DCMAKE_BUILD_TYPE=Release
if ($LASTEXITCODE) { throw 'ZeroTier configure failed' }
$targets = @('eva_zt')
if ($BuildTests) { $targets += 'eva_world_test' }
& "$cmake/cmake.exe" --build $build --parallel $Jobs --target @targets
if ($LASTEXITCODE) { throw 'ZeroTier build failed' }
& "$ndk/toolchains/llvm/prebuilt/windows-x86_64/bin/llvm-strip.exe" --strip-unneeded -o "$out/jniLibs/$Abi/libeva_zt.so" "$build/libeva_zt.so"
if ($LASTEXITCODE) { throw 'ZeroTier strip failed' }
@{
  'libzt' = 'LICENSE.txt'
  'ZeroTierOne' = 'ext/ZeroTierOne/LICENSE.txt'
  'Apache-2.0' = 'ext/ZeroTierOne/ext/redis-plus-plus-1.3.3/LICENSE'
  'lwIP' = 'ext/lwip/COPYING'
  'concurrentqueue' = 'ext/concurrentqueue/LICENSE.md'
  'miniupnpc' = 'ext/ZeroTierOne/ext/miniupnpc/LICENSE'
  'libnatpmp' = 'ext/ZeroTierOne/ext/libnatpmp/LICENSE'
  'prometheus-cpp-lite' = 'ext/ZeroTierOne/ext/prometheus-cpp-lite-1.0/LICENSE'
}.GetEnumerator() | ForEach-Object { Copy-Item -LiteralPath "$source/$($_.Value)" -Destination "$out/assets/licenses/$($_.Key).txt" }
Get-FileHash "$out/jniLibs/$Abi/libeva_zt.so"

