// ===============================================================================================
// Markdown 文件读写与路径处理 (files)
// ===============================================================================================
// 职责：管理会话路径信任白名单（OpenedPaths），检查 Markdown/图片后缀，读写文件、解析相对路径，
//       并处理系统外链与文件管理器定位。
// 边界：直接操作用户磁盘上的普通文件，不建立文档库或额外索引；
//       除可信入口打开过的路径外，命令层拒绝读写、探测或定位任意磁盘文件。

use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, State};

// -----------------------------------------------------------------------------------------------
// 信任白名单与文件签名
// -----------------------------------------------------------------------------------------------

/// 限制相对路径最多向上跳出的目录层级，既支持常见 `../assets` 资源，也阻断任意越界探测。
const MAX_RELATIVE_PARENT_STEPS: usize = 3;

/// 未经过可信入口打开的路径在读取/写入命令中的统一报错文案，前端按关键词做本地化映射。
const ERR_NOT_OPENED: &str =
    "File was not opened through Arolia. Open it via the file dialog, drag and drop, or system file association first.";

/// 未经过可信入口打开的文件夹在扫描/创建命令中的统一报错文案。
const ERR_FOLDER_NOT_OPENED: &str =
    "Folder was not opened through PinFlow. Select it via the folder dialog first.";

/// 递归扫描文件树时的安全深度、节点上限与噪音目录黑名单。
const MAX_TREE_DEPTH: usize = 8;
const MAX_TREE_NODES: usize = 2000;
const IGNORED_TREE_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".idea",
    ".vscode",
    ".gradle",
    "__pycache__",
    ".next",
    ".nuxt",
];

static ATOMIC_WRITE_SEQ: AtomicU64 = AtomicU64::new(1);

/// 本次会话中经可信入口打开过的文件路径集合（按归一化键存储），充当读写、探测与定位命令的信任白名单。
///
/// 只有原生打开对话框、另存为对话框、系统文件关联、窗口拖放（仅 Markdown）、启动恢复（受开关与上限约束）
/// 与已信任文档里的相对 `.md` 链接解析这六类来源会进入集合；
/// 命令层据此拒绝渲染内容凭空构造的路径，防止脚本借 IPC 访问任意磁盘文件。
#[derive(Default)]
pub struct OpenedPaths(pub Mutex<HashSet<String>>);

/// 将路径归一化为用于白名单比对的稳定键：剥离 Windows `\\?\` 前缀、统一分隔符并处理末尾斜杠与 Windows 大小写。
fn normalize_path_key(path: &Path) -> String {
    let cleaned = strip_windows_verbatim_prefix(&path.to_string_lossy());
    #[cfg(windows)]
    {
        let mut normalized = cleaned.replace('/', "\\");
        while normalized.len() > 3 && normalized.ends_with('\\') {
            normalized.pop();
        }
        normalized.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        let mut normalized = cleaned;
        while normalized.len() > 1 && normalized.ends_with('/') {
            normalized.pop();
        }
        normalized
    }
}

impl OpenedPaths {
    /// 把路径登记为已打开；同时收录原始形式与规范化形式，规避 Windows `\\?\` 前缀与大小写差异。
    pub fn register(&self, path: &Path) {
        if let Ok(mut guard) = self.0.lock() {
            guard.insert(normalize_path_key(path));
            if let Ok(canonical) = fs::canonicalize(path) {
                guard.insert(normalize_path_key(&canonical));
            }
        }
    }

    /// 判断路径是否由可信入口打开过；两种形式任一命中即放行，锁中毒时保守拒绝。
    pub fn contains(&self, path: &Path) -> bool {
        let Ok(guard) = self.0.lock() else {
            return false;
        };
        if guard.contains(&normalize_path_key(path)) {
            return true;
        }
        fs::canonicalize(path)
            .map(|canonical| guard.contains(&normalize_path_key(&canonical)))
            .unwrap_or(false)
    }
}

/// 本次会话中经可信入口打开过的目录白名单（原生目录选择器、启动恢复根目录、PinFlow 随记目录）。
#[derive(Default)]
pub struct OpenedFolders(pub Mutex<HashSet<String>>);

impl OpenedFolders {
    pub fn register(&self, dir: &Path) {
        if let Ok(mut guard) = self.0.lock() {
            guard.insert(normalize_path_key(dir));
            if let Ok(canonical) = fs::canonicalize(dir) {
                guard.insert(normalize_path_key(&canonical));
            }
        }
    }

    pub fn contains(&self, dir: &Path) -> bool {
        let Ok(guard) = self.0.lock() else {
            return false;
        };
        if guard.contains(&normalize_path_key(dir)) {
            return true;
        }
        fs::canonicalize(dir)
            .map(|canonical| guard.contains(&normalize_path_key(&canonical)))
            .unwrap_or(false)
    }
}

/// 侧栏文件树节点（仅展示 Markdown 文件及包含 Markdown 文件的子目录）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileTreeNode {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub children: Vec<FileTreeNode>,
}

