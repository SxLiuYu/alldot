# pc2-limb-probe.ps1 -- read-only probe for the PC2 limb (Windows PowerShell 5.1).
#
# Deployed to C:\ProgramData\alldot\limb-probe.ps1 (pre-rename path; PC2 has not
# migrated to the charlie directory yet) and called by dot-core
# (src/reply/computer-query.ts) over the existing `ssh pc2` tunnel:
#   ssh pc2 powershell -NoProfile -File C:\ProgramData\alldot\limb-probe.ps1 status
#
# Only three fixed actions: status | bluetooth | lan. Read-only, no arbitrary
# commands, no file contents, no passwords/SSIDs/command lines. Always prints
# one UTF-8 JSON object and exits 0 (errors are reported as {"ok":false,...}).
param(
    [ValidateSet('status', 'bluetooth', 'lan')]
    [string]$Action = 'status'
)

$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

function Get-BluetoothInfo {
    $paired = @()
    $reg = 'HKLM:\SYSTEM\CurrentControlSet\Services\BTHPORT\Parameters\Devices'
    if (Test-Path $reg) {
        $paired = @(Get-ChildItem $reg -ErrorAction SilentlyContinue | ForEach-Object {
            $v = (Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue).Name
            if ($v -is [byte[]]) {
                [Text.Encoding]::UTF8.GetString($v).Trim([char]0)
            } elseif ($v) {
                ([string]$v).Trim([char]0)
            }
        } | Where-Object { $_ } | Select-Object -Unique)
    }
    $svc = Get-Service bthserv -ErrorAction SilentlyContinue
    $svcState = 'Missing'
    if ($svc) { $svcState = [string]$svc.Status }
    $radios = @()
    if (Get-Command Get-PnpDevice -ErrorAction SilentlyContinue) {
        $radios = @(Get-PnpDevice -Class Bluetooth -ErrorAction SilentlyContinue |
            Where-Object { $_.FriendlyName -match 'Radio|Adapter' } |
            Select-Object -ExpandProperty FriendlyName -Unique)
    }
    return @{
        service = $svcState
        radios  = @($radios)
        paired  = @($paired)
    }
}

