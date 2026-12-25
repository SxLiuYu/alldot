# install-chisel-watchdog.ps1 -- 注册 / 删除 chisel 看门狗计划任务
#
# 注册计划任务 charlie-pc2-chisel-watchdog：
#   - 开机启动（AtStartup）+ 每 5 分钟重复触发
#   - 默认以 SYSTEM 最高权限运行；-CurrentUser 改为当前用户最高权限
#   - 执行 powershell -NoProfile -ExecutionPolicy Bypass -File <chisel-watchdog.ps1>
# -Uninstall 删除该任务。需要管理员权限。
param(
    [switch]$Uninstall,
    [switch]$CurrentUser,
    [string]$TaskName = 'charlie-pc2-chisel-watchdog',
    [string]$WatchdogPath = ''
)

$ErrorActionPreference = 'Stop'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host '需要管理员权限：请以管理员身份打开 PowerShell 后重新运行本脚本。'
    exit 1
}

if (-not $WatchdogPath) {
    $WatchdogPath = Join-Path $PSScriptRoot 'chisel-watchdog.ps1'
}

if ($Uninstall) {
    $out = & schtasks.exe /Delete /TN $TaskName /F 2>&1
    $code = $LASTEXITCODE
    if ($code -eq 0) {
        Write-Host ('已删除计划任务 ' + $TaskName)
    } else {
        Write-Host ('删除计划任务失败 exit=' + $code + ' ' + ($out -join ' '))
    }
    exit $code
}

if (-not (Test-Path -LiteralPath $WatchdogPath)) {
    Write-Host ('找不到看门狗脚本：' + $WatchdogPath)
    exit 1
}

$argument = '-NoProfile -ExecutionPolicy Bypass -File "' + $WatchdogPath + '"'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $argument

$triggerBoot = New-ScheduledTaskTrigger -AtStartup
$triggerRepeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
    -RepetitionInterval (New-TimeSpan -Minutes 5) `
    -RepetitionDuration (New-TimeSpan -Days 3650)

if ($CurrentUser) {
    $who = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $principal = New-ScheduledTaskPrincipal -UserId $who -LogonType Interactive -RunLevel Highest
} else {
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
}

$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskName $TaskName -Action $action `
    -Trigger @($triggerBoot, $triggerRepeat) -Principal $principal -Settings $settings `
    -Description 'PC2 chisel 反向隧道看门狗（开机启动 + 每 5 分钟）' -Force | Out-Null

Write-Host ('已注册计划任务 ' + $TaskName)
Write-Host ('执行：powershell.exe ' + $argument)
Write-Host '说明：看门狗默认循环运行；每 5 分钟触发用于在循环进程意外退出后拉起，IgnoreNew 避免重复实例。'
