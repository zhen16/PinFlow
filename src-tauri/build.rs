// ===============================================================================================
// Tauri 桌面构建脚本 (src-tauri/build.rs)
// ===============================================================================================
// 职责：触发 Tauri 编译期配置生成，并在构建 Windows 目标时将 Markdown 专属文档图标嵌入可执行文件资源。
// 边界：只声明编译期资源与变更监听，不执行打包归档或注册表写入。

use std::path::{Path, PathBuf};
use std::process::Command;

const DOC_ICON_RESOURCE_ID: u16 = 32513; // 紧随 tauri-build 主图标 32512 之后，确保成为第二组图标（Arolia.exe,1）

fn main() {
    tauri_build::build();

    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os == "windows" {
        embed_windows_document_icon();
    }
}

/// 在 tauri-build 生成的 resource.rc 中追加 Markdown 文档图标，并原地重编 resource.lib。
///
/// 采用 32513（大于主图标 32512）可保证资源管理器继续将 icon.ico（索引 0）作为可执行文件自身图标，
/// 同时让文件关联通过 `Arolia.exe,1` 或 `Arolia.exe,-32513` 引用专属文档图标。
fn embed_windows_document_icon() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let doc_icon = manifest_dir.join("icons").join("markdown.ico");
    println!("cargo:rerun-if-changed={}", doc_icon.display());

    if !doc_icon.exists() {
        panic!("缺少 Windows Markdown 文档图标：{}", doc_icon.display());
    }

    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("缺少 OUT_DIR 环境变量"));
    let rc_path = out_dir.join("resource.rc");
    let lib_path = out_dir.join("resource.lib");
    if !rc_path.exists() {
        return;
    }

    let mut rc_content = std::fs::read_to_string(&rc_path).expect("读取 resource.rc 失败");
    let marker = format!("{DOC_ICON_RESOURCE_ID} ICON");
    if !rc_content.contains(&marker) {
        let escaped = doc_icon.to_string_lossy().replace('\\', "\\\\");
        if !rc_content.ends_with('\n') {
            rc_content.push('\n');
        }
        rc_content.push_str(&format!("{DOC_ICON_RESOURCE_ID} ICON \"{escaped}\"\n"));
        std::fs::write(&rc_path, rc_content).expect("写入追加后的 resource.rc 失败");
    }

    let rc_exe = find_windows_rc_exe().expect("未找到 Windows SDK 的 rc.exe，无法编译文档图标资源");
    let status = Command::new(&rc_exe)
        .arg("/nologo")
        .arg("/fo")
        .arg(&lib_path)
        .arg(&rc_path)
        .status()
        .expect("执行 rc.exe 失败");

    if !status.success() {
        panic!("rc.exe 重编 Windows 图标资源失败（退出码：{status}）");
    }
}

/// 定位 Windows 资源编译器 `rc.exe`：优先查 PATH，再扫描 Windows Kits 10 最新版本目录。
fn find_windows_rc_exe() -> Option<PathBuf> {
    if Command::new("rc.exe").arg("/?").output().is_ok() {
        return Some(PathBuf::from("rc.exe"));
    }

    let host_arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86" => "x86",
        _ => "x64",
    };
    let arch_order = [host_arch, "x64", "arm64", "x86"];

    for env_key in ["ProgramFiles(x86)", "ProgramFiles"] {
        let Some(base) = std::env::var_os(env_key) else {
            continue;
        };
        let kits_bin = Path::new(&base).join("Windows Kits").join("10").join("bin");
        let Ok(entries) = std::fs::read_dir(&kits_bin) else {
            continue;
        };

        let mut versions: Vec<PathBuf> = entries
            .filter_map(|entry| entry.ok().map(|e| e.path()))
            .filter(|path| path.is_dir())
            .collect();
        versions.sort();
        versions.reverse();

        for ver_dir in versions {
            for arch in arch_order {
                let candidate = ver_dir.join(arch).join("rc.exe");
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }

    None
}
