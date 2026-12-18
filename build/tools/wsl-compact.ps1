# wsl-compact.ps1 -- offline compact of the WSL vhdx. Needs Administrator.
# Log: C:\Users\user\.allbot\dot\state\wsl-compact.log
#
# Lessons (2026-12-09):
# 1) diskpart compact refuses a sparse vhdx. `wsl --manage --set-sparse false`
#    silently does nothing on 3.0.1, so clear the flag with `fsutil sparse setflag <file> 0`.
# 2) WSL does not shut down while lightpanda MCP runs inside it and while
#    tunnel-keepalive keeps relaunching the distro. Kill both first; vmmem then exits in ~5s.
# Keep this file ASCII-only: powershell.exe reads BOM-less .ps1 as ANSI (GBK here),
# and a mangled comment can break parsing (seen 2026-12-09 09:07, script died silently).
$ErrorActionPreference = 'Continue'
$log = Join-Path $env:USERPROFILE '.allbot\dot\state\wsl-compact.log'
$vhdx = 'C:\WSL\Ubuntu-24.04\ext4.vhdx'
$distro = 'Ubuntu-24.04'

function W([string]$m) {
  $dir = Split-Path $log
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  Add-Content -Path $log -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $m) -Encoding UTF8
}

W ('--- start size=' + (Get-Item $vhdx).Length)

# Round 2 (2026-12-09 09:12): the first compact only freed 6.9G because ext4 free
# space was never trimmed to the host. Zero-fill the free space inside the distro
# first, then compact: diskpart drops zero blocks as well as unallocated ones.
# Writes land in already-allocated vhdx blocks, so host free space is not consumed.
W 'zero-fill free space inside WSL (a few minutes)'
$zf = (wsl.exe -d $distro -u root -- bash -lc "dd if=/dev/zero of=/zero.fill bs=1M status=none; sync; rm -f /zero.fill; sync; echo zero-done" 2>&1) -join ' '
W ('zero-fill: ' + $zf)

schtasks /change /tn "\WSL-KeepAlive" /disable 2>&1 | Out-Null
foreach ($p in (Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'tunnel-keepalive' })) {
  W ('kill tunnel pid=' + $p.ProcessId)
  Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}
foreach ($p in (Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'wsl\.exe -d Ubuntu' })) {
  W ('kill wsl holder pid=' + $p.ProcessId)
  Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}
wsl.exe --shutdown 2>&1 | Out-Null
$gone = $false
for ($i = 0; $i -lt 24; $i++) {
  Start-Sleep -Seconds 5
  if (-not (Get-Process vmmem -ErrorAction SilentlyContinue)) { $gone = $true; break }
}
W ('vmmem gone=' + $gone)

if ($gone) {
  $o = (fsutil sparse setflag $vhdx 0 2>&1) -join ' '
  W ('fsutil setflag 0 exit=' + $LASTEXITCODE + ' out=' + $o)
  W ('flag now: ' + ((fsutil sparse queryflag $vhdx 2>&1) -join ' '))

  $script = @(
    ('select vdisk file="' + $vhdx + '"'),
    'attach vdisk readonly',
    'compact vdisk',
    'detach vdisk',
    'exit'
  ) -join "`r`n"
  $out = ($script | diskpart 2>&1) -join ' '
  W ('diskpart: ' + $out)
  W ('after compact size=' + (Get-Item $vhdx).Length)

  $r = (wsl.exe --manage $distro --set-sparse true --allow-unsafe 2>&1) -join ' '
  W ('set-sparse true: ' + $r)
}

schtasks /change /tn "\WSL-KeepAlive" /enable 2>&1 | Out-Null
wsl.exe -d $distro -u root -- true 2>&1 | Out-Null
Start-Sleep -Seconds 10
W ('containers: ' + (((wsl.exe -d $distro -u root -- docker ps --format "{{.Names}}={{.Status}}" 2>&1) -join ' | ')))

W 'tunnel-keepalive killed by this script; host restarts it after done'
W '--- done'
