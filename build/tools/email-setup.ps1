param(
  [string]$ConfigPath = (Join-Path $env:USERPROFILE '.allbot\dot\email.json')
)

$ErrorActionPreference = 'Stop'

function Read-SecretText([string]$Prompt) {
  $secure = Read-Host -AsSecureString $Prompt
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try {
    [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
}

function Set-PrivateFileAcl([string]$Path) {
  try {
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $grant = "${identity}:F"
    $output = & icacls.exe @($Path, '/inheritance:r', '/grant:r', $grant) 2>&1
    if ($LASTEXITCODE -ne 0) {
      throw (($output | Out-String).Trim())
    }
  } catch {
    Write-Warning "配置文件已写入，但收紧文件权限失败：$($_.Exception.Message)"
  }
}

function ConvertTo-Hashtable($Value) {
  if ($null -eq $Value) { return $null }
  if ($Value -is [System.Management.Automation.PSCustomObject]) {
    $map = [ordered]@{}
    foreach ($prop in $Value.PSObject.Properties) {
      $map[$prop.Name] = ConvertTo-Hashtable $prop.Value
    }
    return $map
  }
  if ($Value -is [System.Collections.IEnumerable] -and $Value -isnot [string]) {
    $items = @()
    foreach ($item in $Value) { $items += ,(ConvertTo-Hashtable $item) }
    return ,$items
  }
  return $Value
}

function Get-ProviderKey([string]$HostName) {
  $h = $HostName.ToLowerInvariant()
  if ($h.EndsWith('.163.com')) { return '163' }
  if ($h.EndsWith('.126.com')) { return '126' }
  if ($h -eq 'imap.qq.com') { return 'qq' }
  if ($h -eq 'imap.exmail.qq.com') { return 'exmail' }
  if ($h -eq 'imap.gmail.com') { return 'gmail' }
  return 'custom'
}

function Ensure-ConfigShape($Config) {
  if (-not $Config.Contains('accounts') -or $Config['accounts'] -isnot [System.Collections.IDictionary]) {
    $Config['accounts'] = [ordered]@{}
  }
  if (-not $Config.Contains('default')) { $Config['default'] = '' }

  # 旧版单账号配置：把顶层 imap/smtp 迁成 accounts 里的一个账号。
  if ($Config['accounts'].Count -eq 0 -and ($Config.Contains('imap') -or $Config.Contains('smtp'))) {
    $imap = $Config['imap']
    $smtp = $Config['smtp']
    $address = ''
    if ($smtp -is [System.Collections.IDictionary]) { $address = [string]$smtp['from'] }
    if ([string]::IsNullOrWhiteSpace($address) -and $imap -is [System.Collections.IDictionary]) {
      $address = [string]$imap['user']
    }
    if ([string]::IsNullOrWhiteSpace($address)) { $address = 'default' }
    $hostName = ''
    if ($imap -is [System.Collections.IDictionary]) { $hostName = [string]$imap['host'] }
    $Config['accounts'][$address] = [ordered]@{
      provider = Get-ProviderKey $hostName
      label = '默认邮箱'
      imap = $imap
      smtp = $smtp
    }
    $Config['default'] = $address
    $Config.Remove('imap')
    $Config.Remove('smtp')
  }
}

function Save-Config($Config) {
  $configDir = Split-Path -Parent $ConfigPath
  if (-not (Test-Path -LiteralPath $configDir)) {
    New-Item -ItemType Directory -Path $configDir -Force | Out-Null
  }
  $json = $Config | ConvertTo-Json -Depth 10
  [IO.File]::WriteAllText($ConfigPath, $json + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
  Set-PrivateFileAcl $ConfigPath
}

function Show-Accounts($Config) {
  $accounts = $Config['accounts']
  Write-Host ''
  if ($accounts.Count -eq 0) {
    Write-Host '还没有配置邮箱账号。' -ForegroundColor Yellow
    return
  }
  Write-Host '已配置的邮箱：' -ForegroundColor Cyan
  foreach ($id in $accounts.Keys) {
    $account = $accounts[$id]
    $label = [string]$account['label']
    $mark = ''
    if ($id -eq [string]$Config['default']) { $mark = '  [默认]' }
    Write-Host ("  {0}  {1}{2}" -f $id, $label, $mark)
  }
}

function Test-Account($Config, [string]$AccountId) {
  $helper = Join-Path $PSScriptRoot 'email.py'
  if (-not (Test-Path -LiteralPath $helper)) {
    throw "找不到邮箱读取脚本：$helper"
  }
  Write-Host ''
  Write-Host "正在连接 $AccountId 的收件箱，只读取最近 1 封，不会标记已读..." -ForegroundColor Cyan
  $args = @('-I', $helper, '--config', $ConfigPath)
  if (-not [string]::IsNullOrWhiteSpace($AccountId)) {
    $args += @('--account', $AccountId)
  }
  $args += @('list', '--limit', '1')
  $result = & python @args 2>&1
  $result | ForEach-Object { Write-Host $_ }
  $resultText = ($result | Out-String)
  if ($resultText -match '"ok"\s*:\s*true') {
    Write-Host '连接成功。' -ForegroundColor Green
    return $true
  }
  Write-Host '连接没有通过。检查授权码、IMAP 是否开启、服务器地址与端口。' -ForegroundColor Yellow
  return $false
}

$config = [ordered]@{ default = ''; accounts = [ordered]@{} }
if (Test-Path -LiteralPath $ConfigPath) {
  try {
    $raw = Get-Content -Raw -Encoding UTF8 -LiteralPath $ConfigPath | ConvertFrom-Json
    $loaded = ConvertTo-Hashtable $raw
    if ($loaded -is [System.Collections.IDictionary]) { $config = $loaded }
  } catch {
    Write-Warning "现有配置读不了，将从空配置开始：$($_.Exception.Message)"
  }
}
Ensure-ConfigShape $config

Write-Host ''
Write-Host 'Charlie 多邮箱接入向导' -ForegroundColor Cyan
Write-Host '授权码不是网页登录密码。每个账号单独保存，可设置一个默认账号。'

while ($true) {
  Show-Accounts $config
  Write-Host ''
  Write-Host '[1] 添加或更新邮箱账号'
  Write-Host '[2] 设置默认账号'
  Write-Host '[3] 测试账号连接'
  Write-Host '[0] 退出'
  $choice = (Read-Host '选择 [0-3]').Trim()

  if ($choice -eq '0') { break }

  if ($choice -eq '2') {
    if ($config['accounts'].Count -eq 0) {
      Write-Host '还没有账号，先添加一个。' -ForegroundColor Yellow
      continue
    }
    $id = (Read-Host '要设为默认的账号（直接填上面的邮箱地址）').Trim()
    if (-not $config['accounts'].Contains($id)) {
      Write-Host "没有这个账号：$id" -ForegroundColor Yellow
      continue
    }
    $config['default'] = $id
    Save-Config $config
    Write-Host "默认账号已设为 $id" -ForegroundColor Green
    continue
  }

  if ($choice -eq '3') {
    if ($config['accounts'].Count -eq 0) {
      Write-Host '还没有账号，先添加一个。' -ForegroundColor Yellow
      continue
    }
    $id = (Read-Host "测试哪个账号（留空测默认账号 $($config['default'])）").Trim()
    if ([string]::IsNullOrWhiteSpace($id)) { $id = [string]$config['default'] }
    if (-not $config['accounts'].Contains($id)) {
      Write-Host "没有这个账号：$id" -ForegroundColor Yellow
      continue
    }
    Save-Config $config
    Test-Account $config $id | Out-Null
    continue
  }

  if ($choice -ne '1') {
    Write-Host '没有这个选项。' -ForegroundColor Yellow
    continue
  }

  Write-Host ''
  Write-Host '[1] QQ 邮箱        imap.qq.com'
  Write-Host '[2] 163 邮箱       imap.163.com'
  Write-Host '[3] 126 邮箱       imap.126.com'
  Write-Host '[4] 腾讯企业邮箱   imap.exmail.qq.com'
  Write-Host '[5] Gmail          imap.gmail.com（需要应用专用密码）'
  Write-Host '[6] 自定义 IMAP/SMTP'
  Write-Host ''
  $type = (Read-Host '选择邮箱类型 [1-6]').Trim()
  switch ($type) {
    '1' { $provider = 'qq'; $providerLabel = 'QQ 邮箱'; $imapHost = 'imap.qq.com'; $imapPort = 993; $smtpHost = 'smtp.qq.com'; $smtpPort = 465; $imapSsl = $true; $smtpMode = 'ssl'; $smtpTlsInsecure = $false; $smtpSecLevel = $null }
    '2' { $provider = '163'; $providerLabel = '163 邮箱'; $imapHost = 'imap.163.com'; $imapPort = 993; $smtpHost = 'smtp.163.com'; $smtpPort = 465; $imapSsl = $true; $smtpMode = 'ssl'; $smtpTlsInsecure = $false; $smtpSecLevel = $null }
    '3' { $provider = '126'; $providerLabel = '126 邮箱'; $imapHost = 'imap.126.com'; $imapPort = 993; $smtpHost = 'smtp.126.com'; $smtpPort = 465; $imapSsl = $true; $smtpMode = 'ssl'; $smtpTlsInsecure = $false; $smtpSecLevel = $null }
    '4' { $provider = 'exmail'; $providerLabel = '腾讯企业邮箱'; $imapHost = 'imap.exmail.qq.com'; $imapPort = 993; $smtpHost = 'smtp.exmail.qq.com'; $smtpPort = 465; $imapSsl = $true; $smtpMode = 'ssl'; $smtpTlsInsecure = $false; $smtpSecLevel = $null }
    '5' { $provider = 'gmail'; $providerLabel = 'Gmail'; $imapHost = 'imap.gmail.com'; $imapPort = 993; $smtpHost = 'smtp.gmail.com'; $smtpPort = 465; $imapSsl = $true; $smtpMode = 'ssl'; $smtpTlsInsecure = $false; $smtpSecLevel = $null }
    '6' {
      $providerLabel = '自定义邮箱'
      $imapHost = (Read-Host 'IMAP 服务器，例如 imap.example.com').Trim()
      $imapPort = 143
      $portText = (Read-Host 'IMAP 端口 [143]').Trim()
      if ($portText -ne '') { $imapPort = [int]$portText }
      $imapSslAnswer = (Read-Host 'IMAP 是否使用 SSL（143 端口选 N，993 端口选 Y）[y/N]').Trim()
      $imapSsl = $imapSslAnswer -match '^[yY]'

      $smtpHost = (Read-Host 'SMTP 服务器，例如 smtp.example.com').Trim()
      $smtpPort = 25
      $smtpPortText = (Read-Host 'SMTP 端口 [25]').Trim()
      if ($smtpPortText -ne '') { $smtpPort = [int]$smtpPortText }
      $smtpModeText = (Read-Host 'SMTP 连接方式 [1=SSL 2=STARTTLS 3=明文] [2]').Trim()
      if ([string]::IsNullOrWhiteSpace($smtpModeText)) { $smtpModeText = '2' }
      switch ($smtpModeText) {
        '1' { $smtpMode = 'ssl' }
        '2' { $smtpMode = 'starttls' }
        '3' { $smtpMode = 'plain' }
        default { $smtpMode = 'starttls' }
      }
      $smtpTlsInsecure = $false
      $smtpSecLevel = $null
      if ($smtpMode -eq 'starttls') {
        $certAnswer = (Read-Host 'SMTP 证书校验能通过吗？自签/弱证书选 N [Y/n]').Trim()
        $smtpTlsInsecure = $certAnswer -match '^[nN]'
        if ($smtpTlsInsecure) {
          $levelText = (Read-Host 'TLS 安全级别，老服务器可填 0；正常填 2 [2]').Trim()
          if ([string]::IsNullOrWhiteSpace($levelText)) { $levelText = '2' }
          $smtpSecLevel = [int]$levelText
        }
      }
      $provider = (Read-Host '账号简称，用于选择邮箱，例如 company [custom]').Trim()
      if ([string]::IsNullOrWhiteSpace($provider)) { $provider = 'custom' }
    }
    default { Write-Host '没有选择有效的邮箱类型。' -ForegroundColor Yellow; continue }
  }

  $email = (Read-Host '邮箱地址').Trim()
  if ($email -notmatch '^[^@\s]+@[^@\s]+\.[^@\s]+$') {
    Write-Host '邮箱地址格式不对。' -ForegroundColor Yellow
    continue
  }
  if ($config['accounts'].Contains($email)) {
    $overwrite = (Read-Host '这个账号已存在，覆盖原配置？[y/N]').Trim()
    if ($overwrite -notmatch '^[yY]') { continue }
  }

  $authCode = Read-SecretText 'IMAP/SMTP 授权码（输入时不显示）'
  if ([string]::IsNullOrWhiteSpace($authCode)) {
    Write-Host '授权码不能为空。' -ForegroundColor Yellow
    continue
  }

  $smtpUser = (Read-Host "发信账号 [$email]").Trim()
  if ([string]::IsNullOrWhiteSpace($smtpUser)) { $smtpUser = $email }

  $label = (Read-Host "账号标签 [$providerLabel]").Trim()
  if ([string]::IsNullOrWhiteSpace($label)) { $label = $providerLabel }

  $smtpConfig = [ordered]@{
    host = $smtpHost
    port = $smtpPort
    ssl = ($smtpMode -eq 'ssl')
    user = $smtpUser
    password = $authCode
    from = $email
    timeout = 20
    allow_recipients = @()
  }
  if ($smtpMode -eq 'starttls') {
    $smtpConfig['starttls'] = $true
    if ($smtpTlsInsecure) { $smtpConfig['tls_insecure'] = $true }
    if ($null -ne $smtpSecLevel) { $smtpConfig['tls_seclevel'] = $smtpSecLevel }
  }

  $account = [ordered]@{
    provider = $provider
    label = $label
    imap = [ordered]@{
      host = $imapHost
      port = $imapPort
      ssl = $imapSsl
      user = $email
      password = $authCode
      folder = 'INBOX'
      timeout = 20
    }
    smtp = $smtpConfig
  }

  $config['accounts'][$email] = $account
  if ([string]::IsNullOrWhiteSpace([string]$config['default'])) {
    $config['default'] = $email
  } else {
    $makeDefault = (Read-Host '把这个账号设为默认账号？[y/N]').Trim()
    if ($makeDefault -match '^[yY]') { $config['default'] = $email }
  }
  Save-Config $config
  Write-Host ''
  Write-Host "已保存：$ConfigPath" -ForegroundColor Green
  Write-Host "账号：$email（$label）"

  $doTest = (Read-Host '现在连接测试这个账号？[Y/n]').Trim()
  if ($doTest -notmatch '^[nN]') {
    Test-Account $config $email | Out-Null
  }
}

Write-Host ''
Write-Host '向导已退出。' -ForegroundColor Cyan
