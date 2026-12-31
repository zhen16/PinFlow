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
    482.0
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
pub struct LocalUiState {
    #[serde(default = "default_mode")]
    pub mode: String, // "top" | "desktop"
    #[serde(default = "default_opacity")]
    pub opacity: f64,
    #[serde(default)]
    pub collapsed: bool,
    #[serde(default)]
    pub geometry: WidgetGeometry,
}

impl Default for LocalUiState {
    fn default() -> Self {
        Self {
            mode: default_mode(),
            opacity: default_opacity(),
            collapsed: false,
            geometry: WidgetGeometry::default(),
        }
    }
}

/// 跨端双向同步的纯业务计划数据（落盘于 `workspace/plans/todos.json`）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SyncedPlanData {
    #[serde(default = "default_title")]
    pub title: String,
    #[serde(default = "default_note")]
    pub note: String,
    #[serde(default)]
    pub updated_at: u64,
    #[serde(default)]
    pub todos: Vec<TodoItem>,
}

/// 供桌面小窗前端 IPC 使用的合并状态（由 `todos.json` 与 `local_ui.json` 拼装）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WidgetState {
    #[serde(default = "default_title")]
    pub title: String,
    #[serde(default = "default_note")]
    pub note: String,
    #[serde(default)]
    pub updated_at: u64,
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
            // 默认示例计划保持 updated_at = 0，确保新设备首次连云同步时绝不覆盖云端真实计划
            updated_at: 0,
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

pub fn now_epoch_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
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

pub fn plans_dir_path(workspace_dir: &Path) -> PathBuf {
    workspace_dir.join("plans")
}

pub fn legacy_plans_file_path(workspace_dir: &Path) -> PathBuf {
    plans_dir_path(workspace_dir).join("todos.json")
}

pub fn plan_file_path(workspace_dir: &Path, day: &str) -> Result<PathBuf, String> {
    let trimmed = day.trim();
    if !is_valid_day_str(trimmed) {
        return Err(format!("无效的日期格式: {trimmed}"));
    }
    Ok(plans_dir_path(workspace_dir).join(format!("{trimmed}.json")))
}

pub fn local_ui_file_path(workspace_dir: &Path) -> PathBuf {
    plans_dir_path(workspace_dir).join("local_ui.json")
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

fn normalize_local_ui(mut ui: LocalUiState) -> LocalUiState {
    if ui.mode != "top" && ui.mode != "desktop" {
        ui.mode = "top".to_string();
    }
    ui.opacity = (ui.opacity.clamp(0.45, 1.0) * 100.0).round() / 100.0;
    ui
}

pub const MAX_HISTORY_PLAN_DAYS: usize = 2;

/// 判断某天计划是否为空（无待办项且焦点备注为空或未改动的默认提示语）。
pub fn is_plan_data_empty(plan: &SyncedPlanData) -> bool {
    let note = plan.note.trim();
    let note_empty = note.is_empty() || note == default_note();
    plan.todos.is_empty() && note_empty
}

pub fn empty_plan_data() -> SyncedPlanData {
    SyncedPlanData {
        title: default_title(),
        note: String::new(),
        updated_at: 0,
        todos: Vec::new(),
    }
}

/// 一次性兼容迁移：将旧版单文件 `plans/todos.json` 迁移到 `local_ui.json` 与当天 `plans/YYYY-MM-DD.json`。
pub fn migrate_legacy_todos_if_needed(workspace_dir: &Path, today: &str) {
    let legacy_path = legacy_plans_file_path(workspace_dir);
    if !legacy_path.exists() {
        return;
    }

    // 1. 若尚未生成 local_ui.json，先从旧文件提取窗口 UI 状态
    let ui_path = local_ui_file_path(workspace_dir);
    if !ui_path.exists() {
        if let Ok(raw) = fs::read_to_string(&legacy_path) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                let has_legacy_ui = val.get("geometry").is_some()
                    || val.get("mode").is_some()
                    || val.get("opacity").is_some()
                    || val.get("collapsed").is_some();
                if has_legacy_ui {
                    if let Ok(migrated) = serde_json::from_value::<LocalUiState>(val) {
                        let _ = save_local_ui_to_workspace(workspace_dir, &migrated);
                    }
                }
            }
        }
    }

    // 2. 若今天尚未有按天计划文件且旧文件非空，迁移写入今天的 YYYY-MM-DD.json
    if let Ok(today_path) = plan_file_path(workspace_dir, today) {
        if !today_path.exists() {
            if let Ok(raw) = fs::read_to_string(&legacy_path) {
                if let Ok(plan) = serde_json::from_str::<SyncedPlanData>(&raw) {
                    if !is_plan_data_empty(&plan) {
                        if save_plan_data_for_day(workspace_dir, today, &plan).is_ok() {
                            let _ = fs::remove_file(&legacy_path);
                            return;
                        }
                    }
                }
            }
        }
    }
    let _ = fs::remove_file(&legacy_path);
}