/// 侧栏文件树扫描响应。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileTreePayload {
    pub root_path: String,
    pub root_name: String,
    pub truncated: bool,
    pub nodes: Vec<FileTreeNode>,
}

/// 磁盘文件的轻量元数据签名，用于检测外部修改或删除而不必频繁读取全文。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileSignature {
    pub exists: bool,
    pub modified_ms: Option<u64>,
    pub len: Option<u64>,
}

/// 读取文件后交给界面的内容和路径信息。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FilePayload {
    pub path: String,               // 文件在磁盘上的完整路径
    pub file_name: String,          // 文件名（含扩展名）
    pub path_segments: Vec<String>, // 供底部静默路径栏展示的层级片段
    pub content: String,            // UTF-8 编码的 Markdown 原文
    pub modified_ms: Option<u64>,   // 文件最后修改时间戳（毫秒）
    pub len: Option<u64>,           // 文件字节大小
}

/// 读取磁盘文件的轻量签名（存在状态、修改时间戳与字节大小）。
pub fn inspect_file_signature(path: &Path) -> FileSignature {
    let Ok(meta) = fs::metadata(path) else {
        return FileSignature {
            exists: false,
            modified_ms: None,
            len: None,
        };
    };
    if !meta.is_file() {
        return FileSignature {
            exists: false,
            modified_ms: None,
            len: None,
        };
    }
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|ts| ts.duration_since(UNIX_EPOCH).ok())
        .map(|dur| dur.as_millis().min(u64::MAX as u128) as u64);
    FileSignature {
        exists: true,
        modified_ms,
        len: Some(meta.len()),
    }
}

/// 供前端定时或回焦时轻量探测外部文件变动。
///
/// 未经过可信入口打开的路径按「文件不存在」安静处理，既不破坏前端轮询契约也不泄露磁盘信息。
#[tauri::command]
pub fn inspect_markdown_file(path: String, opened: State<'_, OpenedPaths>) -> FileSignature {
    let target = Path::new(&path);
    if !opened.contains(target) {
        return FileSignature {
            exists: false,
            modified_ms: None,
            len: None,
        };
    }
    inspect_file_signature(target)
}

// -----------------------------------------------------------------------------------------------
// 路径规范化与文件读取 / 写入
// -----------------------------------------------------------------------------------------------

/// 受支持的 Markdown 文件扩展名（包含常见主后缀与早年通用别名）。
pub const SUPPORTED_MARKDOWN_EXTENSIONS: &[&str] = &["md", "markdown", "mdown", "mkd", "mkdn"];

/// 允许通过相对路径在排版视图中展示的图片扩展名。
pub const SUPPORTED_IMAGE_EXTENSIONS: &[&str] =
    &["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "bmp", "ico"];

/// 相对路径解析目标的权限分类：按最小权限分别放行，互不越界。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelativeTargetKind {
    Markdown,
    Image,
    Other,
}

/// 判断路径是否为受支持的 Markdown 文件（忽略大小写）。
///
/// 仅检查扩展名，不主动读取文件内容。
pub fn is_supported_markdown(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|value| value.to_str()) else {
        return false;
    };
    SUPPORTED_MARKDOWN_EXTENSIONS
        .iter()
        .any(|candidate| ext.eq_ignore_ascii_case(candidate))
}

/// 判断路径是否为受支持的本地图片文件（忽略大小写）。
pub fn is_supported_image(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|value| value.to_str()) else {
        return false;
    };
    SUPPORTED_IMAGE_EXTENSIONS
        .iter()
        .any(|candidate| ext.eq_ignore_ascii_case(candidate))
}

/// 按扩展名将相对路径目标划分为 Markdown 文档、图片或其他文件。
pub fn classify_relative_target(path: &Path) -> RelativeTargetKind {
    if is_supported_markdown(path) {
        RelativeTargetKind::Markdown
    } else if is_supported_image(path) {
        RelativeTargetKind::Image
    } else {
        RelativeTargetKind::Other
    }
}

/// 剥离 Windows `fs::canonicalize` 附加的逐字路径前缀（`\\?\` 与 `\\?\UNC\`），避免污染界面展示。
pub fn strip_windows_verbatim_prefix(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{}", rest);
    }
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        return rest.to_string();
    }
    raw.to_string()
}

/// 把文件路径拆成几段，供窗口底部的路径栏显示。
///
/// 如果文件在用户主目录里，用 `~` 代替较长的主目录路径（Windows 自动回退读取 `USERPROFILE`），
/// 并在非主目录路径下保留盘符前缀避免丢失位置信息。
pub fn split_path_segments(path: &Path) -> Vec<String> {
    let cleaned_string = strip_windows_verbatim_prefix(&path.to_string_lossy());
    let cleaned_path = Path::new(&cleaned_string);
    let home_dir = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from);
    if let Some(home_dir) = home_dir {
        let cleaned_home_str = strip_windows_verbatim_prefix(&home_dir.to_string_lossy());
        let cleaned_home = Path::new(&cleaned_home_str);
        if let Ok(relative) = cleaned_path.strip_prefix(cleaned_home) {
            let mut segments = Vec::new();
            segments.push("~".to_string());
            for component in relative.components() {
                if let Component::Normal(part) = component {
                    segments.push(part.to_string_lossy().into_owned());
                }
            }
            return segments;
        }
    }

    let mut segments = Vec::new();
    for component in cleaned_path.components() {
        match component {
            Component::Prefix(prefix) => {
                let text = strip_windows_verbatim_prefix(&prefix.as_os_str().to_string_lossy());
                if !text.is_empty() {
                    segments.push(text);
                }
            }
            Component::Normal(part) => {
                segments.push(part.to_string_lossy().into_owned());
            }
            _ => {}
        }
    }

    if segments.is_empty() {
        segments.push(cleaned_string);
    }
    segments
}

