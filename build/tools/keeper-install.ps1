<#
.SYNOPSIS
  dot-keeper 安装脚本：建计划任务 dot-keeper（登录触发、失败自动重启）。依据方案 B.7 末段。

.DESCRIPTION
  默认只打印「要做什么」，不执行。加 -Execute 才真正注册计划任务。
  这个脚本只碰「计划任务」这一件事，不改 allbot.json、不碰 ds-bot、不装包。

  任务规格（对应 B.7「dot-keeper 用计划任务『失败自动重启』＋体检脚本检查任务还在不在」）：
    - 触发：用户登录时 + 之后每 5 分钟重复（一轮巡检 5 分钟一条，探针防抖靠 keep.json）
    - 动作：powershell.exe -NoProfile -ExecutionPolicy Bypass -File <tools>\keeper.ps1 -Execute
    - 失败重启：最多 3 次，间隔 1 分钟
    - 多实例：IgnoreNew（上一轮没跑完就不再起一轮，避免两个 keeper 同时改 keep.json）
    - 单轮上限：10 分钟
    - 错过的计划：StartWhenAvailable（机器睡眠醒来补跑一轮）
    - 只在用户登录时跑（不需要 SYSTEM、不需要开机前跑；账本和 allbot 都在用户目录）

  注册完会自动回读任务 XML 做形状自检：必须同时有 LogonTrigger、TimeTrigger(PT5M 重复)、
  RestartOnFailure Count=3 / Interval=PT1M、StartWhenAvailable=true、
  DisallowStartIfOnBatteries=false、StopIfGoingOnBatteries=false，缺一样就报红退出 1。
  2026-11-25 的教训：机器上实际注册的那个 dot-keeper 只有一个 TimeTrigger PT5M
  （LogonTrigger 0、RestartOnFailure 0、StartWhenAvailable 0），是当年用下面那条
  「schtasks /SC MINUTE」降级命令建的——它满足不了「开机/登录后自己起来」。现在降级
  路径改成导出台式 XML 再用 schtasks /Create /XML，触发器与重启设置不会丢。
  2026-12-03 复测：本机 XML 仍是只有 TimeTrigger PT5M，且电池两项是 true；自检已把
  电池设置、失败重启间隔、5 分钟重复节奏一并纳入，避免这种形状被当成合格。

  两条部署注意：
    1) 注册「登录触发」任务通常需要管理员权限；没有管理员就把下面打印的 XML/schtasks 交给有权限的会话执行。
    2) B.3 说一期「统一由 dot-keeper 在登录时起（避免双起）」——如果 allbot 自己的 `AllBot Gateway`
       计划任务已经是登录自启，装完 dot-keeper 后要把那个任务停用，否则两个都会去起网关。
       keeper 侧负责停网关（fail-closed）时也会先 `schtasks /End /TN "AllBot Gateway"`，
       任务若还带着自动重启，会和 keeper 抢，请在安装时一并处理。

.PARAMETER Execute
  真正注册/更新计划任务。缺省 dry-run，只打印。

.PARAMETER TaskName
  计划任务名，默认 dot-keeper（B.7 定稿名）。

.PARAMETER EveryMinutes
  重复间隔，默认 5 分钟（B.7：探针每 5 分钟一轮）。

.PARAMETER KeeperPath
  keeper.ps1 路径，默认与本脚本同目录。

.PARAMETER Remove
  卸载：删除计划任务 dot-keeper。同样默认只打印，加 -Execute 才删。

.PARAMETER Verify
  只做自检：回读已注册任务的 XML，检查 LogonTrigger / TimeTrigger(每 N 分钟重复) /
  RestartOnFailure(3 次/1 分钟) / StartWhenAvailable(true) /
  DisallowStartIfOnBatteries(false) / StopIfGoingOnBatteries(false)。
  全都在退出 0，缺任何一样退出 1。不注册、不删除。

.PARAMETER ShapeXmlFile
  自检时用它指定的任务 XML 文件代替 schtasks 回读（配合 -Verify）。用于离线核对
  导出的 XML 形状，不查也不改计划任务。普通部署不用给。

.PARAMETER DailyReport
  安装/更新日报任务 dot-daily-report（R2）。把实际 Action 切到 daily-brief.mjs（总报），
  同时更新 Settings。可重复执行；dry-run 只打印将要执行的 node 路径与完整参数，
  加 -Execute 才真改。

