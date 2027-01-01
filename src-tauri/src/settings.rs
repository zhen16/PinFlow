// ===============================================================================================
// 应用偏好与运行状态持久化 (settings)
// ===============================================================================================
// 职责：隔离管理用户偏好 `config.json` 与运行期状态 `state.json`（窗口几何、会话、阅读进度）的原子读写。
// 边界：只保存偏好设置、窗口边界、会话路径、最近打开列表与阅读进度；绝不存储用户未保存的文档正文。

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};

// -----------------------------------------------------------------------------------------------
// 路径、上限常量与数据模型
// -----------------------------------------------------------------------------------------------

static CONFIG_WRITE_SEQ: AtomicU64 = AtomicU64::new(1);

/// 配置文件与运行状态文件名及各平台的标准目录名（沿用 Ori Vale 跨项目约定：macOS/Windows 首字母大写，Linux 全小写）。
const CONFIG_FILE_NAME: &str = "config.json";
const STATE_FILE_NAME: &str = "state.json";

#[cfg(any(target_os = "macos", target_os = "windows"))]
const CONFIG_DIR_NAME: &str = "com.orivale.Arolia";
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
const CONFIG_DIR_NAME: &str = "com.orivale.arolia";

/// 最近打开文件列表、会话恢复标签与阅读进度记录的保留上限。
pub const MAX_RECENT_FILES: usize = 10;
pub const MAX_LAST_OPEN_FILES: usize = 50;
pub const MAX_READING_POSITIONS: usize = 50;

/// 窗口尺寸与位置（逻辑像素）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WindowBounds {
    pub width: f64,
    pub height: f64,
    pub x: Option<f64>,
    pub y: Option<f64>,
}

impl Default for WindowBounds {
    fn default() -> Self {
        Self {
            width: DEFAULT_WINDOW_WIDTH,
            height: DEFAULT_WINDOW_HEIGHT,
            x: None,
            y: None,
        }
    }
}

/// 对应设置弹窗「外观与通用」分组的配置。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GeneralSettings {
    pub theme: String,
    pub language: String,
    pub link_open_mode: String,
    pub motion_preset: String,
    pub quit_when_last_tab_closes: bool,
    pub restore_session: bool,
    pub remember_reading_position: bool,
    pub auto_save: bool,
    pub auto_save_delay: String,
    pub auto_save_on_blur: bool,
    pub show_line_numbers: bool,
}

impl Default for GeneralSettings {
    fn default() -> Self {
        Self {
            theme: "follow_system".to_string(),
            language: "follow_system".to_string(),
            link_open_mode: "cmd_click".to_string(),
            motion_preset: "follow_system".to_string(),
            quit_when_last_tab_closes: false,
            restore_session: true,
            remember_reading_position: true,
            auto_save: false,
            auto_save_delay: "3s".to_string(),
            auto_save_on_blur: true,
            show_line_numbers: true,
        }
    }
}

/// 对应设置弹窗「阅读排版」分组的配置。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TypographySettings {
    pub font_family: String,
    pub font_size: u32,
    pub line_height: f64,
    pub letter_spacing: String,
    pub line_width: u32,
}

impl Default for TypographySettings {
    fn default() -> Self {
        Self {
            font_family: "sans".to_string(),
            font_size: 16,
            line_height: 1.75,
            letter_spacing: "normal".to_string(),
            line_width: 760,
        }
    }
}

/// 对应设置弹窗「底部栏」分组的配置。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BottomBarSettings {
    pub show_path_bar: bool,
    pub show_copy_path: bool,
    pub show_reveal_in_file_manager: bool,
    pub show_word_count: bool,
}

impl Default for BottomBarSettings {
    fn default() -> Self {
        Self {
            show_path_bar: true,
            show_copy_path: true,
            show_reveal_in_file_manager: false,
            show_word_count: true,
        }
    }
}

/// 界面视图与标签会话记忆（保存于 `state.json`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionState {
    pub edit_mode: String,
    pub outline_open: bool,
    pub outline_tab: String,
    pub file_tree_root: Option<String>,
    pub last_open_files: Vec<String>,
    pub last_active_file: Option<String>,
    pub recent_files: Vec<String>,
}