/// 从磁盘读取指定路径的 Markdown 文件。
///
/// [path] 目标文件的绝对路径或可解析路径。
/// 返回包含正文与路径分段的 [FilePayload]；若扩展名不受支持或文件无法以 UTF-8 读取，返回错误信息。
///
/// 命令层先校验路径由可信入口打开过，再转调纯实现；纯实现独立出来便于单元测试。
#[tauri::command]
pub fn read_markdown_file(
    path: String,
    opened: State<'_, OpenedPaths>,
) -> Result<FilePayload, String> {
    if !opened.contains(Path::new(&path)) {
        return Err(ERR_NOT_OPENED.to_string());
    }
    read_markdown_file_inner(path)
}

/// 读取的纯实现：只关心磁盘读取本身，不含信任校验。
fn read_markdown_file_inner(path: String) -> Result<FilePayload, String> {
    let target = PathBuf::from(&path);
    if !is_supported_markdown(&target) {
        return Err(
            "Unsupported file type: only Markdown files (.md, .markdown, .mdown, .mkd, .mkdn) are supported."
                .to_string(),
        );
    }

    let canonical = fs::canonicalize(&target).unwrap_or(target);
    let raw = fs::read_to_string(&canonical)
        .map_err(|err| format!("Failed to read file {}: {}", canonical.display(), err))?;
    // 剥离 Windows / 旧编辑器常见的 UTF-8 BOM，避免混入首行文字或字数统计
    let content = raw.strip_prefix('\u{feff}').unwrap_or(&raw).to_string();
    let signature = inspect_file_signature(&canonical);

    let file_name = canonical
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Untitled.md".to_string());

    Ok(FilePayload {
        path: strip_windows_verbatim_prefix(&canonical.to_string_lossy()),
        file_name,
        path_segments: split_path_segments(&canonical),
        content,
        modified_ms: signature.modified_ms,
        len: signature.len,
    })
}

/// 将 Markdown 原文写回指定磁盘路径，并返回落盘后的最新文件签名以防外部监听误报。
///
/// 先把内容写进同一文件夹里的临时文件并刷盘，再用它原子替换原文件；
/// 任何一步失败都会清理临时文件并报错，绝不回退直接截断覆盖原稿。
///
/// 命令层先校验路径由可信入口打开过，再转调纯实现；纯实现独立出来便于单元测试。
#[tauri::command]
pub fn write_markdown_file(
    path: String,
    content: String,
    opened: State<'_, OpenedPaths>,
) -> Result<FileSignature, String> {
    let target = Path::new(&path);
    if !opened.contains(target) {
        return Err(ERR_NOT_OPENED.to_string());
    }
    let signature = write_markdown_file_inner(path.clone(), content)?;
    // 新建保存或外部删除后重新落盘时，canonicalize 此时才能成功；补登规范路径避免后续被误拒
    opened.register(Path::new(&path));
    Ok(signature)
}

/// 写回的纯实现：只关心原子落盘本身，不含信任校验。
fn write_markdown_file_inner(path: String, content: String) -> Result<FileSignature, String> {
    let target = PathBuf::from(&path);
    if !is_supported_markdown(&target) {
        return Err(
            "Unsupported file type: only Markdown files (.md, .markdown, .mdown, .mkd, .mkdn) are supported."
                .to_string(),
        );
    }

    let parent = target
        .parent()
        .ok_or_else(|| "Failed to resolve target parent directory.".to_string())?;
    if !parent.as_os_str().is_empty() && !parent.exists() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("Failed to create parent directory: {}", err))?;
    }

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = ATOMIC_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let temp_name = format!(
        ".arolia-tmp-{}-{}-{}.md",
        std::process::id(),
        stamp,
        seq
    );
    let temp_path = parent.join(temp_name);

    let write_result = (|| -> std::io::Result<()> {
        let mut file = fs::File::create(&temp_path)?;
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp_path, &target)?;
        Ok(())
    })();

    if let Err(err) = write_result {
        // 临时写入或重命名失败时清理临时文件并报错，绝不回退直接截断覆盖原稿
        let _ = fs::remove_file(&temp_path);
        return Err(format!("Failed to write file {}: {}", target.display(), err));
    }

    Ok(inspect_file_signature(&target))
}

// -----------------------------------------------------------------------------------------------
// 外链、相对资源解析与文件管理器定位
// -----------------------------------------------------------------------------------------------