.PARAMETER WeeklyReport
  注册/更新周报任务 dot-weekly-brief（R11）。每周一 09:00 跑 daily-brief.mjs --period week --save。
  可重复执行（-Force）；dry-run 只打印 node 路径、Action 参数与触发时间，加 -Execute 才注册。

.NOTES
  PS 5.1 兼容；文件必须带 UTF-8 BOM。
  退出码：0 = 成功（dry-run 也算成功）；1 = 注册失败。
#>
[CmdletBinding()]
param(
    [switch]$Execute,
    [switch]$DryRun,
    [string]$TaskName = 'dot-keeper',
    [int]$EveryMinutes = 5,
    [string]$KeeperPath = '',
    [switch]$Remove,
    [switch]$Verify,
    [string]$ShapeXmlFile = '',
    [switch]$DailyReport,
    [switch]$WeeklyReport
)

$ErrorActionPreference = 'Continue'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
try { [Console]::OutputEncoding = $utf8NoBom } catch { }
try { $OutputEncoding = $utf8NoBom } catch { }

$ToolsDir = $PSScriptRoot
if ([string]::IsNullOrEmpty($ToolsDir)) { $ToolsDir = (Get-Location).Path }
if ([string]::IsNullOrEmpty($KeeperPath)) { $KeeperPath = Join-Path $ToolsDir 'keeper.ps1' }

$doIt = ($Execute -and (-not $DryRun))
$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$argLine = '-NoProfile -ExecutionPolicy Bypass -File "' + $KeeperPath + '" -Execute'
# 隐藏启动：现网 dot-keeper 的 Action 是 wscript.exe keeper-hidden.vbs（GUI 进程，不闪控制台）。
# -Execute 注册时也走同一路径，避免自检把可见 powershell 当合格形状。
$HiddenVbs = Join-Path $ToolsDir 'keeper-hidden.vbs'
$wscriptExe = Join-Path $env:SystemRoot 'System32\wscript.exe'
$ScriptSelf = $PSCommandPath
if ([string]::IsNullOrEmpty($ScriptSelf)) { $ScriptSelf = $MyInvocation.MyCommand.Path }
$script:ShapeOk = $false

# 自检要认的隐藏启动 Action：现网 dot-keeper 用 wscript.exe + keeper-hidden.vbs。
# 必须在使用前定义：-Verify 分支在文件后段的注册片段之前就执行了。
$expectedActionPattern = 'keeper-hidden\.vbs'

# R2 日报任务：实际 Action 切到总报 daily-brief.mjs，参数写在下面；Settings 一并更新。
$DailyReportTaskName = 'dot-daily-report'
$DailyReportScript = Join-Path $ToolsDir 'daily-brief.mjs'
$DailyReportFutureArgs = '--days 1 --complete-days --save --wechat'

# R11 周报任务：每周一 09:00 跑总报的 --period week 模式。
$WeeklyReportTaskName = 'dot-weekly-brief'
$WeeklyReportScript = Join-Path $ToolsDir 'daily-brief.mjs'
$WeeklyReportArgs = '--period week --save --wechat'
$WeeklyReportTriggerAt = '9:00AM'

