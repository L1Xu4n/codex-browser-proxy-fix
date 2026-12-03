param([string]$Proxy)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# Read an explicit proxy, the enabled Windows proxy, or the current environment, and validate it before invoking the batch CLI.
function Resolve-BrowserProxy([string]$RequestedProxy) {
    $endpoint = ([string]$RequestedProxy).Trim()
    if (!$endpoint) {
        $internetSettings = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
        $enabled = Get-ItemPropertyValue -LiteralPath $internetSettings -Name ProxyEnable -ErrorAction SilentlyContinue
        if ($enabled -eq 1) {
            $server = [string](Get-ItemPropertyValue -LiteralPath $internetSettings -Name ProxyServer -ErrorAction SilentlyContinue)
            if ($server.Contains('=')) {
                $servers = $server -split '\s*;\s*'
                $entry = $servers | Where-Object { $_ -match '^https\s*=' } | Select-Object -First 1
                if (!$entry) { $entry = $servers | Where-Object { $_ -match '^http\s*=' } | Select-Object -First 1 }
                $endpoint = [string]($entry -replace '^https?\s*=\s*', '')
            } else {
                $endpoint = $server
            }
        }
        if (!$endpoint) { $endpoint = [string]$env:HTTPS_PROXY }
        if (!$endpoint) { $endpoint = [string]$env:HTTP_PROXY }
    }

    $endpoint = $endpoint.Trim()
    if (!$endpoint) { throw 'No proxy endpoint was found. Run this script with -Proxy http://127.0.0.1:PORT.' }
    if ($endpoint -notmatch '^[a-z][a-z0-9+.-]*://') { $endpoint = 'http://' + $endpoint }
    $proxyMatch = [regex]::Match($endpoint, '(?i)\Ahttps?://(?:localhost|127\.0\.0\.1|\[::1\]):(?<port>[1-9][0-9]{0,4})/?\z')
    if (!$proxyMatch.Success -or [int]$proxyMatch.Groups['port'].Value -gt 65535) {
        throw 'Use an explicit loopback HTTP or HTTPS proxy, for example http://127.0.0.1:7890. Credentials and remote proxies are not accepted.'
    }
    $endpoint
}

try {
    $repairCommand = Join-Path $PSScriptRoot 'repair.cmd'
    $inspection = & $repairCommand inspect
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    $current = ($inspection -join "`n") | ConvertFrom-Json
    if ($current.status -eq 'unmanaged-proxy-settings') {
        Write-Host 'Existing proxy settings were detected. No files were changed.'
        exit 0
    }

    $proxyUrl = Resolve-BrowserProxy $Proxy
    $application = & $repairCommand apply --proxy $proxyUrl
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    $result = ($application -join "`n") | ConvertFrom-Json
    if ($result.changed) {
        Write-Host "Codex browser proxy configured for $proxyUrl."
        Write-Host 'Exit Codex completely and reopen it, then retry the browser task.'
    } else {
        Write-Host "The Codex browser proxy is already configured for $proxyUrl."
    }
} catch {
    Write-Error -Message $_.Exception.Message -ErrorAction Continue
    exit 1
}
