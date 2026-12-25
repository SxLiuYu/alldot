$ErrorActionPreference = 'Stop'
function New-SystemTask($name, $script) {
  $tr = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$script`""
  & schtasks.exe /Create /TN $name /SC ONSTART /RU SYSTEM /RL HIGHEST /TR $tr /F | Out-Null
  & schtasks.exe /Run /TN $name | Out-Null
  Write-Output "task $name created and started"
}
New-SystemTask 'charlie-pc2-opensky-asr' 'C:\ProgramData\opensky-voice\start-asr.ps1'
New-SystemTask 'charlie-pc2-opensky-shim' 'C:\ProgramData\opensky-voice\start-shim.ps1'