impl Default for SessionState {
    fn default() -> Self {
        Self {
            edit_mode: "typeset".to_string(),
            outline_open: false,
            outline_tab: "outline".to_string(),
            file_tree_root: None,
            last_open_files: Vec::new(),
            last_active_file: None,
            recent_files: Vec::new(),
        }
    }
}

/// Arolia 持久化到本地 `config.json` 的纯粹用户偏好配置。
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppConfig {
    pub general: GeneralSettings,
    pub typography: TypographySettings,
    pub bottom_bar: BottomBarSettings,
}

/// 首次启动时的默认窗口尺寸与最小安全尺寸（逻辑像素）。
pub const DEFAULT_WINDOW_WIDTH: f64 = 1360.0;
pub const DEFAULT_WINDOW_HEIGHT: f64 = 880.0;
pub const MIN_WINDOW_WIDTH: f64 = 900.0;
pub const MIN_WINDOW_HEIGHT: f64 = 600.0;

/// 阅读排版参数的安全上下界。
pub const MIN_FONT_SIZE: u32 = 12;
pub const MAX_FONT_SIZE: u32 = 22;
pub const MIN_LINE_HEIGHT: f64 = 1.45;
pub const MAX_LINE_HEIGHT: f64 = 2.1;

/// 单篇文档的上次阅读进度记录（比例范围 0.0–1.0）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReadingPositionEntry {
    pub path: String,
    pub ratio: f64,
}

impl Default for ReadingPositionEntry {
    fn default() -> Self {
        Self {
            path: String::new(),
            ratio: 0.0,
        }
    }
}

/// 独立保存在 `state.json` 的运行期界面状态（与用户偏好设置 `config.json` 隔离）。
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppState {
    pub window: WindowBounds,
    pub session: SessionState,
    pub reading_positions: Vec<ReadingPositionEntry>,
}

/// 内存中实时跟踪当前窗口边界的状态容器，退出时与前端配置一并落盘。
pub struct LiveWindowBounds(pub Mutex<WindowBounds>);

// -----------------------------------------------------------------------------------------------
// 路径解析与边界校验
// -----------------------------------------------------------------------------------------------

/// 解析当前平台标准应用目录，供 `config.json` 与 `state.json` 共用。
fn app_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .config_dir()
        .map_err(|err| format!("Failed to resolve user config directory: {}", err))?;
    Ok(base.join(CONFIG_DIR_NAME))
}

/// 解析当前平台标准应用配置目录中的 `config.json` 路径。
pub fn config_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join(CONFIG_FILE_NAME))
}

/// 解析当前平台标准应用目录中的 `state.json` 路径。
pub fn state_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join(STATE_FILE_NAME))
}

/// 按既定顺序去重并裁剪最近打开的文件列表，最多保留 [MAX_RECENT_FILES] 条。
pub fn normalize_recent_files(files: Vec<String>) -> Vec<String> {
    let mut normalized = Vec::with_capacity(MAX_RECENT_FILES);
    for path in files {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !normalized.iter().any(|existing| existing == trimmed) {
            normalized.push(trimmed.to_string());
            if normalized.len() >= MAX_RECENT_FILES {
                break;
            }
        }
    }
    normalized
}