/// 校验外链协议，仅放行安全的 `http://`、`https://` 与 `mailto:`，并剔除控制字符。
pub fn is_allowed_external_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.chars().any(|ch| ch.is_control()) {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:")
}

/// 解码路径中常见的百分号编码（如 `%20` 与中文 UTF-8 路径片段），遇到 `%` 后非十六进制字节时按原样保留。
fn decode_percent(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && bytes[i + 1].is_ascii_hexdigit()
            && bytes[i + 2].is_ascii_hexdigit()
        {
            // 已确认后续两字节均为 ASCII 十六进制字符，可安全按字节切片解码
            let hex = &input[i + 1..i + 3];
            if let Ok(val) = u8::from_str_radix(hex, 16) {
                out.push(val);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

/// 使用系统默认浏览器或邮件客户端打开受信任的外部链接。
#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !is_allowed_external_url(trimmed) {
        return Err("Blocked unsupported external URL scheme.".to_string());
    }

    #[cfg(target_os = "macos")]
    let spawn_result = Command::new("open").arg(trimmed).spawn();

    #[cfg(target_os = "windows")]
    let spawn_result = Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", trimmed])
        .spawn();

    #[cfg(all(unix, not(target_os = "macos")))]
    let spawn_result = Command::new("xdg-open").arg(trimmed).spawn();

    spawn_result
        .map(|_| ())
        .map_err(|err| format!("Failed to open external URL: {}", err))
}

/// 将 Markdown 内的相对资源或文档路径解析为磁盘上的规范绝对路径。
///
/// 前提：`base_file` 本身必须已在 [OpenedPaths] 信任白名单内，防止借任意起点路径绕过门禁。
/// 解析时会剥离 `#锚点` 与 `?参数`、解码 `%20` 等转义，拒绝绝对路径、Windows 带根/带盘符路径与过深 `../`。
///
/// 校验通过后按最小权限分流：
/// - Markdown 文档：仅登记进 [OpenedPaths] 供新标签打开，不加入 asset 协议；
/// - 图片文件：仅加入 asset 协议供 WebView 显示，不登记进 [OpenedPaths]；
/// - 其他文件：两道白名单均不放行，安静返回 `Ok(None)`。
#[tauri::command]
pub fn resolve_relative_path(
    app: AppHandle,
    opened: State<'_, OpenedPaths>,
    base_file: String,
    relative: String,
) -> Result<Option<String>, String> {
    if !opened.contains(Path::new(&base_file)) {
        return Ok(None);
    }
    let resolved = resolve_relative_path_inner(&base_file, &relative)?;
    let Some(canonical) = resolved else {
        return Ok(None);
    };

    match classify_relative_target(&canonical) {
        RelativeTargetKind::Markdown => {
            opened.register(&canonical);
            Ok(Some(strip_windows_verbatim_prefix(
                &canonical.to_string_lossy(),
            )))
        }
        RelativeTargetKind::Image => {
            let _ = app.asset_protocol_scope().allow_file(&canonical);
            Ok(Some(strip_windows_verbatim_prefix(
                &canonical.to_string_lossy(),
            )))
        }
        RelativeTargetKind::Other => Ok(None),
    }
}

/// 相对路径解析的纯实现：只做校验与拼接，不含信任登记与 asset 白名单写入。
fn resolve_relative_path_inner(
    base_file: &str,
    relative: &str,
) -> Result<Option<PathBuf>, String> {
    let without_fragment = relative.split('#').next().unwrap_or(relative);
    let clean_rel = without_fragment
        .split('?')
        .next()
        .unwrap_or(without_fragment)
        .trim();

    if clean_rel.is_empty() {
        return Ok(None);
    }

    let decoded = decode_percent(clean_rel);
    let rel_path = Path::new(&decoded);
    if rel_path.is_absolute() {
        return Ok(None);
    }

    // Windows 下 `\rooted`、`C:drive-relative` 这类带根或带盘符但 is_absolute() 为假的形式，
    // join 时会整体替换基准路径逃出文档目录，这里按路径组件直接拒绝
    if rel_path
        .components()
        .any(|component| matches!(component, Component::RootDir | Component::Prefix(_)))
    {
        return Ok(None);
    }

    let parent_steps = rel_path
        .components()
        .filter(|component| matches!(component, Component::ParentDir))
        .count();
    if parent_steps > MAX_RELATIVE_PARENT_STEPS {
        return Ok(None);
    }

    let base_path = Path::new(base_file);
    let Some(parent) = base_path.parent() else {
        return Ok(None);
    };

    let candidate = parent.join(rel_path);
    if !candidate.exists() {
        return Ok(None);
    }

    let canonical = fs::canonicalize(&candidate).unwrap_or(candidate);
    if !canonical.is_file() {
        return Ok(None);
    }

    Ok(Some(canonical))
}

/// 在系统文件管理器中定位并选中指定磁盘路径（共享底层实现）。
fn reveal_path_in_file_manager(target: &Path) -> Result<(), String> {
    if !target.exists() {
        return Err("File no longer exists on disk.".to_string());
    }

    #[cfg(target_os = "macos")]
    let spawn_result = Command::new("open").arg("-R").arg(target).spawn();

    #[cfg(target_os = "windows")]
    let spawn_result = {
        let cleaned = strip_windows_verbatim_prefix(&target.to_string_lossy());
        Command::new("explorer")
            .arg(format!("/select,{cleaned}"))
            .spawn()
    };

    #[cfg(all(unix, not(target_os = "macos")))]
    let spawn_result = Command::new("xdg-open")
        .arg(target.parent().unwrap_or(target))
        .spawn();

    spawn_result
        .map(|_| ())
        .map_err(|err| format!("Failed to reveal file: {}", err))
}

/// 在系统文件管理器中定位并选中已打开的文档（macOS 访达 / Windows 资源管理器 / Linux 文件管理器）。
#[tauri::command]
pub fn reveal_in_file_manager(
    path: String,
    opened: State<'_, OpenedPaths>,
) -> Result<(), String> {
    let target = Path::new(&path);
    if !opened.contains(target) {
        return Err(ERR_NOT_OPENED.to_string());
    }
    reveal_path_in_file_manager(target)
}

/// 在系统文件管理器中定位已信任文档里的相对本地文件链接（如 `./LICENSE`）。
///
/// 不将目标加入读写或 asset 协议白名单，也不直接执行文件，仅高亮选中它。
#[tauri::command]
pub fn reveal_relative_file(
    opened: State<'_, OpenedPaths>,
    base_file: String,
    relative: String,
) -> Result<bool, String> {
    if !opened.contains(Path::new(&base_file)) {
        return Err(ERR_NOT_OPENED.to_string());
    }
    let Some(canonical) = resolve_relative_path_inner(&base_file, &relative)? else {
        return Ok(false);
    };
    reveal_path_in_file_manager(&canonical)?;
    Ok(true)
}

// -----------------------------------------------------------------------------------------------
// 侧栏 Markdown 文件树扫描、树内打开与新建
// -----------------------------------------------------------------------------------------------

fn is_ignored_tree_dir(name: &str) -> bool {
    name.starts_with('.')
        || IGNORED_TREE_DIRS
            .iter()
            .any(|ignored| name.eq_ignore_ascii_case(ignored))
}

fn is_day_markdown_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.len() < 13 || !name.to_ascii_lowercase().ends_with(".md") {
        return false;
    }
    let stem = &name[..name.len() - 3];
    let sb = stem.as_bytes();
    sb.len() == 10
        && sb[4] == b'-'
        && sb[7] == b'-'
        && sb
            .iter()
            .enumerate()
            .all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
}

