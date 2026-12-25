# charlie 与 Agent2API 公网入口隧道守护（每分钟由计划任务调用）
#
# 作用：维持两条 SSH 反向隧道：
#       203.0.113.10:18799 -> 本机 127.0.0.1:8799（charlie 桥，https://relay.example.com/dot/）
#       203.0.113.10:18800 -> 本机 127.0.0.1:3065（Agent2API 网关，https://relay.example.com/agent2api/v1/）
# 判活：在 123 上看两个本地端口是否都在监听；都在就什么都不做，
#       缺一个就杀掉本机残留 ssh 隧道进程、重连一条（两条转发一起重建）。
# 幂等：多次运行不会叠加多条隧道（每次先清同端口的 ssh -R）。
$ErrorActionPreference = 'SilentlyContinue'

$sshKey = Join-Path $env:USERPROFILE '.ssh\charlie_relay'
$remote = ''
$remoteFile = Join-Path $env:USERPROFILE '.allbot\dot\tunnel-remote.txt'
$sshExe = 'C:\Windows\System32\OpenSSH\ssh.exe'
$log = Join-Path $env:USERPROFILE '.allbot\dot\state\tunnel-keepalive.log'

function Write-Log($msg) {
    $line = ('{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg)
    New-Item -ItemType Directory -Force -Path (Split-Path $log) | Out-Null
    Add-Content -Path $log -Value $line -Encoding UTF8
    # 日志只留最近 200 行
    $all = Get-Content $log -Encoding UTF8
    if ($all.Count -gt 200) { $all[-200..-1] | Set-Content $log -Encoding UTF8 }
}

# 0) 远端地址从环境变量或本机文件读（不进仓库）；密钥文件不在就跳过
if (-not $remote) { $remote = $env:CHARLIE_TUNNEL_REMOTE }
if (-not $remote -and (Test-Path $remoteFile)) {
    $remote = (Get-Content -Raw -Encoding UTF8 $remoteFile).Trim()
}
if (-not $remote -or -not (Test-Path $sshKey)) {
    Write-Log "隧道配置缺失（$remoteFile 或 $sshKey），跳过"
    exit 1
}

# 1) 在 123 上探两条隧道的落点端口是否都在监听
$probe = & $sshExe -o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new `
    -i $sshKey $remote "ss -ltn | grep -q ':18799 ' && ss -ltn | grep -q ':18800 ' && echo ok || echo bad" 2>$null
if (("$probe").Trim() -eq 'ok') { exit 0 }

Write-Log "隧道端口不全（probe=$probe），准备重建"

# 2) 清掉本机残留的 18799 / 18800 隧道进程
$stale = Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" |
    Where-Object { $_.CommandLine -match '18799:127\.0\.0\.1:8799|18800:127\.0\.0\.1:3065' }
foreach ($p in $stale) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }

# 3) 重连（Start-Process 分离 + 隐藏窗口。ExitOnForwardFailure 让端口冲突时立刻退出
#    而不是假活。不用 -f：Windows OpenSSH 的 -f 不会真正后台化，ssh 挂在前台把本脚本
#    卡死——2026-11-29 实测凌晨的实例这样挂了 8 小时）
$sshArgs = '-N -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=15' +
    ' -o ServerAliveCountMax=3 -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new' +
    ' -i "' + $sshKey + '"' +
    ' -R 127.0.0.1:18799:127.0.0.1:8799 -R 127.0.0.1:18800:127.0.0.1:3065 ' + $remote
Start-Process -FilePath $sshExe -ArgumentList $sshArgs -WindowStyle Hidden

Start-Sleep -Seconds 2
$verify = & $sshExe -o BatchMode=yes -o ConnectTimeout=8 -i $sshKey $remote `
    "ss -ltn | grep -q ':18799 ' && ss -ltn | grep -q ':18800 ' && echo ok || echo bad" 2>$null
if (("$verify").Trim() -eq 'ok') { Write-Log '重建成功，两条隧道都在' }
else { Write-Log "重建后仍不全（verify=$verify），等下一轮" }