/// 清洗并钳制读入或待写入的配置值，保证字号、行高、链接模式和最近列表始终处于合法范围。
pub fn normalize_config(mut config: AppConfig) -> AppConfig {
    config.typography.font_size = config
        .typography
        .font_size
        .clamp(MIN_FONT_SIZE, MAX_FONT_SIZE);

    if config.typography.line_height.is_finite() {
        let clamped = config
            .typography
            .line_height
            .clamp(MIN_LINE_HEIGHT, MAX_LINE_HEIGHT);
        config.typography.line_height = (clamped * 100.0).round() / 100.0;
    } else {
        config.typography.line_height = TypographySettings::default().line_height;
    }

    if !matches!(
        config.general.theme.as_str(),
        "follow_system" | "light" | "dark"
    ) {
        config.general.theme = "follow_system".to_string();
    }

    if !matches!(
        config.general.language.as_str(),
        "follow_system" | "zh_CN" | "en"
    ) {
        config.general.language = "follow_system".to_string();
    }

    if config.general.link_open_mode != "cmd_click" && config.general.link_open_mode != "click" {
        config.general.link_open_mode = "cmd_click".to_string();
    }

    if !matches!(
        config.general.motion_preset.as_str(),
        "follow_system" | "reduced" | "standard" | "lively"
    ) {
        config.general.motion_preset = "follow_system".to_string();
    }

    if !matches!(
        config.general.auto_save_delay.as_str(),
        "off" | "1s" | "3s" | "5s"
    ) {
        config.general.auto_save_delay = "3s".to_string();
    }

    if !matches!(
        config.typography.font_family.as_str(),
        "sans" | "serif" | "mono"
    ) {
        config.typography.font_family = "sans".to_string();
    }

    if !matches!(
        config.typography.letter_spacing.as_str(),
        "normal" | "relaxed" | "wide"
    ) {
        config.typography.letter_spacing = "normal".to_string();
    }

    if !matches!(config.typography.line_width, 680 | 760 | 860) {
        config.typography.line_width = TypographySettings::default().line_width;
    }

    config
}

// -----------------------------------------------------------------------------------------------
// 原子持久化与 Tauri 命令
// -----------------------------------------------------------------------------------------------

/// 从指定路径读取配置；文件不存在或 JSON 损坏时安静回退到默认值。
pub fn load_config_from_path(path: &Path) -> AppConfig {
    let Ok(raw) = fs::read_to_string(path) else {
        return AppConfig::default();
    };
    let config = serde_json::from_str::<AppConfig>(&raw).unwrap_or_default();
    normalize_config(config)
}

/// 以同目录临时文件 + 刷盘 + 重命名的方式原子写入 JSON，供 `config.json` 与 `state.json` 共用。
fn write_json_atomically(path: &Path, file_tag: &str, payload: &str) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("Failed to resolve {} parent directory.", file_tag))?;
    fs::create_dir_all(parent)
        .map_err(|err| format!("Failed to create {} directory: {}", file_tag, err))?;

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = CONFIG_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(
        ".{}.{}-{}-{}.tmp",
        file_tag,
        std::process::id(),
        stamp,
        seq
    ));

    let write_result = (|| -> std::io::Result<()> {
        let mut file = fs::File::create(&tmp_path)?;
        file.write_all(payload.as_bytes())?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp_path, path)?;
        Ok(())
    })();

    if let Err(err) = write_result {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to replace {} file: {}", file_tag, err));
    }

    Ok(())
}

/// 原子写入 `config.json`，防止写半截损坏配置。
pub fn save_config_to_path(path: &Path, config: &AppConfig) -> Result<(), String> {
    let clean = normalize_config(config.clone());
    let payload = serde_json::to_string_pretty(&clean)
        .map_err(|err| format!("Failed to serialize config: {}", err))?;
    write_json_atomically(path, CONFIG_FILE_NAME, &payload)
}

/// 清洗并裁剪运行期状态：规范编辑模式与最近文件列表，并按先入先保留去重阅读进度（上限 50 篇，比例钳制到 `0.0..=1.0`）。
pub fn normalize_app_state(mut state: AppState) -> AppState {
    // 非法编辑模式值回退为排版视图，与前端 EditMode 联合类型保持一致
    if !matches!(state.session.edit_mode.as_str(), "typeset" | "source") {
        state.session.edit_mode = "typeset".to_string();
    }
    if !matches!(state.session.outline_tab.as_str(), "outline" | "files") {
        state.session.outline_tab = "outline".to_string();
    }
    state.session.file_tree_root = state.session.file_tree_root.and_then(|raw| {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    });
    state.session.recent_files = normalize_recent_files(state.session.recent_files);

    let mut clean_open_files = Vec::with_capacity(MAX_LAST_OPEN_FILES);
    for path in state.session.last_open_files {
        let trimmed = path.trim();
        if trimmed.is_empty() || !crate::files::is_supported_markdown(Path::new(trimmed)) {
            continue;
        }
        if !clean_open_files.iter().any(|existing| existing == trimmed) {
            clean_open_files.push(trimmed.to_string());
            if clean_open_files.len() >= MAX_LAST_OPEN_FILES {
                break;
            }
        }
    }
    state.session.last_open_files = clean_open_files;

    state.session.last_active_file = state.session.last_active_file.and_then(|raw| {
        let trimmed = raw.trim();
        if trimmed.is_empty() || !crate::files::is_supported_markdown(Path::new(trimmed)) {
            return None;
        }
        if !state.session.last_open_files.is_empty()
            && !state
                .session
                .last_open_files
                .iter()
                .any(|existing| existing == trimmed)
        {
            return None;
        }
        Some(trimmed.to_string())
    });

    let mut normalized = Vec::with_capacity(MAX_READING_POSITIONS);
    for entry in state.reading_positions {
        let trimmed = entry.path.trim();
        if trimmed.is_empty() || !entry.ratio.is_finite() {
            continue;
        }
        if normalized
            .iter()
            .any(|existing: &ReadingPositionEntry| existing.path == trimmed)
        {
            continue;
        }
        let clamped = entry.ratio.clamp(0.0, 1.0);
        let rounded = (clamped * 10_000.0).round() / 10_000.0;
        normalized.push(ReadingPositionEntry {
            path: trimmed.to_string(),
            ratio: rounded,
        });
        if normalized.len() >= MAX_READING_POSITIONS {
            break;
        }
    }
    state.reading_positions = normalized;
    state
}

