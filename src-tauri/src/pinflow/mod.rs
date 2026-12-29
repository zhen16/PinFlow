// ===============================================================================================
// PinFlow 融合模块入口 (pinflow/mod)
// ===============================================================================================
// 职责：
// 1. 管理桌面小窗 (widget) 的启动初始化、跨屏异 DPI 尺寸钳制、置顶/贴桌面层级与折叠态；
// 2. 提供系统托盘常驻菜单（显示小窗 / 置顶切换 / 打开今日大屏整理 / 重置小窗位置 / 退出）；
// 3. 暴露 PinFlow 专用 IPC 命令，打通小窗与 Arolia 大屏主窗的文件白名单授权及实时热同步。

pub mod win_layer;
pub mod workspace;

use crate::files::OpenedPaths;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use win_layer::{
    apply_widget_bounds, apply_widget_mode, clamp_widget_position, current_work_area_logical,
    enforce_widget_size_on_monitor, WIDGET_COLLAPSED_HEIGHT, WIDGET_DEFAULT_HEIGHT,
    WIDGET_DEFAULT_WIDTH, WIDGET_MIN_EXPANDED_HEIGHT,
};
use workspace::{
    append_quick_note, ensure_daily_note_file, list_note_days, load_daily_note,
    load_state_from_workspace, note_file_path, notes_dir_path, parse_bulk_todos,
    resolve_workspace_dir, save_daily_note, save_state_to_workspace, today_day_str, TodoItem,
    WidgetState,
};

/// PinFlow 运行时共享状态（保护跨屏 DPI 变更与折叠切换期间的尺寸记忆，防正反馈暴涨；防抖持久化防拖动卡顿）。
pub struct PinFlowRuntime {
    pub workspace_dir: Mutex<PathBuf>,
    pub last_x: Mutex<Option<f64>>,
    pub last_y: Mutex<Option<f64>>,
    pub expanded_width: Mutex<f64>,
    pub expanded_height: Mutex<f64>,
    pub collapsed: AtomicBool,
    pub mode_desktop: AtomicBool,
    pub suppressing_resize: AtomicBool,
    pub geom_save_gen: AtomicU64,
}

impl PinFlowRuntime {
    pub fn new(workspace_dir: PathBuf, state: &WidgetState) -> Self {
        let w = state.geometry.w.max(320.0);
        let h = state.geometry.h.max(WIDGET_MIN_EXPANDED_HEIGHT);
        Self {
            workspace_dir: Mutex::new(workspace_dir),
            last_x: Mutex::new(state.geometry.x),
            last_y: Mutex::new(state.geometry.y),
            expanded_width: Mutex::new(w),
            expanded_height: Mutex::new(h),
            collapsed: AtomicBool::new(state.collapsed),
            mode_desktop: AtomicBool::new(state.mode == "desktop"),
            suppressing_resize: AtomicBool::new(false),
            geom_save_gen: AtomicU64::new(0),
        }
    }

