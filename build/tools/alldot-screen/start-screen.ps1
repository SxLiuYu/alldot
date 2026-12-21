$ErrorActionPreference = 'Continue'
$py = 'C:\Users\mi\AppData\Local\Programs\Python\Python39\python.exe'
$log = 'C:\ProgramData\alldot-screen\screen.log'
while ($true) {
  & $py -I -u -X utf8 'C:\ProgramData\alldot-screen\server.py' *>> $log
  Start-Sleep -Seconds 2
}
