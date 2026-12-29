# ===============================================================================================
# Arolia Windows 打包发布脚本 (Package_Windows.ps1)
# ===============================================================================================
# 职责：构建 Tauri 2 x64 / ARM64 Release 版本，分别输出独立 Arolia.exe 与 NSIS 安装程序。
# 边界：仅负责 Windows 打包流程；主图标来自 src-tauri/icons/icon.ico，Markdown 文档图标由 src-tauri/build.rs 嵌入并经 scripts/Windows_Installer_Hooks.nsh 在 NSIS 安装时注册。

<#
.SYNOPSIS
构建 Arolia 的 Windows 独立程序与 NSIS 安装程序。

.DESCRIPTION
默认按当前 Windows 本机架构构建，并直接复用 src-tauri/target/release/。
产物写入 src-tauri/target/bundle/Windows/，安装程序放在该目录根部，
独立运行的 Arolia.exe 按架构放入子目录。使用 --exe-only 可跳过安装程序，仅输出独立程序。

.PARAMETER Architecture
选择构建 x64、ARM64 或 all；默认自动匹配本机架构。

.PARAMETER Options
支持 --exe-only、-h 和 --help；这些选项可放在架构参数前后。

.EXAMPLE
.\scripts\Package_Windows.ps1

.EXAMPLE
.\scripts\Package_Windows.ps1 ARM64 --exe-only
#>

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

# -----------------------------------------------------------------------------------------------
# 用法说明与命令行参数解析
# -----------------------------------------------------------------------------------------------

function Show-Usage {
    @"
用法: .\scripts\Package_Windows.ps1 [架构] [选项]

说明：独立 .exe 按架构归档于 src-tauri/target/bundle/Windows/<架构>/，
      NSIS 安装程序平铺输出于 src-tauri/target/bundle/Windows/ 根目录。

架构（默认自动匹配本机架构）：
  x64       Windows x86_64 版本
  ARM64     Windows ARM64 版本
  all       同时构建 x64 与 ARM64 两个版本

选项（位置不限）：
  --exe-only  只生成独立 .exe，跳过 NSIS 安装程序
  -h, --help  显示本帮助信息

示例：
  .\scripts\Package_Windows.ps1                    # 自动匹配本机架构（.exe 与安装程序）
  .\scripts\Package_Windows.ps1 x64                # 生成 x64 .exe 与安装程序
  .\scripts\Package_Windows.ps1 ARM64              # 生成 ARM64 .exe 与安装程序
  .\scripts\Package_Windows.ps1 all                # 生成两种架构的 .exe 与安装程序

  .\scripts\Package_Windows.ps1 --exe-only         # 本机架构只生成独立 .exe
  .\scripts\Package_Windows.ps1 x64 --exe-only     # 只生成 x64 独立 .exe
  .\scripts\Package_Windows.ps1 ARM64 --exe-only   # 只生成 ARM64 独立 .exe
  .\scripts\Package_Windows.ps1 all --exe-only     # 生成两种架构的独立 .exe

  .\scripts\Package_Windows.ps1 --help             # 显示本帮助信息
"@
}

$Architecture = $null
$ArchitectureWasSet = $false
$ExeOnly = $false
$HelpRequested = $false
$RawArguments = @($args)

for ($ArgumentIndex = 0; $ArgumentIndex -lt $RawArguments.Count; $ArgumentIndex++) {
    $Argument = [string]$RawArguments[$ArgumentIndex]
    $NormalizedArgument = $Argument.ToLowerInvariant()

    switch -Exact ($NormalizedArgument) {
        { $_ -in @("-h", "--help", "-help") } {
            $HelpRequested = $true
            break
        }
        { $_ -in @("--exe-only", "-exe-only", "-exeonly") } {
            $ExeOnly = $true
            break
        }
        { $_ -in @("-architecture", "--architecture") } {
            if ($ArgumentIndex + 1 -ge $RawArguments.Count) {
                throw "参数 $Argument 缺少架构值。"
            }
            if ($ArchitectureWasSet) {
                throw "架构只能指定一次。"
            }

            $ArgumentIndex++
            $Architecture = ([string]$RawArguments[$ArgumentIndex]).ToLowerInvariant()
            $ArchitectureWasSet = $true
            break
        }
        { $_ -in @("x64", "arm64", "all") } {
            if ($ArchitectureWasSet) {
                throw "架构只能指定一次。"
            }

            $Architecture = $NormalizedArgument
            $ArchitectureWasSet = $true
            break
        }
        default {
            throw "未知参数：$Argument。运行 .\scripts\Package_Windows.ps1 --help 查看用法。"
        }
    }
}

