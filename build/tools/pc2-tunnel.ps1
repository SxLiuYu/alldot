# pc2-tunnel.ps1 —— 维持 PC1 → PC2 的 ssh 本地端口转发（电视 18901 / 设备扩展 18902 / TTS 18803）
#
# 为什么需要：PC1 与 PC2 不在同一个地方、不在同一个局域网，大脑无法 LAN 直连 PC2。
# 隧道把 PC2 的端口映射到 127.0.0.1，配合 ~/.allbot/dot/devices.json 的 tvBase 使用。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File build/tools/pc2-tunnel.ps1            # 常驻（默认）
#   powershell -NoProfile -ExecutionPolicy Bypass -File build/tools/pc2-tunnel.ps1 -Check     # 只体检
#   powershell -NoProfile -ExecutionPolicy Bypass -File build/tools/pc2-tunnel.ps1 -Once      # 起一次就退（测试）
#
# 日志：~/.allbot/dot/logs/pc2-tunnel-<yyyyMMdd>.log

param(
  [switch]$Check,
  [switch]$Once,
  [int]$IntervalSec = 15,
  [string]$SshHost = "pc2",
  [int[]]$Ports = @(18901, 18902, 18803)
)

$ErrorActionPreference = "Stop"
$logDir = Join-Path $env:USERPROFILE ".allbot\dot\logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logFile = Join-Path $logDir ("pc2-tunnel-" + (Get-Date -Format "yyyyMMdd") + ".log")

function Log([string]$msg) {
  $line = "[{0}] {1}" -f (Get-Date -Format "HH:mm:ss"), $msg
  Write-Host $line
  Add-Content -Path $logFile -Value $line -Encoding UTF8
}

function Test-Port([int]$port) {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $task = $client.ConnectAsync("127.0.0.1", $port)
    if ($task.Wait(1200)) { return $client.Connected }
    return $false
  } catch { return $false } finally { $client.Close() }
}

function Missing-Ports {
  return @($Ports | Where-Object { -not (Test-Port $_) })
}

function Start-Tunnel {
  $args = @("-N", "-o", "BatchMode=yes", "-o", "ServerAliveInterval=20", "-o", "ServerAliveCountMax=3", "-o", "ExitOnForwardFailure=yes")
  foreach ($p in $Ports) { $args += @("-L", "127.0.0.1:${p}:127.0.0.1:${p}") }
  $args += $SshHost
  Start-Process -FilePath "ssh" -ArgumentList $args -WindowStyle Hidden | Out-Null
  Log ("拉起隧道 ssh " + ($args -join " "))
}

if ($Check) {
  $missing = Missing-Ports
  if ($missing.Count -eq 0) { Log ("体检：端口全在 " + ($Ports -join ",")); exit 0 }
  Log ("体检：缺端口 " + ($missing -join ",")); exit 1
}

$tries = 0
while ($true) {
  $missing = Missing-Ports
  if ($missing.Count -gt 0) {
    Log ("缺端口 " + ($missing -join ",") + "，重连")
    Start-Tunnel
    Start-Sleep -Seconds 3
    $still = Missing-Ports
    if ($still.Count -gt 0) { Log ("仍缺 " + ($still -join ",") + "（检查 ssh 配置与 PC2 是否开机）") }
    else { Log "隧道已恢复" }
  }
  if ($Once) { break }
  $tries++
  if ($tries -gt 100000) { break }
  Start-Sleep -Seconds $IntervalSec
}

$final = Missing-Ports
if ($final.Count -eq 0) { Log ("结果：端口全在 " + ($Ports -join ",")); exit 0 }
Log ("结果：仍缺 " + ($final -join ",")); exit 1
