$ErrorActionPreference = 'Continue'
$env:DOT_BRIDGE_BASE = 'https://relay.sxliuyu.bond/dot'
$env:DOT_BRIDGE_TOKEN_FILE = 'C:\Users\charlie\.allbot\dot\bridge-token'
$env:OPENSKY_ENDPOINT_ID = 'opensky-pc2'
$log = 'C:\ProgramData\opensky-voice\shim.log'
$py = 'C:\ProgramData\opensky-voice\venv\Scripts\python.exe'
while ($true) {
  & $py -I -u -X utf8 'C:\ProgramData\opensky-voice\opensky_brain_bridge.py' *>> $log
  Start-Sleep -Seconds 2
}
