# chisel-watchdog.ps1 -- PC2 chisel 反向隧道看门狗（Windows PowerShell 5.1）
#
# 作用：检查 chisel 客户端进程以及到 relay.sxliuyu.bond:443 的已建立连接；
#       进程不在或连接断开时，重启计划任务 charlie-pc2-chisel。
# 默认循环运行：健康时每 60s 检查一次；失败按 10s / 30s / 60s 退避后重试。
# -Once 只检查并处理一次就退出。
# 日志：C:\ProgramData\charlie\pc2-ops\chisel-watchdog.log（时间 / 动作 / 结果）。
param(
    [switch]$Once,
    [int]$CheckIntervalSeconds = 60,
    [int[]]$BackoffSeconds = @(10, 30, 60)
)

$ErrorActionPreference = 'SilentlyContinue'

$LogDir = 'C:\ProgramData\charlie\pc2-ops'
$LogPath = Join-Path $LogDir 'chisel-watchdog.log'
$TaskName = 'charlie-pc2-chisel'
$RelayHost = 'relay.sxliuyu.bond'
$RelayPort = 443
$MaxLogLines = 500

function Write-Log {
    param([string]$Action, [string]$Result)
    try {
        if (-not (Test-Path -LiteralPath $LogDir)) {
            New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
        }
        $line = '{0} action={1} result={2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Action, $Result
        Add-Content -Path $LogPath -Value $line -Encoding UTF8
        $all = @(Get-Content -Path $LogPath -Encoding UTF8)
        if ($all.Count -gt $MaxLogLines) {
            $all[-$MaxLogLines..-1] | Set-Content -Path $LogPath -Encoding UTF8
        }
    } catch {
    }
}

function Test-RelayConnection {
    param([int]$ProcessId)
    # 返回 $true: 有到 relay:443 的已建立连接；$false: 没有；$null: 无法判断
    try {
        $conns = @(Get-NetTCPConnection -OwningProcess $ProcessId -State Established -ErrorAction Stop |
            Where-Object { $_.RemotePort -eq $RelayPort })
        if ($conns.Count -gt 0) { return $true }
        return $false
    } catch {
        # Get-NetTCPConnection 不可用或没有结果时退回 netstat
        $out = @(netstat.exe -ano -p tcp 2>$null)
        if ($out.Count -eq 0) { return $null }
        foreach ($row in $out) {
            $tokens = @($row.Trim() -split '\s+')
            if ($tokens.Count -ge 5 -and $tokens[0] -eq 'TCP' -and
                $tokens[2] -like ('*:' + $RelayPort) -and
                $tokens[3] -eq 'ESTABLISHED' -and
                $tokens[4] -eq [string]$ProcessId) {
                return $true
            }
        }
        return $false
    }
}

function Get-ChiselState {
    $procs = @(Get-Process -Name chisel -ErrorAction SilentlyContinue)
    if ($procs.Count -eq 0) {
        return @{ State = 'stopped'; Pids = @() }
    }
    $pids = @($procs | ForEach-Object { $_.Id })
    $unknown = $false
    foreach ($procId in $pids) {
        $conn = Test-RelayConnection -ProcessId $procId
        if ($conn -eq $true) {
            return @{ State = 'running'; Pids = @($procId) }
        }
        if ($null -eq $conn) { $unknown = $true }
    }
    if ($unknown) {
        # 无法探测连接时保守认为在跑，避免反复重启
        return @{ State = 'running-unknown'; Pids = $pids }
    }
    return @{ State = 'stale'; Pids = $pids }
}

function Invoke-Check {
    $info = Get-ChiselState
    $state = $info.State
    $pids = @($info.Pids)

    if ($state -eq 'running') {
        Write-Log -Action 'check' -Result ('ok pid=' + ($pids -join ','))
        return 0
    }
    if ($state -eq 'running-unknown') {
        Write-Log -Action 'check' -Result ('assumed-running pid=' + ($pids -join ','))
        return 0
    }
    if ($state -eq 'stale') {
        foreach ($procId in $pids) {
            Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
        }
        Write-Log -Action 'stop-stale' -Result ('killed pid=' + ($pids -join ','))
    } else {
        Write-Log -Action 'check' -Result 'chisel-not-running'
    }

    $null = & schtasks.exe /Run /TN $TaskName 2>&1
    $code = $LASTEXITCODE
    if ($code -eq 0) {
        Write-Log -Action 'schtasks-run' -Result ('task=' + $TaskName + ' exit=' + $code)
        return 0
    }
    Write-Log -Action 'schtasks-run' -Result ('task=' + $TaskName + ' exit=' + $code + ' failed')
    return 1
}

Write-Log -Action 'start' -Result ('once=' + $Once + ' check=' + $CheckIntervalSeconds + 's backoff=' + ($BackoffSeconds -join '/'))

$backoffIndex = 0
while ($true) {
    $rc = Invoke-Check
    if ($Once) { exit $rc }
    if ($rc -eq 0) {
        $backoffIndex = 0
        $delay = $CheckIntervalSeconds
    } else {
        $idx = [Math]::Min($backoffIndex, $BackoffSeconds.Count - 1)
        $delay = $BackoffSeconds[$idx]
        if ($backoffIndex -lt ($BackoffSeconds.Count - 1)) { $backoffIndex++ }
    }
    Start-Sleep -Seconds $delay
}
