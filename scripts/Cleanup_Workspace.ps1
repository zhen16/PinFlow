# ===============================================================================================
# Arolia 构建产物与缓存清理脚本 (Cleanup_Workspace.ps1)
# ===============================================================================================
# 职责：按「构建缓存 / 打包成品 / 前端依赖」三个互斥层级扫描体积，支持交互式分级菜单与
#       命令行参数预览、确认和清理 Arolia 项目内的可再生产物。
# 边界：仅作用于本仓库固定白名单路径，不接受任意外部路径；不触碰源码、assets 图标原稿、
#       .orivale 文档，也不清理全局 Cargo / npm 共享缓存。

<#
.SYNOPSIS
交互式或按分类清理 Arolia 的构建缓存、打包成品与前端依赖。

.DESCRIPTION
不传分类参数时进入交互式分级菜单，先展示三层各自占用的磁盘空间与清理后果。
删除前始终列出待清理路径并二次确认（除非显式传入 --yes / -Yes）。
支持同时使用 Unix 风格（如 --cache、--dry-run）与 PowerShell 风格（如 -Cache、-DryRun）参数。

.EXAMPLE
.\scripts\Cleanup_Workspace.ps1

.EXAMPLE
.\scripts\Cleanup_Workspace.ps1 --dry-run

.EXAMPLE
.\scripts\Cleanup_Workspace.ps1 --cache --bundle
#>

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

# -----------------------------------------------------------------------------------------------
# 路径定位与项目根目录安全校验
# -----------------------------------------------------------------------------------------------

$ScriptDir = $PSScriptRoot
$ProjectRoot = Split-Path -Path $ScriptDir -Parent
$TauriDir = Join-Path $ProjectRoot "src-tauri"
$TargetDir = Join-Path $TauriDir "target"
$BundleDir = Join-Path $TargetDir "bundle"

if (-not (Test-Path -LiteralPath (Join-Path $TauriDir "Cargo.toml")) -or -not (Test-Path -LiteralPath (Join-Path $ProjectRoot "package.json"))) {
    throw "未检测到 Arolia 项目根目录标志文件（src-tauri\Cargo.toml 与 package.json）。当前定位目录：$ProjectRoot"
}

# -----------------------------------------------------------------------------------------------
# 用法说明与通用辅助函数
# -----------------------------------------------------------------------------------------------

function Show-Usage {
    @"
用法: .\scripts\Cleanup_Workspace.ps1 [分类] [选项]

说明：不传分类参数时进入交互式分级菜单，显示三层占用体积并由你选择要清理的项目。
      不触碰源码、assets 图标原稿、.orivale 文档及全局 Cargo / npm 共享缓存。

分类（可多选，互斥不重复统计）：
  --cache, -Cache      构建缓存：dist\、dist-ssr\、src-tauri\gen\ 及 target\ 下除 bundle\ 外的全部内容
  --bundle, -Bundle    打包成品：src-tauri\target\bundle\
  --deps, -Deps        前端依赖：node_modules\（清理后需重新运行 npm install）
  --all, -All          以上三层全部清理

选项：
  --dry-run, -DryRun   仅预览待清理路径与预计释放空间，不实际删除
  -y, --yes, -Yes      跳过删前二次确认（必须与至少一个分类参数配合使用）
  -h, --help, -Help    显示本帮助信息

示例：
  .\scripts\Cleanup_Workspace.ps1                    # 启动交互式分级菜单
  .\scripts\Cleanup_Workspace.ps1 --dry-run          # 扫描并预览三层全部可清理项
  .\scripts\Cleanup_Workspace.ps1 --cache            # 确认后清理构建缓存，保留打包成品与前端依赖
  .\scripts\Cleanup_Workspace.ps1 --cache --bundle   # 确认后清理构建缓存与打包成品
  .\scripts\Cleanup_Workspace.ps1 --all --yes        # 直接清理全部三层
"@ | Write-Host
}