function Test-Admin {
    try {
        $id = [Security.Principal.WindowsIdentity]::GetCurrent()
        $p = New-Object Security.Principal.WindowsPrincipal($id)
        return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch {
        return $false
    }
}

# 回读任务 XML。schtasks /Query /XML 在任务不存在时退出码非 0，返回 $null。
function Get-TaskXmlText {
    param([string]$Name)
    $raw = & schtasks.exe /Query /TN $Name /XML 2>&1
    if ($LASTEXITCODE -ne 0) { return $null }
    return ($raw | Out-String)
}

# 形状自检：返回问题清单，空表示下面这些项都在。
# 对应方案第 1 步验收 1「开机后 1 分钟内服务自己起来；强杀后 2 分钟内回来」：
# 登录触发负责「起来」，每 5 分钟轮询负责「回来」，RestartOnFailure 覆盖进程非 0 退出。
# 2026-12-03：本机实测注册出来的 dot-keeper XML 只有 TimeTrigger PT5M，
# DisallowStartIfOnBatteries/StopIfGoingOnBatteries=true，登录自启和失败重启全丢。
# 所以自检把这些项全查一遍，缺一样就报红，别再放过「降级注册」的形状。
function Test-TaskShape {
    param([string]$Name, [AllowNull()][string]$XmlText = $null, [AllowNull()][string]$ExpectedAction = $null)
    $xml = $XmlText
    if ([string]::IsNullOrEmpty($xml)) { $xml = Get-TaskXmlText -Name $Name }
    if ([string]::IsNullOrEmpty($xml)) { return @('查不到任务 XML（任务不存在，或不是当前用户/没权限）') }
    $problems = @()
    if ($xml -notmatch '<LogonTrigger(\s|/|>)') { $problems += '没有 LogonTrigger：登录后不会自己起来（免登录触发的 AtLogOn 也不行，必须是 XML 里的 LogonTrigger）' }
    if ($xml -notmatch '<TimeTrigger(\s|/|>)') { $problems += '没有 TimeTrigger：没有每 N 分钟轮询，强杀后回不来' }
    # 5 分钟重复间隔保留：TimeTrigger 的 Repetition/Interval 必须是 PT5M（可用 -EveryMinutes 改）。
    # 必须限定在 Repetition 块里：RestartOnFailure 也有 <Interval>（PT1M），不能拿它蒙混过关。
    $expectedInterval = 'PT' + [string]$EveryMinutes + 'M'
    $repetitionOk = $false
    foreach ($m in [regex]::Matches($xml, '(?s)<Repetition>.*?</Repetition>')) {
        if ($m.Value -match ('<Interval>\s*' + [regex]::Escape($expectedInterval) + '\s*</Interval>')) { $repetitionOk = $true }
    }
    if (-not $repetitionOk) {
        $problems += ('重复间隔不是 ' + $expectedInterval + '：5 分钟一轮的探针节奏丢了')
    }
    if ($xml -notmatch '<StartWhenAvailable>\s*true\s*</StartWhenAvailable>') { $problems += 'StartWhenAvailable 不是 true：睡眠/关机错过的轮次不补跑' }
    if ($xml -notmatch '<RestartOnFailure>') {
        $problems += '没有 RestartOnFailure：进程非 0 退出后不会自动重启'
    } else {
        if ($xml -notmatch '<Count>\s*3\s*</Count>') { $problems += 'RestartOnFailure 的 Count 不是 3' }
        if ($xml -notmatch '<Interval>\s*PT1M\s*</Interval>') { $problems += 'RestartOnFailure 的 Interval 不是 PT1M（失败后 1 分钟重来）' }
    }
    # 电池供电时也要跑：笔记本合电源/用电池不能变成「看门狗自己停了」。
    if ($xml -notmatch '<DisallowStartIfOnBatteries>\s*false\s*</DisallowStartIfOnBatteries>') {
        $problems += 'DisallowStartIfOnBatteries 不是 false：用电池时不启动'
    }
    if ($null -ne $ExpectedAction -and $xml -notmatch $ExpectedAction) {
        $problems += ('Action 不是预期的隐藏启动：' + $ExpectedAction + '（可见 powershell 会闪控制台；别按提示删了重装换成 -Execute）')
    }
    if ($xml -notmatch '<StopIfGoingOnBatteries>\s*false\s*</StopIfGoingOnBatteries>') {
        $problems += 'StopIfGoingOnBatteries 不是 false：切到电池会被停掉'
    }
    return $problems
}

# 打印自检报告，结论放 $script:ShapeOk（不 return：return 的值会被调用处的 if() 吃掉，
# 字符串数组在 if 里恒为真，2026-11-26 实测踩过——问题清单一个都没打印却 exit 0）。
function Write-TaskShapeReport {
    param([string]$Name, [AllowNull()][string]$XmlText = $null, [AllowNull()][string]$ExpectedAction = $null)
    $problems = Test-TaskShape -Name $Name -XmlText $XmlText -ExpectedAction $ExpectedAction
    if (@($problems).Count -eq 0) {
        Write-Output ('自检通过：' + $Name + ' 有 LogonTrigger + TimeTrigger(每 ' + [string]$EveryMinutes + ' 分钟) + RestartOnFailure(3 次/1 分钟) + StartWhenAvailable(true) + 电池可用')
        $script:ShapeOk = $true
        return
    }
    $script:ShapeOk = $false
    Write-Output ('自检不通过：' + $Name + ' 缺以下项——')
    foreach ($p in $problems) { Write-Output ('  - ' + $p) }
    Write-Output '处置（重新注册；Register-ScheduledTask 自带 -Force，不用先 schtasks /Delete）：'
    Write-Output ('  ' + $psExe + ' -NoProfile -ExecutionPolicy Bypass -File "' + $ScriptSelf + '" -Execute')
    Write-Output ('  再复核：' + $psExe + ' -NoProfile -ExecutionPolicy Bypass -File "' + $ScriptSelf + '" -Verify')
}

function ConvertTo-XmlText {
    param([string]$s)
    $t = [string]$s
    $t = $t -replace '&', '&amp;'
    $t = $t -replace '<', '&lt;'
    $t = $t -replace '>', '&gt;'
    $t = $t -replace '"', '&quot;'
    return $t
}

# 降级路径：schtasks /SC MINUTE 建不出登录触发器，也带不上 RestartOnFailure。
# 这里生成完整任务 XML（登录触发 + 每 N 分钟重复 + 失败重启 3 次 + 错过补跑），
# 用 schtasks /Create /XML 注册，形状与 Register-ScheduledTask 那条一致。
function New-KeeperTaskXml {
    param([string]$Name, [string]$Exe, [string]$ArgLine)
    $start = (Get-Date).ToString('yyyy-MM-ddTHH:mm:ss')
    $interval = 'PT' + [string]$EveryMinutes + 'M'
    $lines = @(
        '<?xml version="1.0" encoding="UTF-16"?>',
        '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
        '  <RegistrationInfo>',
        ('    <Description>' + (ConvertTo-XmlText ('dot 看门狗：巡检 3065/18789/dot-core/8799/8000/8931/口闸/ds-bot、磁盘与账户探针、账本备份（B.7）')) + '</Description>'),
        '  </RegistrationInfo>',
        '  <Triggers>',
        '    <LogonTrigger>',
        '      <Enabled>true</Enabled>',
        '    </LogonTrigger>',
        '    <TimeTrigger>',
        ('      <StartBoundary>' + $start + '</StartBoundary>'),
        '      <Enabled>true</Enabled>',
        '      <Repetition>',
        ('        <Interval>' + $interval + '</Interval>'),
        '        <StopAtDurationEnd>false</StopAtDurationEnd>',
        '      </Repetition>',
        '    </TimeTrigger>',
        '  </Triggers>',
        '  <Principals>',
        '    <Principal id="Author">',
        '      <LogonType>InteractiveToken</LogonType>',
        '      <RunLevel>LeastPrivilege</RunLevel>',
        '    </Principal>',
        '  </Principals>',
        '  <Settings>',
        '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
        '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
        '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
        '    <AllowHardTerminate>true</AllowHardTerminate>',
        '    <StartWhenAvailable>true</StartWhenAvailable>',
        '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
        '    <IdleSettings>',
        '      <StopOnIdleEnd>false</StopOnIdleEnd>',
        '      <RestartOnIdle>false</RestartOnIdle>',
        '    </IdleSettings>',
        '    <AllowStartOnDemand>true</AllowStartOnDemand>',
        '    <Enabled>true</Enabled>',
        '    <Hidden>false</Hidden>',
        '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
        '    <WakeToRun>false</WakeToRun>',
        '    <ExecutionTimeLimit>PT10M</ExecutionTimeLimit>',
        '    <Priority>7</Priority>',
        '    <RestartOnFailure>',
        '      <Interval>PT1M</Interval>',
        '      <Count>3</Count>',
        '    </RestartOnFailure>',
        '  </Settings>',
        '  <Actions Context="Author">',
        '    <Exec>',
        ('      <Command>' + (ConvertTo-XmlText $Exe) + '</Command>'),
        ('      <Arguments>' + (ConvertTo-XmlText $ArgLine) + '</Arguments>'),
        '    </Exec>',
        '  </Actions>',
        '</Task>'
    )
    return ($lines -join "`r`n")
}

# R2 日报任务：把实际任务的 Action 切到总报 daily-brief.mjs，并更新 Settings。
# 可重复执行；dry-run 只打印将要执行的 node 路径与完整参数，不调用 Set-ScheduledTask。
# 找不到 node.exe 时明确失败，不假装成功。
function Update-DailyReportTask {
    param([bool]$DoIt)

    Write-Host ('日报任务：' + $DailyReportTaskName)
    Write-Host ('要更新的参数：' + $DailyReportFutureArgs)
    Write-Host '要更新的 Settings：StartWhenAvailable=True、RestartCount=3、RestartInterval=PT5M、DisallowStartIfOnBatteries=False、StopIfGoingOnBatteries=False'

    # 先找 node；找不到就回退到默认安装路径。两个都没有就明确失败。
    $nodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
    if ([string]::IsNullOrEmpty($nodeExe)) { $nodeExe = 'C:\Program Files\nodejs\node.exe' }
    if (-not (Test-Path -LiteralPath $nodeExe -PathType Leaf)) {
        Write-Host ('未实际更新：找不到 node.exe（试过 PATH 与 ' + $nodeExe + '）')
        return $false
    }
    $actionArgument = '"' + $DailyReportScript + '" ' + $DailyReportFutureArgs
    Write-Host ('node 路径：' + $nodeExe)
    Write-Host ('Action 参数：' + $actionArgument)

    # 不预先按「是不是管理员」一刀切：用户级任务普通会话也能 Set-ScheduledTask。
    # 只有真失败时才打印需管理员执行的命令，并明确「未实际更新」。
    if (-not $DoIt) {
        Write-Host '未实际更新/注册（dry-run；加 -Execute 才更新；任务不存在时会注册并带 09:00 触发）。'
        return $true
    }

    $taskExists = $true
    try {
        $t = Get-ScheduledTask -TaskName $DailyReportTaskName -ErrorAction Stop
    } catch {
        $taskExists = $false
        Write-Host ('任务不存在，将注册：' + $DailyReportTaskName + '：' + [string]$_.Exception.Message)
    }

    try {
        $action = New-ScheduledTaskAction -Execute $nodeExe -Argument $actionArgument
        # New-ScheduledTaskSettingsSet 生成的是 Task Scheduler 能接受的 PT5M 格式；
        # 直接改 $t.Settings.RestartInterval 会被序列化成 00:05:00 而被 XML 校验拒绝。
        $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 5) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        if ($taskExists) {
            $null = Set-ScheduledTask -TaskName $DailyReportTaskName -Action $action -Settings $settings -ErrorAction Stop
        } else {
            # 任务不存在时 Set-ScheduledTask 只会报「找不到任务」，必须注册（周报用 Register-ScheduledTask -Force 可创建，日报沿用）。
            $trigger = New-ScheduledTaskTrigger -Daily -At '9:00AM'
            $null = Register-ScheduledTask -TaskName $DailyReportTaskName -Action $action -Trigger $trigger -Settings $settings -Description 'dot 日报：每天 09:00 汇总账本与邮件（daily-brief --days 1 --complete-days --save --wechat）' -Force -ErrorAction Stop
        }
    } catch {
        Write-Host ('未实际更新：Set-ScheduledTask 失败：' + [string]$_.Exception.Message)
        Write-Host '  请在管理员 PowerShell 里执行下面命令：'
        Write-Host ('    powershell -NoProfile -ExecutionPolicy Bypass -File "' + $ScriptSelf + '" -DailyReport -Execute')
        Write-Host '    或等价命令：'
        Write-Host '    $s = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 5) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries'
        Write-Host '    $a = New-ScheduledTaskAction -Execute "node.exe 全路径" -Argument "daily-brief.mjs --days 1 --complete-days --save --wechat"'
        Write-Host ('    Set-ScheduledTask -TaskName "' + $DailyReportTaskName + '" -Action $a -Settings $s')
        Write-Host ('    回读验证：Get-ScheduledTask -TaskName "' + $DailyReportTaskName + '" | Format-List TaskName,State')
        return $false
    }

    $check = Get-ScheduledTask -TaskName $DailyReportTaskName -ErrorAction Stop
    $s = $check.Settings
    $settingsOk = ($s.StartWhenAvailable -eq $true) -and ($s.RestartCount -eq 3) -and
          ([string]$s.RestartInterval -eq 'PT5M') -and
          ($s.DisallowStartIfOnBatteries -eq $false) -and ($s.StopIfGoingOnBatteries -eq $false)
    $actualArguments = (($check.Actions | ForEach-Object { [string]$_.Arguments }) -join ' ')
    $actionOk = $actualArguments.Contains('daily-brief.mjs') -and $actualArguments.Contains('--days 1 --complete-days --save') -and $actualArguments.Contains('--wechat')
    if ((-not $settingsOk) -or (-not $actionOk)) {
        Write-Host '未实际更新/回读不一致：Settings 或 Action 与预期不符'
        Write-Host ('  实际 Arguments：' + $actualArguments)
        Write-Host ('  预期 Arguments：' + $actionArgument)
        return $false
    }
    Write-Host ('已实际更新并回读：' + $DailyReportTaskName + '（State=' + [string]$check.State + '，StartWhenAvailable=' + [string]$s.StartWhenAvailable + '，RestartCount=' + [string]$s.RestartCount + '，RestartInterval=' + [string]$s.RestartInterval + '，DisallowStartIfOnBatteries=' + [string]$s.DisallowStartIfOnBatteries + '，StopIfGoingOnBatteries=' + [string]$s.StopIfGoingOnBatteries + '）')
    foreach ($a in $check.Actions) { Write-Host ('  ' + [string]$a.Execute + ' ' + [string]$a.Arguments) }
    return $true
}

