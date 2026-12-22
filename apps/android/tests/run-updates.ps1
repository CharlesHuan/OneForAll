[CmdletBinding()]
param([string]$GradleLib)
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath("$PSScriptRoot/../../..")
$gradleHome = if ($env:GRADLE_USER_HOME) { $env:GRADLE_USER_HOME } else { "$env:USERPROFILE/.gradle" }
if (!$GradleLib) {
    $GradleLib = Get-ChildItem -Path "$gradleHome/wrapper/dists/gradle-9.3.1-*/*/gradle-9.3.1/lib/kotlin-compiler-embeddable-*.jar" -File |
        Select-Object -First 1 -ExpandProperty DirectoryName
}
if (!$GradleLib) { throw 'Build Android first or supply -GradleLib with a Gradle 9.3.1 lib directory' }
$stdlib = Get-ChildItem -Path "$GradleLib/kotlin-stdlib-*.jar" | Select-Object -First 1 -ExpandProperty FullName
$java = if ($env:JAVA_HOME) { "$env:JAVA_HOME/bin/java.exe" } else { "java" }
$paths = @($stdlib)
foreach ($library in @('org.bouncycastle/bcprov-jdk18on/1.79', 'org.json/json/20180813',
    'com.squareup.okhttp3/okhttp/4.9.2', 'com.squareup.okio/okio-jvm/3.9.1')) {
    $cached = Get-ChildItem -Path "$gradleHome/caches/modules-2/files-2.1/$library/*/*.jar" -File |
        Select-Object -First 1 -ExpandProperty FullName
    if (!$cached) { throw "Missing test library in Gradle cache ($library)" }
    $paths += $cached
}
$cp = $paths -join ';'
$out = [IO.Path]::Combine([IO.Path]::GetTempPath(), "eva-ota-" + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($out) | Out-Null
$jar = "$out/ota-tests.jar"
try {
    & $java "-Djava.io.tmpdir=$out" -cp "$GradleLib/*" org.jetbrains.kotlin.cli.jvm.K2JVMCompiler -no-stdlib -no-reflect -classpath $cp -jvm-target 17 -d $jar "$PSScriptRoot/../plugins/remote-foreground-service/CleanUpdateNetwork.kt" "$PSScriptRoot/../plugins/remote-foreground-service/GitReleases.kt" "$PSScriptRoot/CleanUpdateNetworkTest.kt"
    if ($LASTEXITCODE) { throw 'OTA test compilation failed' }
    & $java "-Djava.io.tmpdir=$out" --add-modules jdk.httpserver -cp "$cp;$jar" app.eva.remote.clean.CleanUpdateNetworkTestKt
    if ($LASTEXITCODE) { throw 'OTA tests failed' }
} finally {
    if (Test-Path -LiteralPath $jar) { Remove-Item -LiteralPath $jar -Force }
    if ([IO.Directory]::GetFileSystemEntries($out).Length -eq 0) { [IO.Directory]::Delete($out) }
}
