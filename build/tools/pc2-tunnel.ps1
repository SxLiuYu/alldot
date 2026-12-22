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

# 健康探针必须穿过隧道取到远端 HTTP 响应；只判断本地端口 LISTENING 会把僵死 ssh 当成健康。
function Test-TunnelPort([int]$port) {
  $url = "http://127.0.0.1:${port}/"
  $req = $null
  $resp = $null
  try {
    $req = [System.Net.HttpWebRequest]::Create($url)
    $req.Method = "GET"
    $req.Timeout = 2500
    $req.ReadWriteTimeout = 2500
    $req.Proxy = $null
    $req.AllowAutoRedirect = $false
    $req.KeepAlive = $false
    $resp = $req.GetResponse()
    $code = [int]$resp.StatusCode
    return ($code -ge 100 -and $code -lt 600)
  } catch [System.Net.WebException] {
    if ($null -ne $_.Exception.Response) {
      $code = [int]$_.Exception.Response.StatusCode
      return ($code -ge 100 -and $code -lt 600)
    }
    return $false
  } catch { return $false } finally {
    if ($null -ne $resp) { $resp.Close() }
  }
}

function Missing-Ports {
  return @($Ports | Where-Object { -not (Test-TunnelPort $_) })
}

function Stop-StaleTunnelSsh {
  $killed = @()
  $sshList = Get-CimInstance Win32_Process -Filter "Name = 'ssh.exe'" -ErrorAction SilentlyContinue
  foreach ($proc in $sshList) {
    $cl = $proc.CommandLine
    if ([string]::IsNullOrEmpty($cl)) { continue }
    $hasN = $cl -match '(^|\s)-N(\s|$)'
    $hasForward = $false
    foreach ($p in $Ports) {
      if ($cl.Contains("-L 127.0.0.1:${p}:")) { $hasForward = $true; break }
    }
    $hasHost = ($cl -split '\s+') -contains $SshHost
    if ($hasN -and $hasForward -and $hasHost) {
      try {
        Stop-Process -Id $proc.ProcessId -Force -ErrorAction Stop
        $killed += $proc.ProcessId
      } catch {
        Log ("清理僵死 ssh 失败 pid=" + $proc.ProcessId + "：" + $_.Exception.Message)
      }
    }
  }
  if ($killed.Count -gt 0) { Log ("已清理本脚本 ssh pid=" + ($killed -join ",")) }
  return $killed.Count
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
    Log ("隧道探针失败 " + ($missing -join ",") + "，清理僵死 ssh 并重连")
    $cleaned = Stop-StaleTunnelSsh
    if ($cleaned -gt 0) { Start-Sleep -Milliseconds 500 }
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
