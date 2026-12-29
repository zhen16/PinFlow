# ===============================================================================================
# Windows 便携测试版文档图标刷新脚本 (scripts/Refresh_Windows_Doc_Icon.ps1)
# ===============================================================================================
# 职责：供本机便携测试版 Arolia.exe 使用。自动定位同目录下的 Arolia.exe，将当前用户的
#       Applications\Arolia.exe（及已存在的 md_auto_file）DefaultIcon 指向内嵌的第二组
#       Markdown 文档图标（索引 1），并通知 Windows 资源管理器刷新图标缓存；支持无参数交互
#       菜单（右键「使用 PowerShell 运行」）与命令行参数两种用法。
# 边界：仅用于单文件便携版测试，不修改默认打开方式（不抢占文件关联），正式分发仍以 NSIS 安装包为准。

param(
    [switch]$Apply,
    [switch]$Reset,
    [switch]$Help
)

$ErrorActionPreference = "Stop"

# 兼容类 Unix 风格长参数
foreach ($arg in $args) {
    switch ($arg.ToLowerInvariant()) {
        "--apply" { $Apply = $true }
        "--reset" { $Reset = $true }
        "--help"  { $Help = $true }
        "-h"      { $Help = $true }
    }
}

function Show-Usage {
    @"
用法：将本脚本放到 Arolia.exe 同目录下运行

  无参数（右键「使用 PowerShell 运行」）  弹出菜单选择绑定或撤销
  .\Refresh_Windows_Doc_Icon.ps1 -Apply   绑定同目录 Arolia.exe 的 Markdown 文档图标（索引 1）
  .\Refresh_Windows_Doc_Icon.ps1 -Reset   撤销便携测试版自定义文档图标并刷新缓存
  .\Refresh_Windows_Doc_Icon.ps1 -Help    显示本帮助说明
"@ | Write-Host
}

function Invoke-ShellIconRefresh {
    # 通知 Windows Shell 文件关联图标已更新（SHCNE_ASSOCCHANGED = 0x08000000）
    if (-not ("Win32.Shell" -as [type])) {
        Add-Type -Namespace Win32 -Name Shell -MemberDefinition '[System.Runtime.InteropServices.DllImport("shell32.dll")] public static extern void SHChangeNotify(int wEventId, uint uFlags, System.IntPtr dwItem1, System.IntPtr dwItem2);'
    }
    [Win32.Shell]::SHChangeNotify(0x08000000, 0, [IntPtr]::Zero, [IntPtr]::Zero)
}

function Invoke-IconAction {
    param(
        [ValidateSet("Apply", "Reset")]
        [string]$Action
    )

    $exe = Join-Path $PSScriptRoot "Arolia.exe"
    if ($Action -eq "Apply" -and -not (Test-Path $exe)) {
        Write-Host "[错误] 当前目录未找到 Arolia.exe：$PSScriptRoot" -ForegroundColor Red
        Write-Host "请将本脚本放到 Arolia.exe 所在目录后再运行。"
        return $false
    }

    $targets = @(
        "HKCU:\Software\Classes\Applications\Arolia.exe",
        "HKCU:\Software\Classes\md_auto_file"
    )

    foreach ($baseKey in $targets) {
        $iconKey = Join-Path $baseKey "DefaultIcon"
        if ($Action -eq "Reset") {
            Remove-Item -Path $iconKey -Recurse -Force -ErrorAction SilentlyContinue
        } else {
            # Applications\Arolia.exe 始终写入；md_auto_file 仅在已存在时补写，避免无故新建多余注册表项
            if ($baseKey -like "*\Applications\*" -or (Test-Path $baseKey)) {
                New-Item -Path $iconKey -Force | Out-Null
                Set-ItemProperty -Path $iconKey -Name "(default)" -Value "`"$exe`",1"
            }
        }
    }

    Invoke-ShellIconRefresh

    if ($Action -eq "Reset") {
        Write-Host "已撤销便携测试版自定义文档图标并刷新资源管理器缓存。" -ForegroundColor Green
    } else {
        Write-Host "已将文档图标指向 `"$exe`",1 并刷新资源管理器缓存。" -ForegroundColor Green
    }
    return $true
}

if ($Help) {
    Show-Usage
    exit 0
}

if ($Apply -and $Reset) {
    Write-Error "-Apply 与 -Reset 不能同时指定。"
    exit 1
}

if ($Apply) {
    if (Invoke-IconAction -Action "Apply") { exit 0 } else { exit 1 }
}

if ($Reset) {
    if (Invoke-IconAction -Action "Reset") { exit 0 } else { exit 1 }
}

# 无参数时进入交互菜单（方便右键「使用 PowerShell 运行」）
Write-Host "============================================================"
Write-Host "  Arolia 便携测试版 · Windows 文档图标工具"
Write-Host "============================================================"
Write-Host "  当前目录：$PSScriptRoot"
Write-Host ""
Write-Host "  [1] 绑定同目录 Arolia.exe 的 Markdown 文档图标并刷新"
Write-Host "  [2] 撤销自定义文档图标（恢复默认）"
Write-Host "  [0] 退出"
Write-Host ""

$choice = (Read-Host "请输入选项 [1/2/0]").Trim()
Write-Host ""

switch ($choice) {
    "1" { $null = Invoke-IconAction -Action "Apply" }
    "2" { $null = Invoke-IconAction -Action "Reset" }
    "0" { exit 0 }
    default { Write-Host "无效选项，未执行任何操作。" -ForegroundColor Yellow }
}

Write-Host ""
$null = Read-Host "按回车键关闭窗口"
