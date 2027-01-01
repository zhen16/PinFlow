// ===============================================================================================
// Arolia 桌面功能入口 (lib)
// ===============================================================================================
// 职责：启动桌面窗口、维护主窗口导航白名单锁、恢复上次窗口尺寸与位置、登记可信打开路径白名单
//       并向界面暴露本地文件与配置命令。
// 边界：这里只连接各业务模块与窗口生命周期；具体文件校验、白名单实现与配置处理下沉到 files 与 settings。

mod files;
#[cfg(target_os = "macos")]
mod menu;
mod pinflow;
mod settings;

use files::{
    create_markdown_in_folder, inspect_markdown_file, is_supported_markdown, list_markdown_tree,
    open_external_url, open_markdown_from_tree, read_markdown_file, resolve_relative_path,
    reveal_in_file_manager, reveal_relative_file, strip_windows_verbatim_prefix,
    write_markdown_file, OpenedFolders, OpenedPaths, SUPPORTED_MARKDOWN_EXTENSIONS,
};
use settings::{
    config_file_path, load_app_config, load_app_state, load_app_state_from_path,
    load_config_from_path, save_app_config, save_app_state, save_app_state_to_path,
    state_file_path, LiveWindowBounds, WindowBounds, DEFAULT_WINDOW_HEIGHT, DEFAULT_WINDOW_WIDTH,
    MAX_LAST_OPEN_FILES, MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH,
};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::{
    AppHandle, DragDropEvent, Emitter, LogicalPosition, LogicalSize, Manager, State, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;

// -----------------------------------------------------------------------------------------------
// 窗口状态与外部打开队列
// -----------------------------------------------------------------------------------------------

/// 标记主窗口是否已被用户按需唤起（大屏整理 / 打开关联文件）；冷启动默认仅显示小窗。
struct MainWindowDemanded(AtomicBool);

/// 统一缓存冷启动与运行期从访达/程序坞传入的待打开文件，确保前端就绪前绝不漏掉文件。
#[derive(Default)]
struct OpenFileQueueState {
    frontend_ready: bool,
    pending_paths: Vec<String>,
}

struct OpenFileQueue(Mutex<OpenFileQueueState>);

/// 限制主 WebView 仅能停留在应用自身页面，阻止任何外部链接（如中键点击内嵌 HTML 徽章）劫持编辑器窗口。
fn is_allowed_app_navigation(url: &tauri::Url) -> bool {
    if url.as_str() == "about:blank" {
        return true;
    }
    if url.scheme() == "tauri" {
        return true;
    }
    if matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost") {
        return true;
    }
    #[cfg(debug_assertions)]
    if url.scheme() == "http"
        && matches!(url.host_str(), Some("localhost") | Some("127.0.0.1"))
        && url.port() == Some(1420)
    {
        return true;
    }
    false
}

/// 筛选存在的受支持 Markdown 文件，规范化为绝对路径并按原顺序去重。
fn collect_supported_file_paths(paths: impl IntoIterator<Item = PathBuf>) -> Vec<String> {
    let mut collected = Vec::new();
    for path in paths {
        if !is_supported_markdown(&path) || !path.is_file() {
            continue;
        }
        let canonical = fs::canonicalize(&path).unwrap_or(path);
        let text = strip_windows_verbatim_prefix(&canonical.to_string_lossy());
        if !collected.iter().any(|existing| existing == &text) {
            collected.push(text);
        }
    }
    collected
}

/// 将主窗口取消最小化、显示并聚焦到前台（单实例唤醒、小窗「大屏整理」与系统打开文件共用）。
pub(crate) fn focus_main_window(app_handle: &AppHandle) {
    if let Some(demanded) = app_handle.try_state::<MainWindowDemanded>() {
        demanded.0.store(true, Ordering::SeqCst);
    }
    if let Some(win) = app_handle.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        let _ = app_handle.emit("pinflow://studio-visibility", true);
    }
}

/// 统一登记并分发外部传入的待打开文件：前端就绪则立即派发并唤醒大屏主窗口，否则写入队列等首帧领取。
pub(crate) fn dispatch_open_files(app_handle: &AppHandle, paths: Vec<String>) {
    if paths.is_empty() {
        return;
    }

    // 系统文件关联、单实例转发与小窗大屏整理都属可信入口，先登记再排队
    if let Some(opened) = app_handle.try_state::<OpenedPaths>() {
        for path in &paths {
            opened.register(Path::new(path));
        }
    }

    let Some(queue) = app_handle.try_state::<OpenFileQueue>() else {
        return;
    };
    let should_emit = if let Ok(mut state) = queue.0.lock() {
        if state.frontend_ready {
            true
        } else {
            for path in &paths {
                if !state.pending_paths.iter().any(|existing| existing == path) {
                    state.pending_paths.push(path.clone());
                }
            }
            false
        }
    } else {
        false
    };
    focus_main_window(app_handle);
    if should_emit {
        let _ = app_handle.emit("arolia://open-files", paths);
    }
}