fn scan_markdown_dir(
    dir: &Path,
    depth: usize,
    node_count: &mut usize,
    truncated: &mut bool,
) -> Vec<FileTreeNode> {
    if depth > MAX_TREE_DEPTH || *node_count >= MAX_TREE_NODES {
        if *node_count >= MAX_TREE_NODES {
            *truncated = true;
        }
        return Vec::new();
    }

    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };

    let mut dirs: Vec<FileTreeNode> = Vec::new();
    let mut files: Vec<FileTreeNode> = Vec::new();

    for entry in entries.filter_map(Result::ok) {
        if *node_count >= MAX_TREE_NODES {
            *truncated = true;
            break;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        // 跳过符号链接，防止循环引用或越界逃出用户选择的目录
        if file_type.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let entry_path = entry.path();
        if file_type.is_dir() {
            if is_ignored_tree_dir(&name) {
                continue;
            }
            let children = scan_markdown_dir(&entry_path, depth + 1, node_count, truncated);
            if !children.is_empty() {
                *node_count += 1;
                dirs.push(FileTreeNode {
                    name,
                    path: strip_windows_verbatim_prefix(&entry_path.to_string_lossy()),
                    is_dir: true,
                    children,
                });
            }
        } else if file_type.is_file() && is_supported_markdown(&entry_path) {
            *node_count += 1;
            files.push(FileTreeNode {
                name,
                path: strip_windows_verbatim_prefix(&entry_path.to_string_lossy()),
                is_dir: false,
                children: Vec::new(),
            });
        }
    }

    dirs.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    // 每日随记文件（YYYY-MM-DD.md）优先按日期倒序排在最前（最新一天置顶），其余普通文档按名称升序紧随其后
    let (mut daily_files, mut other_files): (Vec<FileTreeNode>, Vec<FileTreeNode>) =
        files.into_iter().partition(|f| is_day_markdown_name(&f.name));
    daily_files.sort_by(|a, b| b.name.cmp(&a.name));
    other_files.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));

    dirs.extend(daily_files);
    dirs.extend(other_files);
    dirs
}

