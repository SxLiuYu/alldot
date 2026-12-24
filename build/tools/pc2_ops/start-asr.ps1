$ErrorActionPreference = 'Continue'
$env:SENSE_VOICE_DIR = 'C:\ProgramData\opensky-voice\sense-voice'
$log = 'C:\ProgramData\opensky-voice\asr.log'
Set-Location 'C:\ProgramData\opensky-voice'
$py = 'C:\ProgramData\opensky-voice\venv\Scripts\python.exe'
while ($true) {
  & $py -I -u -X utf8 -m uvicorn server:app --host 127.0.0.1 --port 8178 --log-level warning *>> $log
  Start-Sleep -Seconds 2
}