    pub fn workspace_path(&self) -> PathBuf {
        self.workspace_dir
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| PathBuf::from("workspace"))
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteUpdateEvent {
    pub day: String,
    pub path: String,
    pub source: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyNotePayload {
    pub day: String,
    pub path: String,
    pub content: String,
}

/// 初始化 PinFlow 工作区、桌面小窗几何/层级、跨屏异 DPI 防护监听及系统托盘。
pub fn setup_pinflow(app: &AppHandle, has_startup_files: bool) {
    let app_data = app.path().app_data_dir().ok();
    let workspace_dir = resolve_workspace_dir(app_data);
    let initial_state = load_state_from_workspace(&workspace_dir);

    let runtime = PinFlowRuntime::new(workspace_dir, &initial_state);
    app.manage(runtime);

    setup_widget_window(app, &initial_state);
    let _ = setup_tray(app);

    // 若用户通过双击 .md 文件冷启动，则按需弹出大屏；否则启动默认仅显示桌面小窗
    if has_startup_files {
        if let Some(main_win) = app.get_webview_window("main") {
            let _ = main_win.show();
            let _ = main_win.set_focus();
        }
    }
}

fn setup_widget_window(app: &AppHandle, initial: &WidgetState) {
    let Some(widget) = app.get_webview_window("widget") else {
        return;
    };

    // 与 Arolia 主窗一致：初始带原生框架，随后关闭原生标题栏装饰（无 transparent / 无 WS_EX_LAYERED，避免缩放频闪）
    #[cfg(not(target_os = "macos"))]
    {
        let _ = widget.set_decorations(false);
    }

    let rt = app.state::<PinFlowRuntime>();
    rt.suppressing_resize.store(true, Ordering::SeqCst);
    let (fx, fy, fw, fh) = apply_widget_bounds(
        &widget,
        initial.geometry.x,
        initial.geometry.y,
        initial.geometry.w,
        initial.geometry.h,
        initial.collapsed,
    );
    if !initial.collapsed {
        if let Ok(mut w) = rt.expanded_width.lock() {
            *w = fw;
        }
        if let Ok(mut h) = rt.expanded_height.lock() {
            *h = fh;
        }
    }
    rt.suppressing_resize.store(false, Ordering::SeqCst);

    // 绑定跨屏异 DPI 防护与窗口尺寸持久化事件
    let app_handle = app.clone();
    let tracked = widget.clone();
    widget.on_window_event(move |event| {
        let rt = app_handle.state::<PinFlowRuntime>();
        match event {
            WindowEvent::ScaleFactorChanged { .. } => {
                // 多屏异 DPI 切换的核心根治点：立即用持久化的逻辑目标尺寸回写并钳制在目标屏工作区内
                let collapsed = rt.collapsed.load(Ordering::SeqCst);
                let target_w = rt
                    .expanded_width
                    .lock()
                    .map(|g| *g)
                    .unwrap_or(WIDGET_DEFAULT_WIDTH);
                let target_h = rt
                    .expanded_height
                    .lock()
                    .map(|g| *g)
                    .unwrap_or(WIDGET_DEFAULT_HEIGHT);
                rt.suppressing_resize.store(true, Ordering::SeqCst);
                let (cw, ch) =
                    enforce_widget_size_on_monitor(&tracked, target_w, target_h, collapsed);
                if let Ok(pos) = tracked.outer_position() {
                    let scale = tracked.scale_factor().unwrap_or(1.0);
                    let lpos = pos.to_logical::<f64>(scale);
                    let (wx, wy, ww, wh) = current_work_area_logical(&tracked);
                    let (cx, cy) = clamp_widget_position(lpos.x, lpos.y, cw, ch, wx, wy, ww, wh);
                    let _ = tracked.set_position(tauri::LogicalPosition::new(cx, cy));
                }
                rt.suppressing_resize.store(false, Ordering::SeqCst);
            }
            WindowEvent::Resized(phys_size) => {
                if rt.suppressing_resize.load(Ordering::SeqCst) {
                    return;
                }
                let scale = tracked.scale_factor().unwrap_or(1.0);
                let logical = phys_size.to_logical::<f64>(scale);
                let collapsed = rt.collapsed.load(Ordering::SeqCst);
                // 尺寸上下限已由系统级 set_min_size / set_max_size 硬件钳制，这里绝不再反向 set_size 跟鼠标抢控，彻底消除频闪
                if !collapsed && logical.width >= 320.0 && logical.height >= WIDGET_MIN_EXPANDED_HEIGHT {
                    if let Ok(mut w) = rt.expanded_width.lock() {
                        *w = logical.width;
                    }
                    if let Ok(mut h) = rt.expanded_height.lock() {
                        *h = logical.height;
                    }
                    schedule_geometry_persist(&app_handle);
                }
            }
            WindowEvent::Moved(phys_pos) => {
                if rt.suppressing_resize.load(Ordering::SeqCst) {
                    return;
                }
                let scale = tracked.scale_factor().unwrap_or(1.0);
                let lpos = phys_pos.to_logical::<f64>(scale);
                if let Ok(mut x) = rt.last_x.lock() {
                    *x = Some(lpos.x);
                }
                if let Ok(mut y) = rt.last_y.lock() {
                    *y = Some(lpos.y);
                }
                schedule_geometry_persist(&app_handle);
            }
            WindowEvent::CloseRequested { api, .. } => {
                // 小窗被系统请求关闭时先隐藏到托盘，彻底退出走托盘菜单或显式命令
                api.prevent_close();
                let _ = tracked.hide();
            }
            _ => {}
        }
    });

    let _ = widget.show();
    apply_widget_mode(&widget, &initial.mode);
    if let Ok(mut x) = rt.last_x.lock() {
        *x = Some(fx);
    }
    if let Ok(mut y) = rt.last_y.lock() {
        *y = Some(fy);
    }
    persist_widget_geometry(app, Some(fx), Some(fy), Some(fw), Some(fh));
}

/// 拖动/缩放期间仅更新内存，停手 500ms 后在后台线程写盘一次，避免每帧同步磁盘 I/O 导致界面卡顿频闪。
fn schedule_geometry_persist(app: &AppHandle) {
    let rt = app.state::<PinFlowRuntime>();
    let gen = rt.geom_save_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(500));
        let rt = handle.state::<PinFlowRuntime>();
        if rt.geom_save_gen.load(Ordering::SeqCst) != gen {
            return;
        }
        let x = rt.last_x.lock().ok().and_then(|g| *g);
        let y = rt.last_y.lock().ok().and_then(|g| *g);
        let w = rt.expanded_width.lock().ok().map(|g| *g);
        let h = rt.expanded_height.lock().ok().map(|g| *g);
        persist_widget_geometry(&handle, x, y, w, h);
    });
}