pub fn load_local_ui_from_workspace(workspace_dir: &Path) -> LocalUiState {
    migrate_legacy_todos_if_needed(workspace_dir, &today_day_str());
    let ui_path = local_ui_file_path(workspace_dir);
    if let Ok(raw) = fs::read_to_string(&ui_path) {
        if let Ok(ui) = serde_json::from_str::<LocalUiState>(&raw) {
            return normalize_local_ui(ui);
        }
    }
    LocalUiState::default()
}

pub fn save_local_ui_to_workspace(workspace_dir: &Path, ui: &LocalUiState) -> Result<(), String> {
    let path = local_ui_file_path(workspace_dir);
    let clean = normalize_local_ui(ui.clone());
    let json = serde_json::to_string_pretty(&clean)
        .map_err(|e| format!("序列化本地窗口状态失败: {e}"))?;
    atomic_write_text(&path, &json)
}

/// 列出工作区中全部已落盘的按天计划日期（`YYYY-MM-DD` 降序）。
pub fn list_plan_days(workspace_dir: &Path) -> Vec<String> {
    let dir = plans_dir_path(workspace_dir);
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut days: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            name.strip_suffix(".json")
                .filter(|stem| is_valid_day_str(stem))
                .map(str::to_string)
        })
        .collect();
    days.sort();
    days.reverse();
    days
}

/// 清理空历史计划文件，并对历史日期（`< today`）最多保留最近 2 个非空计划日；返回被删除的日期列表。
pub fn prune_plan_files_for_today(workspace_dir: &Path, today: &str) -> Vec<String> {
    let days = list_plan_days(workspace_dir);
    let mut removed = Vec::new();
    let mut kept_history = 0usize;

    for day in days {
        let Ok(path) = plan_file_path(workspace_dir, &day) else {
            continue;
        };
        let is_empty = fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<SyncedPlanData>(&raw).ok())
            .map(|p| is_plan_data_empty(&p))
            .unwrap_or(true);

        if is_empty {
            if fs::remove_file(&path).is_ok() {
                removed.push(day);
            }
            continue;
        }

        if day.as_str() < today {
            if kept_history < MAX_HISTORY_PLAN_DAYS {
                kept_history += 1;
            } else if fs::remove_file(&path).is_ok() {
                removed.push(day);
            }
        }
    }
    removed
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlanHistorySummary {
    pub day: String,
    pub total: usize,
    pub done: usize,
}

/// 列出最近最多 2 个非空历史计划日摘要（`< today`，按日期倒序），供「历史」下拉菜单展示。
pub fn list_history_plan_summaries(workspace_dir: &Path, today: &str) -> Vec<PlanHistorySummary> {
    let mut out = Vec::new();
    for day in list_plan_days(workspace_dir) {
        if day.as_str() >= today {
            continue;
        }
        let Ok(path) = plan_file_path(workspace_dir, &day) else {
            continue;
        };
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(plan) = serde_json::from_str::<SyncedPlanData>(&raw) else {
            continue;
        };
        if is_plan_data_empty(&plan) {
            continue;
        }
        let total = plan.todos.len();
        let done = plan.todos.iter().filter(|t| t.done).count();
        out.push(PlanHistorySummary { day, total, done });
        if out.len() >= MAX_HISTORY_PLAN_DAYS {
            break;
        }
    }
    out
}

/// 计算「历史 2 天 + 今天 + 明天」的可切换日期列表（升序：历史旧→历史新→今天→明天）。
pub fn build_plan_window_days(workspace_dir: &Path, today: &str) -> Vec<String> {
    use chrono::NaiveDate;
    let parsed_today = NaiveDate::parse_from_str(today, "%Y-%m-%d")
        .unwrap_or_else(|_| Local::now().date_naive());
    let tomorrow = (parsed_today + chrono::Duration::days(1))
        .format("%Y-%m-%d")
        .to_string();

    let mut history: Vec<String> = list_plan_days(workspace_dir)
        .into_iter()
        .filter(|d| d.as_str() < today)
        .take(MAX_HISTORY_PLAN_DAYS)
        .collect();

    // 若历史有内容不足 2 天，按昨天/前天自然补齐以便查看或补录
    for delta in [1i64, 2i64] {
        if history.len() >= MAX_HISTORY_PLAN_DAYS {
            break;
        }
        let candidate = (parsed_today - chrono::Duration::days(delta))
            .format("%Y-%m-%d")
            .to_string();
        if !history.contains(&candidate) {
            history.push(candidate);
        }
    }
    history.sort();

    let mut window = history;
    window.push(today.to_string());
    window.push(tomorrow);
    window
}

