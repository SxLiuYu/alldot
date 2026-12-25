$ErrorActionPreference = 'Stop'
$user = 'LAPTOP-6QSPAO24\mi'
$exe = 'C:\ProgramData\opensky\Opensky.exe'
Stop-ScheduledTask -TaskName 'charlie-pc2-opensky' -ErrorAction SilentlyContinue
Get-Process Opensky -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 1
$args = '--remote-debugging-port=9333 --use-fake-device-for-media-stream --use-fake-ui-for-media-stream --use-file-for-fake-audio-capture=C:\ProgramData\opensky-voice\opensky-voice.wav'
$action = New-ScheduledTaskAction -Execute $exe -Argument $args
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName 'charlie-pc2-opensky-test' -Action $action -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName 'charlie-pc2-opensky-test'
Start-Sleep -Seconds 8
Get-Process Opensky -ErrorAction SilentlyContinue | Select-Object Id, SessionId | Format-Table
curl.exe -sS -m 5 http://127.0.0.1:9333/json