function Format-ByteSize {
    param(
        [long]$Bytes
    )

    if ($Bytes -le 0) {
        return "0 B"
    }
    if ($Bytes -lt 1024) {
        return "$Bytes B"
    }
    if ($Bytes -lt 1048576) {
        return ("{0:N0} KB" -f ($Bytes / 1024))
    }
    if ($Bytes -lt 1073741824) {
        return ("{0:N1} MB" -f ($Bytes / 1048576))
    }
    return ("{0:N2} GB" -f ($Bytes / 1073741824))
}

function Get-PathSizeBytes {
    param(
        [string]$LiteralPath
    )

    if (-not (Test-Path -LiteralPath $LiteralPath)) {
        return [long]0
    }

    $item = Get-Item -LiteralPath $LiteralPath -Force
    if (-not $item.PSIsContainer) {
        return [long]$item.Length
    }

    # StrictMode 下空目录 Measure-Object 可能返回空或缺少 Sum，先判空再取数值
    $files = Get-ChildItem -LiteralPath $LiteralPath -Recurse -File -Force -ErrorAction SilentlyContinue
    if ($null -eq $files) {
        return [long]0
    }

    $measure = $files | Measure-Object -Property Length -Sum
    if ($null -eq $measure -or $null -eq $measure.Sum) {
        return [long]0
    }
    return [long]$measure.Sum
}

function Format-DisplayPath {
    param(
        [string]$LiteralPath
    )

    $prefix = $ProjectRoot.TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
    $relative = $LiteralPath
    if ($LiteralPath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        $relative = $LiteralPath.Substring($prefix.Length)
    }

    if (Test-Path -LiteralPath $LiteralPath -PathType Container) {
        return "$relative\"
    }
    return $relative
}

# -----------------------------------------------------------------------------------------------
# 三个互斥层级的目标收集与展示
# -----------------------------------------------------------------------------------------------

function Get-CleanTargets {
    $cachePaths = New-Object System.Collections.Generic.List[string]
    $bundlePaths = New-Object System.Collections.Generic.List[string]
    $depsPaths = New-Object System.Collections.Generic.List[string]
    [long]$cacheBytes = 0
    [long]$bundleBytes = 0
    [long]$depsBytes = 0

    # 1. 构建缓存（cache）：dist / dist-ssr / src-tauri\gen / src-tauri\target 下除 bundle 外全部一级条目
    foreach ($candidate in @(
        (Join-Path $ProjectRoot "dist"),
        (Join-Path $ProjectRoot "dist-ssr"),
        (Join-Path $TauriDir "gen")
    )) {
        if (Test-Path -LiteralPath $candidate) {
            $cachePaths.Add($candidate)
            $cacheBytes += Get-PathSizeBytes -LiteralPath $candidate
        }
    }

    if (Test-Path -LiteralPath $TargetDir -PathType Container) {
        $entries = @(Get-ChildItem -LiteralPath $TargetDir -Force)
        foreach ($entry in $entries) {
            if ($entry.Name -ieq "bundle") {
                continue
            }
            $cachePaths.Add($entry.FullName)
            $cacheBytes += Get-PathSizeBytes -LiteralPath $entry.FullName
        }
    }

    # 2. 打包成品（bundle）：src-tauri\target\bundle\
    if (Test-Path -LiteralPath $BundleDir) {
        $bundlePaths.Add($BundleDir)
        $bundleBytes = Get-PathSizeBytes -LiteralPath $BundleDir
    }

    # 3. 前端依赖（deps）：node_modules\
    $nodeModules = Join-Path $ProjectRoot "node_modules"
    if (Test-Path -LiteralPath $nodeModules) {
        $depsPaths.Add($nodeModules)
        $depsBytes = Get-PathSizeBytes -LiteralPath $nodeModules
    }

    return [PSCustomObject]@{
        CachePaths  = $cachePaths
        CacheBytes  = $cacheBytes
        BundlePaths = $bundlePaths
        BundleBytes = $bundleBytes
        DepsPaths   = $depsPaths
        DepsBytes   = $depsBytes
        TotalBytes  = ($cacheBytes + $bundleBytes + $depsBytes)
    }
}