pub fn load_plan_data_for_day(workspace_dir: &Path, day: &str) -> SyncedPlanData {
    let today = today_day_str();
    migrate_legacy_todos_if_needed(workspace_dir, &today);
    let _ = prune_plan_files_for_today(workspace_dir, &today);

    let Ok(path) = plan_file_path(workspace_dir, day) else {
        return empty_plan_data();
    };
    if !path.exists() {
        return empty_plan_data();
    }
    fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<SyncedPlanData>(&raw).ok())
        .unwrap_or_else(empty_plan_data)
}

pub fn save_plan_data_for_day(
    workspace_dir: &Path,
    day: &str,
    plan: &SyncedPlanData,
) -> Result<(), String> {
    let path = plan_file_path(workspace_dir, day)?;
    if is_plan_data_empty(plan) {
        if path.exists() {
            let _ = fs::remove_file(&path);
        }
        return Ok(());
    }
    let json = serde_json::to_string_pretty(plan)
        .map_err(|e| format!("序列化待办状态失败: {e}"))?;
    atomic_write_text(&path, &json)?;
    let _ = prune_plan_files_for_today(workspace_dir, &today_day_str());
    Ok(())
}

pub fn load_state_for_day(workspace_dir: &Path, day: &str) -> WidgetState {
    let ui = load_local_ui_from_workspace(workspace_dir);
    let plan = load_plan_data_for_day(workspace_dir, day);
    WidgetState {
        title: plan.title,
        note: plan.note,
        updated_at: plan.updated_at,
        mode: ui.mode,
        opacity: ui.opacity,
        collapsed: ui.collapsed,
        geometry: ui.geometry,
        todos: plan.todos,
    }
}

pub fn load_state_from_workspace(workspace_dir: &Path) -> WidgetState {
    load_state_for_day(workspace_dir, &today_day_str())
}

pub fn save_state_for_day(
    workspace_dir: &Path,
    day: &str,
    state: &WidgetState,
) -> Result<(), String> {
    let path = plan_file_path(workspace_dir, day)?;
    let existing_plan = if path.exists() {
        fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<SyncedPlanData>(&raw).ok())
    } else {
        None
    };

    let plan_changed = match &existing_plan {
        Some(prev) => {
            prev.title != state.title || prev.note != state.note || prev.todos != state.todos
        }
        None => !state.todos.is_empty() || !state.note.trim().is_empty(),
    };

    let ui = LocalUiState {
        mode: state.mode.clone(),
        opacity: state.opacity,
        collapsed: state.collapsed,
        geometry: state.geometry.clone(),
    };
    save_local_ui_to_workspace(workspace_dir, &ui)?;

    if plan_changed {
        let plan = SyncedPlanData {
            title: state.title.clone(),
            note: state.note.clone(),
            updated_at: now_epoch_millis(),
            todos: state.todos.clone(),
        };
        save_plan_data_for_day(workspace_dir, day, &plan)?;
    }

    Ok(())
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

