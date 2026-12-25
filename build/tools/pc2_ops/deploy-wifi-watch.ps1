# deploy-wifi-watch.ps1 -- 把 wifi_watch 部署到 PC2，并可选启用 DNS 转发 / 恢复
#
# 默认 dry-run：只打印将做什么，不修改系统。加 -Apply 才真正执行。
#   （不加动作开关）     复制 build\tools\wifi_watch 到 C:\ProgramData\charlie\wifi_watch\
#   -Start               后台启动 dns_logger.py（127.0.0.1:5353 -> 192.168.1.1:53），
#                        日志追加到 C:\ProgramData\charlie\pc2-ops\dns-logger.log
#   -EnableDnsProxy      备份当前 DNS 到 dns-backup.txt，加 portproxy 53->5353，
#                        加仅局域网的防火墙规则
#   -Restore             删除 portproxy 和防火墙规则，停 dns_logger，提示把 DNS 改回原值
# 注意：只记录 DNS 查询域名和时间，不解密流量，不伪造证书。
param(
    [switch]$Apply,
    [switch]$Start,
    [switch]$EnableDnsProxy,
    [switch]$Restore
)

$ErrorActionPreference = 'Stop'

$SourceDir = Join-Path (Split-Path -Parent $PSScriptRoot) 'wifi_watch'
$DestDir = 'C:\ProgramData\charlie\wifi_watch'
$OpsDir = 'C:\ProgramData\charlie\pc2-ops'
$LoggerLog = Join-Path $OpsDir 'dns-logger.log'
$DnsBackup = Join-Path $OpsDir 'dns-backup.txt'
$DnsProxyPort = 5353
$Upstream = '192.168.1.1:53'
$LanCidr = '192.168.1.0/24'
$RuleName = 'wifi_watch DNS 53'
$RuleNameTcp = 'wifi_watch DNS 53 TCP'
$CopyFiles = @('dns_logger.py', 'report.py', 'README.md')

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
if ($Apply -and -not $isAdmin) {
    Write-Host '需要管理员权限：请以管理员身份打开 PowerShell 后加 -Apply 重新运行。'
    exit 1
}

function Invoke-Step {
    param([string]$Description, [scriptblock]$Action)
    if ($Apply) {
        Write-Host ('[apply] ' + $Description)
        & $Action
    } else {
        Write-Host ('[dry-run] ' + $Description)
    }
}

function Find-Python {
    foreach ($name in @('python', 'python3')) {
        $cmd = Get-Command $name -ErrorAction SilentlyContinue
        if ($cmd) { return $cmd.Source }
    }
    return $null
}

function Get-DnsLoggerProcesses {
    @(Get-CimInstance Win32_Process -Filter "Name='python.exe' OR Name='python3.exe' OR Name='cmd.exe'" |
        Where-Object { $_.CommandLine -and $_.CommandLine -like '*dns_logger.py*' })
}

