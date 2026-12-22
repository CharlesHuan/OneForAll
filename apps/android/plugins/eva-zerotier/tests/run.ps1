[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidatePattern('^emulator-[0-9]+$')][string]$Serial,
  [switch]$WithJni,
  [string]$Sdk = $(if ($env:ANDROID_HOME) { $env:ANDROID_HOME } elseif ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { "$env:LOCALAPPDATA/Android/Sdk" })
)
$ErrorActionPreference = 'Stop'
$adb = "$Sdk/platform-tools/adb.exe"
$base = [IO.Path]::GetFullPath("$PSScriptRoot/../../../../../.build/zt")
$dir = '/data/local/tmp/eva-world-' + [Guid]::NewGuid().ToString('N')
function Invoke-EvaEmulator {
    & $adb -s $Serial @args
    if ($LASTEXITCODE) { throw 'Isolated emulator command failed' }
}
if ((Invoke-EvaEmulator shell getprop ro.kernel.qemu).Trim() -ne '1' -or
    (Invoke-EvaEmulator shell getprop ro.product.cpu.abi).Trim() -ne 'x86_64') { throw 'Requires x86_64 AVD' }
if ($WithJni) {
    if ((Invoke-EvaEmulator shell settings get global airplane_mode_on).Trim() -ne '1' -or
        (Invoke-EvaEmulator shell ip route) -or (Invoke-EvaEmulator shell ip -6 route show default)) {
        throw 'JNI smoke test requires an offline AVD in airplane mode'
    }
    $classes = "$base/jni-test"
    New-Item -ItemType Directory -Force $classes | Out-Null
    & javac --release 11 -d $classes "$PSScriptRoot/EvaZt.java"
    if ($LASTEXITCODE) { throw 'Cannot build JNI test class' }
    & "$Sdk/build-tools/36.0.0/d8.bat" --min-api 26 --output "$classes/test.jar" "$classes/app/eva/remote/clean/EvaZt.class"
    if ($LASTEXITCODE) { throw 'Cannot build JNI test DEX' }
}
Invoke-EvaEmulator shell mkdir $dir
try {
    Invoke-EvaEmulator push "$base/build-x86_64/eva_world_test" "$dir/test"
    Invoke-EvaEmulator shell chmod 700 "$dir/test"
    foreach ($mode in 'create','default','planet','moon','multi-moon','both','restore') {
        Invoke-EvaEmulator shell "cd $dir && ./test $mode"
        if ($mode -eq 'default') {
            $identity = Invoke-EvaEmulator shell "cd $dir && sha256sum identity.public"
        } elseif ($mode -ne 'create' -and (Invoke-EvaEmulator shell "cd $dir && sha256sum identity.public") -ne $identity) {
            throw 'Identity changed after a world switch'
        }
    }
    'PASS same isolated node identity across switches'
    New-Item -ItemType Directory -Force "$base/samples" | Out-Null
    foreach ($name in 'clean.planet','clean.moon','invalid.moon') {
        Invoke-EvaEmulator pull "$dir/$name" "$base/samples/$name"
    }
    if ($WithJni) {
        Invoke-EvaEmulator push "$base/dist/jniLibs/x86_64/libeva_zt.so" "$dir/libeva_zt.so"
        Invoke-EvaEmulator push "$classes/test.jar" "$dir/test.jar"
        Invoke-EvaEmulator shell chmod 400 "$dir/test.jar"
        foreach ($mode in 'default','planet','moon','multi-moon','both','invalid','restore') {
            Invoke-EvaEmulator shell "CLASSPATH=$dir/test.jar app_process /system/bin app.eva.remote.clean.EvaZt $dir $mode"
            if ((Invoke-EvaEmulator shell "cd $dir && sha256sum identity.public") -ne $identity) {
                throw 'Identity changed during JNI tests'
            }
        }
    }
} finally {
    # Remove only the named files in this run's private temporary directory.
    Invoke-EvaEmulator shell "cd $dir && rm -f test.jar libeva_zt.so test roots identity.public identity.secret clean.planet clean.moon clean2.moon invalid.moon"
    Invoke-EvaEmulator shell rmdir $dir
}