/// 从指定路径读取 `state.json`；文件不存在或损坏时安静回退到默认状态。
pub fn load_app_state_from_path(path: &Path) -> AppState {
    let Ok(raw) = fs::read_to_string(path) else {
        return AppState::default();
    };
    let state = serde_json::from_str::<AppState>(&raw).unwrap_or_default();
    normalize_app_state(state)
}

/// 原子写入 `state.json`。
pub fn save_app_state_to_path(path: &Path, state: &AppState) -> Result<(), String> {
    let clean = normalize_app_state(state.clone());
    let payload = serde_json::to_string_pretty(&clean)
        .map_err(|err| format!("Failed to serialize app state: {}", err))?;
    write_json_atomically(path, STATE_FILE_NAME, &payload)
}

/// 读取当前持久化的用户偏好配置（`config.json`）。
#[tauri::command]
pub fn load_app_config(app: AppHandle) -> Result<AppConfig, String> {
    let path = config_file_path(&app)?;
    Ok(load_config_from_path(&path))
}

/// 保存前端提交的用户偏好配置（`config.json`）。
#[tauri::command]
pub fn save_app_config(app: AppHandle, config: AppConfig) -> Result<(), String> {
    let path = config_file_path(&app)?;
    save_config_to_path(&path, &config)?;
    let _ = app.emit("pinflow://config-updated", &config);
    Ok(())
}

/// 读取独立存放于 `state.json` 的运行期状态，并附带内存中最新的窗口尺寸。
#[tauri::command]
pub fn load_app_state(
    app: AppHandle,
    bounds: State<'_, LiveWindowBounds>,
) -> Result<AppState, String> {
    let path = state_file_path(&app)?;
    let mut state = load_app_state_from_path(&path);
    if let Ok(live) = bounds.0.lock() {
        state.window = live.clone();
    }
    Ok(state)
}

/// 保存前端提交的运行期状态至 `state.json`，并自动合并 Rust 侧实时跟踪的窗口大小与位置。
#[tauri::command]
pub fn save_app_state(
    app: AppHandle,
    bounds: State<'_, LiveWindowBounds>,
    mut state: AppState,
) -> Result<(), String> {
    if let Ok(live) = bounds.0.lock() {
        state.window = live.clone();
    }
    let path = state_file_path(&app)?;
    save_app_state_to_path(&path, &state)
}

