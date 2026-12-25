$ErrorActionPreference = 'Stop'
$user = 'LAPTOP-6QSPAO24\mi'
$exe = 'C:\ProgramData\opensky\Opensky.exe'
if (-not (Test-Path $exe)) { throw "Missing $exe" }
$action = New-ScheduledTaskAction -Execute $exe -Argument '--login'
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName 'charlie-pc2-opensky' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Output 'task registered'
# Desktop shortcut for mi
$desktop = 'C:\Users\mi\Desktop'
if (Test-Path $desktop) {
  $ws = New-Object -ComObject WScript.Shell
  $lnk = $ws.CreateShortcut((Join-Path $desktop 'Opensky.lnk'))
  $lnk.TargetPath = $exe
  $lnk.WorkingDirectory = 'C:\ProgramData\opensky'
  $lnk.Save()
  Write-Output 'shortcut created'
}
# Start immediately
Start-ScheduledTask -TaskName 'charlie-pc2-opensky'
Start-Sleep -Seconds 3
Get-ScheduledTask -TaskName 'charlie-pc2-opensky' | Select-Object TaskName, State | Format-List
Get-Process Opensky -ErrorAction SilentlyContinue | Select-Object Id, SessionId, Path | Format-List
