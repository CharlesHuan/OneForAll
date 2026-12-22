[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidatePattern('^emulator-[0-9]+$')][string]$Serial,
  [string]$Sdk = $(if ($env:ANDROID_HOME) { $env:ANDROID_HOME } elseif ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { "$env:LOCALAPPDATA/Android/Sdk" })
)
$ErrorActionPreference='Stop'
$homeDir=if ($env:GRADLE_USER_HOME) {$env:GRADLE_USER_HOME} else {"$env:USERPROFILE/.gradle"}
$cache="$homeDir/caches/modules-2/files-2.1"
$lib=Get-ChildItem "$homeDir/wrapper/dists/gradle-9.3.1-*/*/gradle-9.3.1/lib/kotlin-compiler-embeddable-*.jar" | Select-Object -First 1 -ExpandProperty DirectoryName
$stdlib=Get-ChildItem "$lib/kotlin-stdlib-*.jar" | Where-Object {$_.Name -match '^kotlin-stdlib-[0-9]'} | Select-Object -First 1 -ExpandProperty FullName
$http=Get-ChildItem "$cache/com.squareup.okhttp3/okhttp/4.9.2" -Recurse -Filter 'okhttp-4.9.2.jar' | Select-Object -First 1 -ExpandProperty FullName
$okio=Get-ChildItem "$cache/com.squareup.okio/okio-jvm/3.16.0" -Recurse -Filter 'okio-jvm-3.16.0.jar' | Select-Object -First 1 -ExpandProperty FullName
$classPath="$stdlib;$http;$okio"

$adb="$Sdk/platform-tools/adb.exe"
$android="$Sdk/platforms/android-36/android.jar"
$d8="$Sdk/build-tools/36.0.0/lib/d8.jar"
function Invoke-EvaSocketEmulator {
  & $adb -s $Serial @args
  if ($LASTEXITCODE) { throw 'Emulator command failed' }
}
if ((Invoke-EvaSocketEmulator shell getprop ro.kernel.qemu).Trim() -ne '1') { throw 'Requires an isolated emulator' }
$src="$PSScriptRoot/../plugins/remote-foreground-service"
$jar="$PSScriptRoot/EvaSocketSmoke-$PID.jar"
$dex="$PSScriptRoot/EvaSocketSmoke-$PID.zip"
$p12="$env:TEMP/eva-smoke-tls-$PID.p12"
$p12Pass="smokepass-$PID"
$remote='/data/local/tmp/eva-socket-' + [Guid]::NewGuid().ToString('N') + '.zip'
$remoteP12='/data/local/tmp/eva-tls-' + [Guid]::NewGuid().ToString('N') + '.p12'
try {
  $prevEap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'; & keytool -genkeypair -noprompt -alias smoketls -keyalg RSA -keysize 2048 -validity 2 -storetype PKCS12 -keystore $p12 -dname "CN=203.0.113.10" -ext "SAN=ip:203.0.113.10" -storepass $p12Pass -keypass $p12Pass 2>&1 | Out-Null; $ErrorActionPreference = $prevEap
  if ($LASTEXITCODE) { throw 'Keytool failed' }
  & java -cp "$lib/*" org.jetbrains.kotlin.cli.jvm.K2JVMCompiler -no-stdlib -no-reflect -classpath "$classPath;$android" -d $jar "$src/EvaSocket.kt" "$src/EvaOrigins.kt" "$src/EvaZtUpdateConnection.kt" "$PSScriptRoot/EvaSocketSmoke.kt"
  if ($LASTEXITCODE) { throw 'Kotlin compile failed' }
  & java -cp $d8 com.android.tools.r8.D8 --lib $android --min-api 26 --output $dex $jar $stdlib $http $okio
  if ($LASTEXITCODE) { throw 'D8 build failed' }
  Invoke-EvaSocketEmulator push $dex $remote
  Invoke-EvaSocketEmulator push $p12 $remoteP12
  try {
    Invoke-EvaSocketEmulator shell chmod 400 $remote $remoteP12
    Invoke-EvaSocketEmulator shell "CLASSPATH=$remote app_process /system/bin app.eva.remote.clean.EvaSocketSmokeKt $remoteP12 $p12Pass"
  } finally { Invoke-EvaSocketEmulator shell rm -f $remote $remoteP12 }
} finally {
  foreach ($path in $jar,$dex,$p12) { if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force } }
}
