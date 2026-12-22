<#
.SYNOPSIS
EVA Hub zero-dependency Windows stdio-to-HTTPS MCP bridge.
Reads device identity from ~/.eva-hub/device.json, pins the EVA Hub TLS cert
SHA-256 thumbprint, bypasses system/Clash proxies, and fails over between
ZeroTier and Home LAN endpoints transparently.
#>
param(
    [string]$Agent = "unknown",
    [string]$ConfigPath = (Join-Path $HOME ".eva-hub\device.json")
)

$ErrorActionPreference = "Stop"
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
[System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12

if (-not (Test-Path -LiteralPath $ConfigPath)) {
    [Console]::Error.WriteLine("EVA Hub device config not found: $ConfigPath")
    exit 1
}

$cfg = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
$token = [string]$cfg.token
$deviceId = [string]$cfg.id
$pinnedSha = ([string]$cfg.cert_sha256).ToUpperInvariant() -replace '[^0-9A-F]', ''
$endpoints = @()
if ($cfg.endpoints) {
    foreach ($ep in $cfg.endpoints) {
        if ($ep) { $endpoints += [string]$ep }
    }
}
if ($endpoints.Count -eq 0 -and $cfg.hub) {
    $endpoints = @(([string]$cfg.hub).TrimEnd('/') + "/mcp")
}

# Compile a tiny C# TLS thumbprint validator once per process (works cleanly on PS 5.1 + .NET 4.x)
if (-not ("EvaTlsPin" -as [type])) {
    Add-Type -TypeDefinition @"
using System;
using System.Net;
using System.Net.Security;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;

public static class EvaTlsPin {
    public static string ExpectedSha256 = "";
    public static readonly RemoteCertificateValidationCallback Callback = Validate;
    public static bool Validate(object sender, X509Certificate cert, X509Chain chain, SslPolicyErrors errors) {
        if (cert == null) return false;
        if (string.IsNullOrEmpty(ExpectedSha256)) return errors == SslPolicyErrors.None;
        using (var sha = SHA256.Create()) {
            byte[] hash = sha.ComputeHash(cert.GetRawCertData());
            string hex = BitConverter.ToString(hash).Replace("-", "").ToUpperInvariant();
            return string.Equals(hex, ExpectedSha256, StringComparison.OrdinalIgnoreCase);
        }
    }
}
"@
}
[EvaTlsPin]::ExpectedSha256 = $pinnedSha
function Invoke-EvaMcpPost {
    param([string]$BodyJson)
    $utf8Bytes = [System.Text.Encoding]::UTF8.GetBytes($BodyJson)
    $lastErr = $null

    foreach ($url in $endpoints) {
        try {
            $req = [System.Net.HttpWebRequest]::Create($url)
            if ($req.RequestUri.Scheme -ne 'https' -or $req.RequestUri.UserInfo) { throw 'An HTTPS MCP endpoint is required.' }
            $req.ServerCertificateValidationCallback = [EvaTlsPin]::Callback
            $req.AllowAutoRedirect = $false
            $req.Method = "POST"
            $req.Proxy = $null
            $req.Timeout = 20000
            $req.ReadWriteTimeout = 25000
            $req.ContentType = "application/json; charset=utf-8"
            $req.Accept = "application/json"
            $req.Headers.Add("Authorization", "Bearer $token")
            $req.Headers.Add("X-EVA-Agent", $Agent)
            $req.ContentLength = $utf8Bytes.Length

            $reqStream = $req.GetRequestStream()
            try {
                $reqStream.Write($utf8Bytes, 0, $utf8Bytes.Length)
            } finally {
                $reqStream.Dispose()
            }

            $resp = $req.GetResponse()
            try {
                $code = [int]$resp.StatusCode
                $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
                try {
                    $text = $reader.ReadToEnd()
                } finally {
                    $reader.Dispose()
                }
                return @{ status = $code; body = $text }
            } finally {
                $resp.Dispose()
            }
        } catch [System.Net.WebException] {
            $we = $_.Exception
            if ($we.Response -ne $null) {
                $httpResp = $we.Response
                try {
                    $code = [int]$httpResp.StatusCode
                    $reader = New-Object System.IO.StreamReader($httpResp.GetResponseStream(), [System.Text.Encoding]::UTF8)
                    $text = $reader.ReadToEnd()
                    $reader.Dispose()
                    # Auth/policy errors (401/403/429/400) come directly from EVA Hub; do not failover.
                    return @{ status = $code; body = $text }
                } finally {
                    $httpResp.Dispose()
                }
            }
            $lastErr = $we.Message
        } catch {
            $lastErr = $_.Exception.Message
        }
    }
    return @{ status = 503; body = $lastErr }
}

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $trimmed = $line.Trim()
    if (-not $trimmed) { continue }

    $reqId = $null
    $hasId = $false
    try {
        $parsed = $trimmed | ConvertFrom-Json
        if ($parsed.PSObject.Properties.Name -contains "id" -and $null -ne $parsed.id) {
            $reqId = $parsed.id
            $hasId = $true
        }
    } catch {
        # Forward raw line; server will return JSON-RPC parse error.
    }

    $res = Invoke-EvaMcpPost -BodyJson $trimmed
    if ($res.status -eq 202 -or (-not $hasId -and $res.status -ge 200 -and $res.status -lt 300)) {
        continue
    }
    if ($res.status -eq 200 -and $res.body) {
        [Console]::Out.WriteLine($res.body.Trim())
        [Console]::Out.Flush()
        continue
    }
    if ($hasId) {
        $hint = switch ($res.status) {
            401 { "EVA Hub 未批准或已撤销此设备（编号 $deviceId）。请在 EVA Hub 后台「设备网络」核对并批准接入。" }
            403 { "EVA Hub 已暂停此设备（编号 $deviceId）或无权访问。请在 EVA Hub 后台恢复启用。" }
            429 { "请求过于频繁，请稍后重试。" }
            default { "EVA Hub 暂时不可达 ($($res.status)): $($res.body)" }
        }
        $errObj = @{
            jsonrpc = "2.0"
            id = $reqId
            error = @{
                code = -32000 - [int]$res.status
                message = $hint
            }
        } | ConvertTo-Json -Compress -Depth 6
        [Console]::Out.WriteLine($errObj)
        [Console]::Out.Flush()
    }
}