if ($HelpRequested) {
    Show-Usage
    exit 0
}

$HostArchitecture = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
if (-not $ArchitectureWasSet) {
    if ($HostArchitecture -notin @("x64", "arm64")) {
        throw "无法识别本机 Windows 架构：$HostArchitecture。请显式指定 x64、ARM64 或 all。"
    }
    $Architecture = $HostArchitecture
}
elseif ($Architecture -notin @("x64", "arm64", "all")) {
    throw "不支持的架构：$Architecture。可选值为 x64、ARM64、all。"
}

# -----------------------------------------------------------------------------------------------
# 路径、版本（以 src-tauri/Cargo.toml 为唯一版本源）与目标架构
# -----------------------------------------------------------------------------------------------

$ScriptDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $ScriptDirectory
$TauriDir = Join-Path $ProjectRoot "src-tauri"
$BundleRoot = Join-Path $TauriDir "target/bundle"
$WindowsBundleRoot = Join-Path $BundleRoot "Windows"
$CargoTomlPath = Join-Path $TauriDir "Cargo.toml"
$LicensePath = Join-Path $ProjectRoot "LICENSE"
$NoticesPath = Join-Path $ProjectRoot "THIRD_PARTY_NOTICES.md"

$CargoToml = Get-Content -LiteralPath $CargoTomlPath -Raw
$VersionMatch = [regex]::Match(
    $CargoToml,
    '(?ms)^\[package\]\s*.*?^version\s*=\s*"([^"]+)"'
)
if (-not $VersionMatch.Success) {
    throw "无法从 src-tauri/Cargo.toml 的 [package] 段读取版本号。"
}
$Version = $VersionMatch.Groups[1].Value

$Targets = @(
    [pscustomobject]@{
        Key = "x64"
        Label = "x64"
        Triple = "x86_64-pc-windows-msvc"
    },
    [pscustomobject]@{
        Key = "arm64"
        Label = "ARM64"
        Triple = "aarch64-pc-windows-msvc"
    }
)

if ($Architecture -ne "all") {
    $Targets = @($Targets | Where-Object { $_.Key -eq $Architecture })
}

# -----------------------------------------------------------------------------------------------
# 工具与 Rust 编译目标检查
# -----------------------------------------------------------------------------------------------

function Require-Command {
    param(
        [Parameter(Mandatory)]
        [string]$Name,
        [Parameter(Mandatory)]
        [string]$Hint
    )

    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
        throw "未找到命令 $Name。$Hint"
    }
}

Require-Command -Name "npm" -Hint "请安装 Node.js 20+ 并确认 npm 已加入 PATH。"
Require-Command -Name "cargo" -Hint "请安装 Rust 工具链并确认 cargo 已加入 PATH。"
Require-Command -Name "rustup" -Hint "请安装 rustup 并确认它已加入 PATH。"

$InstalledTargets = & rustup target list --installed
if ($LASTEXITCODE -ne 0) {
    throw "读取 Rust 已安装目标失败。"
}

foreach ($Target in $Targets) {
    if ($Target.Key -ne $HostArchitecture -and $InstalledTargets -notcontains $Target.Triple) {
        throw "缺少 Rust 编译目标 $($Target.Triple)。请先运行：rustup target add $($Target.Triple)"
    }
}

# -----------------------------------------------------------------------------------------------
# 分架构构建、独立 EXE 归档与 NSIS 安装包生成
# -----------------------------------------------------------------------------------------------

New-Item -ItemType Directory -Path $WindowsBundleRoot -Force | Out-Null