// -----------------------------------------------------------------------------------------------
// 窗口恢复与 Tauri 命令
// -----------------------------------------------------------------------------------------------

/// 根据前端解析后的界面语言重建并同步系统菜单栏。
#[tauri::command]
fn sync_app_menu(app: AppHandle, locale: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let menu = menu::build_app_menu(&app, locale == "zh_CN").map_err(|err| err.to_string())?;
        app.set_menu(menu).map_err(|err| err.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, locale);
    Ok(())
}

/// 根据显示器可用区域钳制并恢复主窗口尺寸与位置，避免首次闪跳或超出屏幕范围。
fn restore_main_window(app: &AppHandle, saved: &WindowBounds) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };

    // Windows / Linux 采用无原生边框融合单行顶栏（Windows 11 显式启用 DWM 硬件圆角与原生投影，告别生硬直角）
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window.set_decorations(false);
    }
    #[cfg(target_os = "windows")]
    {
        apply_windows_rounded_corners(&window);
    }

    let (max_w, max_h) = window
        .current_monitor()
        .ok()
        .flatten()
        .map(|monitor| {
            let scale = monitor.scale_factor();
            let logical = monitor.work_area().size.to_logical::<f64>(scale);
            (logical.width, logical.height)
        })
        .unwrap_or((1920.0, 1200.0));

    let raw_w = if saved.width >= MIN_WINDOW_WIDTH {
        saved.width
    } else {
        DEFAULT_WINDOW_WIDTH
    };
    let raw_h = if saved.height >= MIN_WINDOW_HEIGHT {
        saved.height
    } else {
        DEFAULT_WINDOW_HEIGHT
    };

    let target_w = raw_w.min(max_w).max(MIN_WINDOW_WIDTH.min(max_w));
    let target_h = raw_h.min(max_h).max(MIN_WINDOW_HEIGHT.min(max_h));
    let _ = window.set_size(LogicalSize::new(target_w, target_h));

    if let (Some(x), Some(y)) = (saved.x, saved.y) {
        if x > -400.0 && y > -100.0 && x < max_w - 120.0 && y < max_h - 120.0 {
            let _ = window.set_position(LogicalPosition::new(x, y));
        } else {
            let _ = window.center();
        }
    } else {
        let _ = window.center();
    }

    let app_handle = app.clone();
    let tracked_window = window.clone();
    window.on_window_event(move |event| {
        let scale = tracked_window.scale_factor().unwrap_or(1.0);
        match event {
            WindowEvent::Resized(physical_size) => {
                let logical = physical_size.to_logical::<f64>(scale);
                if logical.width >= MIN_WINDOW_WIDTH && logical.height >= MIN_WINDOW_HEIGHT {
                    if let Ok(mut live) = app_handle.state::<LiveWindowBounds>().0.lock() {
                        live.width = logical.width;
                        live.height = logical.height;
                    }
                }
            }
            WindowEvent::Moved(physical_pos) => {
                let logical = physical_pos.to_logical::<f64>(scale);
                if logical.x > -4000.0 && logical.y > -4000.0 {
                    if let Ok(mut live) = app_handle.state::<LiveWindowBounds>().0.lock() {
                        live.x = Some(logical.x);
                        live.y = Some(logical.y);
                    }
                }
            }
            WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
                // 拖放路径属可信入口：仅登记存在的受支持 Markdown 文件，与双击打开过滤规则一致
                let opened = app_handle.state::<OpenedPaths>();
                for path in paths {
                    if is_supported_markdown(path) && path.is_file() {
                        opened.register(path);
                    }
                }
            }
            WindowEvent::CloseRequested { api, .. } => {
                // 大屏主窗按需弹出：关闭大屏时仅隐藏，保留桌面小窗常驻运行
                api.prevent_close();
                if let Ok(path) = state_file_path(&app_handle) {
                    let mut state = load_app_state_from_path(&path);
                    if let Ok(live) = app_handle.state::<LiveWindowBounds>().0.lock() {
                        state.window = live.clone();
                    }
                    let _ = save_app_state_to_path(&path, &state);
                }
                let _ = tracked_window.hide();
                let _ = app_handle.emit("pinflow://studio-visibility", false);
            }
            _ => {}
        }
    });
}