function Show-Overview {
    param(
        $Scan
    )

    Write-Host "============================================================"
    Write-Host "  Arolia 构建产物与缓存清理"
    Write-Host "============================================================"
    Write-Host "  项目目录：$ProjectRoot"
    Write-Host ""
    Write-Host ("  [1] 构建缓存   {0,10}   dist\、gen\、target\ 编译与图标缓存（保留成品）" -f (Format-ByteSize $Scan.CacheBytes))
    Write-Host ("  [2] 打包成品   {0,10}   src-tauri\target\bundle\（各平台安装包与独立程序）" -f (Format-ByteSize $Scan.BundleBytes))
    Write-Host ("  [3] 前端依赖   {0,10}   node_modules\（清理后需执行 npm install 恢复）" -f (Format-ByteSize $Scan.DepsBytes))
    Write-Host "  ----------------------------------------------------------"
    Write-Host ("      可清理合计 {0,10}" -f (Format-ByteSize $Scan.TotalBytes))
    Write-Host ""
    Write-Host "  说明：不触碰源码、assets 图标原稿、.orivale 文档及全局 Cargo / npm 缓存。"
}

function Remove-EmptyTargetDir {
    if (-not (Test-Path -LiteralPath $TargetDir -PathType Container)) {
        return
    }

    $remaining = @(Get-ChildItem -LiteralPath $TargetDir -Force)
    if ($remaining.Count -eq 0) {
        Remove-Item -LiteralPath $TargetDir -Force
        Write-Host "  已顺带移除空目录：src-tauri\target\"
        return
    }

    if ($remaining.Count -eq 1 -and ($remaining[0].Name -ieq ".DS_Store" -or $remaining[0].Name -ieq "Thumbs.db")) {
        Remove-Item -LiteralPath $remaining[0].FullName -Force
        Remove-Item -LiteralPath $TargetDir -Force
        Write-Host "  已顺带移除空目录：src-tauri\target\"
    }
}

# -----------------------------------------------------------------------------------------------
# 命令行参数解析
# -----------------------------------------------------------------------------------------------

$WantCache = $false
$WantBundle = $false
$WantDeps = $false
$DryRun = $false
$AssumeYes = $false
$ExplicitSelection = $false

foreach ($RawArg in $args) {
    $Normalized = ([string]$RawArg).ToLowerInvariant()
    switch -Exact ($Normalized) {
        { $_ -in @("--cache", "-cache") } {
            $WantCache = $true
            $ExplicitSelection = $true
            break
        }
        { $_ -in @("--bundle", "-bundle") } {
            $WantBundle = $true
            $ExplicitSelection = $true
            break
        }
        { $_ -in @("--deps", "-deps") } {
            $WantDeps = $true
            $ExplicitSelection = $true
            break
        }
        { $_ -in @("--all", "-all") } {
            $WantCache = $true
            $WantBundle = $true
            $WantDeps = $true
            $ExplicitSelection = $true
            break
        }
        { $_ -in @("--dry-run", "-dry-run", "-dryrun") } {
            $DryRun = $true
            break
        }
        { $_ -in @("-y", "--yes", "-yes") } {
            $AssumeYes = $true
            break
        }
        { $_ -in @("-h", "--help", "-help") } {
            Show-Usage
            exit 0
        }
        default {
            throw "未知参数：$RawArg。运行 .\scripts\Cleanup_Workspace.ps1 --help 查看用法。"
        }
    }
}

if ($AssumeYes -and -not $ExplicitSelection) {
    throw "使用 -y / --yes 时必须显式指定清理分类（如 --cache、--bundle、--deps 或 --all），以防误删。"
}

# -----------------------------------------------------------------------------------------------
# 主流程：扫描 -> 选择 -> 预览 / 二次确认 -> 执行清理
# -----------------------------------------------------------------------------------------------

