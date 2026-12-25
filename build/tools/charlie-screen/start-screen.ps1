$ErrorActionPreference = 'Continue'
$py = 'C:\Users\mi\AppData\Local\Programs\Python\Python39\python.exe'
# PC2 still deploys under the pre-rename alldot-screen directory.
$log = 'C:\ProgramData\alldot-screen\screen.log'
while ($true) {
  & $py -I -u -X utf8 'C:\ProgramData\alldot-screen\server.py' *>> $log
  Start-Sleep -Seconds 2
}