# R11：周报任务 dot-weekly-brief。每周一 09:00 跑 daily-brief.mjs --period week --save。
# 注册（-Force 使可重复执行）后回读 Action / 触发器，不符就明确失败。
function Update-WeeklyReportTask {
    param([bool]$DoIt)

    Write-Host ('周报任务：' + $WeeklyReportTaskName)
    Write-Host ('触发：每周一 09:00（' + $WeeklyReportTriggerAt + '）')

    # 先找 node；找不到就回退到默认安装路径。两个都没有就明确失败，不假装成功。
    $node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
    if ([string]::IsNullOrEmpty($node)) { $node = 'C:\Program Files\nodejs\node.exe' }
    if (-not (Test-Path -LiteralPath $node -PathType Leaf)) {
        Write-Host ('未实际注册：找不到 node.exe（试过 PATH 与 ' + $node + '）')
        return $false
    }
    $actionArgument = '"' + $WeeklyReportScript + '" ' + $WeeklyReportArgs
    Write-Host ('node 路径：' + $node)
    Write-Host ('Action 参数：' + $actionArgument)

    if (-not $DoIt) {
        Write-Host '未实际注册（dry-run；加 -Execute 才注册）。'
        return $true
    }

    try {
        $action = New-ScheduledTaskAction -Execute $node -Argument $actionArgument
        $trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday -At $WeeklyReportTriggerAt
        $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 5) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        $null = Register-ScheduledTask -TaskName $WeeklyReportTaskName -Action $action -Trigger $trigger -Settings $settings -Description 'dot 周报：每周一 09:00 汇总账本与邮件（daily-brief --period week）' -Force -ErrorAction Stop
    } catch {
        Write-Host ('未实际注册：Register-ScheduledTask 失败：' + [string]$_.Exception.Message)
        Write-Host '  请在管理员 PowerShell 里执行下面命令（或本脚本 -WeeklyReport -Execute）：'
        Write-Host ('    powershell -NoProfile -ExecutionPolicy Bypass -File "' + $ScriptSelf + '" -WeeklyReport -Execute')
        $tr = '"' + $node + '" ' + $actionArgument
        Write-Host ('    或手动：schtasks /Create /SC WEEKLY /D MON /ST 09:00 /TN "' + $WeeklyReportTaskName + '" /TR "' + $tr + '" /F')
        return $false
    }

    try {
        $check = Get-ScheduledTask -TaskName $WeeklyReportTaskName -ErrorAction Stop
    } catch {
        Write-Host ('未实际注册/回读不一致：找不到任务 ' + $WeeklyReportTaskName + '：' + [string]$_.Exception.Message)
        return $false
    }
    $s = $check.Settings
    $settingsOk = ($s.StartWhenAvailable -eq $true) -and ($s.RestartCount -eq 3) -and
          ([string]$s.RestartInterval -eq 'PT5M') -and
          ($s.DisallowStartIfOnBatteries -eq $false) -and ($s.StopIfGoingOnBatteries -eq $false)
    $actualArguments = (($check.Actions | ForEach-Object { [string]$_.Arguments }) -join ' ')
    $actionOk = $actualArguments.Contains('daily-brief.mjs') -and $actualArguments.Contains('--period week --save') -and $actualArguments.Contains('--wechat')
    # 触发器：每周一 09:00。CIM 回读的 StartBoundary 形如 2026-12-07T09:00:00。
    $triggerOk = $false
    foreach ($t in $check.Triggers) {
        $className = [string]$t.CimClass.CimClassName
        $startText = [string]$t.StartBoundary
        if ($className -match 'Weekly' -and $startText -match 'T09:00:00') {
            # CIM 回读 DaysOfWeek 是位掩码：Sunday=1, Monday=2；有的版本给文字 Monday。
            $days = [string]$t.DaysOfWeek
            if ($days -match 'Monday' -or [int]$days -eq 2) { $triggerOk = $true }
        }
    }
    if ((-not $settingsOk) -or (-not $actionOk) -or (-not $triggerOk)) {
        Write-Host '未实际注册/回读不一致：Settings、Action 或触发器与预期不符'
        Write-Host ('  实际 Arguments：' + $actualArguments)
        Write-Host ('  预期 Arguments：' + $actionArgument)
        Write-Host ('  触发器：' + (($check.Triggers | ForEach-Object { [string]$_.CimClass.CimClassName + ' ' + [string]$_.StartBoundary }) -join '；'))
        return $false
    }
    Write-Host ('已实际注册并回读：' + $WeeklyReportTaskName + '（State=' + [string]$check.State + '）')
    foreach ($a in $check.Actions) { Write-Host ('  ' + [string]$a.Execute + ' ' + [string]$a.Arguments) }
    return $true
}