function Get-LanInfo {
    $ifaces = @()
    try {
        $ifaces = @([System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() |
            Where-Object { $_.OperationalStatus -eq 'Up' -and $_.NetworkInterfaceType -ne 'Loopback' } | ForEach-Object {
                $ifName = $_.Name
                $_.GetIPProperties().UnicastAddresses |
                    Where-Object { $_.Address.AddressFamily -eq 'InterNetwork' -and $_.Address.IPAddressToString -notlike '127.*' } | ForEach-Object {
                        @{
                            name    = $ifName
                            ipv4    = $_.Address.IPAddressToString
                            netmask = $_.IPv4Mask.IPAddressToString
                        }
                    }
            })
    } catch {
        $ifaces = @()
    }
    $neighbors = @()
    if (Get-Command Get-NetNeighbor -ErrorAction SilentlyContinue) {
        try {
            $neighbors = @(Get-NetNeighbor -AddressFamily IPv4 -ErrorAction SilentlyContinue |
                Where-Object {
                    $_.LinkLayerAddress -and $_.LinkLayerAddress -ne '' -and
                    $_.LinkLayerAddress -notmatch '^(00-){5}00$' -and
                    $_.LinkLayerAddress -notmatch '^(ff-){5}ff$' -and
                    $_.State -ne 'Unreachable' -and $_.State -ne 'Incomplete' -and
                    $_.IPAddress -notlike '224.*' -and $_.IPAddress -notlike '239.*' -and
                    $_.IPAddress -notlike '255.*'
                } | ForEach-Object {
                    @{
                        ip    = [string]$_.IPAddress
                        mac   = ([string]$_.LinkLayerAddress).ToLower()
                        state = [string]$_.State
                    }
                } | Select-Object -First 200)
        } catch {
            $neighbors = @()
        }
    }
    if (@($neighbors).Count -eq 0) {
        try {
            $arp = & arp -a 2>$null
            foreach ($line in @($arp)) {
                if ($line -match '^\s*(\d+\.\d+\.\d+\.\d+)\s+([0-9a-fA-F-]{11,17})\s+(\S+)') {
                    $mac = $Matches[2].ToLower()
                    if ($mac -match '^(00-){5}00$' -or $mac -match '^(ff-){5}ff$') { continue }
                    if ($Matches[1] -like '224.*' -or $Matches[1] -like '239.*' -or $Matches[1] -like '255.*') { continue }
                    $neighbors += @{
                        ip    = $Matches[1]
                        mac   = $mac
                        state = $Matches[3]
                    }
                }
            }
        } catch {
            $neighbors = @()
        }
    }
    return @{
        interfaces = @($ifaces)
        neighbors  = @($neighbors)
    }
}

$result = $null
try {
    if ($Action -eq 'bluetooth') {
        $bt = Get-BluetoothInfo
        $result = @{
            ok      = $true
            action  = 'bluetooth'
            service = $bt.service
            radios  = @($bt.radios)
            paired  = @($bt.paired)
        }
    } elseif ($Action -eq 'lan') {
        $lan = Get-LanInfo
        $result = @{
            ok         = $true
            action     = 'lan'
            interfaces = @($lan.interfaces)
            neighbors  = @($lan.neighbors)
        }
    } else {
        $os = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
        $uptimeSec = 0
        $memTotalMb = $null
        $memFreeMb = $null
        $osName = 'Windows'
        if ($os) {
            if ($os.LastBootUpTime) {
                $uptimeSec = [int]((Get-Date) - $os.LastBootUpTime).TotalSeconds
            }
            $memTotalMb = [math]::Round($os.TotalVisibleMemorySize / 1024, 1)
            $memFreeMb = [math]::Round($os.FreePhysicalMemory / 1024, 1)
            $osName = ([string]$os.Caption).Trim() + ' ' + [string]$os.Version
        }
        $disks = @()
        try {
            $disks = @([System.IO.DriveInfo]::GetDrives() |
                Where-Object { $_.IsReady -and $_.DriveType -eq 'Fixed' } | ForEach-Object {
                    @{
                        drive    = $_.Name.TrimEnd('\')
                        total_gb = [math]::Round($_.TotalSize / 1GB, 1)
                        free_gb  = [math]::Round($_.AvailableFreeSpace / 1GB, 1)
                    }
                })
        } catch {
            $disks = @()
        }
        $ipv4 = @()
        try {
            $ipv4 = @([System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() |
                Where-Object { $_.OperationalStatus -eq 'Up' -and $_.NetworkInterfaceType -ne 'Loopback' } | ForEach-Object {
                    $ifName = $_.Name
                    $_.GetIPProperties().UnicastAddresses |
                        Where-Object { $_.Address.AddressFamily -eq 'InterNetwork' -and $_.Address.IPAddressToString -notlike '127.*' } | ForEach-Object {
                            "$ifName $($_.Address.IPAddressToString)"
                        }
                } | Select-Object -Unique)
        } catch {
            $ipv4 = @()
        }
        $openPorts = $null
        try {
            $openPorts = @([System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() |
                ForEach-Object { $_.Port } | Select-Object -Unique)
        } catch {
            $openPorts = $null
        }
        $wanted = @('node.exe', 'python.exe', 'pythonw.exe', 'ffmpeg.exe', 'explorer.exe')
        $procs = @()
        try {
            $procs = @(Get-Process -ErrorAction SilentlyContinue |
                ForEach-Object { $_.ProcessName.ToLower() + '.exe' } |
                Where-Object { $wanted -contains $_ } | Select-Object -Unique)
        } catch {
            $procs = @()
        }
        $bt = Get-BluetoothInfo
        $result = @{
            ok                = $true
            action            = 'status'
            host              = $env:COMPUTERNAME
            os                = $osName
            uptime_sec        = $uptimeSec
            mem_total_mb      = $memTotalMb
            mem_free_mb       = $memFreeMb
            disks             = @($disks)
            ipv4              = @($ipv4)
            open_ports        = $openPorts
            processes_present = @($procs)
            bluetooth         = @{
                service = $bt.service
                radios  = @($bt.radios)
                paired  = @($bt.paired)
            }
        }
    }
} catch {
    $result = @{ ok = $false; error = $_.Exception.Message }
}

if ($null -eq $result) {
    $result = @{ ok = $false; error = 'no_result' }
}

try {
    $json = $result | ConvertTo-Json -Compress -Depth 6
} catch {
    $json = '{"ok":false,"error":"json_failed"}'
}
[Console]::Out.WriteLine($json)
exit 0