// -----------------------------------------------------------------------------------------------
// 单元测试
// -----------------------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn falls_back_to_defaults_when_config_missing_or_corrupt() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let temp_file = std::env::temp_dir().join(format!("arolia_cfg_missing_{}.json", unique));
        assert_eq!(load_config_from_path(&temp_file), AppConfig::default());

        fs::write(&temp_file, "{ not valid json").expect("write corrupt file");
        assert_eq!(load_config_from_path(&temp_file), AppConfig::default());
        let _ = fs::remove_file(&temp_file);
    }

    #[test]
    fn roundtrips_grouped_config_and_clamps_bounds() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("arolia_cfg_roundtrip_{}", unique));
        let path = dir.join("config.json");

        let mut cfg = AppConfig::default();
        cfg.general.theme = "dark".to_string();
        cfg.general.link_open_mode = "click".to_string();
        cfg.general.motion_preset = "lively".to_string();
        cfg.general.quit_when_last_tab_closes = true;
        cfg.general.remember_reading_position = false;
        cfg.general.auto_save = true;
        cfg.general.auto_save_delay = "invalid".to_string(); // 非法值落盘应回退为 3s
        cfg.general.auto_save_on_blur = false;
        cfg.typography.font_family = "serif".to_string();
        cfg.typography.font_size = 10; // 低于最小值 12，落盘应钳制到 12
        cfg.typography.line_height = 1.9;
        cfg.bottom_bar.show_reveal_in_file_manager = true;

        save_config_to_path(&path, &cfg).expect("save config should succeed");
        let loaded = load_config_from_path(&path);
        assert_eq!(loaded.general.theme, "dark");
        assert_eq!(loaded.general.link_open_mode, "click");
        assert_eq!(loaded.general.motion_preset, "lively");
        assert!(loaded.general.quit_when_last_tab_closes);
        assert!(!loaded.general.remember_reading_position);
        assert!(loaded.general.auto_save);
        assert_eq!(loaded.general.auto_save_delay, "3s");
        assert!(!loaded.general.auto_save_on_blur);
        assert_eq!(loaded.typography.font_family, "serif");
        assert_eq!(loaded.typography.font_size, MIN_FONT_SIZE);
        assert_eq!(loaded.typography.line_height, 1.9);
        assert!(loaded.bottom_bar.show_reveal_in_file_manager);

        let raw = fs::read_to_string(&path).expect("read saved config json");
        assert!(raw.contains("\"general\""));
        assert!(raw.contains("\"typography\""));
        assert!(raw.contains("\"bottomBar\""));
        assert!(!raw.contains("\"window\""));
        assert!(!raw.contains("\"session\""));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn normalizes_and_caps_recent_files_to_ten() {
        let items: Vec<String> = (1..=14)
            .map(|idx| format!("/tmp/doc_{}.md", idx))
            .chain(std::iter::once("/tmp/doc_1.md".to_string()))
            .collect();
        let normalized = normalize_recent_files(items);
        assert_eq!(normalized.len(), MAX_RECENT_FILES);
        assert_eq!(normalized.first().map(String::as_str), Some("/tmp/doc_1.md"));
        assert_eq!(normalized.last().map(String::as_str), Some("/tmp/doc_10.md"));
    }

    #[test]
    fn uses_expected_platform_config_dir_naming() {
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        assert_eq!(CONFIG_DIR_NAME, "com.orivale.Arolia");
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        assert_eq!(CONFIG_DIR_NAME, "com.orivale.arolia");
    }

    #[test]
    fn normalizes_clamps_and_caps_reading_state() {
        let mut entries: Vec<ReadingPositionEntry> = (1..=55)
            .map(|idx| ReadingPositionEntry {
                path: format!("/tmp/note_{}.md", idx),
                ratio: (idx as f64) / 100.0,
            })
            .collect();
        entries.insert(
            0,
            ReadingPositionEntry {
                path: " /tmp/clamped.md ".to_string(),
                ratio: 1.45,
            },
        );
        entries.insert(
            1,
            ReadingPositionEntry {
                path: "/tmp/clamped.md".to_string(),
                ratio: 0.25,
            },
        );
        entries.insert(
            2,
            ReadingPositionEntry {
                path: "/tmp/invalid.md".to_string(),
                ratio: f64::NAN,
            },
        );

        let normalized = normalize_app_state(AppState {
            session: SessionState {
                edit_mode: "invalid_mode".to_string(),
                recent_files: vec![" /tmp/a.md ".to_string(), "/tmp/a.md".to_string()],
                ..SessionState::default()
            },
            reading_positions: entries,
            ..AppState::default()
        });
        assert_eq!(normalized.session.edit_mode, "typeset");
        assert_eq!(normalized.session.recent_files, vec!["/tmp/a.md"]);
        assert_eq!(normalized.reading_positions.len(), MAX_READING_POSITIONS);
        assert_eq!(normalized.reading_positions[0].path, "/tmp/clamped.md");
        assert_eq!(normalized.reading_positions[0].ratio, 1.0);
        assert!(normalized
            .reading_positions
            .iter()
            .all(|entry| entry.path != "/tmp/invalid.md"));
    }

    #[test]
    fn roundtrips_reading_state_and_handles_corrupt_file() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("arolia_state_roundtrip_{}", unique));
        let path = dir.join("state.json");

        assert_eq!(load_app_state_from_path(&path), AppState::default());

        let state = AppState {
            window: WindowBounds {
                width: 1440.0,
                height: 920.0,
                x: Some(80.0),
                y: Some(60.0),
            },
            session: SessionState {
                edit_mode: "source".to_string(),
                outline_open: true,
                outline_tab: "files".to_string(),
                file_tree_root: Some("/tmp/notes".to_string()),
                last_open_files: vec!["/tmp/sample.md".to_string()],
                last_active_file: Some("/tmp/sample.md".to_string()),
                recent_files: vec!["/tmp/sample.md".to_string()],
            },
            reading_positions: vec![ReadingPositionEntry {
                path: "/tmp/sample.md".to_string(),
                ratio: 0.345678,
            }],
        };
        save_app_state_to_path(&path, &state).expect("save app state should succeed");
        let loaded = load_app_state_from_path(&path);
        assert_eq!(loaded.window.width, 1440.0);
        assert_eq!(loaded.session.edit_mode, "source");
        assert!(loaded.session.outline_open);
        assert_eq!(loaded.session.outline_tab, "files");
        assert_eq!(loaded.session.file_tree_root.as_deref(), Some("/tmp/notes"));
        assert_eq!(loaded.reading_positions.len(), 1);
        assert_eq!(loaded.reading_positions[0].path, "/tmp/sample.md");
        assert_eq!(loaded.reading_positions[0].ratio, 0.3457);

        let raw = fs::read_to_string(&path).expect("read state json");
        assert!(raw.contains("\"window\""));
        assert!(raw.contains("\"session\""));
        assert!(raw.contains("\"readingPositions\""));

        fs::write(&path, "not json").expect("write corrupt state");
        assert_eq!(load_app_state_from_path(&path), AppState::default());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn falls_back_when_enum_fields_are_invalid() {
        let mut cfg = AppConfig::default();
        cfg.general.theme = "neon".to_string();
        cfg.general.language = "klingon".to_string();
        cfg.general.motion_preset = "bouncy".to_string();
        cfg.typography.font_family = "comic".to_string();
        cfg.typography.letter_spacing = "ultra".to_string();
        cfg.typography.line_width = 9999;

        let normalized = normalize_config(cfg);
        assert_eq!(normalized.general.theme, "follow_system");
        assert_eq!(normalized.general.language, "follow_system");
        assert_eq!(normalized.general.motion_preset, "follow_system");
        assert_eq!(normalized.typography.font_family, "sans");
        assert_eq!(normalized.typography.letter_spacing, "normal");
        assert_eq!(normalized.typography.line_width, 760);
    }

    #[test]
    fn filters_and_caps_last_open_files_to_supported_markdown() {
        let mut files = vec![
            "/tmp/.env".to_string(),
            "/etc/passwd".to_string(),
            " /tmp/keep.md ".to_string(),
            "/tmp/keep.md".to_string(),
        ];
        files.extend((1..=60).map(|idx| format!("/tmp/doc_{idx}.md")));

        let normalized = normalize_app_state(AppState {
            session: SessionState {
                last_open_files: files,
                last_active_file: Some("/tmp/.env".to_string()),
                ..SessionState::default()
            },
            ..AppState::default()
        });

        assert_eq!(normalized.session.last_open_files.len(), MAX_LAST_OPEN_FILES);
        assert_eq!(
            normalized.session.last_open_files.first().map(String::as_str),
            Some("/tmp/keep.md")
        );
        assert!(normalized
            .session
            .last_open_files
            .iter()
            .all(|path| crate::files::is_supported_markdown(Path::new(path))));
        assert_eq!(normalized.session.last_active_file, None);
    }
}
