# Build a private release kit without reading or writing the operator's device profile.
# Windows PowerShell 5.1, .NET Framework 4.x, Node.js 20+ (24 recommended).
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][ValidateNotNullOrEmpty()][string]$OutputDirectory,
    [switch]$IncludeNode,
    [string]$NodeLicense,
    [switch]$InstallDependencies,
    [string]$BouncyCastlePackage
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$clientDir = Join-Path $PSScriptRoot 'windows_client'
$serviceDir = Join-Path $PSScriptRoot 'windows_service'
$hostDir = Join-Path $root 'apps\host'
$compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not [IO.File]::Exists($compiler)) { throw 'Windows .NET Framework 4.x compiler required.' }
$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$nodeVersion = (& $node --version).Trim().TrimStart('v')
if ($LASTEXITCODE -ne 0 -or [version]$nodeVersion -lt [version]'20.0.0') { throw 'Node.js 20+ required.' }
if ($IncludeNode -and (& $node -p "process.platform + '/' + process.arch") -ne 'win32/x64') {
    throw 'The optional runtime archive requires Windows x64 Node.js.'
}

$dest = [IO.Path]::GetFullPath($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory))
function Assert-KitPath([string]$Path) {
    for ($item = [IO.DirectoryInfo]::new($Path); $null -ne $item; $item = $item.Parent) {
        if ($item.FullName.TrimEnd('\') -eq $root.TrimEnd('\')) {
            throw 'Choose an output directory outside the source tree.'
        }
        if ($item.Exists -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Use a physical output directory without shortcuts or junctions.'
        }
    }
}
Assert-KitPath $dest
Assert-KitPath (Join-Path $dest remote)
if ($IncludeNode) { Assert-KitPath (Join-Path $dest runtime) }
if ($NodeLicense) {
    if (!$IncludeNode) { throw 'Use -IncludeNode with -NodeLicense.' }
    $NodeLicense = (Resolve-Path -LiteralPath $NodeLicense).ProviderPath
    if (!(Test-Path -LiteralPath $NodeLicense -PathType Leaf) -or
            !([IO.File]::ReadAllText($NodeLicense).StartsWith('Node.js is licensed for use as follows'))) {
        throw 'Provide the complete Node.js LICENSE file matching the runtime.'
    }
} elseif ($IncludeNode) {
    Write-Warning "Before distribution supply the Node.js v$nodeVersion license via -NodeLicense."
}

Push-Location -LiteralPath $hostDir
try {
    if ($InstallDependencies -or -not [IO.File]::Exists((Join-Path $hostDir 'node_modules\esbuild\package.json'))) {
        & npm.cmd ci --no-audit --no-fund --prefer-offline
        if ($LASTEXITCODE -ne 0) { throw 'Host dependency installation failed.' }
    }
    & $node build.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Host build failed.' }
    $module = Join-Path $hostDir 'dist\eva-remote-host.mjs'
    $hostVersion = (& $node $module --version).Trim()
    if ($LASTEXITCODE -ne 0 -or $hostVersion -cne (Get-Content -Raw -Encoding UTF8 -LiteralPath 'package.json' | ConvertFrom-Json).version) {
        throw 'Host version mismatch.'
    }
    & $node $module --self-test
    if ($LASTEXITCODE -ne 0) { throw 'Offline Host self-test failed.' }
} finally { Pop-Location }

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.Drawing
$utf8 = [Text.UTF8Encoding]::new($false)
$built = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
function Write-KitJson([string]$File, $Record) {
    [IO.File]::WriteAllText($File, ($Record | ConvertTo-Json -Depth 5) + [Environment]::NewLine, $utf8)
}
function Get-KitHash([string]$File) {
    $stream = [IO.File]::OpenRead($File)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
    finally { $sha.Dispose(); $stream.Dispose() }
}
function New-ApplicationIcon([string]$Destination) {
    # Windows Vista+ accepts PNG frames in ICO. Scale each one directly from
    # the transparent master, including the common fractional DPI sizes. The
    # hamster is drawn on 32 x 32 cells: frames that hold whole cells stay sharp.
    # The smallest frames have drawings of their own, or nobody could read OFA.
    $sizes = @(16,20,24,28,32,40,48,56,64,80,96,128,256)
    $image = [Drawing.Image]::FromFile((Join-Path $root 'tools\windows_client\icon.png'))
    $small = @{}
    try {
        if ($image.Width -ne $image.Height) { throw 'The application artwork must be square.' }
        foreach ($size in 16,20,24) {
            $small[$size] = [Drawing.Image]::FromFile((Join-Path $root "tools\windows_client\icon-$size.png"))
            if ($small[$size].Width -ne $size -or $small[$size].Height -ne $size) { throw "The $size px icon has another size." }
        }
        $writer = [IO.BinaryWriter]::new([IO.File]::Open($Destination, [IO.FileMode]::CreateNew))
        try {
            $writer.Write([uint16]0)
            $writer.Write([uint16]1)
            $writer.Write([uint16]$sizes.Count)
            $offset = 6 + 16 * $sizes.Count
            foreach ($size in $sizes) {
                $frame = [Drawing.Bitmap]::new($size, $size, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
                $graphics = [Drawing.Graphics]::FromImage($frame)
                $png = [IO.MemoryStream]::new()
                try {
                    $graphics.CompositingMode = [Drawing.Drawing2D.CompositingMode]::SourceCopy
                    $graphics.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality
                    $graphics.InterpolationMode = if ($size % 32 -and !$small[$size]) { 'HighQualityBicubic' } else { 'NearestNeighbor' }
                    $graphics.DrawImage($(if ($small[$size]) { $small[$size] } else { $image }), [Drawing.Rectangle]::new(0,0,$size,$size))
                    $frame.Save($png, [Drawing.Imaging.ImageFormat]::Png)
                    # ICONDIRENTRY uses zero for a 256px dimension.
                    $writer.Write([byte]($size % 256))
                    $writer.Write([byte]($size % 256))
                    $writer.Write([uint16]0)
                    $writer.Write([uint16]1)
                    $writer.Write([uint16]32)
                    $writer.Write([uint32]$png.Length)
                    $writer.Write([uint32]$offset)
                    $nextEntry = $writer.BaseStream.Position
                    $writer.BaseStream.Position = $offset
                    $png.WriteTo($writer.BaseStream)
                    $offset += $png.Length
                    $writer.BaseStream.Position = $nextEntry
                } finally { $png.Dispose(); $graphics.Dispose(); $frame.Dispose() }
            }
        } finally { $writer.Dispose() }
    } finally { foreach ($picture in @($image) + $small.Values) { $picture.Dispose() } }
}
function New-KitArchive([string]$Path, [string[]]$Files) {
    $archive = [IO.Compression.ZipFile]::Open($Path, [IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($file in $Files) {
            $entry = $archive.CreateEntry([IO.Path]::GetFileName($file), [IO.Compression.CompressionLevel]::Optimal)
            $entry.LastWriteTime = [DateTimeOffset]::new(2000,1,1,0,0,0,[TimeSpan]::Zero)
            $stream = $entry.Open()
            try {
                $source = [IO.File]::OpenRead($file)
                try { $source.CopyTo($stream) } finally { $source.Dispose() }
            } finally { $stream.Dispose() }
        }
    } finally { $archive.Dispose() }
}
function Publish-KitFile([string]$Name, [string]$Folder = '') {
    $source = Join-Path $stage $Name
    $directory = if ($Folder) { Join-Path $dest $Folder } else { $dest }
    Assert-KitPath $directory
    $null = [IO.Directory]::CreateDirectory($directory)
    $target = Join-Path $directory $Name
    if ([IO.File]::Exists($target)) {
        [IO.File]::Replace($source, $target, [System.Management.Automation.Language.NullString]::Value)
    } else { [IO.File]::Move($source, $target) }
}

$stage = Join-Path $dest ('.build-' + [Guid]::NewGuid().ToString('N'))
$null = [IO.Directory]::CreateDirectory($stage)
try {
    $service = Join-Path $stage 'EvaHubRemoteService.exe'
    $client = Join-Path $stage 'EVA-Hub-Connect.exe'
    $icon = Join-Path $stage 'OFA.ico'
    New-ApplicationIcon $icon
    # Keep both executables self-contained. Pin the whole NuGet archive before
    # extracting its .NET Framework implementation and accompanying notice.
    if (!$BouncyCastlePackage) {
        $BouncyCastlePackage = Join-Path $stage 'bc.nupkg'
        $net = New-Object System.Net.WebClient
        try {
            $net.DownloadFile('https://api.nuget.org/v3-flatcontainer/bouncycastle.cryptography/2.6.2/bouncycastle.cryptography.2.6.2.nupkg', $BouncyCastlePackage)
        } finally { $net.Dispose() }
    }
    $BouncyCastlePackage = (Resolve-Path -LiteralPath $BouncyCastlePackage).ProviderPath
    if ((Get-KitHash $BouncyCastlePackage) -ne '623936fb1fd171579c706390390711282898cf2c759a5167852e5ab82208f8cb') {
        throw 'Expected the original BouncyCastle.Cryptography 2.6.2 NuGet package.'
    }
    $bc = Join-Path $stage 'BouncyCastle.Cryptography.dll'
    $notice = Join-Path $stage 'BouncyCastle-LICENSE.md'
    $package = [IO.Compression.ZipFile]::OpenRead($BouncyCastlePackage)
    try {
        [IO.Compression.ZipFileExtensions]::ExtractToFile($package.GetEntry('lib/net461/BouncyCastle.Cryptography.dll'), $bc)
        [IO.Compression.ZipFileExtensions]::ExtractToFile($package.GetEntry('LICENSE.md'), $notice)
    } finally { $package.Dispose() }
    $refs = @('/nologo','/platform:anycpu','/optimize+','/codepage:65001','/utf8output',
        "/resource:$bc,BouncyCastle.Cryptography.dll", "/resource:$notice,BouncyCastle-LICENSE.md",
        '/reference:System.dll','/reference:System.Core.dll','/reference:System.ServiceProcess.dll',
        '/reference:System.Web.Extensions.dll','/reference:System.IO.Compression.dll',
        '/reference:System.Runtime.Serialization.dll','/reference:System.Xml.dll',
        '/reference:System.IO.Compression.FileSystem.dll')
    $src = Get-ChildItem -LiteralPath $serviceDir -File -Filter '*.cs' | Sort-Object Name
    & $compiler @refs /target:exe "/out:$service" $src.FullName
    if ($LASTEXITCODE -ne 0) { throw 'Service compilation failed.' }
    $shared = 'RuntimeSettings.cs','VersionStore.cs','NodeRuntime.cs','ServiceIpc.cs','HubSyncClient.cs','GitRelease.cs' |
        ForEach-Object { Join-Path $serviceDir $_ }
    $src = Get-ChildItem -LiteralPath $clientDir -File -Filter '*.cs' | Sort-Object Name
    $sheet = Join-Path $root 'apps\hub\eva_hub\web\hamster.png'
    & $compiler @refs /target:winexe "/out:$client" "/win32icon:$icon" "/resource:$icon,EvaHubConnect.OFA.ico" "/resource:$sheet,EvaHubConnect.hamster.png" /reference:System.Drawing.dll /reference:System.Windows.Forms.dll $src.FullName $shared
    if ($LASTEXITCODE -ne 0) { throw 'Tray compilation failed.' }
    $asm = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($client))
    $version = $asm.GetType('EvaHubConnect.HubCore',$true).GetField('ClientVersion').GetRawConstantValue()
    $minVersion = $asm.GetType('EvaHub.Remote.RuntimeSettings',$true).GetField('ClientVersion', [Reflection.BindingFlags]'NonPublic,Static').GetRawConstantValue()
    if ($version -cne $minVersion) { throw 'Service and tray versions must match.' }
    Write-KitJson (Join-Path $stage 'client_manifest.json') ([ordered]@{
        version = $version; built_at = $built; exe_sha256 = Get-KitHash $client
        exe_size = [IO.FileInfo]::new($client).Length; download_path = '/download/EVA-Hub-Connect.exe'
        changelog = "Stream large Codex chat uploads with lower memory use. Includes Remote Host $hostVersion for mobile questions and file downloads."
    })
    $meta = Join-Path $stage 'bundle.json'
    Write-KitJson $meta ([ordered]@{ version = $hostVersion; host = 'eva-remote-host.mjs'; service = 'EvaHubRemoteService.exe' })
    $zip = Join-Path $stage 'eva-remote-bundle.zip'
    New-KitArchive $zip @($module,$service,$meta)
    Write-KitJson (Join-Path $stage 'remote_manifest.json') ([ordered]@{
        version = $hostVersion; built_at = $built; sha256 = Get-KitHash $zip; size_bytes = [IO.FileInfo]::new($zip).Length
        artifact_name = 'eva-remote-bundle.zip'; download_path = '/download/remote/eva-remote-bundle.zip'
        min_client_version = '2.5.2'; requires_idle = $true
        changelog = 'Handle Codex questions and approvals from Android. Update the Android app and the Windows client together.'
    })
    if ($IncludeNode) {
        $meta = Join-Path $stage 'runtime.json'
        Write-KitJson $meta ([ordered]@{
            component = 'node_win_x64'; version = $nodeVersion; arch = 'x64'; executable = 'node.exe'
            node_size = [IO.FileInfo]::new($node).Length; node_sha256 = Get-KitHash $node
        })
        $zip = Join-Path $stage 'node-win-x64.zip'
        New-KitArchive $zip @($node,$meta)
        Write-KitJson (Join-Path $stage 'runtime_manifest.json') ([ordered]@{
            component = 'node_win_x64'; version = $nodeVersion; arch = 'x64'; built_at = $built
            artifact_name = 'node-win-x64.zip'; sha256 = Get-KitHash $zip
            size_bytes = [IO.FileInfo]::new($zip).Length; download_path = '/download/runtime/node-win-x64.zip'
            requires_idle = $false; changelog = 'Portable Node.js for offline Windows x64 hosts.'
        })
        if ($NodeLicense) {
            [IO.File]::Copy($NodeLicense, (Join-Path $stage 'Node-LICENSE.txt'))
            Publish-KitFile 'Node-LICENSE.txt' 'runtime'
        }
        Publish-KitFile 'node-win-x64.zip' 'runtime'
        Publish-KitFile 'runtime_manifest.json' 'runtime'
    }
    Publish-KitFile 'eva-remote-bundle.zip' 'remote'
    Publish-KitFile 'remote_manifest.json' 'remote'
    [IO.File]::Copy((Join-Path $root 'LICENSE'), (Join-Path $stage 'LICENSE.txt'))
    [IO.File]::AppendAllText((Join-Path $stage 'LICENSE.txt'), [Environment]::NewLine +
        'BouncyCastle.Cryptography 2.6.2' + [Environment]::NewLine + [IO.File]::ReadAllText($notice) + [Environment]::NewLine +
        [IO.File]::ReadAllText((Join-Path $root 'licenses\Pixelarticons.txt')), $utf8)
    Publish-KitFile 'LICENSE.txt'
    Publish-KitFile 'EVA-Hub-Connect.exe'
    Publish-KitFile 'client_manifest.json'
    Write-Output "Windows client $version and Remote Host $hostVersion built. No service was installed."
} finally {
    foreach ($name in 'OFA.ico','bc.nupkg','BouncyCastle.Cryptography.dll','BouncyCastle-LICENSE.md',
        'EvaHubRemoteService.exe','EVA-Hub-Connect.exe','client_manifest.json','bundle.json',
        'eva-remote-bundle.zip','remote_manifest.json','runtime.json','node-win-x64.zip','runtime_manifest.json',
        'Node-LICENSE.txt','LICENSE.txt') {
        [IO.File]::Delete((Join-Path $stage $name))
    }
    [IO.Directory]::Delete($stage)
}