foreach ($Target in $Targets) {
    $TargetTriple = $Target.Triple
    $ArchitectureLabel = $Target.Label
    $IsHostTarget = ($Target.Key -eq $HostArchitecture)

    # 本机架构不传 --target，直接复用 src-tauri/target/release，避免重复生成一份三元组目录
    if ($IsHostTarget) {
        $ReleaseDir = Join-Path $TauriDir "target/release"
    }
    else {
        $ReleaseDir = Join-Path $TauriDir "target/$TargetTriple/release"
    }

    $ReleaseExecutable = Join-Path $ReleaseDir "Arolia.exe"
    $IntermediateBundleDir = Join-Path $ReleaseDir "bundle"
    $NsisBundleDir = Join-Path $IntermediateBundleDir "nsis"
    $ArchitectureDirectory = Join-Path $WindowsBundleRoot $ArchitectureLabel
    $StandaloneExecutable = Join-Path $ArchitectureDirectory "Arolia.exe"
    $InstallerName = "Arolia_${Version}_Windows_Installer_${ArchitectureLabel}.exe"
    $InstallerPath = Join-Path $WindowsBundleRoot $InstallerName

    $TauriArgs = @("run", "tauri", "--", "build")
    if ($ExeOnly) {
        $TauriArgs += "--no-bundle"
        Write-Host "==> 仅构建独立程序：$ArchitectureLabel..."
    }
    else {
        $TauriArgs += @("--bundles", "nsis")
        Write-Host "==> 构建并打包 $ArchitectureLabel..."
    }
    if (-not $IsHostTarget) {
        $TauriArgs += @("--target", $TargetTriple)
    }

    Push-Location $ProjectRoot
    try {
        & npm @TauriArgs
        if ($LASTEXITCODE -ne 0) {
            throw "为 $ArchitectureLabel 构建失败，退出码：$LASTEXITCODE"
        }
    }
    finally {
        Pop-Location
    }

    if (-not (Test-Path -LiteralPath $ReleaseExecutable -PathType Leaf)) {
        throw "未找到 $ArchitectureLabel Release 程序：$ReleaseExecutable"
    }

    New-Item -ItemType Directory -Path $ArchitectureDirectory -Force | Out-Null
    Copy-Item -LiteralPath $ReleaseExecutable -Destination $StandaloneExecutable -Force
    if (Test-Path -LiteralPath $LicensePath -PathType Leaf) {
        Copy-Item -LiteralPath $LicensePath -Destination (Join-Path $ArchitectureDirectory "LICENSE") -Force
    }
    if (Test-Path -LiteralPath $NoticesPath -PathType Leaf) {
        Copy-Item -LiteralPath $NoticesPath -Destination (Join-Path $ArchitectureDirectory "THIRD_PARTY_NOTICES.md") -Force
    }

    Write-Host "    独立程序：$StandaloneExecutable"

    if (-not $ExeOnly) {
        if (-not (Test-Path -LiteralPath $NsisBundleDir -PathType Container)) {
            throw "未找到 NSIS 产物目录：$NsisBundleDir"
        }
        $InstallerCandidates = @(
            Get-ChildItem -LiteralPath $NsisBundleDir -File -Filter "*-setup.exe" |
                Sort-Object LastWriteTimeUtc -Descending
        )
        if ($InstallerCandidates.Count -lt 1) {
            throw "在 $NsisBundleDir 中未找到 NSIS 安装程序（*-setup.exe）。"
        }

        Move-Item -LiteralPath $InstallerCandidates[0].FullName -Destination $InstallerPath -Force
        if (Test-Path -LiteralPath $IntermediateBundleDir -PathType Container) {
            Remove-Item -LiteralPath $IntermediateBundleDir -Recurse -Force
        }
        Write-Host "    安装程序：$InstallerPath"
    }
}

Write-Host ""
if ($ExeOnly) {
    Write-Host "Windows 独立程序构建完成，产物位于：$WindowsBundleRoot"
}
else {
    Write-Host "Windows 打包完成，产物位于：$WindowsBundleRoot"
}
Get-ChildItem -LiteralPath $WindowsBundleRoot -Recurse -File |
    Select-Object FullName, Length