$Scan = Get-CleanTargets

if (-not $ExplicitSelection) {
    if ($DryRun) {
        Show-Overview -Scan $Scan
        $WantCache = $true
        $WantBundle = $true
        $WantDeps = $true
    } else {
        Show-Overview -Scan $Scan
        Write-Host ""
        Write-Host "  输入编号（支持组合，如 1 2、1,2、all），或输入 0 / 直接回车退出。"
        Write-Host ""
        $UserInput = Read-Host "请选择要清理的项目"
        Write-Host ""

        if ($null -eq $UserInput) {
            $UserInput = ""
        }
        $NormalizedInput = $UserInput.Replace(",", " ").Trim().ToLowerInvariant()
        if ([string]::IsNullOrWhiteSpace($NormalizedInput)) {
            Write-Host "已取消，未删除任何文件。"
            exit 0
        }

        $Tokens = $NormalizedInput -split '\s+'
        foreach ($Token in $Tokens) {
            switch -Exact ($Token) {
                { $_ -in @("0", "q", "quit", "exit") } {
                    Write-Host "已取消，未删除任何文件。"
                    exit 0
                }
                { $_ -in @("1", "cache") } {
                    $WantCache = $true
                    break
                }
                { $_ -in @("2", "bundle") } {
                    $WantBundle = $true
                    break
                }
                { $_ -in @("3", "deps") } {
                    $WantDeps = $true
                    break
                }
                "all" {
                    $WantCache = $true
                    $WantBundle = $true
                    $WantDeps = $true
                    break
                }
                default {
                    throw "无法识别的选项 `"$Token`"，未删除任何文件。"
                }
            }
        }
    }
}

$SelectedPaths = New-Object System.Collections.Generic.List[string]
[long]$SelectedBytes = 0

if ($WantCache) {
    foreach ($p in $Scan.CachePaths) { $SelectedPaths.Add($p) }
    $SelectedBytes += $Scan.CacheBytes
}
if ($WantBundle) {
    foreach ($p in $Scan.BundlePaths) { $SelectedPaths.Add($p) }
    $SelectedBytes += $Scan.BundleBytes
}
if ($WantDeps) {
    foreach ($p in $Scan.DepsPaths) { $SelectedPaths.Add($p) }
    $SelectedBytes += $Scan.DepsBytes
}

if ($SelectedPaths.Count -eq 0) {
    Write-Host "所选层级当前没有可清理的内容。"
    exit 0
}

Write-Host ("待清理清单（预计释放 {0}）：" -f (Format-ByteSize $SelectedBytes))
foreach ($Target in $SelectedPaths) {
    $ItemBytes = Get-PathSizeBytes -LiteralPath $Target
    Write-Host ("  - {0,-42} {1,10}" -f (Format-DisplayPath $Target), (Format-ByteSize $ItemBytes))
}
Write-Host ""

if ($DryRun) {
    Write-Host "预览模式结束，未删除任何文件。"
    exit 0
}

if (-not $AssumeYes) {
    $Confirm = Read-Host "确认删除以上内容？[y/N]"
    if ($null -eq $Confirm) {
        $Confirm = ""
    }
    $ConfirmLower = $Confirm.Trim().ToLowerInvariant()
    if ($ConfirmLower -notin @("y", "yes")) {
        Write-Host "已取消，未删除任何文件。"
        exit 0
    }
    Write-Host ""
}

foreach ($Target in $SelectedPaths) {
    Remove-Item -LiteralPath $Target -Recurse -Force
    Write-Host ("  已删除：{0}" -f (Format-DisplayPath $Target))
}

Remove-EmptyTargetDir

Write-Host ""
Write-Host ("清理完成，预计已释放约 {0}。" -f (Format-ByteSize $SelectedBytes))
Write-Host "全局 Cargo / npm 共享依赖缓存未被触碰。"
if ($WantDeps) {
    Write-Host "提示：已清理 node_modules\，下次开发或打包前请先执行：npm install"
}