#[cfg(target_os = "windows")]
fn apply_windows_rounded_corners(window: &tauri::WebviewWindow) {
    use std::ffi::c_void;
    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: *mut c_void,
            dw_attribute: u32,
            pv_attribute: *const c_void,
            cb_attribute: u32,
        ) -> i32;
    }
    const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
    const DWMWCP_ROUND: u32 = 2;
    if let Ok(hwnd) = window.hwnd() {
        let pref = DWMWCP_ROUND;
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd.0 as *mut c_void,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                (&pref as *const u32).cast::<c_void>(),
                std::mem::size_of::<u32>() as u32,
            );
        }
    }
}

/// 仅当主窗口已被按需唤起（打开关联文件或点击大屏整理）时才在首帧显示，避免冷启动自动抢占屏幕。
#[tauri::command]
fn show_main_window(app: AppHandle, demanded: State<'_, MainWindowDemanded>) {
    if !demanded.0.load(Ordering::SeqCst) {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
        let _ = app.emit("pinflow://studio-visibility", true);
    }
}

/// 打开 Markdown 文件选择器：主窗口可见时挂在其下方作为 sheet；主窗口藏在程序坞时走独立模态面板，避免 macOS 强行顶出隐藏窗口。
///
/// 选中的路径登记为已打开，读取命令据此放行。
#[tauri::command]
async fn open_markdown_dialog(app: AppHandle) -> Vec<String> {
    let visible_window = app
        .get_webview_window("main")
        .filter(|win| win.is_visible().unwrap_or(false));

    let picked: Vec<PathBuf> = if let Some(window) = visible_window {
        app.dialog()
            .file()
            .add_filter("Markdown", SUPPORTED_MARKDOWN_EXTENSIONS)
            .set_parent(&window)
            .blocking_pick_files()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|file_path| file_path.into_path().ok())
            .collect()
    } else {
        rfd::FileDialog::new()
            .add_filter("Markdown", SUPPORTED_MARKDOWN_EXTENSIONS)
            .pick_files()
            .unwrap_or_default()
    };

    let opened = app.state::<OpenedPaths>();
    picked.iter().for_each(|path| opened.register(path));

    picked
        .into_iter()
        .map(|path| path.to_string_lossy().into_owned())
        .collect()
}

/// 打开「另存为」对话框：主窗口可见时挂在其下方作为 sheet，主窗口藏在程序坞时走独立模态面板。
///
/// 用户选定的保存路径登记为已打开，写回命令据此放行；取消时返回 `None`。
#[tauri::command]
async fn save_markdown_dialog(app: AppHandle, default_name: String) -> Option<String> {
    let visible_window = app
        .get_webview_window("main")
        .filter(|win| win.is_visible().unwrap_or(false));

    let chosen: Option<PathBuf> = if let Some(window) = visible_window {
        app.dialog()
            .file()
            .set_file_name(&default_name)
            .add_filter("Markdown", SUPPORTED_MARKDOWN_EXTENSIONS)
            .set_parent(&window)
            .blocking_save_file()
            .and_then(|file_path| file_path.into_path().ok())
    } else {
        rfd::FileDialog::new()
            .set_file_name(&default_name)
            .add_filter("Markdown", SUPPORTED_MARKDOWN_EXTENSIONS)
            .save_file()
    };

    let chosen = chosen?;
    app.state::<OpenedPaths>().register(&chosen);
    Some(chosen.to_string_lossy().into_owned())
}

/// 打开原生文件夹选择器，将选定目录登记至 `OpenedFolders` 白名单供大屏文件树浏览。
#[tauri::command]
async fn open_folder_dialog(app: AppHandle) -> Option<String> {
    let visible_window = app
        .get_webview_window("main")
        .filter(|win| win.is_visible().unwrap_or(false));

    let chosen: Option<PathBuf> = if let Some(window) = visible_window {
        app.dialog()
            .file()
            .set_parent(&window)
            .blocking_pick_folder()
            .and_then(|file_path| file_path.into_path().ok())
    } else {
        rfd::FileDialog::new().pick_folder()
    };

    let chosen = chosen?;
    app.state::<OpenedFolders>().register(&chosen);
    let clean = fs::canonicalize(&chosen).unwrap_or(chosen);
    Some(strip_windows_verbatim_prefix(&clean.to_string_lossy()))
}