Write-Output ('dot-keeper 安装  ' + $(if ($doIt) { '[执行模式]' } else { '[dry-run：只打印，不执行]' }))

if ($DailyReport -or $WeeklyReport) {
    # 两个开关可以同时给：以前写成先 DailyReport 就 exit，导致 -DailyReport -WeeklyReport
    # 只改了日报、周报没动还回 0，属于静默漏做。
    $failed = $false
    if ($DailyReport -and -not (Update-DailyReportTask -DoIt $doIt)) { $failed = $true }
    if ($WeeklyReport -and -not (Update-WeeklyReportTask -DoIt $doIt)) { $failed = $true }
    if ($failed) { exit 1 }
    exit 0
}

if ($Verify) {
    Write-Output ('只做自检，不注册：' + $TaskName)
    $shapeXml = $null
    if (-not [string]::IsNullOrEmpty($ShapeXmlFile)) {
        if (-not (Test-Path -LiteralPath $ShapeXmlFile -PathType Leaf)) {
            Write-Output ('自检用的 XML 文件不存在：' + $ShapeXmlFile)
            exit 1
        }
        $shapeXml = [System.IO.File]::ReadAllText((Resolve-Path -LiteralPath $ShapeXmlFile).Path)
    }
    Write-TaskShapeReport -Name $TaskName -XmlText $shapeXml -ExpectedAction $expectedActionPattern
    if ($script:ShapeOk) { exit 0 }
    exit 1
}

