// ===============================================================================================
// PinFlow 本地工作区存储引擎 (pinflow/workspace)
// ===============================================================================================
// 职责：
// 1. 统一管理本地工作区目录（plans/todos.json 与 notes/YYYY-MM-DD.md），零私有锁库；
// 2. 完整兼容原版 todos.json 数据格式，支持原子持久化、时间段解析与 Markdown/Tab 表格批量导入；
// 3. 按天归档标准 Markdown 随记，支持带时间戳 + 当前活跃时段任务名的闪念追加与同分钟智能归并。

use chrono::Local;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

static ID_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TodoItem {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub time_range: String,
    #[serde(default)]
    pub goal: String,
    #[serde(default)]
    pub done: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WidgetGeometry {
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default = "default_width")]
    pub w: f64,
    #[serde(default = "default_height")]
    pub h: f64,
}

fn default_width() -> f64 {
    424.0
}

fn default_height() -> f64 {
    640.0
}

impl Default for WidgetGeometry {
    fn default() -> Self {
        Self {
            x: None,
            y: None,
            w: default_width(),
            h: default_height(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WidgetState {
    #[serde(default = "default_title")]
    pub title: String,
    #[serde(default = "default_note")]
    pub note: String,
    #[serde(default = "default_mode")]
    pub mode: String, // "top" | "desktop"
    #[serde(default = "default_opacity")]
    pub opacity: f64,
    #[serde(default)]
    pub collapsed: bool,
    #[serde(default)]
    pub geometry: WidgetGeometry,
    #[serde(default)]
    pub todos: Vec<TodoItem>,
}

fn default_title() -> String {
    "今日计划".to_string()
}

fn default_note() -> String {
    "专注完成今日核心目标，保持节奏、劳逸结合。".to_string()
}

fn default_mode() -> String {
    "top".to_string()
}

fn default_opacity() -> f64 {
    0.94
}

impl Default for WidgetState {
    fn default() -> Self {
        let seeds = [
            ("09:00~10:30", "核心学习 / 深度开发", "优先推进今日最重要的一件事"),
            ("10:30~10:45", "短暂休息", "起身活动、喝水放松"),
            ("14:00~16:00", "源码阅读与技术实践", "随时切到「随时记」记录知识点"),
            ("21:00~21:30", "晚间复盘与整理", "点击「大屏整理」精修当天随记"),
        ];
        Self {
            title: default_title(),
            note: default_note(),
            mode: default_mode(),
            opacity: default_opacity(),
            collapsed: false,
            geometry: WidgetGeometry::default(),
            todos: seeds
                .iter()
                .map(|(tr, title, goal)| create_todo(title, tr, goal))
                .collect(),
        }
    }
}

fn gen_id() -> String {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{:x}{:02x}", ts & 0xFFFF_FFFF, seq & 0xFF)
}

pub fn create_todo(title: &str, time_range: &str, goal: &str) -> TodoItem {
    TodoItem {
        id: gen_id(),
        title: title.trim().to_string(),
        time_range: normalize_time_range(time_range),
        goal: goal.trim().to_string(),
        done: false,
    }
}

fn is_dir_writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".pinflow_probe_{}", gen_id()));
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn resolve_portable_workspace_from_exe_dir(
    exe_dir: &Path,
    app_data_dir: Option<PathBuf>,
) -> PathBuf {
    let portable = exe_dir.join("workspace");
    if portable.exists() || is_dir_writable(exe_dir) {
        return portable;
    }
    if let Some(data_dir) = app_data_dir {
        return data_dir.join("workspace");
    }
    portable
}

/// 定位默认工作区目录：开发期优先项目根目录 `workspace/`；发行版优先 `.exe` 同级 `workspace/`（绿色便携），仅当同级无写权限时回退到应用数据目录。
pub fn resolve_workspace_dir(app_data_dir: Option<PathBuf>) -> PathBuf {
    // 1. 仅开发调试构建优先定位到源码项目根目录下的 workspace/，避免发行版硬编码编译机路径
    #[cfg(debug_assertions)]
    {
        let dev_workspace = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .map(|p| p.join("workspace"));
        if let Some(dir) = dev_workspace {
            if dir.exists() {
                return dir;
            }
        }
    }

    // 2. 发行版优先使用可执行程序同级的 workspace/（便携模式），不可写时回退到系统应用数据目录
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            return resolve_portable_workspace_from_exe_dir(parent, app_data_dir);
        }
    }

    // 3. 兜底回退到系统应用数据目录或当前目录
    if let Some(data_dir) = app_data_dir {
        return data_dir.join("workspace");
    }
    PathBuf::from("workspace")
}