pub fn is_blank_or_default_daily_note(day: &str, content: &str) -> bool {
    let trimmed = content.trim();
    trimmed.is_empty() || trimmed == format!("# {day} 学习随记")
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
    if is_blank_or_default_daily_note(day, content) && !path.exists() {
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
    fn skips_writing_default_header_only_for_missing_daily_note() {
        let tmp = std::env::temp_dir().join(format!("pinflow_note_header_test_{}", gen_id()));
        let header_only = build_daily_header("2026-12-31");
        let path = save_daily_note(&tmp, "2026-12-31", &header_only).unwrap();
        assert!(!path.exists(), "仅含默认标题且原文件不存在时不应落盘");

        let with_body = format!("{header_only}开始今日学习\n");
        let path2 = save_daily_note(&tmp, "2026-12-31", &with_body).unwrap();
        assert!(path2.exists(), "写入正文后应携带默认标题正常落盘");
        let saved = load_daily_note(&tmp, "2026-12-31").unwrap();
        assert!(saved.starts_with("# 2026-12-31 学习随记"));
        assert!(saved.contains("开始今日学习"));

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

    #[test]
    fn migrates_legacy_todos_and_isolates_local_ui_state() {
        let tmp = std::env::temp_dir().join(format!("pinflow_split_test_{}", gen_id()));
        let plans_dir = tmp.join("plans");
        fs::create_dir_all(&plans_dir).unwrap();

        let legacy_json = r#"{
            "title": "旧版计划",
            "note": "保持专注",
            "mode": "desktop",
            "opacity": 0.88,
            "collapsed": true,
            "geometry": { "x": 120.0, "y": 80.0, "w": 450.0, "h": 700.0 },
            "todos": [
                { "id": "t1", "title": "写单测", "time_range": "10:00~11:00", "goal": "全绿", "done": false }
            ]
        }"#;
        fs::write(legacy_plans_file_path(&tmp), legacy_json).unwrap();

        let today = today_day_str();
        // 首次加载应无损迁移 UI 字段到 local_ui.json，并将业务数据迁移到当天 YYYY-MM-DD.json
        let loaded = load_state_for_day(&tmp, &today);
        assert_eq!(loaded.title, "旧版计划");
        assert_eq!(loaded.mode, "desktop");
        assert!(loaded.collapsed);
        assert_eq!(loaded.geometry.x, Some(120.0));
        assert_eq!(loaded.todos.len(), 1);
        assert!(local_ui_file_path(&tmp).exists());
        assert!(plan_file_path(&tmp, &today).unwrap().exists());
        assert!(!legacy_plans_file_path(&tmp).exists());

        // 保存后 YYYY-MM-DD.json 仅保留纯业务字段，不包含窗口 UI 字段
        let mut updated = loaded.clone();
        updated.todos[0].done = true;
        save_state_for_day(&tmp, &today, &updated).unwrap();

        let raw_plan = fs::read_to_string(plan_file_path(&tmp, &today).unwrap()).unwrap();
        assert!(raw_plan.contains("\"updated_at\""));
        assert!(!raw_plan.contains("\"geometry\""));
        assert!(!raw_plan.contains("\"collapsed\""));
        assert!(!raw_plan.contains("\"opacity\""));

        // 单独修改 local_ui.json 不应改动当天计划的 updated_at
        let ts_before = load_plan_data_for_day(&tmp, &today).updated_at;
        let mut ui = load_local_ui_from_workspace(&tmp);
        ui.geometry.x = Some(300.0);
        save_local_ui_to_workspace(&tmp, &ui).unwrap();
        let ts_after = load_plan_data_for_day(&tmp, &today).updated_at;
        assert_eq!(ts_before, ts_after);
        assert_eq!(load_state_for_day(&tmp, &today).geometry.x, Some(300.0));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn prunes_empty_and_keeps_two_history_days_plus_today_and_tomorrow() {
        let tmp = std::env::temp_dir().join(format!("pinflow_prune_test_{}", gen_id()));
        let make_plan = |title: &str| SyncedPlanData {
            title: "今日计划".into(),
            note: String::new(),
            updated_at: 100,
            todos: vec![create_todo(title, "09:00~10:00", "")],
        };

        // 写入 4 个历史日（其中 2026-12-29 为空文件）+ 今天 + 明天
        atomic_write_text(
            &plan_file_path(&tmp, "2026-12-26").unwrap(),
            &serde_json::to_string(&make_plan("太旧")).unwrap(),
        )
        .unwrap();
        atomic_write_text(
            &plan_file_path(&tmp, "2026-12-27").unwrap(),
            &serde_json::to_string(&make_plan("历史第2天")).unwrap(),
        )
        .unwrap();
        atomic_write_text(
            &plan_file_path(&tmp, "2026-12-28").unwrap(),
            &serde_json::to_string(&make_plan("历史第1天")).unwrap(),
        )
        .unwrap();
        atomic_write_text(
            &plan_file_path(&tmp, "2026-12-29").unwrap(),
            &serde_json::to_string(&empty_plan_data()).unwrap(),
        )
        .unwrap();
        atomic_write_text(
            &plan_file_path(&tmp, "2026-12-30").unwrap(),
            &serde_json::to_string(&make_plan("今天")).unwrap(),
        )
        .unwrap();
        atomic_write_text(
            &plan_file_path(&tmp, "2026-12-31").unwrap(),
            &serde_json::to_string(&make_plan("明天")).unwrap(),
        )
        .unwrap();

        let removed = prune_plan_files_for_today(&tmp, "2026-12-30");
        assert!(removed.contains(&"2026-12-29".to_string())); // 空文件自动清理不占位
        assert!(removed.contains(&"2026-12-26".to_string())); // 超出历史2天清理

        let remaining = list_plan_days(&tmp);
        assert_eq!(
            remaining,
            vec!["2026-12-31", "2026-12-30", "2026-12-28", "2026-12-27"]
        );

        let window = build_plan_window_days(&tmp, "2026-12-30");
        assert_eq!(
            window,
            vec!["2026-12-27", "2026-12-28", "2026-12-30", "2026-12-31"]
        );

        let _ = fs::remove_dir_all(&tmp);
    }
}