if ($Remove) {
    Write-Output ('要做的事：删除计划任务 ' + $TaskName)
    Write-Output ('  schtasks /Delete /TN "' + $TaskName + '" /F')
    if (-not $doIt) {
        Write-Output '未执行（加 -Execute 才删）。'
        exit 0
    }
    & schtasks /Delete /TN $TaskName /F 2>&1 | ForEach-Object { Write-Output $_ }
    if ($LASTEXITCODE -eq 0) { Write-Output '已删除。'; exit 0 }
    Write-Output ('删除失败，退出码 ' + [string]$LASTEXITCODE)
    exit 1
}

if (-not (Test-Path $KeeperPath)) {
    Write-Output ('找不到 keeper.ps1：' + $KeeperPath)
    Write-Output '先把 keeper.ps1 放在 build\tools\ 下，或用 -KeeperPath 指到它。'
    exit 1
}

Write-Output ('计划任务名：' + $TaskName)
Write-Output ('巡检脚本：  ' + $KeeperPath)
Write-Output ('执行命令行：' + $psExe + ' ' + $argLine)
Write-Output ('触发：      用户登录时，并每 ' + [string]$EveryMinutes + ' 分钟重复一次')
Write-Output '设置：      失败最多重启 3 次、间隔 1 分钟；多实例 IgnoreNew；单轮上限 10 分钟；错过补跑'
Write-Output ''