pub fn plans_file_path(workspace_dir: &Path) -> PathBuf {
    workspace_dir.join("plans").join("todos.json")
}

pub fn notes_dir_path(workspace_dir: &Path) -> PathBuf {
    workspace_dir.join("notes")
}

pub fn note_file_path(workspace_dir: &Path, day: &str) -> Result<PathBuf, String> {
    let trimmed = day.trim();
    if !is_valid_day_str(trimmed) {
        return Err(format!("无效的日期格式: {trimmed}"));
    }
    Ok(notes_dir_path(workspace_dir).join(format!("{trimmed}.md")))
}

pub fn today_day_str() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

pub fn is_valid_day_str(day: &str) -> bool {
    static DAY_RE: OnceLock<Regex> = OnceLock::new();
    let re = DAY_RE.get_or_init(|| Regex::new(r"^\d{4}-\d{2}-\d{2}$").expect("day regex"));
    re.is_match(day)
}

fn atomic_write_text(path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    let tmp = path.with_extension("pinflow.tmp");
    fs::write(&tmp, content).map_err(|e| format!("写入临时文件失败: {e}"))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("原子替换文件失败: {e}")
    })
}

pub fn load_state_from_workspace(workspace_dir: &Path) -> WidgetState {
    let path = plans_file_path(workspace_dir);
    if !path.exists() {
        let state = WidgetState::default();
        let _ = save_state_to_workspace(workspace_dir, &state);
        return state;
    }

    match fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<WidgetState>(&raw).ok())
    {
        Some(mut state) => {
            if state.mode != "top" && state.mode != "desktop" {
                state.mode = "top".to_string();
            }
            state.opacity = state.opacity.clamp(0.45, 1.0);
            state
        }
        None => WidgetState::default(),
    }
}

pub fn save_state_to_workspace(workspace_dir: &Path, state: &WidgetState) -> Result<(), String> {
    let path = plans_file_path(workspace_dir);
    let mut normalized = state.clone();
    normalized.opacity = (normalized.opacity.clamp(0.45, 1.0) * 100.0).round() / 100.0;
    if normalized.mode != "top" && normalized.mode != "desktop" {
        normalized.mode = "top".to_string();
    }
    let json = serde_json::to_string_pretty(&normalized)
        .map_err(|e| format!("序列化待办状态失败: {e}"))?;
    atomic_write_text(&path, &json)
}

// -----------------------------------------------------------------------------------------------
// 时间段规范化与批量表格解析
// -----------------------------------------------------------------------------------------------

fn time_range_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^\s*(\d{1,2})[:：](\d{2})\s*[~\-～—–至到]+\s*(\d{1,2})[:：](\d{2})\s*$")
            .expect("time_range regex")
    })
}

fn leading_time_range_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^\s*(\d{1,2}[:：]\d{2}\s*[~\-～—–至到]+\s*\d{1,2}[:：]\d{2})\s+(.+)$")
            .expect("leading_time_range regex")
    })
}

pub fn normalize_time_range(raw: &str) -> String {
    let text = raw.trim();
    if text.is_empty() {
        return String::new();
    }
    if let Some(caps) = time_range_re().captures(text) {
        let sh: u32 = caps[1].parse().unwrap_or(99);
        let sm: u32 = caps[2].parse().unwrap_or(99);
        let eh: u32 = caps[3].parse().unwrap_or(99);
        let em: u32 = caps[4].parse().unwrap_or(99);
        if sh <= 23 && sm <= 59 && eh <= 23 && em <= 59 {
            return format!("{sh:02}:{sm:02}~{eh:02}:{em:02}");
        }
    }
    text.to_string()
}

pub fn parse_quick_todo(raw: &str) -> (String, String, String) {
    let text = raw.trim();
    if text.is_empty() {
        return (String::new(), String::new(), String::new());
    }
    if text.contains('|') || text.contains('｜') {
        let parts: Vec<&str> = text
            .split(['|', '｜'])
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .collect();
        if parts.len() >= 3 {
            if time_range_re().is_match(parts[0]) {
                return (
                    normalize_time_range(parts[0]),
                    parts[1].to_string(),
                    parts[2..].join(" "),
                );
            }
            return (String::new(), parts[0].to_string(), parts[1..].join(" "));
        }
        if parts.len() == 2 {
            if time_range_re().is_match(parts[0]) {
                return (
                    normalize_time_range(parts[0]),
                    parts[1].to_string(),
                    String::new(),
                );
            }
            return (String::new(), parts[0].to_string(), parts[1].to_string());
        }
        if parts.len() == 1 {
            return (String::new(), parts[0].to_string(), String::new());
        }
    }

    if let Some(caps) = leading_time_range_re().captures(text) {
        return (
            normalize_time_range(&caps[1]),
            caps[2].trim().to_string(),
            String::new(),
        );
    }

    (String::new(), text.to_string(), String::new())
}