pub fn list_markdown_tree_inner(root_path: &Path) -> Result<FileTreePayload, String> {
    let canonical = fs::canonicalize(root_path)
        .map_err(|err| format!("Failed to access folder: {}", err))?;
    if !canonical.is_dir() {
        return Err("Target path is not a directory".to_string());
    }
    let clean_root = strip_windows_verbatim_prefix(&canonical.to_string_lossy());
    let root_name = Path::new(&clean_root)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&clean_root)
        .to_string();

    let mut count = 0usize;
    let mut truncated = false;
    let nodes = scan_markdown_dir(&canonical, 0, &mut count, &mut truncated);
    Ok(FileTreePayload {
        root_path: clean_root,
        root_name,
        truncated,
        nodes,
    })
}

fn verify_within_root(root_path: &Path, candidate: &Path) -> Result<PathBuf, String> {
    let root_canon = fs::canonicalize(root_path)
        .map_err(|err| format!("Failed to resolve root directory: {}", err))?;
    let target_canon = fs::canonicalize(candidate)
        .map_err(|err| format!("Failed to resolve target path: {}", err))?;
    if !target_canon.starts_with(&root_canon) {
        return Err("Target path escapes trusted folder".to_string());
    }
    Ok(target_canon)
}

fn sanitize_new_markdown_name(raw_name: &str) -> Result<String, String> {
    let trimmed = raw_name.trim();
    if trimmed.is_empty() {
        return Err("File name cannot be empty".to_string());
    }
    if trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.chars().any(|c| c.is_control() || matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|'))
    {
        return Err("File name contains invalid characters".to_string());
    }
    if is_supported_markdown(Path::new(trimmed)) {
        Ok(trimmed.to_string())
    } else {
        Ok(format!("{}.md", trimmed))
    }
}

pub fn create_markdown_in_folder_inner(
    root_path: &Path,
    parent_dir: &Path,
    raw_name: &str,
) -> Result<FilePayload, String> {
    let parent_canon = verify_within_root(root_path, parent_dir)?;
    if !parent_canon.is_dir() {
        return Err("Parent path is not a directory".to_string());
    }
    let file_name = sanitize_new_markdown_name(raw_name)?;
    let target_path = parent_canon.join(&file_name);
    if target_path.exists() {
        return Err(format!("File already exists: {}", file_name));
    }
    let stem = target_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled");
    let initial_body = if is_day_markdown_name(&file_name) {
        format!("# {} 学习随记\n\n", stem)
    } else {
        format!("# {}\n\n", stem)
    };
    let clean_target = strip_windows_verbatim_prefix(&target_path.to_string_lossy());
    write_markdown_file_inner(clean_target.clone(), initial_body)?;
    read_markdown_file_inner(clean_target)
}

/// 扫描已信任目录下的 Markdown 文件树。
#[tauri::command]
pub fn list_markdown_tree(
    root_path: String,
    opened_folders: State<'_, OpenedFolders>,
) -> Result<FileTreePayload, String> {
    let root = Path::new(&root_path);
    if !opened_folders.contains(root) {
        return Err(ERR_FOLDER_NOT_OPENED.to_string());
    }
    list_markdown_tree_inner(root)
}

/// 从已信任文件树中打开指定的 Markdown 文件（校验边界并登记至 `OpenedPaths`）。
#[tauri::command]
pub fn open_markdown_from_tree(
    root_path: String,
    file_path: String,
    opened_folders: State<'_, OpenedFolders>,
    opened_paths: State<'_, OpenedPaths>,
) -> Result<FilePayload, String> {
    let root = Path::new(&root_path);
    if !opened_folders.contains(root) {
        return Err(ERR_FOLDER_NOT_OPENED.to_string());
    }
    let target_canon = verify_within_root(root, Path::new(&file_path))?;
    if !target_canon.is_file() || !is_supported_markdown(&target_canon) {
        return Err("Unsupported or missing Markdown file".to_string());
    }
    let clean_target = strip_windows_verbatim_prefix(&target_canon.to_string_lossy());
    opened_paths.register(Path::new(&clean_target));
    read_markdown_file_inner(clean_target)
}

/// 在已信任文件树目录内新建 Markdown 文件并立即登记可读写权限。
#[tauri::command]
pub fn create_markdown_in_folder(
    root_path: String,
    parent_dir: String,
    file_name: String,
    opened_folders: State<'_, OpenedFolders>,
    opened_paths: State<'_, OpenedPaths>,
) -> Result<FilePayload, String> {
    let root = Path::new(&root_path);
    if !opened_folders.contains(root) {
        return Err(ERR_FOLDER_NOT_OPENED.to_string());
    }
    let payload = create_markdown_in_folder_inner(root, Path::new(&parent_dir), &file_name)?;
    opened_paths.register(Path::new(&payload.path));
    Ok(payload)
}

// -----------------------------------------------------------------------------------------------
// 单元测试
// -----------------------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_markdown_extensions_case_insensitively() {
        assert!(is_supported_markdown(Path::new("notes/readme.md")));
        assert!(is_supported_markdown(Path::new("notes/ARTICLE.MD")));
        assert!(is_supported_markdown(Path::new("notes/spec.markdown")));
        assert!(is_supported_markdown(Path::new("notes/legacy.mdown")));
        assert!(is_supported_markdown(Path::new("notes/draft.mkd")));
        assert!(is_supported_markdown(Path::new("notes/guide.MKDN")));
        assert!(!is_supported_markdown(Path::new("notes/doc.pdf")));
        assert!(!is_supported_markdown(Path::new("notes/plain.txt")));
        assert!(!is_supported_markdown(Path::new("notes/no_ext")));
    }

    #[test]
    fn splits_non_home_path_into_clean_segments() {
        let segments = split_path_segments(Path::new("/tmp/arolia/sample.md"));
        assert_eq!(segments, vec!["tmp", "arolia", "sample.md"]);
    }

    #[test]
    fn roundtrips_markdown_file_read_and_write() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock should be after epoch")
            .as_nanos();
        let test_path = std::env::temp_dir().join(format!("arolia_test_{}.md", unique));
        let path_str = test_path.to_string_lossy().into_owned();
        let body = "# Title\n\nHello Arolia.\n".to_string();

        write_markdown_file_inner(path_str.clone(), body.clone()).expect("write should succeed");
        let loaded = read_markdown_file_inner(path_str).expect("read should succeed");

        assert_eq!(loaded.content, body);
        assert!(loaded.file_name.ends_with(".md"));
        assert!(!loaded.path_segments.is_empty());

        let _ = fs::remove_file(&test_path);
    }

    #[test]
    fn allows_only_safe_external_url_schemes() {
        assert!(is_allowed_external_url("https://example.com"));
        assert!(is_allowed_external_url("HTTP://example.com/docs"));
        assert!(is_allowed_external_url("mailto:hello@example.com"));
        assert!(!is_allowed_external_url("javascript:alert(1)"));
        assert!(!is_allowed_external_url("file:///etc/passwd"));
        assert!(!is_allowed_external_url("./LICENSE"));
    }

    #[test]
    fn resolves_existing_relative_sibling_path() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock should be after epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("arolia_rel_test_{}", unique));
        fs::create_dir_all(&dir).expect("create temp dir");
        let base_doc = dir.join("README.md");
        let target_doc = dir.join("LICENSE");
        fs::write(&base_doc, "# README").expect("write base");
        fs::write(&target_doc, "Apache").expect("write target");

        let resolved = resolve_relative_path_inner(
            &base_doc.to_string_lossy(),
            "./LICENSE#section-1",
        )
        .expect("resolve should succeed");

        assert!(resolved.is_some());
        assert!(resolved.unwrap().ends_with("LICENSE"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn decodes_percent_safely_with_non_ascii_after_percent() {
        assert_eq!(decode_percent("50%折扣.png"), "50%折扣.png");
        assert_eq!(decode_percent("100%"), "100%");
        assert_eq!(decode_percent("hello%20%E4%B8%AD%E6%96%87.md"), "hello 中文.md");
    }

    #[test]
    fn strips_utf8_bom_when_reading_markdown() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock should be after epoch")
            .as_nanos();
        let test_path = std::env::temp_dir().join(format!("arolia_bom_test_{}.md", unique));
        fs::write(&test_path, "\u{feff}# Heading\n\nBody").expect("write bom file");

        let loaded = read_markdown_file_inner(test_path.to_string_lossy().into_owned())
            .expect("read bom file");
        assert_eq!(loaded.content, "# Heading\n\nBody");

        let _ = fs::remove_file(&test_path);
    }

    #[test]
    fn rejects_absolute_and_excessive_parent_relative_paths() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock should be after epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("arolia_rel_guard_{}", unique));
        let nested = dir.join("a/b/c/d");
        fs::create_dir_all(&nested).expect("create nested dirs");
        let base_doc = nested.join("note.md");
        let target_doc = dir.join("top.md");
        fs::write(&base_doc, "# Note").expect("write base");
        fs::write(&target_doc, "# Top").expect("write top");

        let abs_res = resolve_relative_path_inner(
            &base_doc.to_string_lossy(),
            &target_doc.to_string_lossy(),
        )
        .expect("absolute path should not error");
        assert!(abs_res.is_none());

        let deep_res = resolve_relative_path_inner(
            &base_doc.to_string_lossy(),
            "../../../../top.md",
        )
        .expect("deep traversal should not error");
        assert!(deep_res.is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn rejects_windows_rooted_and_drive_relative_paths() {
        // Windows 语义下 `\rooted` 与 `C:drive-relative` 的 is_absolute() 为假，
        // join 却会整体替换基准路径逃出文档目录；守卫必须在拼接前拦下
        let base = "C:\\docs\\note.md";
        for evil in [
            "\\Windows\\win.ini",
            "C:Windows\\win.ini",
            "\\\\localhost\\c$\\Windows\\win.ini",
            "\\\\?\\C:\\Windows\\win.ini",
        ] {
            let resolved =
                resolve_relative_path_inner(base, evil).expect("guard should not error");
            assert!(resolved.is_none(), "should reject {evil}");
        }
    }

    #[test]
    fn registers_and_matches_opened_paths() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock should be after epoch")
            .as_nanos();
        let test_path = std::env::temp_dir().join(format!("arolia_open_test_{}.md", unique));
        fs::write(&test_path, "# Opened").expect("write test file");

        let opened = OpenedPaths::default();
        assert!(!opened.contains(&test_path));

        opened.register(&test_path);
        assert!(opened.contains(&test_path));
        // 规范化形式与原始形式都能命中，覆盖 Windows `\\?\` 前缀差异
        let canonical = fs::canonicalize(&test_path).expect("canonicalize");
        assert!(opened.contains(&canonical));

        let _ = fs::remove_file(&test_path);
    }

    #[test]
    fn inspects_file_signature_for_existing_and_missing_files() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock should be after epoch")
            .as_nanos();
        let test_path = std::env::temp_dir().join(format!("arolia_sig_test_{}.md", unique));

        let missing = inspect_file_signature(&test_path);
        assert!(!missing.exists);
        assert!(missing.modified_ms.is_none());
        assert!(missing.len.is_none());

        let saved_sig = write_markdown_file_inner(
            test_path.to_string_lossy().into_owned(),
            "# First".to_string(),
        )
        .expect("write should return signature");
        assert!(saved_sig.exists);
        assert_eq!(saved_sig.len, Some(7));

        let updated_sig = write_markdown_file_inner(
            test_path.to_string_lossy().into_owned(),
            "# First\nMore content".to_string(),
        )
        .expect("second write should return signature");
        assert!(updated_sig.exists);
        assert_eq!(updated_sig.len, Some(20));

        let _ = fs::remove_file(&test_path);
    }

    #[test]
    fn strips_windows_verbatim_prefix_safely() {
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\C:\Users\Ori\note.md"),
            r"C:\Users\Ori\note.md"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\UNC\server\share\note.md"),
            r"\\server\share\note.md"
        );
        assert_eq!(
            strip_windows_verbatim_prefix("/Users/orivale/note.md"),
            "/Users/orivale/note.md"
        );
    }

    #[test]
    fn classifies_relative_target_by_least_privilege() {
        assert_eq!(
            classify_relative_target(Path::new("./CHANGELOG.md")),
            RelativeTargetKind::Markdown
        );
        assert_eq!(
            classify_relative_target(Path::new("./guide.MKDN")),
            RelativeTargetKind::Markdown
        );
        assert_eq!(
            classify_relative_target(Path::new("./assets/App_Icon.png")),
            RelativeTargetKind::Image
        );
        assert_eq!(
            classify_relative_target(Path::new("./logo.SVG")),
            RelativeTargetKind::Image
        );
        assert_eq!(
            classify_relative_target(Path::new("./LICENSE")),
            RelativeTargetKind::Other
        );
        assert_eq!(
            classify_relative_target(Path::new("./.env")),
            RelativeTargetKind::Other
        );
    }

    #[cfg(windows)]
    #[test]
    fn normalizes_windows_path_keys_case_and_separator_insensitively() {
        assert_eq!(
            normalize_path_key(Path::new(r"c:/Users/Ori/note.md")),
            normalize_path_key(Path::new(r"\\?\C:\users\ori\note.md"))
        );
        assert_eq!(
            normalize_path_key(Path::new(r"C:\Users\Ori\")),
            r"c:\users\ori"
        );
    }

    #[test]
    fn scans_markdown_tree_and_sorts_daily_notes_descending() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("pinflow_tree_test_{}", unique));
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::create_dir_all(root.join("empty_dir")).unwrap();
        fs::create_dir_all(root.join("sub")).unwrap();
        fs::write(root.join(".git/HEAD.md"), "ignored").unwrap();
        fs::write(root.join("2026-12-30.md"), "# Day 1").unwrap();
        fs::write(root.join("2026-12-31.md"), "# Day 2").unwrap();
        fs::write(root.join("alpha.md"), "# Alpha").unwrap();
        fs::write(root.join("ignore.txt"), "plain").unwrap();
        fs::write(root.join("sub/guide.md"), "# Guide").unwrap();

        let tree = list_markdown_tree_inner(&root).expect("scan tree");
        assert!(!tree.truncated);
        assert_eq!(tree.nodes.len(), 4);
        assert!(tree.nodes[0].is_dir);
        assert_eq!(tree.nodes[0].name, "sub");
        assert_eq!(tree.nodes[0].children.len(), 1);
        assert_eq!(tree.nodes[1].name, "2026-12-31.md");
        assert_eq!(tree.nodes[2].name, "2026-12-30.md");
        assert_eq!(tree.nodes[3].name, "alpha.md");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn creates_markdown_in_folder_and_blocks_traversal() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("pinflow_create_test_{}", unique));
        fs::create_dir_all(&root).unwrap();

        let created =
            create_markdown_in_folder_inner(&root, &root, "学习笔记").expect("create note");
        assert_eq!(created.file_name, "学习笔记.md");
        assert!(created.content.starts_with("# 学习笔记"));

        assert!(create_markdown_in_folder_inner(&root, &root, "学习笔记.md").is_err());
        assert!(create_markdown_in_folder_inner(&root, &root, "../escape.md").is_err());

        let _ = fs::remove_dir_all(&root);
    }
}