# 不要用「schtasks /Create /SC MINUTE」代替下面这套：它建不出登录触发器，也带不上
# RestartOnFailure 和 StartWhenAvailable。2026-11-25 机器上那个不满足验收的 dot-keeper
# 就是这么来的（XML 里只有 TimeTrigger PT5M）。没有 Register-ScheduledTask 权限时，
# 用下面这条完整 XML 路径，触发器不会丢。
Write-Output '降级写法（没有 ScheduledTasks 模块权限时；仍是登录触发＋每 N 分钟重复，不是 /SC MINUTE）：'
Write-Output ('  schtasks /Create /TN "' + $TaskName + '" /XML "<导出的任务 XML>" /F')
Write-Output '  本脚本 -Execute 时若 Register-ScheduledTask 失败，会自动生成该 XML（带 LogonTrigger /'
Write-Output '  TimeTrigger / RestartOnFailure(3) / StartWhenAvailable=true）并把路径打印出来。'
Write-Output ''

# 注册 Action：优先 wscript + keeper-hidden.vbs（隐藏，不闪控制台）；VBS 不在就回退 powershell 并明确提示。
$registerActionExe = $psExe
$registerActionArg = $argLine
if (Test-Path -LiteralPath $HiddenVbs -PathType Leaf) {
    $registerActionExe = $wscriptExe
    $registerActionArg = '"' + $HiddenVbs + '"'
} else {
    Write-Output ('警告：找不到 ' + $HiddenVbs + '，注册会用可见 powershell（会闪控制台）')
}
$registerScript = @'
$action = New-ScheduledTaskAction -Execute $registerActionExe -Argument $registerActionArg
$trigLogon = New-ScheduledTaskTrigger -AtLogOn
$trigRepeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $EveryMinutes) -RepetitionDuration (New-TimeSpan -Days 3650)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($trigLogon, $trigRepeat) -Settings $settings -Description 'dot 看门狗：巡检 3065/18789/dot-core/8799/8000/8931/口闸/ds-bot、磁盘与账户探针、账本备份（B.7）' -Force
'@