fn is_header_row(cols: &[&str]) -> bool {
    let joined: String = cols
        .iter()
        .map(|c| c.trim().to_lowercase())
        .collect::<Vec<_>>()
        .join("");
    let keywords = [
        "时间你的任务目标",
        "时间任务目标",
        "时间事项备注",
        "timetaskgoal",
        "时间计划目标",
    ];
    if keywords.iter().any(|k| joined.contains(k)) {
        return true;
    }
    cols.iter()
        .all(|c| c.trim().chars().all(|ch| ch == '-' || ch == ':' || ch.is_whitespace()))
}

pub fn parse_bulk_todos(raw: &str) -> Vec<TodoItem> {
    static SEP_RE: OnceLock<Regex> = OnceLock::new();
    static LIST_PREFIX_RE: OnceLock<Regex> = OnceLock::new();
    let sep_re = SEP_RE.get_or_init(|| Regex::new(r"^[\|\s:\-]+$").expect("sep regex"));
    let prefix_re = LIST_PREFIX_RE
        .get_or_init(|| Regex::new(r"^[-*•]\s*(\[[ xX]\]\s*)?").expect("list prefix regex"));

    let mut items = Vec::new();
    for line in raw.lines() {
        let stripped = line.trim();
        if stripped.is_empty() || sep_re.is_match(stripped) {
            continue;
        }

        let cols: Vec<&str> = if stripped.contains('\t') {
            stripped.split('\t').map(str::trim).collect()
        } else if stripped.contains('|') || stripped.contains('｜') {
            stripped
                .trim_matches(['|', '｜'])
                .split(['|', '｜'])
                .map(str::trim)
                .collect()
        } else {
            Vec::new()
        };

        if cols.len() >= 2 {
            if is_header_row(&cols) {
                continue;
            }
            let first = cols[0];
            let second = cols[1];
            let third = cols.get(2).copied().unwrap_or("");
            if time_range_re().is_match(first) {
                if !second.is_empty() {
                    items.push(create_todo(second, first, third));
                }
            } else if !first.is_empty() {
                items.push(create_todo(first, "", second));
            }
            continue;
        }

        let cleaned = prefix_re.replace(stripped, "").trim().to_string();
        if cleaned.is_empty() {
            continue;
        }
        let (tr, title, goal) = parse_quick_todo(&cleaned);
        if !title.is_empty() {
            items.push(create_todo(&title, &tr, &goal));
        }
    }
    items
}

// -----------------------------------------------------------------------------------------------
// 按天归档 Markdown 随记与闪念快记追加
// -----------------------------------------------------------------------------------------------

pub fn build_daily_header(day: &str) -> String {
    format!("# {day} 学习随记\n\n")
}

pub fn load_daily_note(workspace_dir: &Path, day: &str) -> Result<String, String> {
    let path = note_file_path(workspace_dir, day)?;
    if !path.exists() {
        return Ok(String::new());
    }
    fs::read_to_string(&path).map_err(|e| format!("读取随记失败: {e}"))
}

pub fn save_daily_note(workspace_dir: &Path, day: &str, content: &str) -> Result<PathBuf, String> {
    let path = note_file_path(workspace_dir, day)?;
    if content.trim().is_empty() && !path.exists() {
        return Ok(path);
    }
    atomic_write_text(&path, content)?;
    Ok(path)
}

pub fn ensure_daily_note_file(workspace_dir: &Path, day: &str) -> Result<PathBuf, String> {
    let path = note_file_path(workspace_dir, day)?;
    if !path.exists() {
        atomic_write_text(&path, &build_daily_header(day))?;
    }
    Ok(path)
}

pub fn list_note_days(workspace_dir: &Path) -> Vec<String> {
    let dir = notes_dir_path(workspace_dir);
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut days: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            name.strip_suffix(".md")
                .filter(|stem| is_valid_day_str(stem))
                .map(str::to_string)
        })
        .collect();
    days.sort();
    days.reverse();
    days
}

fn format_quick_entry_body(raw_text: &str) -> String {
    static MD_PREFIX_RE: OnceLock<Regex> = OnceLock::new();
    let re = MD_PREFIX_RE
        .get_or_init(|| Regex::new(r"^(?:[-*+]\s|\d+\.\s|#{1,6}\s|>\s|```)").expect("md prefix"));

    let text = raw_text.trim();
    if text.is_empty() {
        return String::new();
    }
    let lines: Vec<&str> = text.lines().collect();
    if lines.len() == 1 {
        let line = lines[0].trim();
        if re.is_match(line) {
            return line.to_string();
        }
        return format!("- {line}");
    }
    let first = lines[0].trim();
    if re.is_match(first) {
        return text.to_string();
    }
    let rest: Vec<String> = lines[1..]
        .iter()
        .map(|ln| {
            if ln.trim().is_empty() {
                String::new()
            } else {
                format!("  {ln}")
            }
        })
        .collect();
    format!("- {first}\n{}", rest.join("\n"))
}

