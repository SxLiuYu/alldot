# register-market-brief-tasks.ps1 —— 生成/注册行情切片与健康检查计划任务（2026-12-26）
#
# 默认只打印将要注册的任务与命令，不注册；加 -Apply 才真正调用 Register-ScheduledTask 注册到本机。
# 切片任务默认带 --dry-run（不调桥）；确认要真推时给本脚本加 -Push 再 -Apply（生成 --push）。
# 健康检查任务（切片后 10 分钟 + 开机/登录 --boot）默认也带 --dry-run（只落本地告警不推通知）；
# 加 -Push 时一起切到真实发送。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File build/tools/register-market-brief-tasks.ps1
#   powershell -ExecutionPolicy Bypass -File build/tools/register-market-brief-tasks.ps1 -Apply
#   powershell -ExecutionPolicy Bypass -File build/tools/register-market-brief-tasks.ps1 -Apply -Push
#   可选：-NodePath <node.exe 完整路径>（默认从 PATH 找 node）、-TaskFolder "\DotMarketBrief"
#
# 任务设置：单实例（MultipleInstances IgnoreNew，重入不并发）、不补跑（StartWhenAvailable=$false）、
#   单次执行上限（切片 4 分钟，健康检查 5 分钟）、工作日周一到周五触发。
#
# 残余风险：
#   - 任务被整体禁用或整日关机时脚本不会运行；只能在下次开机/登录的 --boot 健康检查里一次性发现缺失，
#     不会自动补推缺失切片（行情时效已过）。
#   - 以当前用户注册 AtStartup 任务可能需要管理员权限/登录凭据；注册失败时请改用管理员 PowerShell 或只用 ONLOGON。
#   - 日历（build/tools/trading-days-2026.json）只覆盖 2026 年；跨年后工作日不在两表内会告警而不是误推。
param(
  [switch]$Apply,
  [switch]$Push,
  [string]$NodePath = "node",
  [string]$TaskFolder = "\DotMarketBrief"
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$SliceScript = Join-Path $RepoRoot "build\tools\market-brief.mjs"
$HealthScript = Join-Path $RepoRoot "build\tools\market-health-check.mjs"

function Resolve-NodeExe([string]$Raw) {
  if ($Raw -ne "node") { return $Raw }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($null -ne $cmd) { return $cmd.Source }
  return "node.exe"
}

$nodeExe = Resolve-NodeExe $NodePath
$slices = @("09:35", "10:30", "14:30", "15:05")
$sliceMode = if ($Push) { "--push" } else { "--dry-run" }
$healthMode = if ($Push) { "" } else { " --dry-run" }
$checkAtMap = @{ "09:35" = "09:50"; "10:30" = "10:45"; "14:30" = "14:45"; "15:05" = "15:15" }
$workdays = @("Monday", "Tuesday", "Wednesday", "Thursday", "Friday")

$tasks = @()
foreach ($s in $slices) {
  $tag = $s.Replace(":", "")
  $checkAt = $checkAtMap[$s]
  $tasks += [pscustomobject]@{
    Name        = "DotMarketBrief-Slice-$tag"
    Description = "行情切片 $s（工作日；$sliceMode；单实例、不补跑、4 分钟上限）"
    Script      = $SliceScript
    Arguments   = "--slice=$s $sliceMode"
    Schedule    = "Mon-Fri $s"
    TriggerKind = "weekly"
    At          = $s
    LimitMin    = 4
  }
  $tasks += [pscustomobject]@{
    Name        = "DotMarketBrief-Health-$tag"
    Description = "行情切片 $s 健康检查（工作日 $checkAt；单实例、5 分钟上限）"
    Script      = $HealthScript
    Arguments   = "--slice-check=$s$healthMode"
    Schedule    = "Mon-Fri $checkAt"
    TriggerKind = "weekly"
    At          = $checkAt
    LimitMin    = 5
  }
}
$tasks += [pscustomobject]@{
  Name        = "DotMarketBrief-Health-Boot"
  Description = "行情切片开机/登录补查（--boot；单实例、不补跑、5 分钟上限）"
  Script      = $HealthScript
  Arguments   = "--boot$healthMode"
  Schedule    = "AtStartup + AtLogOn"
  TriggerKind = "boot"
  At          = ""
  LimitMin    = 5
}

Write-Host "节点可执行文件：$nodeExe"
Write-Host "任务目录：$TaskFolder"
foreach ($t in $tasks) {
  Write-Host ("[plan] {0} | {1} | {2} `"{3}`" {4}" -f $t.Name, $t.Schedule, $nodeExe, $t.Script, $t.Arguments)
}

if (-not $Apply) {
  Write-Host "仅打印，未注册任何计划任务。确认后加 -Apply 真正注册；切片默认 dry-run，要真推加 -Push。"
  exit 0
}

foreach ($t in $tasks) {
  if ($t.TriggerKind -eq "weekly") {
    $triggers = @(New-ScheduledTaskTrigger -Weekly -DaysOfWeek $workdays -At $t.At)
  } else {
    $triggers = @()
    $triggers += New-ScheduledTaskTrigger -AtStartup
    $triggers += New-ScheduledTaskTrigger -AtLogOn
  }
  $action = New-ScheduledTaskAction -Execute $nodeExe -Argument "`"$($t.Script)`" $($t.Arguments)" -WorkingDirectory $RepoRoot
  $settings = New-ScheduledTaskSettingsSet `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable:$false `
    -ExecutionTimeLimit (New-TimeSpan -Minutes $t.LimitMin) `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries
  try {
    Register-ScheduledTask `
      -TaskName $t.Name `
      -TaskPath $TaskFolder `
      -Action $action `
      -Trigger $triggers `
      -Settings $settings `
      -Description $t.Description `
      -Force | Out-Null
  } catch {
    if ($t.TriggerKind -ne "boot") { throw }
    # 非管理员注册 AtStartup 会被拒（0x80070005）；先退到 AtLogOn，再退到每日 09:48 补查。
    try {
      $triggers = @(New-ScheduledTaskTrigger -AtLogOn)
      Register-ScheduledTask `
        -TaskName $t.Name `
        -TaskPath $TaskFolder `
        -Action $action `
        -Trigger $triggers `
        -Settings $settings `
        -Description $t.Description `
        -Force | Out-Null
      Write-Host "[warn] 无权限注册 AtStartup，已改为仅 AtLogOn 触发：$($t.Name)"
    } catch {
      $everyDay = @("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")
      $triggers = @(New-ScheduledTaskTrigger -Weekly -DaysOfWeek $everyDay -At "09:48")
      Register-ScheduledTask `
        -TaskName $t.Name `
        -TaskPath $TaskFolder `
        -Action $action `
        -Trigger $triggers `
        -Settings $settings `
        -Description $t.Description `
        -Force | Out-Null
      Write-Host "[warn] 无权限注册 AtStartup/AtLogOn，已改为每日 09:48 补查：$($t.Name)"
    }
  }
  Write-Host "[ok] 已注册 $TaskFolder\$($t.Name)"
}
