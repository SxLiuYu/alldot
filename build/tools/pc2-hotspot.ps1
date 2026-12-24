# pc2-hotspot.ps1 —— PC2 移动热点（Wi-Fi Direct 软 AP）
#
# 用途：让家里的设备（天猫精灵等）连到 PC2 自己开的热点，从而由 PC2 决定它们走哪条网络、
# 用哪个 DNS（配合 wifi_watch 的 dns_logger 只能看到域名与 SNI 元数据，不解密内容）。
#
# 用法：
#   -Check     只读：报告热点能力、当前状态、SSID（密码不回显）
#   -Probe     只读：打印 WinRT 方法签名解析结果，排错用
#   -On        打开热点（需要管理员）
#   -Off       关闭热点
#   -Ssid X -Key Y  打开时指定 SSID 与密码（默认读环境变量 PC2_HOTSPOT_SSID / PC2_HOTSPOT_KEY）
#
# 风险：单块无线网卡同时连 WiFi 与开热点会掉速；部分驱动开热点会让 WLAN 短暂断开，
# 断开期间 PC2 上的远程连接也会断。建议有人在现场时再开。
#
# 背景（2026-12-21 实测）：Realtek 8822CE 的「支持的承载网络」为否，
# netsh wlan start hostednetwork 走不通，只能用 WinRT 的 NetworkOperatorTetheringManager。
# PowerShell 5.1 认不出裸 WinRT 类型名（TetheringOperationResult 之类），
# 结果类型从方法签名或已知投影名拿，不硬猜。

param(
  [switch]$Check,
  [switch]$Probe,
  [switch]$On,
  [switch]$Off,
  [string]$Ssid = $env:PC2_HOTSPOT_SSID,
  [string]$Key = $env:PC2_HOTSPOT_KEY
)

$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Runtime.WindowsRuntime

$TM_TYPE = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime]
# 启动/停止返回 IAsyncOperation<NetworkOperatorTetheringOperationResult>（名字已实测）
$RESULT_TYPE = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringOperationResult,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime]

function Get-Manager {
  $ni = [Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime]
  $profile = $ni::GetInternetConnectionProfile()
  if ($null -eq $profile) { throw "PC2 没有可用上网连接，热点无法共享网络" }
  return $TM_TYPE::CreateFromConnectionProfile($profile)
}

function Await($op, $resultType) {
  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq "AsTask" -and $_.IsGenericMethodDefinition -and
      $_.GetGenericArguments().Count -eq 1 -and
      $_.GetParameters().Count -eq 1 -and
      $_.GetParameters()[0].ParameterType.IsGenericType -and
      $_.GetParameters()[0].ParameterType.GetGenericTypeDefinition().FullName -eq 'Windows.Foundation.IAsyncOperation`1'
    })[0]
  $task = $asTask.MakeGenericMethod($resultType).Invoke($null, @($op))
  $task.Wait(-1) | Out-Null
  return $task.Result
}

function AwaitAction($op) {
  # ConfigureAccessPointAsync 返回 IAsyncAction（无返回值），走另一条 AsTask 重载
  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq "AsTask" -and -not $_.IsGenericMethod -and
      $_.GetParameters().Count -eq 1 -and
      $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
    })[0]
  $task = $asTask.Invoke($null, @($op))
  $task.Wait(-1) | Out-Null
}

function Show-State($mgr) {
  $cfg = $mgr.GetCurrentAccessPointConfiguration()
  "能力: " + $mgr.TetheringCapability
  "状态: " + $mgr.TetheringOperationalState
  "SSID: " + $cfg.Ssid
  "已连设备数: " + $mgr.ClientCount
}

$mgr = Get-Manager

if ($Probe) {
  "对象: " + $mgr.GetType().FullName
  foreach ($name in @("ConfigureAccessPointAsync", "StartTetheringAsync", "StopTetheringAsync")) {
    $m = $TM_TYPE.GetMethod($name)
    if ($null -eq $m) { $name + " -> 未找到（GetMethod 返回 null）"; continue }
    $name + " -> " + $m.ReturnType.ToString()
  }
  "RESULT_TYPE: " + $RESULT_TYPE.FullName
  exit 0
}

if ($Check) {
  Show-State $mgr
  exit 0
}

if ($On) {
  if ([string]::IsNullOrWhiteSpace($Ssid) -or [string]::IsNullOrWhiteSpace($Key)) {
    throw "缺少 SSID/密码：用 -Ssid/-Key，或设 PC2_HOTSPOT_SSID / PC2_HOTSPOT_KEY"
  }
  if ($Key.Length -lt 8) { throw "热点密码至少 8 位（WPA2 要求）" }

  $apType = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringAccessPointConfiguration,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime]
  $cfg = $apType::new()
  $cfg.Ssid = $Ssid
  $cfg.Passphrase = $Key
  $confM = $TM_TYPE.GetMethod("ConfigureAccessPointAsync")
  if ($null -eq $confM) {
    "配置: 跳过（ConfigureAccessPointAsync 签名取不到，沿用现有 SSID/密码）"
  } else {
    AwaitAction ($mgr.ConfigureAccessPointAsync($cfg))
    "配置结果: 已下发 SSID=" + $Ssid
  }

  $r2 = Await ($mgr.StartTetheringAsync()) $RESULT_TYPE
  "启动结果: " + $r2.Status
  Show-State $mgr
  exit 0
}

if ($Off) {
  $r = Await ($mgr.StopTetheringAsync()) $RESULT_TYPE
  "停止结果: " + $r.Status
  Show-State $mgr
  exit 0
}

"用法: -Check | -Probe | -On -Ssid X -Key Y | -Off"