fn find_last_h3_heading(content: &str) -> String {
    for line in content.lines().rev() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with("### ") {
            return trimmed.to_string();
        }
        if trimmed.starts_with('#') {
            break;
        }
    }
    String::new()
}

pub fn append_quick_note_with_time(
    workspace_dir: &Path,
    day: &str,
    raw_text: &str,
    active_task: &str,
    hh_mm: &str,
) -> Result<(String, PathBuf), String> {
    let entry_body = format_quick_entry_body(raw_text);
    let path = note_file_path(workspace_dir, day)?;
    if entry_body.is_empty() {
        return Ok((load_daily_note(workspace_dir, day)?, path));
    }

    let mut current = load_daily_note(workspace_dir, day)?;
    if current.trim().is_empty() {
        current = build_daily_header(day);
    }

    let task = active_task.trim();
    let heading = if task.is_empty() {
        format!("### {hh_mm}")
    } else {
        format!("### {hh_mm} · {task}")
    };

    let base = current.trim_end();
    let last_heading = find_last_h3_heading(base);
    let updated = if last_heading == heading {
        format!("{base}\n{entry_body}\n")
    } else if base.is_empty() {
        format!("{heading}\n{entry_body}\n")
    } else {
        format!("{base}\n\n{heading}\n{entry_body}\n")
    };

    atomic_write_text(&path, &updated)?;
    Ok((updated, path))
}

pub fn append_quick_note(
    workspace_dir: &Path,
    day: &str,
    raw_text: &str,
    active_task: &str,
) -> Result<(String, PathBuf), String> {
    let hh_mm = Local::now().format("%H:%M").to_string();
    append_quick_note_with_time(workspace_dir, day, raw_text, active_task, &hh_mm)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_time_ranges_and_parses_tables() {
        assert_eq!(normalize_time_range("9:30-10:00"), "09:30~10:00");
        assert_eq!(
            parse_quick_todo("19:00~19:30 | 看源码 | 走通主流程"),
            ("19:00~19:30".into(), "看源码".into(), "走通主流程".into())
        );

        let table = "时间\t你的任务\t目标\n17:00~17:40\t阅读材料\t了解背景\n| 时间 | 任务 | 目标 |\n| --- | --- | --- |\n| 18:00~19:00 | 编码 | 完成接口 |";
        let items = parse_bulk_todos(table);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].time_range, "17:00~17:40");
        assert_eq!(items[1].title, "编码");
    }

    #[test]
    fn merges_quick_notes_within_same_minute_and_task() {
        let tmp = std::env::temp_dir().join(format!("pinflow_ws_test_{}", gen_id()));
        let (out1, _) =
            append_quick_note_with_time(&tmp, "2026-12-29", "第一条知识点", "源码阅读", "13:30")
                .unwrap();
        assert!(out1.contains("# 2026-12-29 学习随记"));
        assert!(out1.contains("### 13:30 · 源码阅读\n- 第一条知识点"));

        let (out2, _) =
            append_quick_note_with_time(&tmp, "2026-12-29", "第二条知识点", "源码阅读", "13:30")
                .unwrap();
        assert_eq!(out2.matches("### 13:30 · 源码阅读").count(), 1);
        assert!(out2.contains("- 第一条知识点\n- 第二条知识点"));

        let (out3, _) =
            append_quick_note_with_time(&tmp, "2026-12-29", "另一时段记录", "", "13:31").unwrap();
        assert!(out3.contains("### 13:31\n- 另一时段记录"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn resolves_portable_workspace_beside_writable_exe_dir() {
        let tmp = std::env::temp_dir().join(format!("pinflow_portable_test_{}", gen_id()));
        fs::create_dir_all(&tmp).unwrap();
        let fallback = tmp.join("app_data");

        let resolved = resolve_portable_workspace_from_exe_dir(&tmp, Some(fallback.clone()));
        assert_eq!(resolved, tmp.join("workspace"));

        // 不存在的只读/无效路径应优雅回退到 app_data/workspace
        let missing = tmp.join("non_existent_dir");
        let fallback_resolved =
            resolve_portable_workspace_from_exe_dir(&missing, Some(fallback.clone()));
        assert_eq!(fallback_resolved, fallback.join("workspace"));

        let _ = fs::remove_dir_all(&tmp);
    }
}