/// 由前端在监听就绪后领走冷启动暂存的外部打开路径，并标记此后可直接通过事件推送文件。
#[tauri::command]
fn take_pending_open_files(queue: State<'_, OpenFileQueue>) -> Vec<String> {
    if let Ok(mut state) = queue.0.lock() {
        state.frontend_ready = true;
        return std::mem::take(&mut state.pending_paths);
    }
    Vec::new()
}

/// 关闭所有标签或点红叉但保留应用在程序坞运行时，隐藏主窗口。
#[tauri::command]
fn hide_main_window(app: AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
        let _ = app.emit("pinflow://studio-visibility", false);
    }
}

/// 大屏主窗关闭确认：保存大屏窗口边界并隐藏主窗，桌面小窗继续常驻；彻底退出由系统托盘或小窗触发。
#[tauri::command]
fn confirm_app_exit(app: AppHandle, bounds: State<'_, LiveWindowBounds>) {
    if let Ok(path) = state_file_path(&app) {
        let mut state = load_app_state_from_path(&path);
        if let Ok(live) = bounds.0.lock() {
            state.window = live.clone();
        }
        let _ = save_app_state_to_path(&path, &state);
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
        let _ = app.emit("pinflow://studio-visibility", false);
    }
}

// -----------------------------------------------------------------------------------------------
// 应用启动与事件循环
// -----------------------------------------------------------------------------------------------