Write-Output 'PowerShell 注册片段（-Execute 时执行的就是这套）：'
Write-Output '----------------------------------------'
Write-Output $registerScript
Write-Output '----------------------------------------'
Write-Output ''

if (-not (Test-Admin)) {
    Write-Output '当前会话不是管理员。注册「登录触发」任务通常需要管理员权限；'
    Write-Output '请在管理员 PowerShell 里跑本脚本 -Execute，或把上面的片段交给有权限的会话执行。'
    Write-Output ''
}

Write-Output '装完必须一起处理的两件事：'
Write-Output '  1) 若 allbot 的 "AllBot Gateway" 计划任务也是登录自启，先停用，避免和 keeper 双起：'
Write-Output '       schtasks /Change /TN "AllBot Gateway" /DISABLE'
Write-Output '  2) 第一次装完后手动跑一轮看输出（dry-run，不动手）：'
Write-Output ('       ' + $psExe + ' -NoProfile -ExecutionPolicy Bypass -File "' + $KeeperPath + '"')
Write-Output ('  卸载：schtasks /Delete /TN "' + $TaskName + '" /F')
Write-Output ''

if (-not $doIt) {
    Write-Output '未执行（这是 dry-run；加 -Execute 才注册计划任务）。'
    exit 0
}

$registered = $false
try {
    $action = New-ScheduledTaskAction -Execute $registerActionExe -Argument $registerActionArg
    $trigLogon = New-ScheduledTaskTrigger -AtLogOn
    $trigRepeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $EveryMinutes) -RepetitionDuration (New-TimeSpan -Days 3650)
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    $desc = 'dot 看门狗：巡检 3065/18789/dot-core/8799/8000/8931/口闸/ds-bot、磁盘与账户探针、账本备份（B.7）'
    $task = Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($trigLogon, $trigRepeat) -Settings $settings -Description $desc -Force -ErrorAction Stop
    Write-Output ('已注册：' + $task.TaskName + '（' + [string]$task.State + '）')
    $registered = $true
} catch {
    Write-Output ('Register-ScheduledTask 失败：' + [string]$_.Exception.Message)
    Write-Output '改用完整 XML 路径（登录触发、失败重启、错过补跑都在 XML 里，不会像 /SC MINUTE 那样丢）：'
    $xmlPath = Join-Path $env:TEMP ($TaskName + '.task.xml')
    try {
        $xmlText = New-KeeperTaskXml -Name $TaskName -Exe $psExe -ArgLine $argLine
        [System.IO.File]::WriteAllText($xmlPath, $xmlText, (New-Object System.Text.UnicodeEncoding($false, $true)))
        Write-Output ('  已写出 XML：' + $xmlPath)
        & schtasks.exe /Create /TN $TaskName /XML $xmlPath /F 2>&1 | ForEach-Object { Write-Output ('  ' + $_) }
        if ($LASTEXITCODE -eq 0) {
            $registered = $true
        } else {
            Write-Output ('  schtasks /Create /XML 失败，退出码 ' + [string]$LASTEXITCODE)
            Write-Output ('  手工执行：schtasks /Create /TN "' + $TaskName + '" /XML "' + $xmlPath + '" /F')
        }
    } catch {
        Write-Output ('  写 XML 或按 XML 注册也失败：' + [string]$_.Exception.Message)
    }
    Write-Output '常见原因：不是管理员、同名任务属于别的用户、组策略禁止登录触发任务。'
}

if (-not $registered) { exit 1 }

Write-Output ''
Write-TaskShapeReport -Name $TaskName
if ($script:ShapeOk) { exit 0 }
exit 1