fn persist_widget_geometry(
    app: &AppHandle,
    x: Option<f64>,
    y: Option<f64>,
    w: Option<f64>,
    h: Option<f64>,
) {
    let rt = app.state::<PinFlowRuntime>();
    let ws = rt.workspace_path();
    let mut state = load_state_from_workspace(&ws);
    if let Some(vx) = x {
        state.geometry.x = Some(vx.round());
    }
    if let Some(vy) = y {
        state.geometry.y = Some(vy.round());
    }
    if let Some(vw) = w {
        state.geometry.w = vw.round();
    }
    if let Some(vh) = h {
        if !state.collapsed && vh >= WIDGET_MIN_EXPANDED_HEIGHT {
            state.geometry.h = vh.round();
        }
    }
    let _ = save_state_to_workspace(&ws, &state);
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show_widget = MenuItem::with_id(app, "tray_show_widget", "显示桌面小窗", true, None::<&str>)?;
    let toggle_mode =
        MenuItem::with_id(app, "tray_toggle_mode", "切换：置顶悬浮 / 贴桌面", true, None::<&str>)?;
    let open_studio =
        MenuItem::with_id(app, "tray_open_today_studio", "大屏整理今日随记", true, None::<&str>)?;
    let reset_bounds =
        MenuItem::with_id(app, "tray_reset_bounds", "重置小窗尺寸与位置", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "tray_quit", "退出 PinFlow", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[&show_widget, &toggle_mode, &open_studio, &reset_bounds, &sep, &quit],
    )?;

    let mut builder = TrayIconBuilder::with_id("pinflow-tray")
        .menu(&menu)
        .tooltip("PinFlow - 桌面计划与随时记")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "tray_show_widget" => {
                show_and_focus_widget(app);
            }
            "tray_toggle_mode" => {
                let rt = app.state::<PinFlowRuntime>();
                let next_mode = if rt.mode_desktop.load(Ordering::SeqCst) {
                    "top"
                } else {
                    "desktop"
                };
                let _ = set_widget_mode_internal(app, next_mode);
                let _ = app.emit("pinflow://mode-changed", next_mode);
            }
            "tray_open_today_studio" => {
                let _ = open_note_in_studio_internal(app, &today_day_str());
            }
            "tray_reset_bounds" => {
                reset_widget_bounds_internal(app);
            }
            "tray_quit" => {
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_and_focus_widget(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}

pub fn show_and_focus_widget(app: &AppHandle) {
    if let Some(widget) = app.get_webview_window("widget") {
        let _ = widget.unminimize();
        let _ = widget.show();
        let rt = app.state::<PinFlowRuntime>();
        if rt.mode_desktop.load(Ordering::SeqCst) {
            let _ = set_widget_mode_internal(app, "top");
            let _ = app.emit("pinflow://mode-changed", "top");
        }
        let _ = widget.set_focus();
    }
}

fn set_widget_mode_internal(app: &AppHandle, mode: &str) -> Result<String, String> {
    let normalized = if mode == "desktop" { "desktop" } else { "top" };
    let rt = app.state::<PinFlowRuntime>();
    rt.mode_desktop
        .store(normalized == "desktop", Ordering::SeqCst);

    if let Some(widget) = app.get_webview_window("widget") {
        apply_widget_mode(&widget, normalized);
    }

    let ws = rt.workspace_path();
    let mut state = load_state_from_workspace(&ws);
    state.mode = normalized.to_string();
    save_state_to_workspace(&ws, &state)?;
    Ok(normalized.to_string())
}

fn reset_widget_bounds_internal(app: &AppHandle) {
    let Some(widget) = app.get_webview_window("widget") else {
        return;
    };
    let rt = app.state::<PinFlowRuntime>();
    rt.collapsed.store(false, Ordering::SeqCst);
    rt.suppressing_resize.store(true, Ordering::SeqCst);
    let (fx, fy, fw, fh) = apply_widget_bounds(
        &widget,
        None,
        None,
        WIDGET_DEFAULT_WIDTH,
        WIDGET_DEFAULT_HEIGHT,
        false,
    );
    if let Ok(mut w) = rt.expanded_width.lock() {
        *w = fw;
    }
    if let Ok(mut h) = rt.expanded_height.lock() {
        *h = fh;
    }
    rt.suppressing_resize.store(false, Ordering::SeqCst);
    let _ = widget.show();
    let _ = widget.set_focus();
    persist_widget_geometry(app, Some(fx), Some(fy), Some(fw), Some(fh));
    let _ = app.emit("pinflow://bounds-reset", ());
}

pub fn open_note_in_studio_internal(app: &AppHandle, day: &str) -> Result<String, String> {
    let rt = app.state::<PinFlowRuntime>();
    let ws = rt.workspace_path();
    let target_day = if day.trim().is_empty() {
        today_day_str()
    } else {
        day.trim().to_string()
    };
    let note_path = ensure_daily_note_file(&ws, &target_day)?;

    // 将路径登记到 Arolia 原生白名单，确保主窗可安全读写与热刷新
    let opened = app.state::<OpenedPaths>();
    opened.register(&note_path);

    let path_str = note_path.to_string_lossy().to_string();
    crate::dispatch_open_files(app, vec![path_str.clone()]);
    Ok(path_str)
}

// -----------------------------------------------------------------------------------------------
// Tauri IPC 命令集合
// -----------------------------------------------------------------------------------------------

#[tauri::command]
pub fn pinflow_load_state(rt: State<'_, PinFlowRuntime>) -> WidgetState {
    load_state_from_workspace(&rt.workspace_path())
}

#[tauri::command]
pub fn pinflow_save_state(
    rt: State<'_, PinFlowRuntime>,
    state: WidgetState,
) -> Result<(), String> {
    save_state_to_workspace(&rt.workspace_path(), &state)
}

#[tauri::command]
pub fn pinflow_parse_bulk_todos(raw: String) -> Vec<TodoItem> {
    parse_bulk_todos(&raw)
}

#[tauri::command]
pub fn pinflow_load_daily_note(
    rt: State<'_, PinFlowRuntime>,
    day: String,
) -> Result<DailyNotePayload, String> {
    let ws = rt.workspace_path();
    let path = note_file_path(&ws, &day)?;
    let content = load_daily_note(&ws, &day)?;
    Ok(DailyNotePayload {
        day,
        path: path.to_string_lossy().to_string(),
        content,
    })
}

#[tauri::command]
pub fn pinflow_save_daily_note(
    app: AppHandle,
    rt: State<'_, PinFlowRuntime>,
    day: String,
    content: String,
) -> Result<String, String> {
    let ws = rt.workspace_path();
    let path = save_daily_note(&ws, &day, &content)?;
    let path_str = path.to_string_lossy().to_string();
    let _ = app.emit(
        "pinflow://note-updated",
        NoteUpdateEvent {
            day,
            path: path_str.clone(),
            source: "widget".to_string(),
        },
    );
    Ok(path_str)
}

#[tauri::command]
pub fn pinflow_append_quick_note(
    app: AppHandle,
    rt: State<'_, PinFlowRuntime>,
    day: String,
    text: String,
    active_task: String,
) -> Result<DailyNotePayload, String> {
    let ws = rt.workspace_path();
    let (content, path) = append_quick_note(&ws, &day, &text, &active_task)?;
    let path_str = path.to_string_lossy().to_string();
    let _ = app.emit(
        "pinflow://note-updated",
        NoteUpdateEvent {
            day: day.clone(),
            path: path_str.clone(),
            source: "widget".to_string(),
        },
    );
    Ok(DailyNotePayload {
        day,
        path: path_str,
        content,
    })
}

#[tauri::command]
pub fn pinflow_list_note_days(rt: State<'_, PinFlowRuntime>) -> Vec<String> {
    list_note_days(&rt.workspace_path())
}

#[tauri::command]
pub fn pinflow_open_notes_dir(rt: State<'_, PinFlowRuntime>) -> Result<(), String> {
    let dir = notes_dir_path(&rt.workspace_path());
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建目录失败: {e}"))?;
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&dir)
            .spawn()
            .map_err(|e| format!("打开目录失败: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub fn pinflow_set_widget_mode(app: AppHandle, mode: String) -> Result<String, String> {
    set_widget_mode_internal(&app, &mode)
}

#[tauri::command]
pub fn pinflow_set_widget_opacity(app: AppHandle, opacity: f64) {
    if let Some(widget) = app.get_webview_window("widget") {
        win_layer::apply_widget_opacity(&widget, opacity);
    }
}

#[tauri::command]
pub fn pinflow_set_widget_collapsed(
    app: AppHandle,
    rt: State<'_, PinFlowRuntime>,
    collapsed: bool,
) -> Result<(), String> {
    let Some(widget) = app.get_webview_window("widget") else {
        return Ok(());
    };

    let prev = rt.collapsed.swap(collapsed, Ordering::SeqCst);
    if collapsed && !prev {
        if let Ok(size) = widget.inner_size() {
            let scale = widget.scale_factor().unwrap_or(1.0);
            let logical = size.to_logical::<f64>(scale);
            if logical.height >= WIDGET_MIN_EXPANDED_HEIGHT {
                if let Ok(mut h) = rt.expanded_height.lock() {
                    *h = logical.height;
                }
                if let Ok(mut w) = rt.expanded_width.lock() {
                    *w = logical.width;
                }
            }
        }
    }

    let target_w = rt
        .expanded_width
        .lock()
        .map(|g| *g)
        .unwrap_or(WIDGET_DEFAULT_WIDTH);
    let target_h = if collapsed {
        WIDGET_COLLAPSED_HEIGHT
    } else {
        rt.expanded_height
            .lock()
            .map(|g| *g)
            .unwrap_or(WIDGET_DEFAULT_HEIGHT)
    };

    rt.suppressing_resize.store(true, Ordering::SeqCst);
    let _ = enforce_widget_size_on_monitor(&widget, target_w, target_h, collapsed);
    rt.suppressing_resize.store(false, Ordering::SeqCst);

    let ws = rt.workspace_path();
    let mut state = load_state_from_workspace(&ws);
    state.collapsed = collapsed;
    save_state_to_workspace(&ws, &state)
}

#[tauri::command]
pub fn pinflow_reset_widget_bounds(app: AppHandle) {
    reset_widget_bounds_internal(&app);
}

#[tauri::command]
pub fn pinflow_open_note_in_studio(app: AppHandle, day: String) -> Result<String, String> {
    open_note_in_studio_internal(&app, &day)
}

#[tauri::command]
pub fn pinflow_is_studio_visible(app: AppHandle) -> bool {
    app.get_webview_window("main")
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false)
}

#[tauri::command]
pub fn pinflow_show_widget(app: AppHandle) {
    show_and_focus_widget(&app);
}

#[tauri::command]
pub fn pinflow_notify_studio_saved(
    app: AppHandle,
    rt: State<'_, PinFlowRuntime>,
    path: String,
) {
    let notes_dir = notes_dir_path(&rt.workspace_path());
    let candidate = PathBuf::from(&path);
    if let (Ok(c_notes), Ok(c_file)) = (
        std::fs::canonicalize(&notes_dir),
        std::fs::canonicalize(&candidate),
    ) {
        if c_file.starts_with(&c_notes) {
            if let Some(stem) = c_file.file_stem().and_then(|s| s.to_str()) {
                if workspace::is_valid_day_str(stem) {
                    let _ = app.emit(
                        "pinflow://note-updated",
                        NoteUpdateEvent {
                            day: stem.to_string(),
                            path,
                            source: "studio".to_string(),
                        },
                    );
                }
            }
        }
    }
}

#[tauri::command]
pub fn pinflow_quit_app(app: AppHandle) {
    app.exit(0);
}