/// 启动 Arolia 桌面程序。
///
/// 恢复本地窗口几何、挂载菜单与文件对话框，并向界面暴露文档与配置命令。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let startup_paths = collect_supported_file_paths(
        std::env::args_os()
            .skip(1)
            .filter(|arg| !arg.to_string_lossy().starts_with('-'))
            .map(PathBuf::from),
    );

    let has_startup_files = !startup_paths.is_empty();

    // 所有全局托管状态均在 Builder 阶段注册：`RunEvent::Opened` 等早期生命周期事件可能在 `setup()` 之前触发，
    // 统一提前托管可从根本上消除跨 FFI 回调读取 `state()` 时的时序 panic 隐患。
    let app = tauri::Builder::default()
        // 单实例插件需最先注册：Windows / Linux 双击新文件时将路径转交已有主窗口并唤醒前台；无参数则唤起小窗
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            let paths = collect_supported_file_paths(
                args.into_iter()
                    .skip(1)
                    .filter(|arg| !arg.starts_with('-'))
                    .map(|arg| {
                        let raw = PathBuf::from(arg);
                        if !raw.is_absolute() && !cwd.is_empty() {
                            Path::new(&cwd).join(raw)
                        } else {
                            raw
                        }
                    }),
            );
            if paths.is_empty() {
                pinflow::show_and_focus_widget(app);
            } else {
                focus_main_window(app);
                dispatch_open_files(app, paths);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri::plugin::Builder::<tauri::Wry, ()>::new("arolia-nav-guard")
                .on_navigation(|_webview, url| is_allowed_app_navigation(url))
                .build(),
        )
        .manage(LiveWindowBounds(Mutex::new(WindowBounds::default())))
        .manage(MainWindowDemanded(AtomicBool::new(has_startup_files)))
        .manage(OpenedPaths::default())
        .manage(OpenedFolders::default())
        .manage(OpenFileQueue(Mutex::new(OpenFileQueueState {
            frontend_ready: false,
            pending_paths: startup_paths,
        })))
        .setup(move |app| {
            let initial_config = config_file_path(app.handle())
                .map(|path| load_config_from_path(&path))
                .unwrap_or_default();
            let initial_state = state_file_path(app.handle())
                .map(|path| load_app_state_from_path(&path))
                .unwrap_or_default();

            if let Ok(mut live) = app.state::<LiveWindowBounds>().0.lock() {
                *live = initial_state.window.clone();
            }

            // 启动恢复标签仅在开启恢复开关且校验后缀/存在性/上限后才登记；冷启动关联文件同样属可信入口
            {
                let opened = app.state::<OpenedPaths>();
                if initial_config.general.restore_session {
                    for path in initial_state
                        .session
                        .last_open_files
                        .iter()
                        .take(MAX_LAST_OPEN_FILES)
                    {
                        let candidate = Path::new(path);
                        if is_supported_markdown(candidate) && candidate.is_file() {
                            opened.register(candidate);
                        }
                    }
                }
                if let Ok(queue) = app.state::<OpenFileQueue>().0.lock() {
                    for path in queue.pending_paths.iter() {
                        opened.register(Path::new(path));
                    }
                }
                if let Some(root) = initial_state.session.file_tree_root.as_deref() {
                    let dir = Path::new(root);
                    if dir.is_dir() {
                        app.state::<OpenedFolders>().register(dir);
                    }
                }
            }

            #[cfg(target_os = "macos")]
            {
                let is_zh = menu::resolve_initial_is_zh(&initial_config.general.language);
                let menu = menu::build_app_menu(app.handle(), is_zh)?;
                app.set_menu(menu)?;
            }
            #[cfg(not(target_os = "macos"))]
            let _ = &initial_config;
            restore_main_window(app.handle(), &initial_state.window);
            pinflow::setup_pinflow(app.handle(), has_startup_files);
            Ok(())
        })
        .on_menu_event(|app, event| {
            let action = event.id().as_ref();
            let _ = app.emit("arolia://menu-action", action);
        })
        .invoke_handler(tauri::generate_handler![
            read_markdown_file,
            write_markdown_file,
            inspect_markdown_file,
            list_markdown_tree,
            open_markdown_from_tree,
            create_markdown_in_folder,
            open_external_url,
            resolve_relative_path,
            reveal_in_file_manager,
            reveal_relative_file,
            load_app_config,
            save_app_config,
            load_app_state,
            save_app_state,
            sync_app_menu,
            show_main_window,
            hide_main_window,
            open_markdown_dialog,
            open_folder_dialog,
            save_markdown_dialog,
            take_pending_open_files,
            confirm_app_exit,
            pinflow::pinflow_load_state,
            pinflow::pinflow_save_state,
            pinflow::pinflow_get_plan_window_days,
            pinflow::pinflow_list_plan_history,
            pinflow::pinflow_parse_bulk_todos,
            pinflow::pinflow_load_daily_note,
            pinflow::pinflow_save_daily_note,
            pinflow::pinflow_append_quick_note,
            pinflow::pinflow_list_note_days,
            pinflow::pinflow_get_notes_dir,
            pinflow::pinflow_open_notes_dir,
            pinflow::pinflow_set_widget_mode,
            pinflow::pinflow_set_widget_opacity,
            pinflow::pinflow_set_widget_collapsed,
            pinflow::pinflow_reset_widget_bounds,
            pinflow::pinflow_open_note_in_studio,
            pinflow::pinflow_is_studio_visible,
            pinflow::pinflow_show_widget,
            pinflow::pinflow_notify_studio_saved,
            pinflow::pinflow_load_webdav_config,
            pinflow::pinflow_save_webdav_config,
            pinflow::pinflow_test_webdav,
            pinflow::pinflow_sync_webdav_now,
            pinflow::pinflow_get_webdav_status,
            pinflow::pinflow_quit_app
        ])
        .build(tauri::generate_context!())
        .expect("error while building Arolia application");

    app.run(|app_handle, event| {
        #[cfg(target_os = "macos")]
        match event {
            tauri::RunEvent::Reopen {
                has_visible_windows,
                ..
            } => {
                if !has_visible_windows {
                    if let Some(win) = app_handle.get_webview_window("main") {
                        let _ = win.show();
                        let _ = win.set_focus();
                    }
                    let _ = app_handle.emit("arolia://window-reopened", ());
                }
            }
            tauri::RunEvent::Opened { urls } => {
                let paths = collect_supported_file_paths(
                    urls.into_iter().filter_map(|url| url.to_file_path().ok()),
                );
                dispatch_open_files(app_handle, paths);
            }
            _ => {}
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (app_handle, event);
    });
}

#[cfg(test)]
mod tests {
    use super::is_allowed_app_navigation;

    #[test]
    fn blocks_external_and_file_navigation_in_main_webview() {
        let allowed = [
            "about:blank",
            "tauri://localhost/",
            "http://tauri.localhost/",
            "https://tauri.localhost/index.html",
        ];
        for raw in allowed {
            let url = tauri::Url::parse(raw).expect("valid url");
            assert!(is_allowed_app_navigation(&url), "should allow {raw}");
        }

        let blocked = [
            "https://example.com/",
            "http://example.com/docs",
            "file:///etc/passwd",
            "mailto:hello@example.com",
        ];
        for raw in blocked {
            let url = tauri::Url::parse(raw).expect("valid url");
            assert!(!is_allowed_app_navigation(&url), "should block {raw}");
        }
    }
}