function Stop-DnsLogger {
    $procs = @(Get-DnsLoggerProcesses)
    foreach ($p in $procs) {
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
    return $procs.Count
}

if ($Restore) {
    Invoke-Step 'netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=53' {
        $null = & netsh.exe interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=53 2>&1
    }
    Invoke-Step ('删除防火墙规则 ' + $RuleName + ' 和 ' + $RuleNameTcp) {
        Remove-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue
        Remove-NetFirewallRule -DisplayName $RuleNameTcp -ErrorAction SilentlyContinue
    }
    Invoke-Step '停止 dns_logger.py 进程' {
        $n = Stop-DnsLogger
        Write-Host ('已停止 dns_logger 相关进程数：' + $n)
    }
    Write-Host '请手动把设备 / 路由器的 DNS 改回原值（常见为 192.168.1.1 或路由器 IP）。'
    if (Test-Path -LiteralPath $DnsBackup) {
        Write-Host ('原 DNS 记录（' + $DnsBackup + '）：')
        Get-Content -LiteralPath $DnsBackup -Encoding UTF8 | ForEach-Object { Write-Host ('  ' + $_) }
    } else {
        Write-Host ('未找到 DNS 备份 ' + $DnsBackup + '，请用 Get-DnsClientServerAddress 查看并手动改回。')
    }
    exit 0
}

if (-not (Test-Path -LiteralPath $SourceDir)) {
    Write-Host ('找不到 wifi_watch 源目录：' + $SourceDir)
    exit 1
}

Invoke-Step ('复制 ' + ($CopyFiles -join ', ') + ' 到 ' + $DestDir) {
    New-Item -ItemType Directory -Force -Path $DestDir | Out-Null
    foreach ($f in $CopyFiles) {
        $src = Join-Path $SourceDir $f
        if (-not (Test-Path -LiteralPath $src)) { throw ('缺少源文件 ' + $src) }
        Copy-Item -LiteralPath $src -Destination (Join-Path $DestDir $f) -Force
    }
}

if ($Start) {
    Invoke-Step ('后台启动 dns_logger.py（127.0.0.1:' + $DnsProxyPort + ' -> ' + $Upstream + '，日志 ' + $LoggerLog + '）') {
        $existing = @(Get-DnsLoggerProcesses)
        if ($existing.Count -gt 0) {
            Write-Host ('dns_logger 已在运行 pid=' + (($existing | ForEach-Object { $_.ProcessId }) -join ','))
            return
        }
        $python = Find-Python
        if (-not $python) { throw '找不到 python，请先安装或加入 PATH' }
        $logger = Join-Path $DestDir 'dns_logger.py'
        if (-not (Test-Path -LiteralPath $logger)) { throw ('找不到 ' + $logger + '，请先复制文件') }
        New-Item -ItemType Directory -Force -Path $OpsDir | Out-Null
        $db = Join-Path $DestDir 'wifi_watch.db'
        $inner = '"{0}" -I "{1}" --host 127.0.0.1 --port {2} --upstream {3} --db "{4}" >> "{5}" 2>&1' -f $python, $logger, $DnsProxyPort, $Upstream, $db, $LoggerLog
        Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', $inner -WindowStyle Hidden
        Write-Host ('已启动，日志写入 ' + $LoggerLog)
    }
}

if ($EnableDnsProxy) {
    Invoke-Step ('备份当前 DNS 到 ' + $DnsBackup + '（已存在则不覆盖）') {
        New-Item -ItemType Directory -Force -Path $OpsDir | Out-Null
        if (Test-Path -LiteralPath $DnsBackup) {
            Write-Host ('已存在 DNS 备份，保留原文件：' + $DnsBackup)
        } else {
            $lines = @()
            $lines += ('# backup ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
            $addrs = @(Get-DnsClientServerAddress -AddressFamily IPv4 | Where-Object { @($_.ServerAddresses).Count -gt 0 })
            foreach ($a in $addrs) {
                $lines += ([string]$a.InterfaceAlias + ' | index=' + [string]$a.InterfaceIndex + ' | ' + (@($a.ServerAddresses) -join ','))
            }
            if ($addrs.Count -eq 0) { $lines += '# (no DNS servers reported)' }
            $lines | Set-Content -LiteralPath $DnsBackup -Encoding UTF8
            Write-Host ('已写入 DNS 备份，共 ' + $addrs.Count + ' 个接口')
        }
    }
    Invoke-Step 'netsh interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=53 connectaddress=127.0.0.1 connectport=5353' {
        $out = & netsh.exe interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=53 connectaddress=127.0.0.1 connectport=5353 2>&1
        $code = $LASTEXITCODE
        if ($code -ne 0) { throw ('portproxy 添加失败 exit=' + $code + ' ' + ($out -join ' ')) }
    }
    Invoke-Step ('添加入站防火墙规则 ' + $RuleName + '（UDP 53，仅 ' + $LanCidr + '）和 ' + $RuleNameTcp + '（TCP 53，仅 ' + $LanCidr + '）') {
        Remove-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue
        Remove-NetFirewallRule -DisplayName $RuleNameTcp -ErrorAction SilentlyContinue
        New-NetFirewallRule -DisplayName $RuleName -Direction Inbound -Protocol UDP -LocalPort 53 -Action Allow -RemoteAddress $LanCidr | Out-Null
        New-NetFirewallRule -DisplayName $RuleNameTcp -Direction Inbound -Protocol TCP -LocalPort 53 -Action Allow -RemoteAddress $LanCidr | Out-Null
    }
    Write-Host '提示：netsh portproxy 只转发 TCP，设备走 UDP 53 的查询不会被转发。'
}

if (-not $Apply) {
    Write-Host '以上为 dry-run，未做任何修改。确认后加 -Apply 执行。'
}
