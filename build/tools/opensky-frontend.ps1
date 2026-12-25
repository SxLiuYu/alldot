# build/tools/opensky-frontend.ps1 - start/check the OpenSky voice frontend on this Windows PC.
# It brings up 8178 (SenseVoice ASR), 18802 (charlie brain bridge) through dot-up.ps1,
# then launches the installed OpenSky tray app (--login) if it is not already running.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File build/tools/opensky-frontend.ps1
#   powershell -ExecutionPolicy Bypass -File build/tools/opensky-frontend.ps1 -Check
#   powershell -ExecutionPolicy Bypass -File build/tools/opensky-frontend.ps1 -Stop

param(
    [switch]$Check,
    [switch]$Stop
)

$ErrorActionPreference = 'Continue'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$dotUp = Join-Path $repoRoot 'build\tools\dot-up.ps1'
$exe = Join-Path $env:LOCALAPPDATA 'Programs\opensky\Opensky.exe'
if (-not (Test-Path $exe)) {
    $alt = 'C:\Program Files\Opensky\Opensky.exe'
    if (Test-Path $alt) { $exe = $alt }
}

function Get-OpenSkyProcess {
    @(Get-Process -Name 'Opensky' -ErrorAction SilentlyContinue)
}

if ($Stop) {
    $p = Get-OpenSkyProcess
    if ($p.Count -gt 0) { $p | Stop-Process -Force -ErrorAction SilentlyContinue }
    Write-Output 'OpenSky stopped'
    exit 0
}

if (-not $Check) {
    & powershell -NoProfile -ExecutionPolicy Bypass -File $dotUp -Only 8178 | Out-Host
    & powershell -NoProfile -ExecutionPolicy Bypass -File $dotUp -Only 18802 | Out-Host
}

$running = Get-OpenSkyProcess
if ($running.Count -gt 0) {
    Write-Output ("OpenSky running: PID " + (($running | ForEach-Object { $_.Id }) -join ','))
    exit 0
}

if ($Check) {
    Write-Output 'OpenSky not running'
    exit 1
}

if (-not (Test-Path $exe)) {
    Write-Output ("OpenSky.exe not found: " + $exe)
    exit 1
}

Start-Process -FilePath $exe -ArgumentList '--login' -WorkingDirectory (Split-Path -Parent $exe) | Out-Null
for ($i = 0; $i -lt 10; $i++) {
    Start-Sleep -Seconds 1
    $running = Get-OpenSkyProcess
    if ($running.Count -gt 0) {
        Write-Output ("OpenSky started: PID " + (($running | ForEach-Object { $_.Id }) -join ','))
        exit 0
    }
}
Write-Output 'OpenSky did not stay running'
exit 1
