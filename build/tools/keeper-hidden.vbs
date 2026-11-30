' Hidden entry for the dot-keeper scheduled task (same trick as
' C:\Users\user\.dsh\tunnel\keep-tunnel.vbs).
' Task Scheduler runs wscript.exe (a GUI process, never a console), and the
' PowerShell console is created hidden from the start - no flicker.
' -WindowStyle Hidden alone flickers: the console window is drawn first and
' hidden afterwards.
' ASCII-only on purpose: the folder name is non-ASCII, resolved at runtime.
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.Run _
  """C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"" -NoProfile -ExecutionPolicy Bypass -File """ & dir & "\keeper.ps1"" -Execute", 0, False
