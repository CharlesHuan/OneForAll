# Run after the Android Gradle wrapper has populated its public dependencies.
$ErrorActionPreference='Stop'
$homeDir=if ($env:GRADLE_USER_HOME) {$env:GRADLE_USER_HOME} else {"$env:USERPROFILE/.gradle"}
$cache="$homeDir/caches/modules-2/files-2.1"
$lib=Get-ChildItem "$homeDir/wrapper/dists/gradle-9.3.1-*/*/gradle-9.3.1/lib/kotlin-compiler-embeddable-*.jar" | Select-Object -First 1 -ExpandProperty DirectoryName
$stdlib=Get-ChildItem "$lib/kotlin-stdlib-*.jar" | Where-Object {$_.Name -match '^kotlin-stdlib-[0-9]'} | Select-Object -First 1 -ExpandProperty FullName
$http=Get-ChildItem "$cache/com.squareup.okhttp3/okhttp/4.9.2" -Recurse -Filter 'okhttp-4.9.2.jar' | Select-Object -First 1 -ExpandProperty FullName
$okio=Get-ChildItem "$cache/com.squareup.okio/okio-jvm/3.16.0" -Recurse -Filter 'okio-jvm-3.16.0.jar' | Select-Object -First 1 -ExpandProperty FullName
$classPath="$stdlib;$http;$okio"

if (!$lib -or !$stdlib -or !$http -or !$okio) { throw 'Build the Android client first.' }
$src="$PSScriptRoot/../plugins/remote-foreground-service"
$jar="$PSScriptRoot/EvaProfileTest-$PID.jar"
try {
  & java -cp "$lib/*" org.jetbrains.kotlin.cli.jvm.K2JVMCompiler -no-stdlib -no-reflect -classpath $classPath -d $jar "$src/EvaZtProfile.kt" "$src/EvaOrigins.kt" "$src/EvaZtUpdateConnection.kt" "$PSScriptRoot/EvaProfileTest.kt"
  if ($LASTEXITCODE) { throw 'Failed to compile the JVM tests' }
  & java -cp "$jar;$classPath" app.eva.remote.clean.EvaProfileTestKt $PSScriptRoot
  if ($LASTEXITCODE) { throw 'JVM test failed' }
} finally {
  if (Test-Path -LiteralPath $jar) { Remove-Item -LiteralPath $jar }
}
