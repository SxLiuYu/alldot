# build/installer/verify-merge.ps1 —— MergeAndWriteConfig 的 C# 侧逻辑自检（不跑 GUI）。
#
# 用法：powershell -ExecutionPolicy Bypass -File build/installer/verify-merge.ps1
# 依赖：.NET Framework 4.x 的 csc.exe（与 compile-installer.ps1 相同）。
# 原理：编译 verify-merge.cs，它反射调用 setup.exe 里的私有静态方法
#       MergeAndWriteConfig，验证的就是安装器实际用的那份代码，不是复制品。

$ErrorActionPreference = "Stop"
$ScriptDir = $PSScriptRoot
$SetupExe = Join-Path $ScriptDir "setup.exe"
$SrcFile = Join-Path $ScriptDir "verify-merge.cs"
$OutFile = Join-Path $ScriptDir "verify-merge.exe"

if (-not (Test-Path $SetupExe)) {
    Write-Error "先运行 compile-installer.ps1 产出 setup.exe"
    exit 1
}

$cscPaths = @(
    "${env:WINDIR}\Microsoft.NET\Framework64\v4.0.30319\csc.exe",
    "${env:WINDIR}\Microsoft.NET\Framework\v4.0.30319\csc.exe"
)
$csc = $cscPaths | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $csc) { Write-Error "csc.exe not found (.NET Framework compiler)."; exit 1 }

# 先把 exe 编到 ScriptDir（verify-merge.cs 用 AppDomain.BaseDirectory 找 setup.exe）
$cscArgs = @(
    "/nologo",
    "/target:exe",
    "/out:$OutFile",
    "/reference:System.dll",
    "/reference:System.Web.Extensions.dll",
    "/reference:System.Windows.Forms.dll",
    $SrcFile
)
& $csc @cscArgs
if ($LASTEXITCODE -ne 0) { Write-Error "编译 verify-merge.cs 失败"; exit $LASTEXITCODE }

try {
    Push-Location $ScriptDir
    & $OutFile
    $code = $LASTEXITCODE
} finally {
    Pop-Location
}

# 清理自检产物（保留 setup.exe，它是安装器产物）
Remove-Item -Force $OutFile -ErrorAction SilentlyContinue
Get-ChildItem -Path $ScriptDir -Directory -Filter "verify-merge-tmp-*" |
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

exit $code
