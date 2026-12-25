$ErrorActionPreference = 'Stop'
Stop-ScheduledTask -TaskName 'charlie-pc2-opensky' -ErrorAction SilentlyContinue
Get-Process Opensky -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 1
$asar = 'C:\ProgramData\opensky\resources\app.asar'
$new = $asar + '.new'
if (Test-Path $new) {
  Copy-Item $asar ($asar + '.bak-20261219-1235') -Force
  Move-Item $new $asar -Force
  Write-Output 'asar replaced'
}
Start-ScheduledTask -TaskName 'charlie-pc2-opensky'
# restart shim task
Stop-ScheduledTask -TaskName 'charlie-pc2-opensky-shim' -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'opensky_brain_bridge' -and $_.Name -match 'python' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 1
Start-ScheduledTask -TaskName 'charlie-pc2-opensky-shim'
Start-Sleep -Seconds 3
curl.exe -sS -m 5 http://127.0.0.1:18802/health
Write-Output ''
Get-ScheduledTask -TaskName 'charlie-pc2-opensky*' | Select-Object TaskName,State | Format-Table -AutoSize
